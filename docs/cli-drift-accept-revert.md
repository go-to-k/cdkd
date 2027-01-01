---
title: "cdkd drift: accept and revert in detail"
description: "What cdkd drift --accept and --revert write, what each one declines, how to read the revert summary, and how to recover a resource deleted outside cdkd."
---

# cdkd drift: accept and revert in detail

`cdkd drift --accept` and `cdkd drift --revert` resolve the drift a report
found. This page covers what each flag writes, the cases each one declines,
and what to do about a resource that was deleted. The overview and a worked
example are on [`cdkd drift`](cli-drift.md#resolving-drift-accept-and-revert).

```bash
cdkd drift MyStack --accept --dry-run   # show what would be written to state
cdkd drift MyStack --accept --yes       # write it
cdkd drift MyStack --revert --dry-run   # show what would be changed in AWS
cdkd drift MyStack --revert --yes       # change it
```

Both flags skip resources the report lists as drift unknown, because cdkd has
no reading of them to act on.

## `--accept` (state ← AWS)

`--accept` copies the value AWS holds now into cdkd state, for every property
that drifted. It does not modify any AWS resource.

```text
Plan (--accept): update cdkd state for MyStack (us-east-1):
  ~ AssetsBucket (AWS::S3::Bucket)
    VersioningConfiguration.Status: Enabled → Suspended
```

The value is written to the snapshot drift compares against, which is the copy
of the resource cdkd read from AWS at deploy time. The properties from your
last deployed template stay as they were. A resource with no snapshot, recorded
by an older cdkd, gets one: `--accept` captures it from AWS, as
[`cdkd state refresh-observed`](cli-state-writing.md#cdkd-state-refresh-observed) does, so the template
properties stay as they were too.
A resource attribute that repeated the value (an SSM parameter's `Value`) takes
the accepted one too, so the next deploy gives it to every resource and output
that reads it with `Fn::GetAtt`, and updates those that held the old one. They
keep getting the old one, and `--accept` says so, when the new one could replace
a resource that holds data (one named after the value) or whose name stays taken,
or change an output another stack reads: to pass it on, write it into your CDK code.
A list entry added in AWS and accepted is not read as an entry to remove.
A property your template declares that was removed in AWS and accepted is
compared again once it is set outside cdkd to anything but the template's
value: drift reports it, and `--revert` removes it as
[a property that was not set at deploy time](#a-property-that-was-not-set-at-deploy-time).

> [!NOTE]
> An accepted list entry that is later removed outside cdkd is not reported
> once the list holds exactly what your template declares again, as
> CloudFormation, which compares with the template, does not. This includes
> an IAM role's, user's or group's managed and inline policies, a user's groups,
> a managed policy's attachments, an instance profile's roles, a security
> group's rules, and a Secrets Manager secret's or DynamoDB table's tags. For a
> security group's rules, and for an IAM list your template does not declare,
> the removal is not reported even while other accepted entries remain.

A later `cdkd deploy` keeps what you accepted as long as the deploy does not
update that resource. A deploy that updates it for another change sends the
values in your template, and can put the accepted property back. To keep the
accepted value, write it into your CDK code.

A `cdkd deploy` running at the same moment cannot be overwritten by this
write. cdkd saves the state file only if it has not changed since `--accept`
read it.

### What `--accept` declines

`--accept` declines the properties and resources below, and the plan names
each one.

- **A secret whose live value cdkd cannot identify.** cdkd will not write
  `***`, or a value it cannot identify, into state.
- **A property state holds only as `***`.** Accepting would replace the mask
  with the live plaintext. See
  [cdkd drift: secrets and redacted values](cli-drift-secrets.md).
- **A resource whose snapshot a `cdkd import` refused to record.** See
  [Clearing a baseline refusal](cli-drift-not-compared.md#clearing-a-baseline-refusal).
- **A deleted resource.** See [Deleted resources](#deleted-resources).

One accepted value keeps being reported, and `--accept` warns that it will.
On a Cognito user pool whose template declares no MFA factor under
`MfaConfiguration: OFF`, a software-token factor in `EnabledMfas` is compared
against the template, not the recorded value. Only `cdkd drift --revert`, or
a template that declares the factor with `MfaConfiguration` set to `OPTIONAL`
or `ON`, clears it.

## `--revert` (AWS ← state)

`--revert` updates each drifted resource in AWS so that its drifted properties
return to the values cdkd recorded. Properties that did not drift are sent
with the values AWS already has, so the update leaves them alone. State is
normally not modified.

One value is left out instead. On a Cognito user pool under
`MfaConfiguration: OFF`, `SMS_MFA` in `EnabledMfas` is not sent back. A pool
with an `SmsConfiguration` reports that factor even with MFA off, and AWS
refuses an SMS factor beside `OFF`. The pool keeps its SMS configuration.

An email-OTP factor left on such a pool is different. A pool moved from
email-OTP MFA to `OFF` by an older cdkd release still holds its
`EmailMfaConfiguration`, so drift reports `EMAIL_OTP` in `EnabledMfas`. The
revert sends no email block beside `OFF`, which AWS refuses, and clears the
factor with `SetUserPoolMfaConfig` `OFF` instead.

On a Cloud Control-routed Redshift cluster, the read model keeps
`LoggingProperties` (the log bucket) after audit logging is turned off, and
sending it back would turn logging on. When the template sets no logging
and the read-back holds a bucket, the revert makes one extra read,
`DescribeLoggingStatus`:

- Logging off: `LoggingProperties` goes out removed. The line
  `<stack>/<id>: LoggingProperties goes out removed: ...` says so.
- Logging on, turned on outside cdkd or accepted: it goes out as read, so it
  stays on.
- The read fails: no update is sent (`feature status unreadable` below).

The read needs `redshift:DescribeLoggingStatus`, which Cloud Control's update
handler for the type already requires.

cdkd reverts several resources at once. `--concurrency <n>` sets how many, and
the default is `4`. A failure on one resource does not stop the others.

### Reading the revert summary

The run ends with a count of what happened:

```text
Revert summary: 3 reverted, 1 update-not-supported, 1 failed.
```

After the updates, cdkd reads each stack with a reverted resource again and
compares it the way `cdkd drift` does. A property that still differs is read
up to twice more over about 13 seconds, since a read right after an update can
lag.

When anything was not reverted, or AWS did not apply a revert, the command
exits `2`. Each count other than `reverted` has a line higher up that names
the resource:

| Count | Meaning |
| --- | --- |
| `reverted` | AWS accepted the update. |
| `not applied by AWS` | AWS accepted the update, but the re-read still shows the drift on a property the revert sent, and AWS does not hold the value sent there. A list AWS answers in an order of its own counts as held, and cdkd records that order. It does not where the revert changed only the order, where the list holds a masked or unresolved value, where AWS acts on the order, or where the record has no snapshot (`--no-capture-observed-state`). Also counted in `reverted`. |
| `withheld by cdkd` | The re-read still differs, or could not compare the resource, where cdkd left a value out on purpose (a Redshift cluster's `LoggingProperties` while logging is off, or a member AWS cannot clear in place, among others); the line names why. Also counted in `reverted`. |
| `not verified` | The re-read could not compare the resource. Also counted in `reverted`; does not change the exit code. |
| `differ where nothing drifted before` | The re-read differs from cdkd state on a property that did not drift before the revert: a value the revert sent that AWS stores differently, or a change made outside cdkd meanwhile. Also counted in `reverted`; does not change the exit code. |
| `failed` | The AWS update call failed. |
| `feature status unreadable` | cdkd could not read whether a feature the update could turn back on is on (a Redshift cluster's audit logging), so no update was sent. |
| `update-not-supported` | The type cannot be updated in place. |
| `possible sibling writer` | Another resource, in this stack or in another stack of the same state bucket and region, may manage a property the update would change, or another stack's state could not be read. |
| `reference-unresolvable` | cdkd could not work out a secret value to send. |
| `unapplied-write refused` | A property the last deploy sent was never seen applied by AWS, and the snapshot (taken by an older cdkd, or of a resource deployed through Cloud Control) holds AWS's value; or the read right after the last deploy did not show what it sent there, or still showed a property it removed that cdkd does not remove again ([which](cli-drift.md)). The revert sent nothing for it. cdkd still tries the resource's other drifted properties; a resource another row also refuses is counted there only. |
| `holding another value after a removal was sent again` | The last deploy removed the property and the revert removed it again, but AWS holds another value than the one recorded right after that deploy. Also counted in `reverted`. |
| `naming a resource deleted outside cdkd` | The update would send a value (its id, an ARN, a DNS name, ...) of a resource the same run reports deleted; cdkd made no AWS call for it. |

What to do for each:

- **`failed`** is printed on a line starting with `✗`. Read the AWS error on
  that line, fix the cause, and run `--revert` again.
- **`feature status unreadable`** is printed as
  `⊘ <stack>/<id> (<type>): could not revert — cdkd could not read whether the feature ... is on ...`.
  Nothing was sent. If access was denied, grant the action the line names,
  then run `--revert` again.
- **`not applied by AWS`** is printed as
  `✗ <stack>/<id> (<type>): not applied by AWS — ...`, naming the properties
  that still differ. The service ignored the value it was sent, so running
  `--revert` again sends the same update. This is usually a cdkd bug; please
  report it. A property that drifted elsewhere on the resource after the
  revert does not count. The exception is a member of a declared block that was
  unset when cdkd recorded the resource and has not been measured yet: declare
  the value you want, or keep the live one with `cdkd drift --accept`.
- **`not verified`** is printed as
  `? <stack>/<id> (<type>): reverted, but cdkd could not verify it: ...`. Run
  `cdkd drift` to check the resource.
- **`update-not-supported`** is printed as
  `⊘ <stack>/<id> (<type>): could not revert — ...`. A deploy does not fix
  it, with or without `--replace`: the template still matches state, so the
  deploy leaves the resource unchanged. Re-create it by deploying the stack
  without it and then with it again (anything that references it has to come
  out with it), or by destroying and re-deploying the stack, which deletes
  every resource in the stack along with its data.
- **`possible sibling writer`** names the other resource type. Check which
  resource manages the property before correcting it manually. If the live
  values are right, preview `cdkd drift --accept --dry-run` before accepting
  all reported changes.
- **`reference-unresolvable`** means a secret reference in state could not be
  resolved again, or a masked value could not be matched to the live one. cdkd
  made no AWS call for that resource. Grant `secretsmanager:GetSecretValue` or
  `ssm:GetParameter`, or fix the reference, then run `--revert` again.
- **`unapplied-write refused`** is printed as
  `✗ <stack>/<id> (<type>): refused to revert <properties>: ...`. State holds
  the value the last deploy sent, and the snapshot (from an older cdkd, or of a Cloud Control resource) and AWS
  still hold the one before it. Reverting would send AWS the value it already holds and hide the
  difference. Run `cdkd deploy` to send the value again, or
  `cdkd drift --accept` to keep what AWS holds. When the line says the read
  right after the last deploy did not show what it left there, AWS may have
  applied that deploy late: the revert marks the property unsettled, so the
  next `cdkd deploy` sends your app's value again (`--dry-run` marks nothing).
  An entry the deploy left in place in a list it changed, such as a managed
  policy or a security group rule added outside cdkd, does not count as not
  shown, so the revert removes it. Neither does a member AWS filled into a list
  entry that your last template did not set, nor a KMS alias AWS answers with
  its key: the revert asks KMS which key the alias names.
  The line can also say that an earlier failed update left a property
  unsettled and cdkd could not read it from AWS. Then nothing is sent for the
  whole resource and its marks stay. Run `--revert` again once cdkd can read it.
- **`holding another value after a removal was sent again`** is printed as
  `✗ <stack>/<id> (<type>): the last deploy removed <properties> and the revert sent that removal again, but ...`.
  Either AWS applied the deploy after cdkd recorded the resource, so the value
  it holds now is the right one, or an update does not reset the property. Run
  `cdkd drift --accept` to record what AWS holds, or declare the value you want
  and deploy.
- **`naming a resource deleted outside cdkd`** is printed as
  `✗ <stack>/<id> (<type>): refused to revert — its revert would send the id of ...`,
  naming the deleted resource. The revert would point the resource at one
  that is gone (AWS refuses most such updates), and running `--revert` again
  refuses it again while it is gone. Recover the deleted
  resource as [Deleted resources](#deleted-resources) describes, then run
  `cdkd drift` again.

### Types that cannot be reverted in place

AWS has no update for some types, so they report `update-not-supported` every
time. The common ones are:

- `AWS::Lambda::LayerVersion`
- `AWS::Lambda::Permission` (see
  [A revert never replaces a resource](#a-revert-never-replaces-a-resource))
- `AWS::Glue::SecurityConfiguration`

Other types report it when the drifted property is fixed at creation, such as
the `Scheme` of an `AWS::ElasticLoadBalancingV2::LoadBalancer`, or is one that
cdkd cannot change in place.

Cloud Control cannot update a type in place when a required property is both
write-only and create-only, such as a DataZone project's `DomainIdentifier`.
Cloud Control never reads that property back, and it refuses to receive it
again. On a Cloud Control route, the plan marks such a resource `NOT reverted`
and no update is sent, and the run counts it as `update-not-supported`. Accept
the drift with `--accept`, or re-create the resource. `cdkd deploy` refuses
the same updates before it changes any resource.

### What `--revert` leaves alone

A revert does not always make AWS identical to state. The plan lists each of
the cases below before the confirmation prompt, and `--dry-run` shows them
too.

| Case | What the revert does |
| --- | --- |
| A tag someone added by hand | Removes it. |
| A tag AWS manages (`AmazonECSManaged` in a tag list, any `aws:` prefix) | Keeps it. |
| A resource with no snapshot | Leaves values AWS set on its own. |
| A drifted IAM Role or ManagedPolicy name | Reverts the rest, leaves the name. |
| A drifted IAM `Path`, or a managed policy's `Description` | Fails that resource. |
| An ELBv2 attribute only AWS returns | Leaves the live value. |
| A property state holds only as `***` | Keeps the live value, or refuses. |

Four of these need more explanation.

**AWS-managed tags.** The rule applies to a top-level `Tags` list. The plan
names each key the revert keeps.

**A resource with no snapshot.** Without a snapshot, cdkd cannot tell a value
AWS set on its own from a value someone added, so it leaves every value your
template never declared. A policy document whose service adds nothing to it
is the exception. That covers the IAM policy documents, S3 bucket, SQS queue
and SNS topic policies, KMS key policies and Secrets Manager resource
policies; [cdkd drift](cli-drift.md) lists them. A key only AWS holds there
was added out of band, and the revert sends your template's document whole.
An IAM role's, user's or group's managed policies, inline policies,
permissions boundary and group memberships are another: the revert removes
each one that your template does not declare and no other resource writes,
in this stack or in another stack of the same state bucket and region, and
the plan lists each. An inline policy adopted with
`cdkd drift --accept` is pinned to the document it
had then: if the stack or tool that owns it later changes that document,
drift reports the change and `--revert` puts the recorded document back, so
accept again instead. An inline policy that a resource in the same stack or in another stack of the same state bucket and region writes (an
`AWS::IAM::Policy` or `RolePolicy`) is different: drift compares it against
that resource's template, so `--accept` does not silence an out-of-band edit
of its document. `--revert` puts the template's document back; to keep the
edit, put it in that resource's template and deploy. The plan prints a
`! this resource has no observed-capture baseline ... LEAVES N AWS-authored
values untouched` line that names each path. To have those values reverted
too, record a snapshot first with `cdkd state refresh-observed MyStack`, or
redeploy.

**A name that cannot be reverted.** The revert warns that it left the name.
Drift keeps reporting the name until `cdkd drift --accept` records the live
one. Only a deploy renames the resource.

**A property held as `***`.** The revert keeps the value AWS has. It refuses
the whole resource when it cannot tell which live value belongs at the masked
position. The cases are in
[cdkd drift: secrets and redacted values](cli-drift-secrets.md#redacted-noecho-baselines).

### A property that was not set at deploy time

Drift also reports a property your template does not declare, or one whose
removal `--accept` took, that was not set when cdkd recorded the resource and
is set in AWS now
([cdkd drift](cli-drift.md#what-drift-compares)). To revert it, cdkd uses
what was measured on AWS for that resource type and property: setting the
value out of band, reverting, and reading it back.

- When removing the property was measured to clear it, the revert removes it.
  Examples: an SQS queue's `RedriveAllowPolicy`, an SNS subscription's
  `FilterPolicy`, a Lambda function's reserved concurrency, an EventBridge
  rule's description, a CloudWatch alarm's `DatapointsToAlarm`, an ECR
  lifecycle policy, the tags of a security group, an IAM user and the EC2
  network resources (AWS-service tags such as `AmazonECSManaged` are kept),
  and the properties Cloud Control was measured
  to reset on removal, such as an SNS topic's `DisplayName`. A property whose
  update rewrites the whole resource stays refused unless cdkd reads back
  every setting that update sends, so nothing it does not read is reset.
- When writing a specific value was measured to clear it, the revert writes
  that value. A REST API's `Description` and `MinimumCompressionSize` are set
  to an empty value, which API Gateway reads back as unset.
- When AWS cannot represent the unset state, the revert refuses the resource
  and says why. S3 cannot turn versioning off once it has been enabled; it can
  only be suspended. Nor can it turn Object Lock off once a bucket has it.
- If you changed an EBS volume from gp2 to gp3 outside cdkd, Cloud Control
  restores gp2 and drops the gp3-only `Throughput` in the same update.
  Removing `Throughput` alone would keep its value on gp3.
- An SDK update can also restore a different setting that takes the place
  of the live one. For example, if you changed an EC2 route from a transit
  gateway to an internet gateway, `--revert` restores the transit gateway
  in one request. This also applies to network ACL entry address families,
  Route 53 alias and ordinary records, CloudTrail event selector modes, and
  CloudWatch alarm statistics, thresholds and metric queries. When EC2
  reports both an instance and its network interface for a route, cdkd
  restores the one the template specified if it matches the recorded value.
- When someone switched a resource to another mode outside cdkd, the revert
  switches it back and leaves out the settings that exist only in the other
  mode. This covers a DynamoDB table's billing mode, a Kinesis stream's
  capacity mode, an SQS queue's encryption, an EFS file system's throughput
  mode, an Auto Scaling group's launch template or mixed instances policy, and
  an EventBridge rule's schedule or event pattern. The mode is the one your
  template's properties name.
- Any other such property has not been measured yet, and the revert refuses
  the whole resource before any update. It marks it
  `⊘ ... NOT reverted` in the plan, names the property and reports it
  `update-not-supported`; the run exits 2. Declare the value you want in your
  template and deploy, or keep the live value with `cdkd drift --accept`.
  Other resources in the run are still reverted.

The same applies one level down, to a member of a block your template does
declare, such as `MaxAge` in an HTTP API's `CorsConfiguration`. Most APIs keep
a member the update leaves out, so removing it is not enough:

- Where a value was measured to clear the member, the revert writes it. An
  HTTP API's CORS `MaxAge` goes to `0`, an Auto Scaling group's
  `SpotMaxPrice` to an empty value, and a cache policy's `Comment` to an empty
  value. A VPN connection's tunnel option goes to its default, on the tunnel
  with the same inside CIDR. If AWS then reads that value back, drift treats it
  as unset.
- Where only its own API call clears it, the revert makes that call. For
  example, cdkd deletes an HTTP API route's settings and sends the recorded
  ones. The route uses the stage's default settings between the two calls.
  If the second call fails, cdkd names the route: run `cdkd drift --revert` again.
- Where AWS cannot clear it in place, or only with a call that disrupts the
  resource or that cdkd does not make, cdkd leaves the member as it is, reverts
  the rest of the resource, and reports `withheld by cdkd` with the reason.
  Firehose cannot turn S3 backup off, and a lifecycle hook's `RoleARN` goes
  away only when the hook is deleted.
- Any other member is left out of the update. If AWS keeps it, the revert
  reports `not applied by AWS`.

Drift does not report every member set outside cdkd, and the revert leaves one it
does not report. Most of these are compared once your template declares them,
such as a DynamoDB table's `WarmThroughput`. In a REST API stage's
`MethodSettings`, an entry added for another path or method is reported, and the
revert removes it. In an entry your template declares, only the members it
declares are compared.

A member your template declares is never cleared this way.

### When another resource may manage a property

For example, a stack with an ECS capacity provider can also contain a cluster
whose list of providers has changed. If cdkd cannot tell which resource owns
the list, it reports drift and skips the cluster update. The warning names
`AWS::ECS::CapacityProvider` even if the provider targets another cluster.
Changing only an unrelated cluster setting can still be reverted.

A custom resource can write any property of a resource it depends on, such as
an `AwsCustomResource` that turns on a bucket's website or tags a queue. While
a custom resource of the stack depends on a resource, a drifted property of it
that your template does not declare is not reverted either when cdkd recorded
it unset or empty, or when the custom resource's own properties name it (an
`AwsCustomResource` call that sets the property): the custom resource may own
the value. Drift still reports it. For the ingress rules of a security group that declares none, the
same holds for a custom resource of any readable stack that names the group by
id or name or holds a secret reference, and for a rule cdkd recorded. The same holds for a custom resource of another stack in the same
state bucket and region whose properties contain the resource's physical id
or an ARN it recorded; `--revert` reads the other stacks of the region for
this check, and while one of them cannot be read it leaves such a property
that cdkd recorded unset or empty. CDK's helper custom resources that write no property of the
resource (`autoDeleteObjects`, `autoDeleteImages`, `BucketDeployment`,
`logRetention`, bucket notifications) do not count.

The plan marks a conflicting change `NOT reverted`. A conflict that only
appears while building the final update also stops that resource. Other
resources can still be reverted. The run exits `2`.

### A revert never replaces a resource

When a provider could reach the recorded values only by deleting the resource
and creating it again, the revert refuses that resource before any AWS call and
reports it `update-not-supported` (`could not revert`); the run exits 2. To
re-create it, deploy the stack without it and then with it again (anything
that references it has to come out with it), or destroy and re-deploy the
stack, which deletes every resource in the stack along with its data.
`cdkd deploy --replace` does not re-create it: the deploy leaves an unchanged
resource alone. The refusals are:

- Any type cdkd updates through Cloud Control: a drifted property the type's
  schema marks create-only, such as the `DhcpOptionsId` of an
  `AWS::EC2::VPCDHCPOptionsAssociation` or the `WebACLArn` of an
  `AWS::WAFv2::WebACLAssociation` that was re-associated by hand. The
  plan marks the resource `⊘ ... NOT reverted` and names the property. Other
  resources in the run are still reverted.
- `AWS::SNS::Subscription`: `FilterPolicy` and `FilterPolicyScope` drifted
  together on a confirmed subscription, an attribute SNS cannot reset, a
  `TopicArn` / `Protocol` / `Endpoint` that differs from the live one, or a
  subscription AWS no longer has or returns no attributes for. A mutable
  attribute is still reverted in place, on a `PendingConfirmation`
  subscription too.
- `AWS::CertificateManager::Certificate`: a `DomainName`,
  `SubjectAlternativeNames`, `ValidationMethod`, `DomainValidationOptions`,
  `CertificateAuthorityArn`, `CertificateExport` or `KeyAlgorithm` difference.
  The DomainName that ACM lists among the SubjectAlternativeNames it reports is
  not a difference.
- `AWS::EC2::SecurityGroupIngress`: a rule whose protocol, ports or source
  differ from the record, a description update that finds no rule, or a
  recorded description that is redacted. A description is still reverted in
  place. A record holding its rule's `sgr-` id reads that rule, so a rule
  moved to other ports or another source out of band
  (`ModifySecurityGroupRules`, which keeps the id) is reported on this resource
  and its revert is refused; the group's revert never revokes it.
- `AWS::Lambda::Permission`: always, since it has no update API.
- `AWS::ApiGateway::Resource`: a changed `PathPart`.
- `AWS::EC2::Route`: a bag that names another route than the physical id.
- `AWS::IAM::Policy`: a PolicyName other than the one the policy is recorded
  under (a rename would put the policy under the new name and remove the old).
- `AWS::FSx::FileSystem`: a variant-block member that `UpdateFileSystem`
  cannot change, such as a member of an OpenZFS `RootVolumeConfiguration`
  changed on the root volume out of band. The order in which AWS lists the
  root volume's NFS clients and quotas is not a change.
- `AWS::S3Tables::Table`: a `StorageClassConfiguration` that differs from the
  live one. No API changes a table's storage class after creation.

If a provider still reports a replacement or a different physical id, the
revert counts the resource as failed and names both ids; state records what
AWS then holds, so the new resource is not orphaned.

How cdkd builds the update, and when a revert writes a value back to state,
is in
[cdkd drift internals](cli-drift-internals.md#how-revert-builds-the-update).

## Deleted resources

Neither flag acts on a resource AWS reports as deleted. `--revert` updates
resources in place and cannot create one. `--accept` records changed values
and does not remove a resource from state.

A KMS key scheduled for deletion counts as deleted, as it does in
CloudFormation's drift detection: KMS deletes it on its own at its deletion
date. The run warns with that date, when KMS has set one (a multi-Region
primary key waiting on its replicas has none yet). To keep the key, cancel the deletion
(`aws kms cancel-key-deletion`) and enable the key again
(`aws kms enable-key`); state still records it, so no deploy is needed.
`cdkd destroy` treats such a key as already deleted.

A run that meets a deleted resource refuses it by name and still resolves
every other drifted resource. It then exits `2`. With `--dry-run`, or when you
answer no at the prompt, it exits `0`.

`--revert` also refuses, before any AWS call, a drifted resource whose update
would send a value of a deleted resource, in any stack of the run, nested
stacks included. Which values count depends on what cdkd recorded about the
reference:

- A resource that references the deleted one, as cdkd recorded it, may name it
  by any of its recorded values: its physical id or any attribute (an ARN, a
  DNS name, a queue URL, an endpoint, a name). An attribute that is a bare word
  or number (a state such as `Off`, a port) counts only as a whole value, never
  inside a longer string. That covers a reference in the
  same stack, one through nested stacks' outputs or parameters at any depth,
  and an `Fn::ImportValue` or `Fn::GetStackOutput` of an output that carries
  the value.
- Any other resource names it only by one of its ARNs, which no other resource
  can share.

Any other value counts whole or inside a longer string. The plan marks a
refused resource `⊘ ... NOT reverted` and names the deleted one.

The check excludes a value AWS already holds at the same position, a value
the deleted resource received in its own properties (a bucket policy's bucket
name), and an identifier another live resource owns. For example, deleting
an instance does not delete its VPC. An instance and a subnet can also share
an availability zone, and two trails can name the same SNS topic. Sharing
such an attribute does not protect the topic if the topic itself is gone.
An instance's saved public IP cannot protect a released Elastic IP either.
Two functions can both have a version 1. Deleting one version still blocks
restoring a reference to it, even when the other function keeps version 1.
The same applies to an EC2 launch template's default and latest version
numbers. Database snapshots can share an engine version.
A guardrail can still supply its ID after one version is deleted. A copy
of that ID on a version in another stack cannot prove the guardrail still exists.
An RDS snapshot can also retain the ID of a deleted database instance or cluster.
A queue policy using its queue's URL as a physical ID, a nested stack output, or a custom resource
returning an ARN as data or as its physical ID does not establish ownership.

For example, if a String parameter stored a log group's ARN and you changed
it after deleting the group, `--revert` leaves the new value in place. This
also holds when another stack in the run loaded the deleted group's record.

A plain `cdkd deploy` does not bring the resource back either. A deploy
compares your template with cdkd state, and neither of those changed when the
resource was deleted in AWS. To recreate it, take it out of the app and put it
back:

::: steps
1. Confirm the resource is gone

   Check in the AWS console or with the AWS CLI.

2. Remove it from the CDK app and deploy

   ```bash
   cdkd deploy MyStack
   ```

   Anything in the app that refers to the resource has to come out with it,
   and this deploy deletes those resources too. If the resource is meant to
   stay gone, stop here.

3. Restore it in the CDK app and deploy again

   ```bash
   cdkd deploy MyStack
   ```
:::

## A malformed state record

A state record is malformed when it holds the wrong kind of value somewhere,
for example after a hand edit. `--accept` and `--revert` refuse such a record
before they take the lock, and the message names the stack, the region and the
logical ids involved.

A run without either flag still reports on the record. It lists the rows it
could not read as not compared and exits `2`, or `1` when something else
drifted.

Look at the record as stored before repairing it:

```bash
cdkd state show MyStack --json
```

## Related

- [`cdkd drift`](cli-drift.md): the report, the exit codes and the options
- [cdkd drift: what was not compared](cli-drift-not-compared.md): the reasons a resource was not compared
- [cdkd drift: secrets and redacted values](cli-drift-secrets.md): secret properties under `--accept` and `--revert`
- [cdkd drift internals](cli-drift-internals.md): how a revert builds its update
