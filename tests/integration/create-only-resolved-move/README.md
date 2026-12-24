# create-only-resolved-move

Create-only values that move only once resolved, because a resource they read
is replaced in the same deploy (go-to-k/cdkd#8609). CloudFormation replaces the
reader; before the fix cdkd updated it in place and the provider decided.

- **`Fh`** — a Firehose delivery stream reads its Kinesis stream through an ARN
  built by `Stack.formatArn` (a `Fn::Join` of literals, pseudo parameters and
  `Ref` of the stream), in the create-only, write-only
  `KinesisStreamSourceConfiguration`. Renaming the stream replaces it.
- **`ComputeEnv`** — an AWS Batch managed EC2 Spot compute environment
  (`minvCpus: 0`, so no instance runs) whose create-only, nested
  `ComputeResources.SpotIamFleetRole` reads a role. Renaming the role replaces
  it. The property is owned by a conditional rule the diff evaluates without
  values, so only the deploy, once the role's new ARN is resolved, sees the
  move. A **job queue** reads the environment; the plan never promotes it, so
  the deploy re-points it at the replacement once the replacement exists.
- **`LtInstance`** — an EC2 instance launches from a launch template at its
  `LatestVersionNumber`. The template is updated in place, and its new version
  replaces the instance through the create-only, write-only `LaunchTemplate`
  (go-to-k/cdkd#9079).
- **`HiddenInstance`** — an instance reads its launch template's name through an
  SSM parameter that a `NoEcho` parameter feeds. The value never changes, so
  neither the diff nor the deploy replaces it.
- **`HiddenTopic`** — an SNS topic takes its name from the same parameter. AWS
  returns that name, so the deploy checks it and asks for no approval
  (go-to-k/cdkd#9086).

## What it verifies

1. **Phase 1 (deploy)**: the delivery stream reads `cdkd-integ-crm-source-a`;
   the compute environment uses `cdkd-integ-crm-spotfleet-a`.
2. **Phase 1a (the same app, `--require-approval destructive`, no terminal)**:
   the deploy succeeds without a question, and nothing is replaced.
3. **Phase 1b (`CDKD_TEST_ROLE_ONLY=true`, `--require-approval destructive`, no
   terminal)**: only the role is renamed, and `--allow-change` approves that. The
   compute environment's replacement is found during the deploy, nobody can
   approve it, and the deploy stops. The compute environment and its record are
   unchanged (go-to-k/cdkd#9095).
4. **Phase 2 (diff, `CDKD_TEST_UPDATE=true`)**: the Firehose source is marked
   as a possible replacement, and `cdkd diff --fail-on destructive` exits 1. The
   list names `LtInstance`, and not `HiddenInstance`.
5. **Phase 3 (deploy, `CDKD_TEST_UPDATE=true`)**: both readers are replaced;
   AWS holds the new stream and role, the job queue sends to the new compute
   environment (updated in place), the state records agree, and the old
   delivery stream, compute environment and role are gone. `LtInstance` is
   replaced and `HiddenInstance` is kept.
6. **Phase 4 (destroy)**: everything and the state file are gone.

## Run

```bash
STATE_BUCKET=<bucket> AWS_REGION=us-east-1 ./verify.sh
```
