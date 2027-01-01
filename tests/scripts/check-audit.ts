import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const failures: string[] = [];
const schema = readFileSync("prisma/schema.prisma", "utf8");
const auditModel = schema.match(/^model\s+AuditLog\s+\{([\s\S]*?)^\}/mu)?.[1] ?? "";

for (const field of [
  "organizationId",
  "actorId",
  "action",
  "resourceType",
  "resourceId",
  "ipAddress",
  "deviceId",
  "propertyScopeId",
  "before",
  "after",
  "reason",
  "requestId",
  "occurredAt",
  "createdAt",
  "recordingOrder",
  "recordingTransaction",
  "statementAt",
  "originOutboxId"
]) {
  if (!new RegExp(`^\\s+${field}\\s+`, "mu").test(auditModel)) {
    failures.push(`AuditLog missing ${field}`);
  }
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

const migrationSql = walk("prisma/migrations")
  .filter((path) => path.endsWith(".sql"))
  .map((path) => readFileSync(path, "utf8"))
  .join("\n");

for (const required of [
  "CREATE TABLE audit_log",
  "app_prevent_audit_log_mutation",
  "CREATE TRIGGER audit_log_no_update",
  "CREATE TRIGGER audit_log_no_delete",
  "REVOKE UPDATE, DELETE ON audit_log FROM PUBLIC",
  "CREATE TRIGGER audit_log_recording BEFORE INSERT",
  "CREATE TRIGGER personal_audit_event_recording BEFORE INSERT",
  "NEW.recording_transaction := pg_current_xact_id()",
  "NEW.created_at := clock_timestamp()",
  "audit_log_outbox_origin_fk FOREIGN KEY (organization_id,origin_outbox_id)"
]) {
  if (!migrationSql.includes(required)) {
    failures.push(`audit migration missing ${required}`);
  }
}

// The recording trigger covers every insert. Keep application call sites on
// the redacting writer and prevent an implicit host clock from returning.
const sites = new Map<string, number>();
for (const path of walk("src").filter(file => /\.tsx?$/u.test(file))) {
  const source = readFileSync(path, "utf8");
  if (!/writeAuditEvent|auditLog|personalAuditEvent|audit_log|personal_audit_event/u.test(source)) continue;
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const normalized = path.replaceAll("\\","/");
  const inlineRequests = new Map<ts.Node, string>();
  const location = (node: ts.Node) => normalized + ":" + (file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1);
  function check(node: ts.Node) {
    if (ts.isCallExpression(node)) {
      const call = node.expression.getText(file);
      if (/\bwriteAuditEvents?$/u.test(call)) {
        const area = normalized.split("/")[2];
        sites.set(area, (sites.get(area) ?? 0) + 1);
        const event = node.arguments[1];
        // Generate a fallback once per command, never independently per append.
        if (event && ts.isObjectLiteralExpression(event) && event.properties.some(p =>
          ts.isPropertyAssignment(p) && p.name.getText(file) === "requestId" && /\brandomUUID\s*\(/u.test(p.initializer.getText(file)))) {
          const scope = ts.findAncestor(node, ts.isFunctionLike) ?? file;
          const previous = inlineRequests.get(scope);
          if (previous) failures.push(location(node) + " must reuse the request ID from " + previous);
          inlineRequests.set(scope, location(node));
        }
      }
      if (/\bauditLog\.(create|createMany|createManyAndReturn|upsert)$/u.test(call) && normalized !== "src/platform/audit/audit-writer.ts" ||
          /\bpersonalAuditEvent\.(create|createMany|createManyAndReturn|upsert)$/u.test(call) && normalized !== "src/modules/personal/infrastructure/household-repository.ts") {
        failures.push(location(node) + " bypasses the audit writer");
      }
    }
    if (ts.isPropertyAssignment(node) && node.name.getText(file) === "occurredAt" &&
        ts.isNewExpression(node.initializer) && node.initializer.expression.getText(file) === "Date" && !node.initializer.arguments?.length) {
      const parent = node.parent.parent;
      if ((ts.isCallExpression(parent) && /\bwriteAuditEvents?$/u.test(parent.expression.getText(file))) ||
          (ts.isVariableDeclaration(parent) && parent.type?.getText(file) === "AuditEvent") ||
          (ts.isReturnStatement(parent) && ts.isBlock(parent.parent) && ts.isFunctionDeclaration(parent.parent.parent) && parent.parent.parent.type?.getText(file) === "AuditEvent")) {
        failures.push(location(node) + " must use database time or an explicit native event");
      }
    }
    ts.forEachChild(node, check);
  }
  check(file);
}
console.log("Audit writer call sites", Object.fromEntries([...sites].sort()));

if (failures.length > 0) {
  console.error(failures.join("\n"));
  process.exit(1);
}

console.log("audit migration check ok");
