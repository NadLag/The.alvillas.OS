# 0343. Recover one authorized Owner-borne Chef cost

ADR 0161 keeps the original service recipe, tax assessment and company cost requirement in force. The original reservation agreement separately determines who bears a job expense. Relabeling an Owner debit as a company expense would overstate both company revenue and company costs.

Use a prospective, property-scoped `finance.owner_chef_exception` version for an explicitly authorized case. This release creates no rule. The current authorization covers only the accounting treatment for the original synthetic RES-0042 collection. A separate decision is required before any simulated posting. No production use is authorized.

The operator retains the approval digest, exact service and tax versions, collection, booking, fulfilled order, completion event, single Owner, actual Chef and recognized employee cost journal. The rule must match the full private breakdown. A version cannot transfer to another collection or employee. The approval digest identifies the private decision. It does not grant permissions. The existing configuration writer and source authorization checks control creation. Employee claim approval, recognition, allocation review, admission and service posting remain separate commands.

The employee journal debits Owner payable and credits employee payable once. It creates no reimbursement or movement of funds. Allocation releases the original unallocated liability and credits the Owner's share plus the portion already charged to the Owner. The general journal combines these amounts to keep compensation details private. Only the original company component reaches company revenue. The company margin excludes the Owner's cost. The tax and custody history stay unchanged.

The provider, admission and posting guards require the current decision and native cost. The private review fingerprint includes the decision version. Retiring it blocks a new recognition, preserves prior reporting and allows exact reversal. Retire the rule before rollback. Keep the forward guards and all historical evidence. A reader predating this decision cannot decode affected admissions, so use a compatible reader for any financial inspection or reversal.

The PostgreSQL tests in `chef-menu.test.ts` exercise the original frozen expense policy, a real per-job claim and separate service allocation, mismatched sources, duplicate prevention, retirement, reversal and the existing company-funded path.
