---
title: Stop on Destructive Changes
description: "Stop before a change that would replace, delete or orphan an existing resource: cdkd diff --fail-on=destructive fails a CI check, and cdkd deploy --require-approval=destructive asks first."
---

# Stop on Destructive Changes

Most changes to a CDK app are safe to deploy without a second look. The ones
that are not are the changes that lose an existing resource: a property change
that forces a replacement, a refactor that renames a construct's logical ID, a
resource dropped from the template. cdkd can stop on exactly those changes and
let everything else through:

```bash
# CI check: exit 1 if a change would lose a resource
cdkd diff --fail-on=destructive

# deploy, but ask first if a change would lose one
cdkd deploy --require-approval=destructive
```

Both use the same rule for what counts as destructive, so a change the diff
flags is the change the deploy asks about.

## Recommended setup

A replacement deletes the old resource unless its removal policy is `RETAIN`.
Like the AWS CDK CLI, cdkd replaces most resources without asking. To be asked
first, set this once in `cdk.json`:

```json
{
  "requireApproval": "destructive",
  "allowChange": ["destructive=AWS::ECS::TaskDefinition"]
}
```

- **On a terminal**, the deploy lists the destructive changes and asks.
- **In CI**, it fails instead of asking, and only when a destructive change is
  not in `allowChange`. Code updates and new resources deploy as usual.
- **For an expected change**, add the resource to `allowChange` in the pull
  request that needs it, such as `"destructive=MyStack/MyTable"`. The consent
  is then part of the review. Remove it after the deploy, or it also allows the
  next replacement or deletion.

> [!IMPORTANT]
> With `--yes` or `--require-approval never`, the deploy no longer stops. Remove
> them from the deploy command of a pipeline that relies on this. If that
> pipeline runs outside the directory that holds `cdk.json`, pass
> `--require-approval=destructive` itself: cdkd reads the file from the current
> directory only.

Add [`cdkd diff --fail-on=destructive`](#fail-a-ci-check-cdkd-diff-fail-on-destructive)
to the pull-request check as well. It reads the same `allowChange` list and
shows the change before the merge.

The AWS CDK CLI reads `requireApproval` from the same file, and its recent
versions read `allowChange` too, so both settings also apply to `cdk deploy`.
Only one level applies at a time: `destructive` replaces the AWS CDK CLI's
default, `broadening`, which asks before IAM permissions or security-group
rules widen. To keep that check, add `--fail-on=broadening` to the
pull-request check: with `cdk diff` for a stack the AWS CDK CLI deploys, and
with `cdkd diff` for a stack cdkd deploys.

One replacement is not asked about: the one cdkd falls back to when AWS rejects
an update during the deploy. `cdkd diff` does not list it either. To keep the old resource
there too, set `RemovalPolicy.RETAIN`.

An allowed change can still be refused: cdkd does not delete and re-create a
[resource that holds data](cli-deploy-safety.md#stateful-resource-guard)
without `--force-stateful-recreation`, unless its policy is `RETAIN`.

## What counts as destructive

A change is destructive when it replaces, deletes or orphans a resource that
already exists. Additions and in-place updates are not.

| Impact | When |
| --- | --- |
| `will be replaced` | A create-only property changes, or the resource's `Type` changes. |
| `may be replaced` | A create-only property reads a value only the deploy can resolve. |
| `will be destroyed` | The resource leaves the template. |
| `will be orphaned` | The resource leaves the template with `DeletionPolicy: Retain` or `RetainExceptOnCreate`. |

A construct renamed, or moved within its stack or to another stack, shows up as a `will be destroyed`
row for the old logical ID beside an addition of the new one. Run
[`cdkd refactor`](cli-refactor.md) before deploying to keep that resource
instead of replacing it.

Both commands list each destructive change by stack, resource type, construct
path and logical ID:

```text
MyStack: AWS::S3::Bucket MyStack/MyBucket MyBucketF68F3FF0 will be replaced
MyStack: AWS::DynamoDB::Table MyStack/MyTable MyTable794EDED1 will be orphaned
```

Nested stacks are always checked. `AWS::CDK::Metadata` is never reported.

A replacement that deletes the old resource before the deploy succeeds says
so on its line, since a failed deploy's rollback cannot bring back what the
old resource held:
[`--fail-on=destructive`](cli-diff.md#destructive) lists the cases.

## Fail a CI check: `cdkd diff --fail-on=destructive`

Run the diff as a pull-request check. It prints the full diff, lists the
destructive changes, and exits `1` if any remain after applying
[`--allow-change`](#allow-change-let-an-expected-change-through) rules:

```console
$ cdkd diff --fail-on=destructive
...
❌  Found 2 destructive change(s) (--fail-on=destructive):
  MyStack: AWS::S3::Bucket MyStack/MyBucket MyBucketF68F3FF0 will be replaced
  MyStack: AWS::DynamoDB::Table MyStack/MyTable MyTable794EDED1 will be orphaned
```

When `cdkd deploy` would refuse to start, the diff exits `3` instead and
lists the refusal, not the destructive changes, so treat any non-zero exit as
a failed check. Exit `1` also means the command itself failed, for example on
an authentication error; a failed command prints an error instead of the
report.
[`cdkd diff`](cli-diff.md#exit-codes) lists every exit code.

Use `--fail-on=any-change` instead to fail on every difference outside the allowed set.

## Ask before deploying: `cdkd deploy --require-approval=destructive`

With this level, `cdkd deploy` stops before a stack with an unapproved destructive
change, lists the changes, and asks:

```text
Destructive changes:
  MyStack: AWS::DynamoDB::Table MyStack/MyTable MyTable794EDED1 will be orphaned

Stack MyStack: 0 to create, 1 to update, 1 to delete.
Stack includes destructive updates and "--require-approval" is set to 'destructive'.
Do you wish to deploy these changes? (y/n)
```

Answering no fails that stack's deploy with nothing changed. A nested stack
asks when its parent reaches it, before the parent changes anything the nested
stack does not read from; declining fails the nested stack, and the parent
rolls back what did change. A stack with no destructive change deploys without a
question.

To make it the default for an app, set it in `cdk.json`, where the AWS CDK CLI
reads it too. The flag wins over the file:

```json
{
  "app": "npx ts-node bin/app.ts",
  "requireApproval": "destructive"
}
```

> [!IMPORTANT]
> Without a terminal, as in CI, the deploy fails instead of asking. Let an
> expected change through with [`allowChange`](#allow-change-let-an-expected-change-through).
> `--yes` approves every question.

A `--recreate-via-*` target counts as a replacement, so it asks too.
`--dry-run` never asks. To ask about IAM and security-group changes instead,
use the
[`broadening` level](cli-deploy-safety-ci-flags.md#broadening).

## `--allow-change`: let an expected change through

Some destructive changes are routine, such as the API Gateway deployment CDK
replaces whenever the REST API's model changes. `--allow-change` pre-approves them: the change
stays in the diff, but it no longer fails the check or triggers the question.
Both commands take the same selectors:

```bash
# CI check: a replaced API Gateway deployment does not fail it
cdkd diff --fail-on=destructive --allow-change 'AWS::ApiGateway::Deployment'

# deploy: ask about every destructive change except under MyStack/Cache
cdkd deploy --require-approval=destructive --allow-change 'MyStack/Cache/**'

# deploy: a replacement caused only by renaming the queue does not ask
cdkd deploy --require-approval=destructive --allow-change 'MyStack/MyQueue#QueueName'

# CI check: any change fails it except a Lambda code update
cdkd diff --fail-on=any-change --allow-change 'AWS::Lambda::Function#Code'
```

| Selector | Destructive changes it allows |
| --- | --- |
| `AWS::ApiGateway::Deployment` | Replacement, removal or orphaning of that resource type. |
| `MyStack/Cache/**` | Destructive changes under that construct path. |
| `MyStack/MyQueue#QueueName` | A replacement caused only by a `QueueName` change; a removal still counts. |

A selector applies only to the check the command runs, so a CLI selector needs
no prefix. A property rule must cover every property that forces the
replacement. When a resource's type changes, a type rule must match both the
old and the new type. Logical IDs are unsupported: use the construct path or
the resource type.

Repeat the option for more selectors, or set defaults in `cdk.json`. CLI
values replace the whole `allowChange` list from the file. The file's list
serves every check, so prefix a rule with `destructive=` there: a rule with no
`CHECKS=` prefix also allows changes under `--fail-on=any-change` and
`--fail-on=broadening`. To name more than one check, separate them with
commas and no spaces:

```json
{
  "requireApproval": "destructive",
  "allowChange": [
    "destructive=AWS::ApiGateway::Deployment",
    "destructive,broadening=MyStack/Sandbox/**"
  ]
}
```

| Prefix | The rule allows changes under |
| --- | --- |
| `destructive=` | `--fail-on=destructive` and `--require-approval=destructive` |
| `destructive,broadening=` | The `destructive` and `broadening` checks |
| None | Every check, `any-change` included |

Some changes stay checked whatever the rules say:

- a deploy refusal;
- the removal or replacement of a nested stack, whose children would go
  without their own check;
- the cleanup of an old copy an earlier deploy replaced;
- a replacement cdkd discovers only during the deploy.

While `--fail-on` selects a check, `cdkd diff` warns when a CLI selector
matches no resource in the selected stacks.
[`cdkd diff`](cli-diff.md#allow-change) describes the full selector syntax,
globs and masked values.

## Related

- [`cdkd diff`](cli-diff.md#fail-on): every `--fail-on` value
- [cdkd deploy: strictness and approval flags](cli-deploy-safety-ci-flags.md#require-approval-deploy):
  `--require-approval` with nested stacks and parallel deploys
- [cdkd deploy: replacements and name collisions](cli-deploy-safety-replacement.md):
  what a replacement does to a named resource
- [Orphan Instead of Destroy](orphan-vs-destroy.md): what an orphaned resource is
