# Integration test: `cdkd import --migrate-from-cloudformation`

End-to-end verification of the one-shot CloudFormation → cdkd migration
flow. Two stacks cover the two retire-template-size paths, and a third the
children whose parent is named by `Fn::GetAtt`:

| Stack | Synthesized template | Retire path |
|---|---|---|
| `CdkdMigrateSmall` | small (≤ 51,200 bytes) | inline `TemplateBody` |
| `CdkdMigrateLarge` | large (> 51,200 bytes — Lambda + 60 KB padded inline code) | upload to cdkd state bucket and submit via `TemplateURL` (the path added in PR #113) |
| `CdkdMigrateGetAtt` | small, every child names its parent with `Fn::GetAtt` | inline `TemplateBody` |

The migration flow is `cdk deploy` → `cdkd import` → `cdkd destroy`, so the
fixture drives itself from `verify.sh`, which `/run-integ` dispatches in place
of its standard `cdkd deploy` → `cdkd destroy` flow.

## Prerequisites

- AWS credentials with permission to deploy CloudFormation, S3, IAM,
  Lambda, AppConfig, CodeCommit, DynamoDB, EC2, EventBridge, Kinesis, Route 53, SQS, and SSM in the target region (default `us-east-1`).
- cdkd state bucket bootstrapped (`cdkd bootstrap`). The script uses
  `STATE_BUCKET` when set (`/run-integ` passes a per-run bucket), else
  auto-detects `cdkd-state-{accountId}` and falls back to the legacy
  `cdkd-state-{accountId}-{region}` bucket.
- `npx cdk` available on `PATH` (CDK CLI is also pinned in this dir's
  `package.json`).

## Run

```bash
# All stacks in sequence (default):
bash verify.sh

# Only one path:
bash verify.sh small   # inline TemplateBody
bash verify.sh large   # >51,200B TemplateURL upload
bash verify.sh getatt  # parents named by Fn::GetAtt
```

The script:

1. Builds `cdkd` from the repo root so it tests the current worktree.
2. Pre-flight scans for orphan state and any pre-existing CFn stack with
   the same name; aborts if anything is found.
3. Runs `cdk deploy <stack>` (real CloudFormation).
4. Runs `cdkd import <stack> --migrate-from-cloudformation --yes`.
5. Asserts: cdkd state was written, the CFn stack is gone, and
   `s3://<bucket>/cdkd-migrate-tmp/` is empty (the large path uploads a
   transient template; the cleanup must run in `finally`).
   For the small stack, also asserts that a rule on a custom event bus, a
   scaling policy that names its target, a stream consumer, and two CodeCommit
   repositories (one whose name the template gives only as an expression) are
   recorded.
   Their CloudFormation physical ids are not the ids a plain lookup takes.
   For the `Fn::GetAtt` stack, asserts that every resource is recorded, an
   AppConfig environment, a queue policy, a network ACL entry, a route
   propagation and a record set by their parents' ids, and that `cdkd diff` is
   clean (issue #9564).
6. Runs `cdkd destroy <stack> --force`.
7. Asserts: cdkd state is empty, for the `Fn::GetAtt` stack that the children
   and their parents are gone, and, for the small stack, that those
   are gone, that the
   `CdkdMigrateSmall-TestDocument-*` replacement the retirement's Retain update
   created is gone after the destroy, so this fails when state records the
   superseded copy (issue #4873), and that the deployed copy it superseded
   still exists, kept by `UpdateReplacePolicy: Retain`. It also fails when no
   replacement appeared,
   since the arm then exercises nothing. Every listing is compared against one
   taken before `cdk deploy`, so Documents an earlier run leaked do not fail
   it, and every Document this run created, including the copy
   `UpdateReplacePolicy: Retain` keeps, is deleted before the verdict. The
   after-import and after-destroy listings are re-read for up to a minute
   while a just-created or just-deleted Document settles, and an EXIT trap
   deletes this run's new Documents on any failing exit.

A successful run ends with `=== ALL CHECKS PASSED ===` and zero leftover
AWS resources.

## What it verifies

- Pre-import physical-ID resolution via `DescribeStackResources`.
- The 4-step retire flow (`DescribeStacks` → `GetTemplate` Original-stage →
  inject Retain → `UpdateStack` → `DeleteStack`).
- The state-bucket `TemplateURL` upload + `finally` cleanup added in
  PR #113 (the only path the small stack does NOT exercise).
- That `cdkd destroy` can walk and delete state populated by the migration
  rather than by `cdkd deploy`.
- That an `AWS::AppConfig::Environment` migrates (issue #6848): CloudFormation
  reports the bare EnvironmentId, so the import must exit 0, state must record
  `<ApplicationId>|<EnvironmentId>` built from the id captured from
  `describe-stack-resources` before the migrate, and `cdkd drift` must list it
  as clean. The destroy deletes the Environment before its Application.
- That state records the physical id CloudFormation holds after the Retain
  update, including a resource that update replaced.

## When to run

- On any PR touching `src/cli/commands/retire-cfn-stack.ts` or the
  `--migrate-from-cloudformation` code path in `src/cli/commands/import.ts`.
- Periodically against a stable account to catch regressions (CFn API
  shape, IAM-policy changes affecting same-account `TemplateURL`, etc.).
