# Public website boundaries

F-WEB-01 to F-WEB-08 serve the marketing pages from a public root layout. The private app keeps its existing session and message provider. The locked specification supplies the public canonical origin. Public page and social images have explicit dimensions, and the homepage renders its existing brand mark and decorative artwork without fetching a villa image.

The assessment reuses the website CRM capture policy, encrypted original, quota, outbox and audit. The effective policy must provide the approved notice in EN, FR and AR and its canonical JSONB SHA-256. A short-lived proof binds the transaction nonce to that policy version and tenant. Legacy API callers that use a policy without a form keep their existing contract.

First-party page views are disabled until `ALVILLAS_PUBLIC_ANALYTICS` and an effective `website.analytics` policy are enabled for the bound organization. The application records only daily counts by supported route and language. The organization report permission gates reading; privacy signals suppress collection. The server never retains network, account, referrer or device identifiers in these metrics.

Legal pages read the current organization-level `website.legal` policy through the same public organization binding. After lawyer review, the authorized operator activates the original approved text in EN, FR and AR with its approval reference. Each document request checks the active policy. The marketing footer revalidates its localized links after sixty seconds. Approval references and editor identities stay in the internal versioned policy and audit.

The public layout owns this revalidation interval. This lets static routes pick up the public organization when it becomes available after the build. A separate title cache could return an older publication during regeneration. A cached link can remain visible until the next regeneration, so the document page independently checks the current publication at request time. The assessment page always renders on request. Its controls wait for the browser handler that submits the signed form and keeps the original request identity through a lost response.

Use Lighthouse mobile navigation reports for the staging public routes with `npm run check:public-performance -- <reports>`. The check enforces the handbook score, LCP and CLS gates. Verify INP during the hosted interaction acceptance.
