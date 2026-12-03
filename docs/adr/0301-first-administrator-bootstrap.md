# 0301 First administrator bootstrap

F-FND-13. Scope unchanged: all 355 features remain required.

The first administrator command takes the tenant identity advisory lock before inspecting administrator grant history. The lock covers the organization across different configured addresses. The transaction uses PostgreSQL Read Committed so a waiting invocation can observe the grant committed by the previous lock holder.

An organization-scoped administrator grant remains evidence of initialization after expiration or revocation. Existing administrators use the account lifecycle and recovery workflows for credential and role changes. An existing account at the configured address also stops initialization to preserve its authority.

The organization, initial credential and administrator grant commit in one transaction with a system-attributed role assignment audit event. Existing organization settings and matched person profiles are preserved.
