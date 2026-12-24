# rollback-launch-template-version

An EC2 instance and an Auto Scaling group (desired capacity 0) launch from a
launch template at its `LatestVersionNumber`. A launch template never goes back
to an earlier version: a failed deploy makes version 2, and its rollback makes
version 3 with the content of version 1 (go-to-k/cdkd#9140). The readers still
run version 1, so the original template must change nothing.

## What it verifies

1. **Phase 1 (deploy)**: the instance and the group use version 1.
2. **Phase 2 (`LT_VERSION_HOPS=3 LT_VERSION_FAIL=true`)**: the template and the
   group are updated, a queue AWS refuses fails the deploy, and the rollback
   reverts both. AWS holds version 3; state records version 1 for the launch
   template, the group, the instance and the output.
3. **Phase 3 (the original template)**: `cdkd diff --fail` exits 0, and the
   deploy keeps the instance and makes no launch template version.
4. **Phase 4 (`LT_VERSION_HOPS=3`)**: a real change makes version 4.
   `cdkd diff --fail-on destructive` exits 1, the instance is replaced by one
   with the new hop limit, and the group moves to version 4.
5. **Phase 5 (destroy)**: everything and the state file are gone.

## Run

```bash
STATE_BUCKET=<bucket> AWS_REGION=us-east-1 ./verify.sh
```
