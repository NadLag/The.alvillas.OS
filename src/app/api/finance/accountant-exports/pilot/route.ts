import { createHash } from "node:crypto";
import type { NextRequest } from "next/server";
import { getTranslations } from "next-intl/server";
import { prisma } from "@/platform/db/client";
import { prepareAccountantExport } from "@/modules/finance/application/accountant-export-service";
import { AccountantExportCapacityError } from "@/modules/finance/domain/accountant-export";
import { pilotColumns, pilotMonthInput, comparePilotMonth, type PilotLabels } from "@/modules/finance/domain/pilot-month";
import { compensationHttp } from "@/modules/finance/ui/compensation-http";

export const runtime = "nodejs";

export async function POST(request: NextRequest) {
  return compensationHttp(request, async (actor, raw, requestId) => {
    const { selection, csv } = pilotMonthInput.parse(raw);
    const t = await getTranslations({ locale: selection.locale, namespace: "AccountantExports.pilot" });
    const labels = Object.fromEntries([...pilotColumns, "equal", "open", "explained"].map(key => [key, t(key)])) as PilotLabels;
    const digest = csv === null ? "template" : createHash("sha256").update(csv).digest("hex");
    const input = { ...selection, reason: "[F-QA-04 " + digest + "] " + selection.reason };
    return prepareAccountantExport(actor, input, (document, limit) => {
      const result = comparePilotMonth(document, limit, csv, labels);
      if (Buffer.byteLength(JSON.stringify({ selection, csv: result.csv })) > 4 * 1024 * 1024) throw new AccountantExportCapacityError();
      return { ...result, name: `pilot-${selection.kind.toLowerCase()}-${selection.fromOn}-${selection.currency}.csv` };
    }, { db: prisma, requestId });
  }, {
    json: true, rejectQuery: true, maxBytes: 4 * 1024 * 1024, feature: "F-QA-04",
    respond: file => new Response(file.csv, { headers: {
      "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${file.name}"`,
      "X-Content-Type-Options": "nosniff", "X-Pilot-Equal": String(file.equal),
      "X-Pilot-Open": String(file.open), "X-Pilot-Explained": String(file.explained)
    } })
  });
}
