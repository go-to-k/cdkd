---
title: cdkd diagnose
description: "Find out why a cdkd deploy failed: the ECS task and container logs, the custom resource handler logs, and the failed AWS calls in CloudTrail behind the error."
---

# cdkd diagnose

`cdkd diagnose` looks up why the last run of a stack failed. Some errors name
only the symptom: an ECS service "did not reach steady state", or a custom
resource "failed". The cause is in a stopped task, a log group or CloudTrail,
and this command reads them for you. It is cdkd's counterpart of
`cdk diagnose`.

> [!IMPORTANT]
> **Experimental.** `cdkd diagnose` follows `cdk diagnose`, and the AWS CDK CLI
> still marks that command unstable, so cdkd changes with it. From v1.0.0, an
> experimental feature is outside the
> [Compatibility Promise](public-contract.md#experimental-features): a minor
> release can change or remove it, and the release notes call that out.

```bash
# the last failed run of the app's only stack
cdkd diagnose

# the last failed run of a named stack
cdkd diagnose MyStack

# a run from `cdkd events MyStack`
cdkd diagnose MyStack --run '<runId>'

# machine-readable output
cdkd diagnose MyStack --json
```

Without a stack name, the command synthesizes the app to find its stack, and
stops with an error when the app has more than one. With a name, it does not
need the app. It takes no stack lock and changes nothing in AWS.

## During a deploy

A deploy that fails on an ECS service or a custom resource does the same
lookup by itself, except for CloudTrail. It runs before the rollback, because
the rollback deletes what it reads. It takes at most 15 seconds and never
changes the error or the exit code. A deploy that succeeds, or that fails on
another type, makes no extra AWS call.

{kbd:ctrl+c} ends the lookup. As at any other point of a deploy, it also stops
the automatic rollback, and [`cdkd rollback`](cli-rollback.md) finishes it.

## What it looks up

| Source | What is shown |
| --- | --- |
| The recorded run | Every failed resource and its error, for any resource type. |
| `AWS::ECS::Service` | Service events that report a problem. For the newest failed task: why it stopped, each container's exit code, and the last lines of its log. |
| Custom resource backed by Lambda | The last log lines of the function during the operation. For the CDK `Provider` framework, your own `onEvent` and `isComplete` handlers come first. |
| CloudTrail | Failed AWS calls made by the stack's own IAM roles and Lambda functions around the failure. Up to 10 functions are searched by name. For the other roles, only the newest 500 events of the account are checked. |

Which run it reads:

- The newest failed run. `cdkd rollback` runs are skipped, because the deploy
  they undo is what failed.
- If a deploy or destroy succeeded after the failure, the command says there
  is nothing to diagnose. Pass `--run` to look at the older run.

At most five resources are looked up per run. When a task, function or log
is gone, the output says so.

What it cannot show:

- **CloudTrail events less than about 15 minutes old.** AWS delivers them
  late. The command says so when it applies; run it again later.
- **Calls to a global service, such as IAM, from another region.** CloudTrail
  records them in `us-east-1`.
- **ECS tasks stopped more than about an hour ago.** ECS forgets them.
- **Container output with no `awslogs` log driver**, or in another region.

## Options

| Flag | Default | Description |
| --- | --- | --- |
| `[stacks...]` | the app's only stack | Stack names (physical CloudFormation names). |
| `--run <runId>` | the last failed run | The run to diagnose. Takes a single stack. |
| `--stack-region <region>` | discovered | Region of the stack. Needed when it has history in more than one. When you name no stack and the app sets a region for its only stack, that region is read if it has history. |
| `--json` | `false` | Print a JSON array, one object per stack. |
| `-a`, `--app <command>` | `CDKD_APP`, then `cdk.json` | CDK app command or cloud assembly directory. Read only when no stack is named. |
| `--output <path>` | `cdk.out` | Output directory for that synthesis. |
| `-c`, `--context <key=value>` | | Context value for that synthesis. Repeatable. |
| `--lookups`, `--no-lookups` | on | Whether that synthesis performs context lookups. |
| `--state-bucket <bucket>` | `CDKD_STATE_BUCKET`, then `cdk.json` | Bucket holding the event history. |
| `--state-prefix <prefix>` | `cdkd` | Key prefix for state files. |
| `--profile <profile>` | | AWS profile. |
| `--role-arn <arn>` | `CDKD_ROLE_ARN` | IAM role to assume for AWS API calls. |
| `--region <region>` | | Default AWS region. |
| `-y`, `--yes` | `false` | No effect: the command asks nothing. |
| `--verbose` | `false` | Debug-level logging. |

The exit code is `0` whenever the diagnosis ran, also when it found a failure.

## Log output can contain secrets

The command prints what your containers and handlers logged. cdkd stores none
of it, neither in the event history nor in the state.

- During a deploy, cdkd masks every secret value that deploy resolved. It does
  not know a secret your code read by itself, or one used only by a resource
  the deploy did not change.
- `cdkd diagnose` resolves no secrets, so it cannot recognize one that your
  code logged.
- Both remove the signature, token and credential of a pre-signed URL, which
  handlers often log with their event.
- AWS's own messages name your account ID and role ARNs.

Check the output before sharing it.

## Permissions

All are read-only. A missing one costs only that part of the lookup, and the
output names it.

- `ecs:DescribeServices`, `ecs:ListTasks`, `ecs:DescribeTasks`,
  `ecs:DescribeTaskDefinition`
- `logs:GetLogEvents`, `logs:FilterLogEvents`
- `lambda:GetFunctionConfiguration`
- `cloudtrail:LookupEvents` (`cdkd diagnose` only)

## Related

- [Review Past Deploys](deployment-events.md)
- [After a failed or interrupted deploy](troubleshooting-failed-deploy.md)
