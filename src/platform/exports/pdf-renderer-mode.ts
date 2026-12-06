export function usesChromiumPdf(env: Record<string, string | undefined> = process.env) {
  return env.PDF_RENDERER_MODE === "chromium";
}

export function hasArabicPdfRenderer(env: Record<string, string | undefined> = process.env) {
  return usesChromiumPdf(env) || Boolean(env.PDF_RENDERER_ENDPOINT && env.PDF_RENDERER_TOKEN);
}
