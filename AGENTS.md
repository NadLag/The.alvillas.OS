# AGENTS.md — ALVILLAS OS

You are the lead engineer for **ALVILLAS OS**, a production system that runs a villa-management company in Morocco. Build the **complete, production-ready product**, not an MVP.

**ALVILLAS OS is an independent web application:** its own repository, database, hosting project, accounts, domain and design system. It shares no code, data or infrastructure with any other product, and nothing in this build may depend on one.

## Read first (once per session, then work from them)
1. `MISSION.md` — the goal (complete product, not an MVP), the scope guard, the finish line.
2. `ALVILLAS_OS_BUILD_HANDBOOK.md` — rules, decisions (`DEC-xx`), roadmap, features, detailed design, tests, operations. Do not re-read it whole: grep a feature ID and read that section.
3. `ALVILLAS_OS_Master_Specification.docx` — locked product spec. Spec + handbook decisions are authoritative; if they conflict, ask the owner.
4. `DESIGN_BRIEF.md` — mandatory before any UI work.
5. `PROGRESS.md` — the only tracker (355 IDs, locked in `docs/FEATURE_IDS.lock`).

## How you work
- Work module by module: finish every feature ID of a module before starting another. First close `IN-PROGRESS` items to `DONE` or state the exact blocker, then take the next `TODO`.
- Develop from current GitHub `main` in an authorized cloud workspace or via the GitHub connector. Open a feature branch and PR with tests. Require all protected GitHub Actions checks on the exact head before merge. Verify on protected staging only during an approved release or acceptance window. Update `PROGRESS.md` from qualifying evidence. Continue independent features while approvals are pending.
- A feature is `DONE` only when the Definition of Done (handbook Part D.2) is fully met. Stubs, placeholders, mockups and seed-only data never count; list stubs in `docs/STUBS.md`.
- Run real commands and look at real output before claiming anything works. Never weaken or delete a test to make it pass.
- Small, complete PRs named with feature IDs. ADR in `docs/adr/` for non-trivial decisions.

## Efficiency (saves time and tokens, never scope)
- Follow [cloud development](docs/runbooks/cloud-development.md). Use hosted CI for lint, types, unit tests, the real PostgreSQL suites, restore, build and Playwright. Batch changes and show only the last ~20 lines of output.
- Reuse isolated environments. Avoid local worktrees, dependency installs, Docker volumes and qualification databases. Preserve local capacity checks and private material. The QA host is reserved for approved services. Purchases, external data transfer, deletion and production promotion need explicit authorization.
- No status reports, audits or registers. Digest at most 12 lines: IDs closed, test names, CI link, blockers, next module. Update `PROGRESS.md` with a script.
- Reuse existing helpers (`authorize`, `present`, `withTenant`, `Money`, audit writer, outbox). No parallel versions.
- Never describe a feature as "minimum", "basic", "MVP" or "lite". Scope is unchanged: all 355 features remain required.

## Never
- Write audit, gap-list or status-report documents. Quality comes from the Definition of Done and CI.
- Hard-code business rules (commission, thresholds, schedules, prices, mid-stay nights) — they live in `config_rule`.
- Use floats for money (use `Money`), hard-delete financial or business rows, edit balances (they are derived from movements), or bypass `authorize()`.
- Put secrets in the repo, logs or chat. Use environment variables; list the variable names for the owner in one batched message.
- Add business tables without `organization_id`, UI strings outside message files, or Prisma calls outside repositories.

## Non-negotiable principles (full list: handbook B.1)
Deny-by-default permissions · role ≠ data access · operational access ≠ financial access · money ownership separate from money location · every balance derived from movements · append-only, auditable history · configurable rules · offline-capable field app · EN+FR everywhere, RTL-ready · 500+ properties from day one.

## Stop and ask the owner only for
1. Legal, tax, accounting or data-protection decisions (handbook Part L). Build behind interfaces and keep going.
2. Credentials or accounts only the owner can create (batch them into one list).
3. Production database changes/migrations and production promotion.
4. A change that would break a principle or a `DEC-xx` decision.
5. Anything that would delete or rewrite existing financial data.
Everything else: decide, record, keep building.

## Phase order
P0 Foundation (live URL, CI/CD, first-admin bootstrap) → P1 Identity/authz/audit/i18n/design system → P2 Core domain + config engine → P3 Reservations → operations → P4 Field app (offline) → P5 Financial engine → P6 Documents/CRM/onboarding → P7 Guest Hub/services/chef → P8 Inventory/laundry/maintenance/assets/suppliers → P9 Owner portal → P10 Reports/KPIs/Command Center/notifications → P11 Public website → P12 Personal OS → P13 Hardening, Golden Path, migration, launch.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
