# Monitor infrastructure costs

F-OPR-04 follows the approved case-by-case infrastructure spending policy. An infrastructure cost review records observed charges and any required owner decision. Keep approvals and provider invoices in their existing company records.

## Check Vercel usage for ALVILLAS OS

Use an authorized Vercel session for the ALVILLAS OS team and its linked project. Read `orgId` and `projectId` from the local `.vercel/project.json`. The billing API returns one FOCUS charge per line and uses an inclusive start and exclusive end. [Vercel billing data access](https://vercel.com/changelog/access-billing-usage-cost-data-api)

```powershell
$link = Get-Content -LiteralPath .vercel/project.json -Raw | ConvertFrom-Json
$first = '2026-12-01'
$last = '2027-01-01'
$charges = vercel api "/v1/billing/charges?teamId=$($link.orgId)&from=${first}T00:00:00.000Z&to=${last}T00:00:00.000Z" --scope '<alvillas-team-slug>' --raw
if ($LASTEXITCODE) { throw 'Could not retrieve the Vercel billing export' }
$charges | npm run --silent ops:infrastructure-costs -- --account $link.orgId --project $link.projectId --from $first --to $last
```

Retain the project summary with the provider invoice. The summary attributes charges by the linked project ID, separates currencies, and reports billed and effective costs by service. Usage buckets can straddle midnight UTC. The report counts each full bucket in the window where it closes and includes the original first start and last end. If `matchedCharges` is zero, check reporting lag and the project-filtered Vercel Usage view. Review unassigned lines separately on the provider invoice before allocating any shared fees to ALVILLAS OS.

## Review the other providers

Estimate scheduled executions offline before enabling staging timers. Run `node scripts/inngest-execution-budget.mjs --organizations 1 --events-per-property-per-day 5 --feed-wake-fraction 1 --calendar-wake-fraction 0.00347 --other-executions 1000`. The examples represent five handled events per property per day, five per active drain, 2.2 executions per handled event, feeds due every recovery tick, roughly one calendar refresh a day per organization and a separate allowance for other work. Replace them with observed values. Include inactive organizations in the lookup count. The forecast distributes properties evenly across organizations and assumes one step per 100-property page. Add actual continuations, automation actions, retries beyond the estimate and any other account activity.

The forecast retains separate operations discovery as a conservative allowance. A successful single-company property lookup now shares the existing checkpoint and avoids one step per half-hour. For observed automation bursts count one run and one resolution per actual tenant batch, each action and every retry. For example, 500 distinct sources, 100 full batches and 500 actions cost 700 executions before retries. Five hundred isolated arrivals with the same actions cost 1,500. Exclude native commands from these savings.

Use `--json` for an offline forecast and `--staging-recovery` to add the idle cost of the 15-minute staging recovery timer. Event-only staging adds no timer cost. For full staging schedules, forecast the separate environment and add that load to the shared account. See [Inngest pricing](https://www.inngest.com/pricing) for metering of runs and steps. A positive estimate of remaining capacity never establishes the current account balance or execution availability.

Run `node scripts/inngest-execution-budget.mjs --observed-staging` with the staging Inngest settings loaded into the process to compare the forecast with retained hosted activity. The query reports the visible event window, started runs, started step attempts and retries by function. Finished events are shown separately because the event count does not establish billed executions or recovered capacity. Use the provider billing page for the monthly account total.

Use the ALVILLAS OS account or project filters when collecting PostgreSQL and recovery, object storage, email, jobs, monitoring, signing, and domain invoices. Match each actual charge against its existing approval and original invoice during the monthly close. Keep charges in their billed currency and retain the provider's period. Escalate an unexpected charge or a proposed plan change to the owner for a case-by-case decision.
