---
title: CloudFormation compatibility policy
description: "Which AWS resource settings cdkd aims to match, where it can differ from CloudFormation, and how to check a change before deploying."
---

# CloudFormation compatibility policy

If you use cdkd in one environment and CloudFormation in another, the same
template change should generally leave **the same settings on the AWS
resources**, assuming both environments start with the same settings.
The tools can still differ in which updates they accept and when they
warn you about a problem.

## What should match

These are design goals. The examples below show where current behavior can
differ, including cases where cdkd gives no warning.

| Topic | cdkd policy relative to CloudFormation | Why |
| --- | --- | --- |
| AWS resource settings after deployment | **Match by default**, including how CloudFormation applies defaults and handles removed properties. | A change tested with cdkd should have the same effect when deployed through CloudFormation. |
| Error messages | **Give clearer guidance** by naming the affected resource, the cause and the next step. | You should be able to fix the problem without tracing a service error back to your template. |
| When errors are detected | **Detect errors earlier** when cdkd can predict a failure before deployment. | A preview in [`cdkd diff`](cli-diff.md) lets you fix a change that `cdkd deploy` would refuse. |
| Visibility of retained settings | **Match the result and warn** when cdkd detects that CloudFormation would keep a value after you remove the property. | A successful deploy can leave an old setting in AWS without any sign of it in the template. |
| CloudFormation bugs or unnecessary restrictions | **Allow documented exceptions case by case**, such as a safe reset to an AWS default after property removal. | CloudFormation can reject a removal even when the service can safely restore the default in place. |
| Safety and data protection | **Put safety first**, even if that means blocking a change CloudFormation would accept. | Matching CloudFormation never justifies silent data loss or exposing secrets. |

cdkd takes the fastest supported path that preserves the intended settings
and avoids unnecessary AWS calls on ordinary deploys. See
[Supported Features](supported-features.md) for known differences and
[cdkd deploy: safety & compatibility flags](cli-deploy-safety.md) for
safeguards against data loss.

## When the same edit has different results

### A successful update can keep an old setting

Suppose you set `Description` on an `AWS::ApiGateway::RestApi` and later
remove it. CloudFormation and the Cloud Control route both keep the old
description. On that same resource, removing `BinaryMediaTypes` clears the
setting. Two environments created from the same final template can differ
if one went through an earlier update.

**Some retained values trigger no warning today.** [`cdkd diff`](cli-diff.md)
compares your template with the stack state cdkd saved in S3. If both omit
the description, the diff can be clean even while API Gateway keeps it.

Check [Property removal behavior](property-removal-behavior.md) before
removing a property. If a specific value matters, declare it explicitly
where the service allows it and check the live resource after the change.

### cdkd can stop an update that CloudFormation accepts

CloudFormation can clear the tags on an `AWS::CodeBuild::Fleet`. The Cloud
Control handler leaves them in place when given an empty list or no list.
cdkd refuses that change to avoid reporting success while AWS keeps the tags.
Keep at least one tag or review the impact of replacing the fleet.

An `AWS::IAM::AccessKey`'s `SecretAccessKey` is not kept in cdkd's state, and
AWS returns it only when the key is created. CloudFormation can hand it to a
resource that starts reading it later; cdkd refuses that deploy and asks you to
rotate the key by changing its `Serial`
([An access key's secret](state-management-secrets.md#an-access-key-s-secret)).

### A cdkd success can still fail through CloudFormation

Removing the last mutable setting from an EventBridge archive can leave the
SDK provider with no update to send. It skips the request and AWS keeps the
setting. CloudFormation rejects that change, as does cdkd on the Cloud
Control route. See [Provisioning Layers](provisioning-layers.md) to check
which path applies and [Property removal behavior](property-removal-behavior.md)
for the exact combination.

An `AWS::CloudTrail::Trail` that sets `IsMultiRegionTrail: true` and omits
`IncludeGlobalServiceEvents` deploys through cdkd with global service events
on. CloudFormation sends `false` for the omitted member, and CloudTrail refuses
that on a multi-region trail, so CloudFormation fails the same template. Declare
`IncludeGlobalServiceEvents: true` to deploy it with both tools. On a
single-region trail that cdkd creates, an omitted member means `false`, as in
CloudFormation. An update does not turn recording off on its own: a trail an
older cdkd created with `true`, or one that was multi-region before, keeps
recording, while a CloudFormation update would turn it off. A change that
replaces the trail, such as a new `TrailName`, creates it with `false`. Declare
`true` or `false` to choose.

### When cdkd can safely work around a CloudFormation restriction

If CloudFormation rejects a removal, a provider may still restore a documented
AWS default when the service can apply it without stopping or replacing the
resource or losing data. That exception applies only to omitted settings.
cdkd must honor an explicit value.

### A removed setting resets to the current AWS default

When CloudFormation resets a removed setting to an outdated default, the
SDK provider resets it to the value a new resource gets instead. That way,
a resource whose setting you remove ends up with the same value as one
created without it. A rollback of a deploy that added the setting
restores the value from before that deploy when cdkd recorded it, and
otherwise resets it the same way.

| Resource and property | cdkd (SDK provider) | CloudFormation and Cloud Control |
| --- | --- | --- |
| `AWS::SQS::Queue` `MaximumMessageSize` | 1048576 bytes, as on a new queue | 262144 bytes |

A queue updated through Cloud Control, for example one pinned with
`--pin-cc-api`, gets the Cloud Control handler's value.

## Using both tools

Use the same CDK app in separate environments. Each tool tracks its own
stacks. To change which tool manages an existing stack, use
[`cdkd import`](import.md) or [`cdkd export`](export.md).

Before relying on a change in a CloudFormation environment, check the
synthesized properties and the current resource settings there. For a
conditional update, try the same transition through CloudFormation in a
disposable stack. A successful cdkd deploy alone cannot validate a different
update path.
