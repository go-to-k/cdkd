# rollback-launch-template-version

An EC2 instance and an Auto Scaling group (desired capacity 0) launch from a
launch template at its `LatestVersionNumber`, and a state machine version is
published from a state machine's `StateMachineRevisionId`. Neither ever goes
back to an earlier version: a failed deploy makes version 2, and its rollback
makes version 3 with the content of version 1 (go-to-k/cdkd#9140). The readers
still hold version 1, so the original template must change nothing. An MSK
configuration's `LatestRevision.Revision` and a queue that reads it go the same
way (go-to-k/cdkd#9863); the queue stands for a cluster, which takes 30 minutes.

## What it verifies

1. **Phase 1 (deploy)**: the readers use version 1.
2. **Phase 2 (`LT_VERSION_HOPS=3 LT_VERSION_FAIL=true`)**: the template, the
   state machine, the group, the MSK configuration and its reader are updated, a
   queue AWS refuses fails the deploy, and the rollback reverts all of them. State records version 3 for the
   launch template, with version 1 as an earlier version of the same content,
   and version 1 for the group, the instance and the output. The MSK
   configuration is at revision 3 and its reader still holds 1.
3. **Phase 3 (the original template)**: `cdkd diff --fail` exits 0, and the
   deploy keeps the instance, the state machine version and the MSK reader.
4. **Phase 4 (`LT_VERSION_TAG=edited`, twice)**: a tag edit of the state machine
   makes no revision, and neither deploy replaces the state machine version.
5. **Phase 5 (`CdkdRollbackLaunchTemplateVersionConsumer`)**: another stack
   imports the exported version, which is still 1.
6. **Phase 6 (`LT_VERSION_ANOTHER=true`)**: a new group gets version 3 and a new
   state machine version is published from the current revision. The first group
   takes another maximum size and keeps version 1. The deploy is not refused for
   the imported export, whose value stays 1.
7. **Phase 7 (`LT_VERSION_HOPS=3`)**: once the importer is destroyed, a real
   change makes version 4. `cdkd diff --fail-on destructive` exits 1, the
   instance is replaced by one with the new hop limit, the group moves to
   version 4, the state machine version is published again, and the MSK reader
   moves to revision 4.
8. **Phase 8 (destroy)**: everything and the state file are gone.

## Run

```bash
STATE_BUCKET=<bucket> AWS_REGION=us-east-1 ./verify.sh
```
