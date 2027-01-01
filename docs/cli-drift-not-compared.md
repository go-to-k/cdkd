---
title: "cdkd drift: what was not compared"
description: "Each reason cdkd drift gives for not comparing a resource, which ones exit 2, how to clear them, and the differences drift ignores on purpose."
---

# cdkd drift: what was not compared

A `!` line in a `cdkd drift` report means cdkd could not compare a resource,
or could compare only part of it. The resource may have drifted and cdkd
cannot tell. This page explains each reason and how to clear it. The last
section lists differences drift leaves out of the report on purpose.

The block looks like this:

```text
  2 resource(s) NOT fully compared — 1 not compared AT ALL (the read or comparison failed), 1 only PARTIALLY compared (a dynamic reference cdkd could not, or refused to, resolve):
    ! ApiFunction (AWS::Lambda::Function) — the read or comparison threw, so NONE of its properties were compared
    ! Database (AWS::RDS::DBInstance) — cdkd refused to resolve a dynamic reference its state records (spell the reference as a full ARN, which names its region)
```

The heading counts two groups. "Not compared at all" means none of the
resource's properties were checked. "Only partially compared" means one or
more properties were left out and every other property was checked. Each `!`
line then names one resource and its reason.

With `--json`, the same resources are in the `notCompared` array, and each
entry has a `cause` field holding one of the names below.

## Why a resource was not compared

| `cause` | How much was compared | Exit `2` |
| --- | --- | --- |
| [`readFailed`](#readfailed-the-read-failed) | Nothing | Yes |
| [`incompleteRead`](#incompleteread-aws-is-modifying-the-resource) | Nothing | Yes |
| [`readAborted`](#readaborted-cdkd-stopped-reading-the-stack) | Nothing | Yes |
| [`baselineRefused`](#baselinerefused-an-import-recorded-no-snapshot) | Nothing | Yes |
| [`unreadableRecord`](#unreadablerecord-and-unreadablemap-damaged-state) | Nothing | Yes |
| [`unreadableMap`](#unreadablerecord-and-unreadablemap-damaged-state) | Nothing | Yes |
| [`refused`](#refused-a-secret-reference-with-no-region) | Part | Yes |
| [`uncertifiedBaseline`](#uncertifiedbaseline-a-masked-secret-position) | Part | Yes |
| [`captureMissed`](#capturemissed-the-read-after-a-deploy-failed) | Part | Yes |
| [`propertyNotRead`](#propertynotread-aws-did-not-return-a-property) | Part | Yes |
| [`unresolvedToken`](#unresolvedtoken-noechoparameter-and-maskedecho-permanent-causes) | Part | No |
| [`noEchoParameter`](#unresolvedtoken-noechoparameter-and-maskedecho-permanent-causes) | Part | No |
| [`maskedEcho`](#unresolvedtoken-noechoparameter-and-maskedecho-permanent-causes) | Part | No |
| [`derivedSecret`](#unresolvedtoken-noechoparameter-and-maskedecho-permanent-causes) | Part | No |
| [`secretInRecord`](#unresolvedtoken-noechoparameter-and-maskedecho-permanent-causes) | Part | No |

The last column applies to a run without `--accept` or `--revert`, and only
when nothing drifted. A run that found drift exits `1` whatever else it
found.

The causes marked "No" are permanent. Running drift again can never
compare the value, so if they produced exit `2`, a CI job that checks drift
would fail forever.

A resource that drifted can be partly compared too. Its reported changes are
real. It is listed under both `drifted` and `notCompared` in `--json`, and its
`drifted` entry carries `referencesUnresolved: true`.

A resource type cdkd cannot read back at all is a different outcome, drift
unknown, and is marked `?`. It is not a failed read, but it makes the
comparison incomplete too, so a run with one and no drift exits `2`.

### `readFailed`: the read failed

cdkd tried to read the resource from AWS, or to compare it, and the attempt
failed. The usual cause is a missing IAM permission or a throttled request.

```text
    ! ApiFunction (AWS::Lambda::Function) — the read or comparison threw, so NONE of its properties were compared
```

Grant the missing permission, or run the command again if AWS was throttling.

cdkd can also refuse a read itself. An `AWS::IAM::Policy` attached to several
roles, users or groups holds one copy of its document per principal. When the
copies differ and the recorded document holds a secret reference, cdkd cannot
tell which copy was edited. It then lists the policy here and asks you to
inspect each principal's copy by hand. Such a refusal does not count toward
the five failures below.

### `incompleteRead`: AWS is modifying the resource

AWS answered, but without a property the resource type requires and the
resource is known to have. The AWS Cloud Control API answers this way while a
service modifies some resources. For example, an ElastiCache replication group
in the `modifying` state is returned with its ID and nothing else.

```text
    ! Cache (AWS::ElastiCache::ReplicationGroup) — AWS returned it without ReplicationGroupDescription, which its type requires, so the read is incomplete and NONE of its properties were compared (AWS answers this way while it modifies a resource: run again when the modification has ended)
```

cdkd does not treat the missing properties as removed: `--accept` leaves the
recorded baseline as it is, and `--revert` sends nothing for the resource.
Wait until the modification has ended, then run the command again.
If the resource has no recorded baseline and AWS still returns only its
identifier after that, waiting does not help and `cdkd state refresh-observed`
fails too: check in AWS whether the named properties were emptied outside cdkd.

If an earlier version of cdkd recorded such an answer as the baseline (a deploy
or `--accept` during the modification), drift does not see a change to a
property your template sets. It may list properties the template does not set as
added, or report no drift at all. Once the resource is available, compare the
template's values with AWS yourself, because the next step takes what AWS holds.
Then run `cdkd state refresh-observed`, which replaces the baseline.

### `readAborted`: cdkd stopped reading the stack

Five reads in a row failed in the same stack, so cdkd stopped trying and
marked the remaining resources as not read. Five consecutive failures usually
mean the credentials expired, or the role lacks a permission every read needs,
such as `cloudcontrol:GetResource`.

Refresh the credentials or restore the permission, then run the command
again.

Two details limit how far this reaches. cdkd counts reads through the AWS
Cloud Control API separately from reads through its own per-type code, so one
route can stop while the other keeps working. A successful read resets the
count. Other stacks in the same run are still read.

### `refused`: a secret reference with no region

State holds a reference to a secret, and cdkd could not tell which region the
secret lives in: the reference names no region, and its record predates state
schema v12 (a record written since says which region resolved it). Resolving it in the wrong region would compare against a
different secret of the same name, so cdkd declines. The resource's secret
properties are not compared, and its other properties are.

```text
    ! Database (AWS::RDS::DBInstance) — cdkd refused to resolve a dynamic reference its state records (spell the reference as a full ARN, which names its region)
```

Write the reference in your CDK code as a full ARN, which includes the region,
or redeploy the resource so its record states the region.

This cause also appears on a nested stack when the state record of one of its
parent stacks is missing or unreadable. A value the parent read from another
region reaches the nested stack without its region, and cdkd needs the
parent's record to work the region out.

### `uncertifiedBaseline`: a masked secret position

State holds the mask `***` at a position where the template has a secret
reference, so that one position cannot be compared. Every other property of
the resource is.

It also means that a definition snapshot from an earlier version may hold a
secret where cdkd cannot see it, so the whole definition was not compared. See
[A property that refers to a secret](cli-drift-secrets.md#a-property-that-refers-to-a-secret).

Run `cdkd deploy` for the stack. The cause and the fix are explained under
[A masked position cdkd could not certify](cli-drift-secrets.md#a-masked-position-cdkd-could-not-certify).

### `propertyNotRead`: AWS did not return a property

One resource can take several AWS calls to read, for example `glue:GetJob` for
a job and `glue:GetTags` for its tags, or `wafv2:GetWebACLForResource` for the
web ACL an `AWS::WAFv2::WebACLAssociation` holds (WAF can also ask for a read
permission of the protected resource's own service). When a secondary call fails, usually
because the credentials lack its permission, drift names the properties it could
not read, compares every other one, and prints a warning naming the permission
to allow. `cdkd drift --revert` leaves those properties as AWS holds them.
A Lambda function's `Environment` is reported this way when GetFunction returns
an error in place of its variables, usually because the function's KMS key
cannot decrypt them.

The call can also have failed earlier, when cdkd recorded the resource's drift
baseline after a deploy or an import. A property the template sets is then
compared with the template. The exception is a Glue resource, or a replica of a
DynamoDB global table, whose baseline from an earlier version holds no tags
although the template sets some: its tags (for a replica, the whole replica) are
reported with this cause. For a replica this applies while AWS still holds a tag
whose key the template sets; otherwise the empty list counts as an accepted
removal of all its tags. One the template does not set is reported with this
cause until a baseline is recorded that holds it. A name such as
`Replicas[Region=us-west-2]` means that one element of the list. Allow the permission, then
run:

```bash
cdkd state refresh-observed MyStack
```

### `captureMissed`: the read after a deploy failed

Right after cdkd created or updated the resource (or a rollback re-created
it), the read that records its drift baseline found it missing or failed, or
the deploy failed or was interrupted before recording that baseline (for
example a failed `cdkd deploy --no-rollback`), so state holds no baseline for
it. Drift compared only the properties the
template sets: a change made outside cdkd to any other property is not seen.
When the read itself missed, `cdkd deploy` prints a warning naming the
resource; a failed or interrupted deploy prints none beyond its own error.

Deploy the stack again to record the baseline: for a property the template
sets that AWS now holds differently, the baseline keeps the recorded value,
so the next `cdkd drift` reports the change. After a failed or interrupted
deploy that updated the resource, the baseline also keeps what the one before
it held at properties that grant or open access, such as a bucket's public
access block. A property such a deploy added, changed or removed is compared
with the template only. Tags are the exception: each tag such a deploy left
alone keeps what the baseline before it held.

When the deploy's process was killed, or the deploy succeeded and the read
failed twice, only an earlier version of the state file still holds that
baseline. The next deploy looks for it in the 200 versions before the current
one (64 MiB and one minute at most). It finds none, and compares every property
with the template only, when:

- the state bucket keeps no versions, or they have expired
- the credentials lack `s3:ListBucketVersions` or `s3:GetObjectVersion`
- cdkd cannot tell that the resource is still the one the earlier version
  describes, for example after a replacement or an import

When the stack has or uses a secret, a property whose value in that earlier
version holds text or a number is compared with the template only too, because
it might repeat what is a secret now. That does not apply when the template
declared that text then and still does, or when AWS still returns the same
value. A value that a killed deploy sent and did not save is not known to cdkd. Nor, when the earlier
versions cannot be read, is one that a deploy killed after a failed one sent.
`cdkd state refresh-observed` records the baseline too, keeping cdkd's value at a
property your template declares that AWS holds differently.

### `baselineRefused`: an import recorded no snapshot

The resource was adopted with `cdkd import`, and the import declined to record
the snapshot drift compares against. Nothing about the resource is compared.

The fix depends on why the import declined; see
[Clearing a baseline refusal](#clearing-a-baseline-refusal).

### `unreadableRecord` and `unreadableMap`: damaged state

The state file itself is damaged. With `unreadableRecord`, one resource's
entry is not readable as a resource, or its `properties` field is not an
object. With `unreadableMap`, the whole `resources` map of the stack is not an
object, and the report shows a single entry named `(resources map)`.

Repair the state record, or import the stack again. To see the record as
stored:

```bash
cdkd state show MyStack --json
```

### `unresolvedToken`, `noEchoParameter` and `maskedEcho`: permanent causes

These five (with `derivedSecret` and `secretInRecord`) do not change the exit code, because
nothing you run can clear them.

- **`unresolvedToken`**: state holds `{{resolve:...}}` text that cdkd does not
  resolve as a reference. See
  [Tokens that are not references](cli-drift-secrets.md#tokens-that-are-not-references).
- **`noEchoParameter`**: state holds the value of a `NoEcho` template
  parameter only as `***`. See
  [Redacted (`NoEcho`) baselines](cli-drift-secrets.md#redacted-noecho-baselines).
- **`maskedEcho`**: AWS returned a `NoEcho` value, or the plaintext of an
  `ssm-secure` / `secretsmanager` reference, in a property the template does
  not set, and state holds that copy only as `***`. This includes a property
  the template REMOVED while it held a secret, whose value AWS keeps: it stays
  `***` until the template sets the property again. CloudFormation does not
  compare a property the template does not set either.
- **`derivedSecret`**: state holds `***` for a value an intrinsic derived from
  a secret (an `Fn::Split` piece, an `Fn::Base64` encoding) or imported from
  another stack's secret output, which no
  `{{resolve:...}}` string can stand for. See
  [Redacted (`NoEcho`) baselines](cli-drift-secrets.md#redacted-noecho-baselines).
- **`secretInRecord`**: state holds a name or a value that the comparison needs
  only as a secret reference or `***`, such as the name of a global table
  replica's index. A warning names the property.

In every case every other property of the resource is compared. When the value
is one part of a longer string, the rest of that string is not compared either.

### When a secret reference cannot be resolved

A secret reference that cdkd tries to resolve and cannot is reported as a
warning, and the resource's secret properties are not compared. The usual
reasons are:

- the role lacks `secretsmanager:GetSecretValue` or `ssm:GetParameter`;
- the secret was deleted;
- the reference points at another region.

## Clearing a baseline refusal

A baseline refusal is the `baselineRefused` cause above: a `cdkd import`
declined to record the snapshot of a resource. Until the refusal is cleared, drift
does not compare the resource, and `--accept` and `--revert` both decline it.
The resource has no trustworthy snapshot to accept into or revert to, and
comparing it could print a decrypted secret.

cdkd tells you the fix for the specific resource in three places: the `!` line
in the report, the `--accept` / `--revert` refusal, and
[`cdkd state show`](cli-state.md#cdkd-state-show). The fix depends on why the
import declined.

### The import could not place the secret redaction

The resource's recorded properties did not let cdkd work out where the secret
values sit. Deploy a change to that resource. A deploy that changes nothing
does not clear the refusal.

### The resource reads a template parameter cdkd could not prove

The resource uses a template parameter, and cdkd could not prove which value
the parameter had when the resource was deployed. Three things clear it:

- replacing the resource;
- importing it again while a CloudFormation stack exists that can prove the
  value;
- deploying a template that no longer reads the parameter there, then
  [accepting the refusal yourself](cli-state-writing.md#accepting-a-refused-baseline).

An update in place keeps the refusal.

### The record has no reason

An older cdkd recorded the refusal without saying why. Treat it like the first
case, unless the resource reads a template parameter. Then treat it like the
second.

The full rules are in
[the drift baseline an import records](import-after.md#the-drift-baseline-an-import-records).

### Stacks imported before refusals were recorded

A cdkd release older than state schema v10 did not record refusals at all. A
stack it imported is still compared, because nothing marks its resources.

`cdkd drift` warns about such a stack, naming the stack and the resources that
have no snapshot. The warning stops after any later write to the state file,
but the records are not fixed by that write. To fix them, run `cdkd import`
for the stack again.

## What is not reported as drift

Some differences between state and AWS are expected, and drift leaves them out
of the report.

| Difference | Why drift ignores it |
| --- | --- |
| A key your template did not declare, recorded empty or left out because it was unset, now empty, at the schema default, or written by another resource | It is still unset, or another resource owns it. |
| A NAT gateway's secondary private IP addresses when you specify only `SecondaryPrivateIpAddressCount` | AWS chooses the addresses. Drift compares the count and Cloud Control restores it on `--revert`. |
| A NAT gateway's secondary address count when you specify only `SecondaryPrivateIpAddresses` | Drift compares the addresses you specified and Cloud Control restores them on `--revert`. |
| A tag whose key starts with `aws:` | CDK and AWS add these. |
| A change made outside cdkd to a property that the type's CloudFormation schema lists as write-only, on a resource managed through Cloud Control, such as the `AccessString` of an ElastiCache user or the `LaunchTemplateData` of a launch template | Cloud Control does not return it, so cdkd cannot compare it. CloudFormation drift detection leaves it out too. |
| A Network Load Balancer's `EnforceSecurityGroupInboundRulesOnPrivateLinkTraffic` missing on one side and `on` on the other | `on` is the default, and AWS returns it only while an endpoint service uses the load balancer. `off` is always reported. |
| An ELBv2 attribute AWS stopped returning | AWS changes that set on its own. |
| A name with the stack-name prefix | It is the same name. |
| An IAM user's `PasswordResetRequired` cleared where the template sets `true` | IAM clears it when the user sets a new password at sign-in. The reverse is still drift. |
| An IAM user's `PasswordResetRequired` where the template's `LoginProfile` does not set it | The template does not manage it: a deploy leaves it as it is, as CloudFormation does, and IAM clears it at sign-in. |
| An allow-all IPv6 egress rule (`::/0`, no description) on a security group that allows all IPv4 egress (the CDK `allowAllOutbound` default) and declares no IPv6 range, prefix list or ICMPv6 rule for egress | AWS adds the rule by itself when the group's VPC gains an IPv6 block. CloudFormation leaves it too. `--revert` keeps it. |
| A Glue view's SQL in a representation other than `SPARK`, and every `ValidationConnection` | AWS returns an `ATHENA` view's SQL rewritten and no connection. `--revert` leaves such a view as it is, and refuses to put back one whose definition drifted. |

### Keys recorded empty

When cdkd recorded a key as empty (`[]`, `{}` or `null`) and your template
never declared it, a later value there is drift, as for a key the read left
out because it was unset ([cdkd drift](cli-drift.md#what-drift-compares)): a
tag added to an untagged queue, a website or access logging turned on for a
bucket, or a dead-letter queue attached to a queue. It is not drift when the
value is still empty, the schema's own default, made only of read-only members
or of AWS service tags, or when the key is one that another resource type
writes onto this one (such as a cluster's `CapacityProviders` or a topic's
`Subscription`), wherever that resource lives. An OpenSearch or Elasticsearch
domain's `AccessPolicies` is not compared either while the stack holds the
custom resource CDK's `accessPolicies` creates for that domain. On a resource cdkd manages through
its own SDK code, only the properties that type's read reports whenever they
are set are compared this way; on one managed through Cloud Control, the
properties of the type's schema.

`cdkd drift --revert` writes the recorded empty value back, as it does for any
recorded property, and the re-read after the revert checks that AWS took it.
It does not revert such a key while a custom resource of the stack depends on
the resource, or one of another stack in the same state bucket and region
contains its physical id or a recorded ARN ([when another resource may manage a property](cli-drift-accept-revert.md#when-another-resource-may-manage-a-property)).

A later `cdkd deploy` that updates the resource in place, or a rollback that
reverts it, can read such a key with another writer's value. That key is not
compared while your template does not declare it, so removing the writer
later (a CodeDeploy deployment group, a capacity provider, a `SubnetCidrBlock`)
is not drift, and `cdkd drift --revert` does not write its value back.
CloudFormation does not compare such keys either. A key that was left out of
the first reading counts only when another resource type writes it onto this
one; any other key that appears there (a default AWS applies because of the
update itself) is compared from then on. A snapshot an older cdkd recorded with
the writer's value is cleared by `cdkd drift --accept` once the writer is gone.

A security group's ingress rules are compared even when your template declares
none on the group itself. A rule that a separate `AWS::EC2::SecurityGroupIngress`
of any stack in the same state bucket and region declares is left out, and any
other rule, such as one added in the console, is drift.
`cdkd drift --revert` removes it, except in the cases below. That can include a
rule cdkd left in AWS because its resource has `DeletionPolicy: Retain` and a
deploy that did not change the group dropped it from the template: no stack
declares it any more. If you want to keep it, record it with
`cdkd drift --accept`.

The rules are not compared while a resource in the bucket may write one that
cdkd cannot recognize:

- a separate rule that names its group, or its source group, by name instead of
  id, or whose group is recorded as a secret reference
- a separate rule with two sources (`CidrIp` and `CidrIpv6`), which AWS holds
  as two rules, or with ports on a protocol other than TCP, UDP, ICMP or all
  traffic
- an EMR cluster that manages the group, because EMR adds its own rules

Where such a resource appears after cdkd recorded a rule in its snapshot, the
list can still be compared, and then `--revert` leaves the whole group as it
is. It does the same when a custom resource depends on the group, names it or
holds a secret reference, when the state of another stack cannot be read, and
when a separate rule names a group that cdkd manages through Cloud Control
and the revert sends the list of that rule's direction (ingress or egress),
which Cloud Control can only replace whole. Cloud Control sends the ingress
list along with any change other than `Tags`, so an egress revert counts as
sending it.

A key your template did not declare is still compared when cdkd recorded a
real value for it, such as a default AWS applied. An IAM role's, user's or
group's `ManagedPolicyArns`, `Policies`, `PermissionsBoundary` and `Groups`
are compared even when recorded empty, by their own rule;
[cdkd drift](cli-drift.md) describes how.

These keys are compared even when they were recorded empty, outside the rule
above: a value added to one of them outside cdkd is drift, and
`cdkd drift --revert` clears it again:

| Resource type | Keys compared even when recorded empty |
| --- | --- |
| `AWS::BedrockAgentCore::Runtime` | `FilesystemConfigurations`, `HooksConfiguration`, `RequestHeaderConfiguration`, `ResourceConfigurations` |
| `AWS::CloudWatch::Alarm` | `Metrics` |

A value added there is drift only when cdkd's recorded snapshot carries the
key. A runtime last deployed by an older cdkd may not have `HooksConfiguration`
or `ResourceConfigurations` in its snapshot; run
[`cdkd state refresh-observed`](cli-state-writing.md#cdkd-state-refresh-observed)
or redeploy to record them.

### Tags

Tags with an `aws:` prefix, such as `aws:cdk:path`, are added by CDK and AWS
and are not part of your `Tags`. Your own tags are compared for every type
drift can read, in a stable order, so reordering tags is not drift. Inline
policies on an IAM Role, User or Group are compared too.

### Names prefixed with the stack name

On a stack deployed with `--prefix-user-supplied-names`, cdkd puts the stack
name in front of the names you supply. State holds `my-role` and AWS holds
`MyStack-my-role`, and drift treats them as the same name.

The rule covers an IAM Role, User, Group, InstanceProfile or ManagedPolicy,
and an ELBv2 LoadBalancer or TargetGroup. A live name that cdkd would not
derive from the template's name is still reported.

### ELBv2 attributes AWS stops or starts reporting

`LoadBalancerAttributes`, `TargetGroupAttributes` and `ListenerAttributes` are
recorded in full in a snapshot, including keys your template never declared.
Without a snapshot, drift compares just the keys you declared, and the table
below does not apply. AWS sometimes
stops or starts returning a key, such as `ddos_protection.syn_cookie.mode` on
an ALB.

| Case | `cdkd drift` | `--revert` |
| --- | --- | --- |
| An undeclared key in state, absent from AWS | Not reported | Does not write it back |
| A key AWS returns that state lacks | Reported | Leaves the live value, and warns |
| A declared key that changes or disappears | Reported | Writes the recorded value |
| A changed value on a key both sides hold | Reported | Writes the recorded value |

The second row is reported because cdkd cannot tell a key AWS started
returning from a value someone set. If the live value is what you expect, run
`cdkd drift --accept` to record it. Otherwise declare the value in your
template and deploy.

## Related

- [`cdkd drift`](cli-drift.md): the report, the exit codes and the options
- [cdkd drift: secrets and redacted values](cli-drift-secrets.md): the causes that involve a secret
- [cdkd drift: JSON output](cli-drift-json.md): the `notCompared` array
- [Import Existing Resources](import.md): what `cdkd import` records for drift
- [cdkd drift internals](cli-drift-internals.md): the rules behind the edge cases
