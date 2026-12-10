# Load rehearsal

F-PRF-01 exercises the property directory, company reports and bursts of authenticated field sync pulls for the 10, 100 and 500 property profiles. Use a dedicated fixture database with five years of representative history and a matching application revision. Measure only on a loopback target or owner-approved ALVILLAS staging.

Set the fixture revision, tenant and calendar date through `ALVILLAS_LOAD_EXPECTED_SHA`, `ALVILLAS_LOAD_ORGANIZATION_ID` and `ALVILLAS_LOAD_THROUGH_ON`. Set `ALVILLAS_LOAD_PROFILE` to the property count and `ALVILLAS_LOAD_DB_URL` to the loopback fixture database. Generate the manifest with `node --import tsx tests/performance/verify-load-dataset.ts` and retain its JSON output outside Git.

Set `ALVILLAS_LOAD_DATASET_FILE` and `ALVILLAS_LOAD_TARGET`. Supply privately acquired fixture session cookies through `ALVILLAS_LOAD_ADMIN_COOKIE` and `ALVILLAS_LOAD_FIELD_COOKIE` and the actual field actor through `ALVILLAS_LOAD_FIELD_ACCOUNT_ID`. For protected staging, use the approved automation credential and `ALVILLAS_LOAD_APPROVAL_REFERENCE`. Execute `k6 run scripts/load/approved-profiles.js`. Preserve the profile and application SHA with the results. Retain lifecycle, SSR and database measurements separately so a harness-only result cannot be accepted as a full load pass.

## Mobile Web Vitals and JavaScript

Measure the public homepage and Guest Hub in EN, FR and AR. Keep original Lighthouse reports, browser interaction receipts, and the staging revision together. The mobile budgets are LCP below 2,500 ms, INP below 200 ms and CLS below 0.1. Record an initial JavaScript transfer budget for each surface from its qualified mobile baseline before testing a later release.

Run `node scripts/load/check-web-performance.mjs --surface website --revision <sha> --javascript-budget-bytes <bytes> --website-interactions <receipt> <Lighthouse reports>` for the public homepage. Run the command with `--surface guest` and the three native Guest Hub measurement reports for the Guest Hub. Each command checks the Web Vitals and initial Next.js JavaScript transfer for every measured locale. The public Lighthouse quality scores still use `check:public-performance`.

For a local Guest Hub rehearsal, run the production build with `VERCEL_GIT_COMMIT_SHA` set to its exact revision. Use an isolated loopback `alvillas_automation_prf03_guest` database with the current migrations. Run `node --import tsx tests/performance/measure-guest-hub-vitals.ts` once for each `PRF_LOCALE` using `APP_URL`, `TEST_DATABASE_URL`, the same `PRF_APPLICATION_REVISION`, the pinned Web Vitals 5.1.0 IIFE at `PRF_WEB_VITALS_BUNDLE`, and a fresh file path in `PRF_OUTPUT`. The script verifies the bundle fingerprint and executes the native stay and Refresh on a synthetic reservation under mobile throttling. Use the hosted acceptance results and field measurements for release qualification.
