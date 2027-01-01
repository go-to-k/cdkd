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

## What cdkd does not address

A report or a finding that falls under one of these is normally closed without
a change:

- **What CloudFormation cannot do.** If CloudFormation cannot deploy a template
  as written, cdkd does not aim to support it, even when cdkd happens to deploy
  it.
- **What a real app has no reason to do.** A combination of features that can
  be written, but serves no practical purpose, is not a supported use. A
  template should treat a secret as opaque, knowing neither its length nor its
  format, so a use that depends on either, such as cutting it at a delimiter,
  is not supported. For the same reason an opaque
  use must work, and stay protected, whatever the secret's length.
- **What AWS already shows.** A resource name, or a value read back from a
  place the AWS console displays in the clear, is not a secret, so cdkd showing
  or storing it is not an exposure. A secret your template passes by reference
  or through `NoEcho`, such as a Lambda environment variable, stays a secret in
  everything cdkd writes or prints.
- **What costs ordinary deploys more than it gives.** A rare case is not fixed
  if the fix would make common deploys slower, riskier or harder to
  understand. The aim there is an error that names the cause, not support for
  the case.

A result that silently differs from a template that CloudFormation deploys and
real apps use, lost data and an exposed secret are always worth reporting.
[Secrets in state](state-management-secrets.md#uses-of-a-secret-that-cdkd-does-not-support)
has examples for secrets.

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

### Tags changed in place

The registry schema of a few types, such as `AWS::S3::AccessGrantsInstance`
and `AWS::MediaLive::EventBridgeRuleTemplate`, makes their tags create-only.
CloudFormation applies a stack-tag change to them in place, but replaces the
resource when a tag in its own `Tags` changes. For a resource with a fixed name
that replacement fails, because the name is still in use. cdkd changes both
kinds of tag in place and keeps the resource. [Stack tags](cli-deploy.md#stack-tags)
lists the types.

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
| `AWS::CloudFront::Distribution` `ContinuousDeploymentPolicyId` | no policy, so the policy and its staging distribution can be deleted | keeps the policy attached, then leaves both in AWS when their deletes are refused |

A queue updated through Cloud Control, for example one pinned with
`--pin-cc-api`, gets the Cloud Control handler's value.

### A resource moved to another stack

For some types, AWS answers a create with the object that exists, so the new
stack takes over a resource you move there from another stack: a network ACL
entry, a queue or topic policy, a topic subscription or a security group egress
rule, for example. The old stack then drops its record and leaves the object,
with both tools. cdkd finds the new owner in the states of the app's other
stacks. It cannot see a stack that is in another account or that CloudFormation
owns, and a `cdkd deploy` or `cdkd destroy` with an app does not ask the stacks
of another app: the object is then deleted. If S3 does not return another
stack's state, the delete fails and nothing is removed; run the command again. If S3 returns a
state that cdkd cannot read, cdkd warns and deletes the object.

Three types differ. For a group membership, CloudFormation's old stack removes
the user from the group; cdkd keeps the user in it. CloudFormation refuses to
move a route table association or a Lambda event invoke config that another
stack manages; cdkd moves them.

### Data lake administrators that other stacks share

A Region has one Lake Formation settings object. An
`AWS::LakeFormation::DataLakeSettings` without `MutationType: REPLACE` (what
CDK generates) adds its administrators and other entries to that object, beside
those of other stacks. Creates and updates match CloudFormation for the lists:
they only add, and an entry you remove from the template stays, with a warning
from cdkd. The two booleans and `Parameters` have one value per Region, so a
declared value replaces the current one.

A **destroy differs**, to keep an administrator the stack did not add:

| On destroy | cdkd | CloudFormation |
| --- | --- | --- |
| An entry this resource added and still declares | Removed | Removed |
| An entry it declares that was there before it | **Kept, with a warning** | Removed |
| An entry it added that the template later dropped | Kept, with a warning | Kept |
| `Parameters` | Kept, with a warning | Kept |

- **Two stacks that declare the same administrator:** the stack that added it
  removes it on destroy, even while the other still declares it. Deploying the
  other does not add it again unless its settings change; `cdkd drift --revert`
  puts it back. Destroying the other stack first leaves the administrator.
- **A boolean that another stack set:** CloudFormation lets one stack per Region
  declare `AllowExternalDataFiltering` or `AllowFullTableExternalDataAccess`.
  cdkd cannot see other stacks, so it writes the declared value, with a warning
  when that turns off what this resource had not turned on.
- **A change by another tool at the same moment** can be lost, as with
  CloudFormation: the API replaces the whole object and has no version to check.
  cdkd reads the settings right before it writes, and reads them again
  afterwards, so its own entries are added again if another writer dropped them.
- **An administrator moved between two resources of one stack** goes when both are
  destroyed together. If the first one is removed from the template earlier, the
  second takes the entry over, and its destroy removes it. The entry stays, with a
  warning, when the destroy stops between the two, or when the resource is an old
  copy that a replacement left behind.
- **A setting newer than this cdkd** can be reset by a write, because the API
  replaces the whole object and the AWS SDK drops what it does not know. cdkd
  names it in a warning before it writes.
- **A rollback** takes back what the failed deploy added or changed. It leaves
  what somebody else changed in the meantime, such as an administrator they
  removed or a boolean they turned off, and warns. A `Parameters` value that the
  template had not declared before the deploy is not put back: cdkd names it in a
  warning, because it does not record the old value.
- **The last account of the external data filtering allow list** cannot go while
  filtering is on. A destroy turns filtering off if this resource had turned it
  on, and otherwise keeps the account.
- **A resource imported by an older cdkd** is recorded on Cloud Control, whose
  delete empties the whole object and whose update drops other stacks' entries. cdkd
  sends both through the provider described here, and the next deploy that changes
  the resource moves the record (not with `--pin-cc-api`). Until then `cdkd drift`
  also lists what other stacks added.
- **An entry built from a secret** is masked in the state, so `cdkd drift` cannot
  see that somebody removed it outside cdkd.
- **An imported resource**, or a deploy that was interrupted before it saved its
  state: cdkd does not know who added the entries, so a destroy keeps them, with
  a warning. Remove them in the Lake Formation console.
- **After `cdkd export`**, CloudFormation's rules apply, so deleting the
  CloudFormation stack removes every entry it declares. CloudFormation imports
  one such resource per Region.
- **An administrator whose IAM role was deleted** blocks every change to the
  settings. cdkd removes the entry when this resource added it. Otherwise it
  stops and names the entry for you to remove.
- `MutationType` cannot change on an existing resource, and
  `AllowExternalDataFiltering` / `AllowFullTableExternalDataAccess` cannot be
  added to one created without either, as in CloudFormation.

## Using both tools

Use the same CDK app in separate environments. Each tool tracks its own
stacks. To change which tool manages an existing stack, use
[`cdkd import`](import.md) or [`cdkd export`](export.md).

Before relying on a change in a CloudFormation environment, check the
synthesized properties and the current resource settings there. For a
conditional update, try the same transition through CloudFormation in a
disposable stack. A successful cdkd deploy alone cannot validate a different
update path.
