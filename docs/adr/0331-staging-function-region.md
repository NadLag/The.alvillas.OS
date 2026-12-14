# ADR 0331. Run staging functions alongside staging PostgreSQL

The permanent staging deployment of 08a946ec ran in Washington (iad1), while the existing staging database is in Frankfurt (eu-central-1). A Guest Hub visit checks current authority and rate limits, reads the stay, writes an audit event and checks eligibility again. Every sequential database round trip can add intercontinental latency. All three authenticated mobile measurements exceeded the paint budget despite meeting the script transfer, interaction and layout limits.

Set [the deployment region](https://vercel.com/docs/cli/deploy#regions) to [Frankfurt (fra1)](https://vercel.com/docs/regions) only for the prebuilt staging deployment. Leave the production workflow, project defaults and PR previews unchanged. Keep every authority check, audit write, release check and performance threshold.

Verify the deployment region and repeat the authenticated mobile measurements with an authorized fictional stay and a revoked link at the end. Retain failed readings. If the region causes a regression, restore the last qualified staging alias and remove the staging flag in the next reviewed change. Production placement depends on the approved provider and data location.
