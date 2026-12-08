# Render Arabic PDFs inside the existing application

DEC-14 requires a renderer owned by ALVILLAS with full Arabic shaping. The Owner Portal statement, accountant export and authored document routes already validate and authorize source data before rendering. They continue to use the `PdfRenderer` contract and the existing React PDF path for Latin content.

With `PDF_RENDERER_MODE=chromium`, those routes print with bundled headless Chromium. The engine accepts fixed blocks of localized text and label-value pairs. It escapes each field, loads bundled SIL OFL fonts, disables page scripts and network access, and launches with a restricted environment. Each job closes its browser after rendering. There is no new HTTP service or sharing of financial or document data with a renderer provider. The archive keeps the original template and source provenance in the existing immutable records and applies its original size and PDF validation.

Qualify the mode in isolated QA with the standard function bundle limit and authenticated downloads before enabling it on staging. Without the mode, deployments continue to use the existing explicit renderer settings. Introducing the code leaves the production readiness gate and production configuration subject to their existing approval controls.

The bundled Noto Sans Arabic font and license come from the [Google Fonts distribution](https://github.com/google/fonts/tree/4662aa00aa3cbe69de11428b65ead922c2ab9683/ofl/notosansarabic).
