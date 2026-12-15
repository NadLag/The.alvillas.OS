# ALVILLAS S.A.R.L. | Publication and delivery

Use this workflow to move reviewed translations into controlled channels. This is an engineering procedure. No legal wording, processing basis, signature level or transfer has been approved here.

## Prepare the originals

Collect the current registered name and form, registered office, city and court of registration, RC number, ICE, IF, professional tax reference, capital and currency, representative and authority, public email, telephone, rights contact and postal address. Verify against the extract, statutes and tax registrations. Identify the site editor, domain controller, host, signing service, email processors, storage and recovery providers, support locations and all countries of access. Collect CNSS and hospitality registration details privately where applicable. Have counsel decide which identifiers must appear publicly.

Under the [CNDP website guidance](https://www.cndp.ma/conformite-des-sites-web/), identify and notify each purpose, document the applicable declaration or authorization and obtain the required foreign transfer decision after the underlying processing is approved. Confirm specific authorization for CIN numbers and the handling of sensitive information. Obtain a separate legal decision for guest registration obligations, passport or ID copies, permitted fields, access, recipients and duration. Never infer blanket authority from a checkbox. Review [Law 09-08](https://www.cndp.ma/wp-content/uploads/2023/11/Loi-09-08-Fr.pdf) and [CNDP rights guidance](https://www.cndp.ma/vos-droits-en-matiere-de-protection-des-donnees-a-caractere-personnel/). Keep real document capture and nonessential personal-data cookies off pending authority.

For every original retain the author, original language, EN/FR/AR translations, reviewer for each, exact content digest, company signatory, dated legal approval reference, permitted audience, territory, effective date, expiry or review date, predecessor and withdrawal authority. Keep AI drafts outside the approved library. A configuration reference records a decision made elsewhere. It cannot confer legal approval on its own.

| Material | Publication route | Review before release |
| --- | --- | --- |
| Website terms | `website.legal` → `terms` | Operator, service description, responsibilities, exclusions, complaint channel, privacy cross-reference and applicable terms |
| Privacy | `privacy` | Controller, purposes, required and optional fields, recipients, processors, transfers, rights contact and CNDP references |
| Cookies | `cookies` | Actual inventory of purpose, duration, provider, withdrawal and rejection. Block optional personal-data cookies before valid consent. |
| Public Property Assessment | `crm.lead_capture.website_notice` on the form | Review the exact three notice strings together. Bind the existing JSONB fingerprint to the approved form. Require an affirmative unchecked acknowledgement. A different digest or missing authority must close submission. |
| Guest privacy and identity processing | `guest-privacy` for the public explanation. Separate restricted `guest_hub.identity_documents` authority. | Registration basis, permitted fields and document types, minimized alternatives, encryption, access, expiry and destruction. Never put a document, token or original agreement on this page. |
| Retention and deletion | `retention` plus reviewed operational policies | Per-category start event, hold authority, release, purge owner, backup expiry and reapplication of restrictions after restore. No automatic destruction on publication. |
| Access and correction | `data-rights` plus `privacy.guest_contact` | Verify requester identity privately, record scope and independent MFA decision, deliver a single-use export, record a correction or permitted redaction, preserve immutable financial evidence and issue a response. |
| Employee confidentiality | Private STAFF document with sensitive privacy | Role, permitted devices and channels, confidentiality, reporting, return of access and signed acknowledgement. Restrict recipients to the named staff process. |
| Owner processing terms | Private OWNER_CONTRACT or signed amendment | Controller and processor responsibilities, instructions, subprocessors, incident procedure, retention, return and representative permissions. Require the exact signatory and reviewed version. |
| Legal notices | `legal-notices` | Approved corporate identifiers, publisher, hosting and contact details matched to originals |

## Controlled release and withdrawal

1. A named authorized configurator creates a draft at organization scope. For public notices use `pages` with only the applicable public keys. Each contains `approval_reference` and `en`, `fr`, `ar` objects with a title and sections of plain-text paragraphs. Carry forward all still-effective pages in the next version. Private agreements stay in Documents. Neither a draft nor an incomplete translation is publishable.
2. Review plain text against each approved digest and record the activation reason, approver and effective instant. Verify each direct `/{locale}/legal/{document}` route, mobile layout, keyboard links, Arabic direction, screen reader headings, alternate links and absence of internal references. Confirm missing, foreign, future and retired pages return 404. Allow footer revalidation after a change. The direct document must close immediately on withdrawal.
3. Withdraw through version history. Retire affected intake and processing policies independently, invalidate outstanding links when appropriate, preserve prior consents, notify the responsible reviewer and verify all three locales. No edits to an archived signed original.

## Synthetic delivery acceptance

Use one controlled inbox and synthetic signer named by the owner, isolated credentials, an approved sandbox certificate, fictional parties and an authorized staging revision. Never send an actual guest document, store a link in test output or email an attachment outside the protected workflow.

1. Confirm Documenso automation entitlement, signing level, certificate chain and webhook secret. Activate only reviewed test policies including `documents.signatures`. Prepare one protected original and distribute once. Match the recipient and envelope to the original request. On timeout check provider history before a retry.
2. Verify the authenticated completion webhook, duplicate suppression and rejection of invalid or stale callbacks. Check signed PDF and certificate digests, encryption and protected downloads. Verify denial for a different tenant and unauthorized staff. Retain the provider receipt and audit references privately.
3. Advance only the signed CRM lead. Create or link the reviewed owner once. Run the existing activation worker, verify all five effects, review distinct EN and FR owner packages, deliver once and match each provider acknowledgement and final receipt to the intended recipient. Verify onboarding readiness from the original evidence.
4. For the guest, verify scoped link expiry, revocation and consent before profile submission. Exercise a fictional grant, file validation, encrypted archive, authorized retrieval, unauthorized denial, hold, expiry and approved disposal in synthetic QA only. Test the reviewed agreement request separately. Match the email webhook to the original message. A WhatsApp draft or link does not prove delivery. Record actual authorized receipt or keep acceptance open.
5. Disable test admissions, revoke access, reconcile uncertain effects and compare immutable journal and audit controls. Escalate a missing receipt or changed source before any resend. No provider test grants permission for production.
