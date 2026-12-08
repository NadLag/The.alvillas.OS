import { Document, Page, Text, View, StyleSheet, renderToBuffer } from "@react-pdf/renderer";
import { z } from "zod";
import type { PdfRenderer } from "@/platform/providers";
import { HttpPdfRenderer } from "@/platform/providers/real";
import { alvillasPdfFontFamily, registerAlvillasPdfFonts } from "@/platform/exports/pdf-fonts";
import { renderChromiumPdf } from "@/platform/exports/chromium-pdf";
import { hasArabicPdfRenderer, usesChromiumPdf } from "@/platform/exports/pdf-renderer-mode";
import { validateAccountantExportDocument, AccountantExportConfigurationError } from "../domain/accountant-export";
import { accountantExportLabelsSchema } from "./accountant-tabular-renderer";

export const accountantPdfTemplate = "finance.accountant-export.v1";
const inputSchema = z.object({ source: z.unknown(), labels: accountantExportLabelsSchema, maxRows: z.number().int().positive().max(100000) }).strict();
const styles = StyleSheet.create({ page: { fontFamily: alvillasPdfFontFamily, fontSize: 9, padding: 32, color: "#182326" },
  title: { fontSize: 18, fontWeight: 700, marginBottom: 12, color: "#0B6B5F" }, metadata: { marginBottom: 16 },
  record: { borderTopWidth: 0.5, borderTopColor: "#CDD5D0", paddingTop: 8, marginBottom: 12 },
  pair: { flexDirection: "row", marginBottom: 3 }, label: { width: "32%", paddingRight: 12, fontWeight: 700 }, value: { width: "68%" } });

/** EN/FR generation follows DEC-14. Arabic content uses the existing Chromium-capable renderer contract. */
export class AccountantPdfRenderer implements PdfRenderer {
  constructor(private readonly arabicRenderer?: PdfRenderer | "chromium") {}
  async render(input: Parameters<PdfRenderer["render"]>[0]): Promise<Uint8Array> {
    if (input.template !== accountantPdfTemplate) throw new AccountantExportConfigurationError();
    const payload = inputSchema.parse(input.data), source = validateAccountantExportDocument(payload.source, payload.maxRows), labels = payload.labels;
    const metadata = { report: labels.title, fromOn: source.fromOn, toOn: source.toOn, currency: source.currency, timezone: source.timezone,
      policyId: source.policy.id, policyVersion: String(source.policy.version), sourceFingerprint: source.sourceFingerprint, generatedAt: source.generatedAt,
      propertyId: source.scope.propertyId ?? "", ownerId: source.scope.ownerId ?? "", accountId: source.scope.accountId ?? "" };
    const metadataFields = Object.entries(metadata).map(([key, value]) => [labels.metadata[key as keyof typeof metadata], value] as const);
    if (input.locale === "ar" || /\p{Script=Arabic}/u.test(JSON.stringify({ source, labels }))) {
      if (!this.arabicRenderer) throw new AccountantExportConfigurationError();
      if (this.arabicRenderer === "chromium") {
        return renderChromiumPdf({ locale: input.locale, title: labels.title, blocks: [
          { kind: "fields", fields: metadataFields },
          ...source.rows.map(row => ({ kind: "fields" as const, fields: source.columns.map(column =>
            [labels.headers[column], row.cells[column]!.value ?? ""] as const) }))
        ] });
      }
      return this.arabicRenderer.render({ ...input, data: { ...payload, source } });
    }
    await registerAlvillasPdfFonts();
    const document = <Document title={labels.title} language={input.locale} creator="ALVILLAS OS" producer="ALVILLAS OS">
      <Page size="A4" style={styles.page}>
        <Text style={styles.title}>{labels.title}</Text>
        <View style={styles.metadata}>{Object.entries(metadata).map(([key, value]) => <View key={key} style={styles.pair}>
          <Text style={styles.label}>{labels.metadata[key as keyof typeof metadata]}</Text><Text style={styles.value}>{value}</Text>
        </View>)}</View>
        {source.rows.map(row => <View key={row.identity} style={styles.record}>{source.columns.map(column => <View key={column} style={styles.pair}>
          <Text style={styles.label}>{labels.headers[column]}</Text><Text style={styles.value}>{row.cells[column]!.value ?? ""}</Text>
        </View>)}</View>)}
      </Page>
    </Document>;
    return new Uint8Array(await renderToBuffer(document));
  }
}

export function configuredAccountantPdfRenderer(env: Record<string, string | undefined> = process.env): PdfRenderer {
  const arabic = usesChromiumPdf(env) ? "chromium" : hasArabicPdfRenderer(env) ? new HttpPdfRenderer(env) : undefined;
  return new AccountantPdfRenderer(arabic);
}
