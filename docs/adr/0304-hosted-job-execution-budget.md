# ADR 0304. Inngest environment isolation and scheduling

Development and CI send only to a loopback Dev Server. Staging receives its hosted keys from the main-only GitHub staging environment. Pull request previews and the isolated QA environment never serve the cloud registry. The approved production environment uses its own provider keys and environment slug.

An outbox wake validates the original tenant reference and drains bounded batches. The drain acknowledges internal dispatch markers without publishing another wake. Scheduled recovery first checks which tenants have due rows or eligible feeds. The business timer groups idempotent services and processes operation properties in bounded batches. Business due dates, current authority, immutable source references, signed ingress, and the existing database locks and retries still govern execution.

Use `node scripts/inngest-execution-budget.mjs` to model one company's monthly usage. Replace the event rate and drain density with observed numbers as the fleet grows. One continuously scheduled hosted environment avoids running the same fixed workload across production and staging. Enable the full staging schedule when verifying deployed workflows. Compare runs and step attempts separately in provider Insights and retain the counts outside the short trace retention window.
