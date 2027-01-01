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
Like the AWS CDK CLI, cdkd replaces most resources without asking. To stop
first, choose where the check belongs. Either one works alone, and you can use
both:

| | In a separate step | In the deploy |
| --- | --- | --- |
| How | `cdkd diff --fail-on=destructive` | `"requireApproval": "destructive"` in `cdk.json` (recommended), or `cdkd deploy --require-approval=destructive` |
| Choose it when | The deploy should only deploy, or the change should be seen before the merge | One setting should cover the terminal and CI, with no extra step |
| On a destructive change | The step exits non-zero and the pipeline stops there | On a terminal the deploy asks; in CI it fails |
| Stacks checked | The stacks you name and the stacks they depend on | The same |
| Compared with | What cdkd had recorded when the step ran | What cdkd has recorded when the deploy starts |
| A replacement known only during the deploy | Not shown, or shown as `may be replaced` | Asked about, with [a few exceptions](cli-deploy-safety-ci-flags.md#a-question-during-the-deploy) |

Both read `allowChange`, so an expected change is let through in one place.

The deploy check is best set in `cdk.json`: nobody can forget the flag, and no
pipeline changes. `--fail-on` is a command-line option only, so looking at a
diff never fails unless you ask for it.

### Check in a separate step

Run the diff before the deploy, or in the pull-request check:

```bash
cdkd diff --all --fail-on=destructive && cdkd deploy --all
```

Check the same stacks as you deploy. Both commands also take the stacks a named
stack depends on, and both leave out
[a dependency CloudFormation manages](mixed-estates.md#both-stacks-in-one-cdk-app).
Pass `--exclusively` (`-e`) to both or to neither:

```bash
cdkd diff MyStack --fail-on=destructive && cdkd deploy MyStack
```

Leave `requireApproval` unset, and the deploy does not ask about a replacement.
It still refuses to replace some
[resources that hold data](cli-deploy-safety.md#stateful-resource-guard).

When the diff runs only in the pull-request check, another deploy can land in
between. Run it again right before the deploy to check against what is deployed
by then.

### Check in the deploy

Set the level once in `cdk.json`:

```json
{
  "requireApproval": "destructive"
}
```

> [!IMPORTANT]
> With `--yes` or `--require-approval never`, the deploy no longer stops. Remove
> them from the deploy command of a pipeline that relies on this. If that
> pipeline runs outside the directory that holds `cdk.json`, pass
> `--require-approval=destructive` itself: cdkd reads the file from the current
> directory only.

The AWS CDK CLI reads `requireApproval` from the same file, so it also applies
to `cdk deploy`. Only one level applies at a time: `destructive` replaces the
AWS CDK CLI's default, `broadening`, which asks before IAM permissions or
security-group rules widen. To keep that check, add `--fail-on=broadening` to
the pull-request check: with `cdk diff` for a stack the AWS CDK CLI deploys, and
with `cdkd diff` for a stack cdkd deploys.

### Let an expected change through

Code updates and new resources pass either check. For a replacement or a
deletion you expect, add the resource to `allowChange` in the pull request that
needs it:

```json
{
  "allowChange": [
    "destructive=AWS::ECS::TaskDefinition",
    "destructive=MyStack/MyTable"
  ]
}
```

The consent is then part of the review. Remove an entry meant for one change
after the deploy, or it also allows the next replacement or deletion. Recent
versions of the AWS CDK CLI read `allowChange` too.

### What the checks do not stop

`cdkd diff` lists the replacement of a resource Cloud Control manages whose type AWS cannot
update at all. It cannot
list one that cdkd learns of only when AWS rejects an update; `requireApproval`
stops before it. Neither stops a [few replacements](cli-deploy-safety-ci-flags.md#a-question-during-the-deploy)
made inside one update, such as a custom resource whose handler returns a new
ID. `RemovalPolicy.RETAIN` keeps the old resource through a replacement,
including one made inside such an update, except a Route 53 record set's
`Type` or `SetIdentifier` change, which CloudFormation shows as an update and
cdkd swaps in one change batch. A re-create cdkd makes for a change
CloudFormation updates in place, such as an SNS subscription's filter policy,
keeps nothing either. Where a kept resource's replacement cannot sit beside it
(an SNS subscription to the same endpoint, a security group ingress rule with
the same protocol, ports and source), the deploy refuses before it changes
anything.

An allowed change can still be refused: cdkd does not delete and re-create a
[resource that holds data](cli-deploy-safety.md#stateful-resource-guard)
without `--force-stateful-recreation`, unless its policy is `RETAIN`.

> [!WARNING]
> v1.0.0 removes that refusal, and with it `--force-stateful-recreation`,
> `--replace` and `--replace-resource`, which are deprecated now. From then on, a
> resource that holds data is replaced like any other, and its data is lost
> unless its policy is `RETAIN` or one of the two checks above stops the deploy.
> Set one up before you upgrade.

## What counts as destructive

A change is destructive when it replaces, deletes or orphans a resource that
already exists. Additions and in-place updates are not.

| Impact | When |
| --- | --- |
| `will be replaced` | A create-only property changes, the resource's `Type` changes, or Cloud Control manages the resource and AWS cannot update its type at all. |
| `may be replaced` | Whether the resource is replaced depends on a value only the deploy can resolve. |
| `will be destroyed` | The resource leaves the template. |
| `will be orphaned` | The resource leaves the template with `DeletionPolicy: Retain` or `RetainExceptOnCreate`. |
| `may be destroyed` / `may be orphaned` | The resource's `Condition` reads a value only the deploy knows, and the deploy removes the resource when the condition is false. `cdkd diff` only: see [conditions the diff cannot decide](cli-diff.md#conditions-the-diff-cannot-decide). |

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
- a replacement cdkd discovers only during the deploy, unless a rule names the
  check and the whole resource, such as `destructive=MyStack/MyTopic`.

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
