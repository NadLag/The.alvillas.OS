# 0340. Cloud verification between authorized releases

A protected Preview can remain on an earlier release while development advances. Release checks require equality with current main. Relaxing them would let an unapproved deployment pass.

Keep release checks intact. Use the protected GitHub runner for routine builds, PostgreSQL qualification and browser tests. Validate QA installation sources offline on the same static job. Use a separately dispatched, read-only staging check with the approved release SHA and deployment ID. Require the protected staging ref, current protected main, a deployment pause and event-only discovery. Share the signed discovery check with the release workflow. Never use this result as permission to deploy or as evidence of completed business effects.

If the check fails, keep the holds, verify the approved identities and reconcile the cause. Revert the workflow and its shared discovery helper together through a protected PR if needed. Existing host state and deployment credentials remain unchanged.
