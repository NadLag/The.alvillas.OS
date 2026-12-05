# 0303 Browser verification shards

F-FND-04 runs Chromium and Field Mobile in independently provisioned PostgreSQL and production-build jobs. In [main CI 47329812211](https://github.com/NadLag/The.alvillas.OS/actions/runs/47329812211), Field Mobile spent 227 minutes executing cases and about six minutes in setup. Both browser jobs started as soon as the workflow started.

Use two Playwright shards per project. Each shard retains one worker, an isolated PostgreSQL service, its own production build and zero retries. The required checks job verifies both shards and binds each artifact to its exact source, project, execution attempt and shard. Each shard discovers the full original project. The combined passing reports must contain each discovered case once.

Local Playwright discovery assigned all 570 cases in each original project to exactly one shard. The Field Mobile timings from [main CI 47413738698](https://github.com/NadLag/The.alvillas.OS/actions/runs/47413738698) cover those same 570 cases. They project 72 and 93 minutes of execution across the two shards, compared with 166 minutes in the original job. The preceding run projects 101 and 126 minutes from its 567 matching cases. Compare hosted durations and complete evidence before accepting the rollout.

A local Audit comparison passed all five cases without sharding. Running both shards on one host timed out in authenticated flows. With each shard running alone against a fresh database, four cases passed and one hit the original 30-second deadline during browser teardown. The timing projection assumes independent hosted runners, and approval requires both original projects to pass at zero retries.
