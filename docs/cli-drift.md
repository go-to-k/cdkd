---
title: cdkd drift
description: "Detect differences between cdkd state and live AWS resources, then accept or revert them."
---

# cdkd drift

`cdkd drift` finds changes that were made to your resources outside cdkd, such
as an edit in the AWS console or a resource someone deleted. It reads every
resource cdkd manages back from AWS and reports where AWS no longer matches
what cdkd recorded at the last deploy. With `--accept` or `--revert`, the same
command resolves what it found.

```bash
# the single stack in state
cdkd drift

# one stack by name, with its nested stacks
cdkd drift MyStack

# every stack in the state bucket
cdkd drift --all

# disambiguate a multi-region name
cdkd drift MyStack --stack-region us-east-1

# machine-readable, for CI gating
cdkd drift --all --json

# state <- AWS (catch up to a console edit)
cdkd drift MyStack --accept --yes

# AWS <- state (undo a console edit)
cdkd drift MyStack --revert --yes

# preview either resolution
cdkd drift MyStack --revert --dry-run
```

`cdkd drift` works from cdkd state alone. It never synthesizes the CDK app, so
it takes no `--app` and runs without the app's source code.

## What drift compares

Drift compares two things: what cdkd state says each resource looks like, and
what AWS says it looks like now.

```text diagram=drift-compares
 cdkd state (S3)                 Live AWS
 the values AWS reported         a fresh read of each resource
 at the last deploy
            │                              │
            └──────────────┬───────────────┘
                           ▼
                       cdkd drift
            compares the keys state records
                           │
                           ▼
  clean / drifted / deleted / not compared / drift unknown
```

cdkd does not deploy through CloudFormation, so CloudFormation's own drift
detection has nothing to inspect. `cdkd drift` takes its place. The other
comparison cdkd offers is [`cdkd diff`](cli-diff.md), which compares your CDK
app with state and does not look at AWS.

The state side of the comparison is a snapshot. When cdkd deploys a resource,
it reads the resource back from AWS and stores what AWS returned. Because the
snapshot holds every property AWS reported, drift catches a console change to
a property you never set in your CDK code.

A read often leaves out a property that was never set, so the snapshot has
no key for it. To still catch a console change that sets one, cdkd records
which properties the read left out: on a resource managed through Cloud
Control, the properties of the type's schema; on one cdkd manages through its
own SDK code, the properties that resource type's read reports whenever they
are set. When AWS later reports a value for one of them, drift reports it,
unless the value is empty, the schema's default, or owned by another resource
([what is not reported](cli-drift-not-compared.md#keys-recorded-empty)). A
property the read recorded empty, such as an untagged resource's `Tags: []` or
a bucket's `WebsiteConfiguration: {}`, is compared the same way. A
resource recorded by a cdkd version before this list existed gets it on its
next deploy that changes it, or from `cdkd state refresh-observed`, which also
takes what AWS holds at that moment as the snapshot: only later changes are
caught. The same holds for the `Tags` of an IAM user and of a VPC, subnet,
internet gateway, NAT gateway, route table, network ACL or Elastic IP, which
the list includes from this version. How `--revert` handles such a property is in
[cdkd drift: accept and revert in detail](cli-drift-accept-revert.md#a-property-that-was-not-set-at-deploy-time).

A release can also start reading a block the read used to leave out, such as a
Glue view's `ViewDefinition` or a Glue connection's
`AuthenticationConfiguration`. A snapshot taken before that compares the block
with what AWS holds now, so it is not reported as added. A change to the block
is caught once the snapshot is taken again: on the next deploy that changes the
resource, or at once with `cdkd state refresh-observed`.

A top-level property your app declares is compared even when the snapshot has no
key for it, because the cdkd version that took it did not read that property
yet, such as a REST API method's `ApiKeyRequired`. Drift then compares it with
the value your app declares, as it does for a resource without a snapshot, and
the next snapshot keeps a difference reported. A read-only property that only an
older version's snapshot holds is not reported as removed.

One case stays unreported: such a property that AWS no longer returns at all, for
example when every tag was deleted by hand. A removal that `--accept` recorded in
an older version looks the same in state. The next deploy that changes the
property puts it right.

A snapshot taken after AWS was already changed out of band keeps that change
visible. When cdkd records a snapshot for a property it did not just write
(a deploy that updates other properties of the resource, the next deploy after
a failed or interrupted one left a resource without a snapshot, `cdkd import`,
`cdkd state refresh-observed`, a rollback, for the properties it did not send or that AWS reported done but
did not apply), each property your app declares where AWS differs from what
cdkd recorded keeps cdkd's value in the snapshot, so drift reports it and
`--revert` restores it. That includes a member only AWS holds in a map or a list
you declare, such as a Lambda environment variable. The same holds inside a
property the deploy or rollback changed, for the members it left alone: after a
deploy that changes one stage variable, another one changed out of band is still
reported. Two kinds of member are not: one AWS may add by itself, such as a load
balancer attribute, and a setting the template leaves out of a block the deploy
or rollback changed. A value the same deploy or
rollback moved is not kept that way where AWS shows it under a second property,
as it shows a global table's table-level read limit under `Replicas`, and a Classic
Load Balancer's policy under the listener that uses it. A deploy or
a rollback also keeps what the snapshot had at an undeclared property that decides who has
access: the policies, permissions boundary and groups of an IAM role, user or
group, a security group's rules, a resource policy, and the public access
settings of a bucket, subnet or database; and at the policy lists of a Classic Load
Balancer. For any other property your app does
not declare, it takes what AWS holds then, because AWS moves some of them itself
(an Auto Scaling group's `DesiredCapacity`). A setting only the failed deploy declared is
the exception: where a rollback could not put it back, the snapshot keeps what it
had before that deploy, so drift reports the setting. A rollback also keeps
reporting a difference drift reported before it, at a property that neither the
failed deploy nor the restored template declares.

A mode switched outside cdkd, such as a DynamoDB table moved to on-demand
billing, stays one difference after a deploy of another property: the snapshot
keeps the settings of the mode your template names and takes none that exist only
in the other mode. Snapshots an older version recorded with both are read the
same way.

AWS can apply an update after the deploy returns: a database's instance class,
or any update under `--no-wait`. The snapshot holds the value the deploy or
rollback sent, not the old one AWS still shows. Drift reports the difference
until AWS has applied the value, and nothing after that. In these cases the
snapshot can keep the old value: a string or block your app declares for the
first time (AWS often spells it another way), a property your app no longer
declares, and, for most types, a list declared for the first time or a value sent
over one you took with `--accept`. For a resource deployed through Cloud Control,
the deploy warns that AWS has not applied the value yet. If drift reports your own
deploy, use `--accept`, not `--revert`.

`--revert` refuses a property while AWS holds the value your app declares for it,
since a revert would undo the deploy: it names the property, exits 2, and still
tries the other drifted properties. That includes a value you took with `--accept`
that AWS has since changed back to your app's value. It also refuses a property your
app no longer declares when the deploy's read still showed it and AWS no longer holds it.
Values are compared the way drift compares them, including the spellings a resource
type folds itself; a load balancer, listener or target group attribute list is compared
per attribute. A masked value is never compared; the other members of its property still are.

When the read right after a deploy did not show what the deploy sent (AWS spells the
value another way, or had not applied it yet), `--revert` refuses that property once
drift reports it, and marks it so the next `cdkd deploy` sends your app's value again.
`--accept` keeps AWS's value instead. `--revert --dry-run` names the refusal and marks
nothing.

When that read still showed a value for a property the deploy removed, such as the
default AWS reports for it, `--revert` removes the property again, as the deploy did,
instead of sending the recorded value. If AWS then holds another value than the recorded
one, the run says so and exits 2; `--accept` records what AWS holds.

cdkd does this only where CloudFormation is measured to reset the property when a
template drops it. It refuses and marks the property as above:

- for a resource deployed through Cloud Control;
- when CloudFormation keeps the property, refuses to remove it, or nobody has measured it
  (a table's `BillingMode` is removed again only while the template sets
  `ProvisionedThroughput`);
- when the snapshot holds a list, a map such as environment variables, or a policy
  document there, whose entries something else may have added;
- for a property that cannot change without a replacement, or holds a member that cannot;
- for tags, IAM grants, a masked value, a property the resource type cannot reset, and one
  another resource can write, such as a security group's rules or a table's autoscaled
  capacity.

A deploy or a rollback that changes a list of managed policies, inline policies,
groups or security group rules sends only its own changes, so a member added
outside cdkd is still attached afterwards. Such a member stays out of the
snapshot, whatever was sent: drift reports it, and `--revert` removes it. A
member that your template, the earlier snapshot or another resource accounts for
is not reported, and neither is one in a list that holds a masked or unresolved
name, which takes what AWS holds. The `Roles`, `Users` and `Groups` your
template sets on a managed policy work the same way. IAM names and policy ARNs
are compared ignoring case, as AWS does. A member a newer cdkd starts to read inside a block you declare
looks the same as one added by hand, so it stays reported until `--accept`.

If a comparison fails and cdkd has no earlier value to
keep, it warns with the resource's name. `--accept` is the exception: it takes
what AWS holds. A value recorded
that way after a failed deploy stays recorded when you then run `cdkd rollback`.

Some resources have no snapshot, for example one deployed with
`--no-capture-observed-state`. For those, drift compares against the
properties from your template, so it only catches changes to properties you
did set. A key added inside an object you set is not compared either, with one
exception: a policy document whose service returns it with no key of its own.
These are `PolicyDocument` on `AWS::IAM::Policy`, `AWS::IAM::ManagedPolicy`,
`AWS::IAM::RolePolicy`, `AWS::IAM::UserPolicy`, `AWS::IAM::GroupPolicy`,
`AWS::S3::BucketPolicy`, `AWS::SQS::QueuePolicy` and `AWS::SNS::TopicPolicy`,
`AssumeRolePolicyDocument` on `AWS::IAM::Role`, `KeyPolicy` on `AWS::KMS::Key`,
`ResourcePolicy` on `AWS::SecretsManager::ResourcePolicy`, and the resource
policies of `AWS::ECR::Repository`, `AWS::EFS::FileSystem`,
`AWS::Events::EventBus`, `AWS::EC2::VPCEndpoint`, `AWS::Logs::LogGroup`,
`AWS::Logs::DeliveryDestination`, `AWS::OpenSearchService::Domain` and
`AWS::DynamoDB::Table` (the table's and its stream's). A key only AWS
holds there, such as a `Condition` added to a single-object `Statement`, is
reported as drift. Some of these services return a single-object `Statement`
as a one-element list, and drift treats the two forms as the same value.
Inside a statement, drift also treats as one value the other spellings these
services return for what was sent: a one-element `Action`, `Resource` or
principal list and its single value, an account id under `Principal.AWS` and
its `arn:aws:iam::<id>:root`, `Effect` in another case, and a `Condition`
number or boolean and its string (`1.2` and `"1.2"`). A changed order, a
changed `Sid`, and a single `Condition` value against a one-element list are
still reported. They
also write `Version: 2008-10-17` into a document that omits `Version`, which is
what the omission means, so drift does not report that either. A live
`2012-10-17` against a template without `Version` is reported. EFS adds the file
system's own ARN as `Resource` to a statement without one, and drift does not
report that.

Without a snapshot, an empty list AWS adds to a list element is not drift on any
type, such as `Configurations: []` on an EMR Serverless application's
`RuntimeConfiguration`.

On any type, with or without a snapshot, a property you set to an empty list or
`''` that the read leaves out is not drift, such as `Tags: []` on an IAM user.
A key of a map still counts: an environment variable set to `''` and then
removed in AWS is reported.

For the types cdkd has measured, a value AWS only writes differently is not
drift either, with or without a snapshot:

- a member AWS fills in on a list element with its default, such as
  `BucketKeyEnabled: false` on a bucket encryption rule, `Essential: true` on
  an ECS container or `Type: PLAINTEXT` on a CodeBuild environment variable
- a value AWS picks for a list element that leaves it out: the start time of a
  DLM schedule, the Availability Zone of a load balancer target, the id of an
  S3 replication or S3 Express lifecycle rule, the file system an EFS
  replication creates, the volumes of an EMR instance fleet, the version of a
  document an SSM document requires, and the launch template name or id an Auto
  Scaling override leaves out. With a snapshot, a later change of it is reported,
  except where the change is a deploy's or a rollback's own: DLM picks the start
  time again on every update that leaves it out
- a member AWS fills in with its default only on the first update of a resource,
  so a snapshot taken after the create lacks it: `PropagateTags: NONE` on a
  capacity provider for ECS Managed Instances
- a list AWS returns in its own order, such as the scopes of a Cognito app
  client or the headers of a CloudFront cache policy
- a value in another letter case, such as an SES event type or the `RuleAction`
  of a network ACL entry
- a member you set to an empty object that the read leaves out, such as
  `DeadLetterConfig: {}` on a Lambda function, a 0 it leaves out, such as the
  backup retention of an FSx for ONTAP file system, or a setting declared off,
  such as `SSESpecification: { SSEEnabled: false }` on a DynamoDB table.
  A value put there later is reported.
- a property you set to an empty value that AWS reads back as its default: the
  `EncryptionKey` of a CodeBuild project, the `ClusterSettings` of an ECS cluster,
  the `Policies` of an SSM parameter
- the attributes AWS adds to a Cognito user pool's `Schema`, the features it
  adds to a GuardDuty detector and the settings it adds to the MariaDB audit
  option of an RDS option group, while each holds its default
- a name AWS stores in lower case (an ElastiCache subnet group, an RDS proxy)
  or a DNS name it ends with a dot (a hosted zone, also in lower case, and a
  Resolver rule), and an IPv6
  address a WAF IP set returns written out in full
- a number or boolean you set in a map AWS stores as text, such as
  `PollForSourceChanges: false` in a CodePipeline action's `Configuration`
  read back as `"false"`, or a Neptune parameter group's `Parameters`
- a version you set by its leading numbers, such as an RDS `EngineVersion` of
  `15` read back as `15.17`; `15.4` read back as `15.17` is reported
- the tags of a Glue resource, which you set as a map and AWS returns as a list
- a name where AWS returns the ARN, or the reverse, when both are the same
  resource in the same account and Region: the cluster and task definition of an
  ECS service, the function of a Lambda alias or function URL, the encryption
  key of a CodeBuild project, the target of a KMS alias, the instance profile
  of an EC2 instance and the role of a Glue crawler
- the revision an ECS service runs when its `TaskDefinition` names only the
  family

An ARN in another account or Region is reported, and so is a filled-in member
that no longer holds the default. For the buckets and log groups of a Security
Agent space AWS returns only names, so those compare by name. Without a snapshot, the attribute lists of a
load balancer, listener and target group compare only the keys you set.

Without a snapshot, a property you set that AWS never returns is not compared
either, such as the `Comment` of a record set or the `Tags` of a virtual MFA
device. If AWS does return a value there, it is compared.

Two more are reported because the read cannot show whether the value is yours.
`cdkd drift --accept` clears them; `cdkd state refresh-observed` and an ordinary
deploy do not:

- a state machine whose template names its definition by `DefinitionS3Location`
- a KMS alias whose template names a multi-Region key by ARN: every Region's
  replica has the same key id

AWS Glue returns the SQL of a `SPARK` view only to a Lake Formation
administrator. For any other caller drift does not compare it, and `--revert`
never overwrites it. When a snapshot lacks the SQL, drift compares it with the
deployed text, unless that text holds a dynamic reference or a `NoEcho` value.

You can record a snapshot without redeploying:

```bash
cdkd state refresh-observed MyStack
```

When the read right after a deploy created or updated a resource failed, or
the deploy itself failed before recording that snapshot (a failed
`--no-rollback` deploy, for example), drift reports the resource as not
compared
([`captureMissed`](cli-drift-not-compared.md#capturemissed-the-read-after-a-deploy-failed))
instead of clean, until `cdkd state refresh-observed` or the next deploy takes
one. When only one of the calls that read a resource failed, drift names the
properties it returns as not compared
([`propertyNotRead`](cli-drift-not-compared.md#propertynotread-aws-did-not-return-a-property)).

An update can report success without AWS taking a value: Cloud Map keeps a
service's `DnsConfig.RoutingPolicy`, as CloudFormation does. When the read right
after the update still matches the previous snapshot at a property
the update changed, the previous value matched it there (or the update added
a number or boolean property and the snapshot held AWS's value for it), and the
new value does not, the deploy warns and records the property as unsettled. An
added string, object or list property is not recorded: AWS may already hold
it in another spelling (an RDS `EngineVersion` of `8.0` read back as
`8.0.35`). Drift compares an
unsettled property against the value in state instead, and reports it drifted
until AWS holds that value, `--accept` records what AWS holds, or a later
deploy applies it (each deploy sends it again). `--revert` sends the value once
more, and exits 2 and keeps the property unsettled if AWS still does not hold it.
With a snapshot that holds AWS's value (an older cdkd took it, or the resource is
deployed through Cloud Control), `--revert` refuses the property and exits 2, but
still tries the other drifted properties. A Cloud Control update whose read
right after it still shows the previous value keeps that value in state and
records the property as unsettled; once AWS applies the sent value, drift
reports it, and `--revert` refuses the property and exits 2, since a revert
would undo the deploy: `cdkd deploy` sends the template's value again,
`--accept` records what AWS holds. A removed property, a value
holding a dynamic reference or a mask, and a property the read cannot return
are never recorded this way. Neither is one the provider reports AWS is
still applying, nor any under `--no-wait`: the snapshot holds the sent value
instead. If the template spells a value that AWS stores in
another form, use AWS's form.

CloudWatch Logs returns a resource policy's lists in a different order from
one read to the next: `PolicyDocument` on `AWS::Logs::ResourcePolicy` (a JSON
string) and `ResourcePolicyDocument` on `AWS::Logs::LogGroup`. Drift compares
each as a document in which the values of `Action`,
`NotAction`, `Resource`, `NotResource`, each principal key and each `Condition`
key are sets, so a reorder is not reported. An added or removed value, a
duplicated one and a changed statement order are still reported.

A property whose value is a JSON object or array written as a string (an ECR
lifecycle policy, a policy document on many types) is compared by its content,
as CloudFormation's drift detection does: the same document with other
whitespace or another key order is not reported, and neither is a string on
one side and the same document as an object on the other (an ECS lifecycle
hook's `HookDetails` written as a string reads back as an object). A YAML text
is compared by its content only with an object, as for `Content` of
`AWS::SSM::Document`. A changed value or a changed list order is reported.

S3 metrics and inventory configurations on both general purpose and
directory buckets are compared by ID regardless of their order. The same
applies to analytics and Intelligent-Tiering on general purpose buckets.
The order of inventory `OptionalFields` is preserved. Bucket strings,
including lifecycle filters on S3 on Outposts, are literal. For example,
the prefixes `[2024]` and `[ 2024 ]` select different object keys.

An older cdkd may have recorded a successful update as unconfirmed because
AWS returned a list in a different order. If the list is now known to be
unordered and the saved read confirms the whole property, `--revert` can
restore it after a manual edit. For example, it can restore an entry removed
from an EC2 prefix list without changing the prefix list ID.

Drift compares only the properties that state records. Fields AWS manages and
cdkd never stored, such as timestamps and generated identifiers, are ignored.
For a resource read through Cloud Control, the snapshot does record the
resource type's read-only fields (an `AWS::Location::Tracker`'s `UpdateTime`,
for example). Drift ignores every field the type's registry schema marks
read-only unless your template sets it, so `--revert` never tries to write one
back. Reading the schema needs `cloudformation:DescribeType`; without it, cdkd
answers from the schema snapshot it ships, and a type registered after that
snapshot has those fields compared.

A read-only field inside the elements of a list (each rule's `Status` in an
`AWS::Route53Resolver::FirewallRuleGroup`'s `FirewallRules`) is ignored the
same way, on any route and from the shipped snapshot, unless an element of
your template sets it. So is a list-element field AWS fills with a measured
default when your template omits it (each rule's
`FirewallDomainRedirectionAction: INSPECT_REDIRECTION_DOMAIN`); any other value
there is compared. A changed field you declared in the same element is still
drift.

Secrets Manager reads a rotation schedule set as `rate(N days)` (CDK's
`automaticallyAfter`) back with `AutomaticallyAfterDays: N` as well, but
accepts only one of the two in a request. Drift ignores that echo beside the
expression, and `--revert` sends the expression alone. Likewise, a recurring
Auto Scaling scheduled action reads back its next run as `StartTime`, which
AWS advances after every run: when your template sets no `StartTime`, drift
ignores it and `--revert` lets AWS compute it.

For a resource managed through Cloud Control, a read never returns a
write-only value, so `--revert` generally sends the template's declared
values. The exception is a field AWS keeps when an update leaves it out, and
acts on or refuses when it is sent again, such as a Lambda function's `Code` or
a Fargate Batch compute environment's `ReplaceComputeEnvironment`: a revert
leaves it out as a deploy does, and sends it only when it also reverts a
property the field goes with (a Lambda function's `Architectures`). For a field
AWS does not keep when it is left out, omitting it would apply the field's
default or make the update fail:

- a rotation schedule's `RotateImmediatelyOnUpdate: false` would become `true`
  and rotate the secret;
- an EventBridge connection's `AuthParameters` would arrive without its API key,
  and the update would fail.

Only the write-only fields come from the template. The rest of a property such
as `AuthParameters` is reverted to the recorded state, including a value you
took with `--accept`. The plan lists those properties on a line starting
`+ also sends the template's write-only fields of`.

Some fields are readable, but Cloud Control reads them back as a placeholder,
such as a Verified Access trust provider's `OidcOptions.ClientSecret`, which
reads back as `REDACTED`. Drift never compares such a field, since AWS never
shows its value, and `--revert` sends the template's value there, as for a
write-only field.

A resource cdkd updates through its own provider gets the same for a nested
write-only field the provider cannot read back, such as an
`authenticate-oidc` listener action's `ClientSecret`, which `ModifyListener`
requires. Only that field comes from the template, on a line starting
`+ fills in the template's write-only fields of`. A list item or object that is
not the template's (an `--accept`ed different destination) is sent as read,
with a warning.

A Lambda function's source key (`Code.SourceKMSKeyArn`) and `Architectures`
change only with a code upload, which a read never returns for a ZIP function.
Their revert sends the template's code (its S3 object or inline code) with the
recorded key. With a recorded snapshot of the function, the template's code is
used only while the function's read `Code` is the template's: when no key is
live, or a different key was taken with `--accept`, the revert has no code to
send and refuses that function before any AWS write; `--accept` keeps what it
holds. A function recorded without a snapshot compares against the template,
whose whole `Code` the revert sends.

To know which fields are write-only, cdkd reads the type's schema
(`cloudformation:DescribeType`). When that read fails twice, for example under
heavy throttling or without the permission, cdkd warns and takes the fields from
its committed snapshot of the public CloudFormation registry schemas. Only a type
the snapshot does not carry is not reverted: the plan and the run say so, and the
run exits `2`. Re-run the revert.

A value that holds a dynamic reference (`{{resolve:...}}`) is sent resolved and
stays masked in the output. When cdkd cannot resolve it, it warns and sends
nothing for that property. When the field sits in a list whose items cannot be
matched to the template's one by one, cdkd warns and sends the template's whole
list, as a deploy does.

A field that Cloud Control refuses to receive again after creation is not sent.

Drift never compares a bucket's `NotificationConfiguration` unless your
template sets it on the bucket itself. CDK's `bucket.addEventNotification(...)`
does not set it. A `Custom::S3BucketNotifications` resource writes it after the
bucket is created, and that custom resource can be in another stack (for
example `s3.Bucket.fromBucketName(...).addEventNotification(...)`), or another
tool can write it. So drift does not report those notifications, and `--revert`
and `--accept` leave the live notifications alone. CloudFormation's drift
detection does not compare that property either, because the template does not
set it on the bucket. As in CloudFormation, a console edit to those
notifications is not reported.

When your template sets no `Policy` on an `AWS::Events::EventBus`, drift
compares the bus's policy by statement. A statement that an
`AWS::Events::EventBusPolicy` resource (CDK's `bus.addToResourcePolicy(...)`) of
any stack in the same state bucket and region writes is compared on that
resource, not on the bus. Any other statement, such as one added with
`aws events put-permission`, is drift on the bus, and `--revert` removes it by
its `Sid`. `--revert` refuses a statement that has no `Sid`, or that differs from
the one recorded under the same `Sid`, any on a bus cdkd manages through
Cloud Control, and a `Deny` on a bus with no recorded statement: writing the whole policy could undo what
another writer puts there. A statement that a removed resource left behind through `DeletionPolicy:
Retain` counts as added unless the snapshot of an earlier cdkd holds it, and is
shown as AWS holds it; keep it with `--accept`. A statement in the bus's
snapshot that AWS no longer holds is not reported. The policy is not compared
while an `AWS::Events::EventBusPolicy` of the bus holds a secret reference or a
redacted value, or when the bus has no snapshot. Once such a resource is gone
or holds a plain value, a statement you accepted before can be reported again.

An `AWS::AccessAnalyzer::Analyzer` whose template lists no `ArchiveRules` is
compared by rule name in the same way: a rule no `AWS::AccessAnalyzer::ArchiveRule`
of any stack in the same state bucket and region creates is drift, because it
hides findings, and `--revert` deletes it.

An RDS, DocumentDB or Neptune global cluster can start empty and gain a
primary when a DB cluster joins it. Drift compares `SourceDBClusterIdentifier`
only if the template sets it on the global cluster. Otherwise, a change of
primary is not reported and `--revert` leaves the membership alone.

An `AWS::RDS::DBInstance` in a DB cluster cannot change what the cluster manages:
security groups, backup retention and window, deletion protection, IAM
authentication, engine version, storage, port, network type, log exports,
Database Insights mode, the managed master secret and a Performance Insights
retention set on the cluster. AWS still reports the
cluster's value of several of them on the instance. When the cluster is in the
same stack, drift reports a change of one on the cluster, where `--revert`
restores it, and leaves it out of the instance unless the template sets it there.
A changed KMS key of the managed master secret is reported but not reverted.
If the cluster cannot be read, it is listed as not compared. The run then exits 2,
or 1 when something else drifted; `--revert` with nothing to revert says that the
comparison is incomplete and exits 0, as for any resource it could not compare.
When the cluster is in another stack, or cdkd does not manage it, drift reports
the change on the instance; `--revert` refuses it there and names the cluster, so
change it back on the cluster. The same applies when the cluster's record holds no baseline value for the
setting. An instance that AWS reports outside any cluster, such as one restored
from a snapshot, is compared as usual, even if its template names a cluster.
What an instance can set for itself, such as its class, parameter group or
promotion tier, is compared as usual too, and so is Enhanced Monitoring, which can
also be managed on the cluster. RDS shows `AutoMinorVersionUpgrade` on a cluster as on only when all its
instances have it on. `--revert` therefore leaves the cluster's own value to you.
It reverts an instance's, and says so if that changed the cluster of the same stack
away from its recorded value.

An `AWS::CodeDeploy::DeploymentGroup`'s `Deployment` is compared only if the
template sets it. AWS reports the group's last deployment there, so every
CodeDeploy deployment, including the one `--update-policy` starts for a Lambda
alias, would otherwise read as drift. CloudFormation's drift detection does not
report it either. An IoT Wireless device's or gateway's `LastUplinkReceivedAt`,
which AWS sets when the device sends data, is skipped the same way.

An ECR repository's `RepositoryPolicyText` is compared only when your template
sets it on the `AWS::ECR::Repository`. Lambda can write a repository policy
itself when a function pulls its image from the repository, so drift does not
read a policy your template does not declare, and `--revert` and `--accept`
leave it alone.

A policy added outside the stack to an `AWS::DynamoDB::GlobalTable` replica or
its stream, an `AWS::EC2::VPCEndpoint` or an `AWS::Logs::LogGroup`, is drift when your template
declares none, and `--revert` removes it. A baseline recorded before cdkd read
these policies says nothing about them: they are compared once the next update
or `cdkd state refresh-observed` records one. After such an update, a policy that
was already there is reported as added. The statement AWS adds to a log group's
policy when a service delivers logs to it (`AWSLogDeliveryWrite…`) is not drift,
and a revert keeps it.

An on-demand read limit (`ReadOnDemandThroughputSettings`) of a global table
replica outside the deploy Region, or of its index, is compared only when your
template declares it. A declared limit that was removed in AWS shows as
`MaxReadRequestUnits: -1`, which means no limit.

The tags of a global table replica's stream (`ReplicaStreamSpecification.Tags`)
and its `GlobalTableSettingsReplicationMode` are compared only when your template
declares them. A stream that was turned off and on again outside the stack is a
new one without tags, so its declared tags are reported and `--revert` adds them.
Drift reads stream tags with `dynamodb:ListTagsOfResource`; where that call fails,
they are listed as not compared.
Where the declared value holds a secret and the baseline was written by an older
cdkd, the member is not compared until a deploy that changes the table records it.

A role, user or group whose template does not set `ManagedPolicyArns` or
`Policies` (or, on a role or user, `PermissionsBoundary`; on a user,
`Groups`) holds none in AWS either, so drift compares each of them anyway, on either baseline. A
managed policy, inline policy, boundary or group membership added outside
the stack is reported, and `--revert` removes that one member (one detach,
inline-policy delete, group removal or boundary delete each) without
replacing the principal. The revert plan lists each member it will remove.
A managed policy of the same stack whose template sets the list for that
kind of principal (`Roles`, `Users` or `Groups`) reports and reverts its own
attachments, so drift reports such an attachment made outside the stack on the
policy, not a second time on the principal. This holds only when that list
holds plain names; a list holding a `{{resolve:...}}` reference leaves the
attachment to the principal. In a run where the policy itself is not
compared (its read failed, or its baseline was refused), the principal
reports such an attachment instead, and `--revert` detaches it from the
principal. `--accept` in such a run records it on the principal only, so a
later run that compares the policy reports it again, on the policy.
A member that a resource of another cdkd stack in the same state bucket and
region writes is that resource's, as below. If a member was granted on
purpose by anything else (a CloudFormation stack, your organization's
automation), run `cdkd drift --accept` instead: it records the member, and
drift stops reporting it. An inline policy recorded this way is pinned to the document it
had then: if the stack or tool that owns it later changes that document,
drift reports the change and `--revert` puts the recorded document back, so
accept again instead. An inline policy that a resource in the same stack or in another stack of the same state bucket and region writes (an
`AWS::IAM::Policy` or `RolePolicy`) is different: drift compares it against
that resource's template, so `--accept` does not silence an out-of-band edit
of its document. `--revert` puts the template's document back; to keep the
edit, put it in that resource's template and deploy. Under these keys drift reports only a
member AWS holds that nothing recorded: a recorded member that is gone is not
reported, and `--revert` never adds one back. The exception is a recorded
permissions boundary removed outside the stack, which widens access: it is
reported, and `--revert` puts it back.

A managed policy's `Roles`, `Users` and `Groups` are compared only when your
template sets them on the `AWS::IAM::ManagedPolicy` itself. Another resource
in the stack can write each IAM list: an `AWS::IAM::UserToGroupAddition` adds
users to a group, an `AWS::IAM::ManagedPolicy` attaches itself through its
`Roles` / `Users` / `Groups`, and a role attaches a policy through its own
`ManagedPolicyArns`. Drift leaves out of each compared list the members such
a resource in the same stack or in another stack of the same state bucket and region currently writes, unless the template lists them
too. So `--revert` neither removes nor re-adds those members. When a deploy
makes such a resource stop writing a member (the
policy drops the principal, is replaced under a new ARN, or is deleted; the
addition drops the user; the role drops the policy), that deploy also removes
the member from the other resource's recorded snapshot, even when that
resource itself does not change. So drift does not report the member as lost,
and `--revert` does not add it back. A resource the deploy kept in AWS (a
`Retain` policy, or a replaced resource whose old copy was not deleted) still
writes its members, so they stay. A snapshot recorded before cdkd had this fix,
or left by a deploy that was killed mid-run, can still hold a member the stack
stopped writing. So can a snapshot whose member cdkd recorded as `***` or as a
`{{resolve:...}}` reference (a role, policy or group name taken from a
secret): it does not match the name the stack writes, so cdkd leaves it. Run
`cdkd state refresh-observed --yes` once to re-read either. As in CloudFormation, an
out-of-band change to a managed policy's `Roles`, `Users` or `Groups` your
template does not set is not reported.

Security-group rules work the same way. CDK writes a rule between two
security groups (`connections.allowFrom(otherGroup, ...)`,
`db.connections.allowDefaultPortFrom(fn)`) as a separate
`AWS::EC2::SecurityGroupIngress` or `AWS::EC2::SecurityGroupEgress`, and
keeps CIDR rules in the group's own `SecurityGroupIngress` /
`SecurityGroupEgress`. Drift leaves out of the group's lists every rule such a
resource adds, in the same stack or in another stack of the same state bucket
and region, unless the group's template lists it too, so `--revert` never
revokes it. Such a resource that records its rule's `sgr-`
id owns exactly the live rule carrying that id: a change to the rule's
protocol, ports or peer out of band (which keeps the id) is reported on that
resource, and a rule someone adds at the resource's declared protocol, ports
and peer under another id is reported on the group, and its `--revert` revokes
it. This reads the group's rules with `ec2:DescribeSecurityGroupRules`, once per
group that has such a resource, on every read of the stack's recorded state
(`cdkd drift`, `--revert`, `cdkd state refresh-observed` and `cdkd import`).
A deploy makes it only when it re-captures a drift baseline recorded with a
masked secret; its post-write capture
and the rollback replay's baseline refresh never do. A resource whose rule
another resource of the stack also declares, whose peer is named by group name,
or whose recorded id is no longer live is still matched by protocol, ports and
peer. Two such resources declaring the same rule (an Aurora cluster's
`addIngressRule(sg, Port.tcp(3306))` beside a `DatabaseProxy`'s rule on the
cluster's port) share the one rule AWS keeps, under one recorded id, with the
first one's description. Each compares against it, and reads clean while AWS
holds either one's description; any other description is drift on both, and
`--revert` restores it in place without revoking the rule. A second resource
recording another id, or none, leaves the rule drift unknown. Without that permission the group's rules are matched that way, the read
of such a resource fails (`cdkd drift` exits 2), and the group's `--revert`
refuses rather than revoke anything. A group provisioned through Cloud Control
is matched that way too; Cloud Control replaces a changed rule list whole, so
when such a group has these resources, its `--revert` refuses any change to its
rule lists (re-create the group by deploying the stack without it and then
with it, or by destroying and re-deploying the stack; a plain deploy plans no
change after a drift) and reverts only its other properties. A rule no such resource declares is still
reported, as in CloudFormation, and `--revert` revokes only that one. When a deploy removes
such a resource, or replaces it with a different rule, its delete revokes the
rule and the same deploy removes it from the group's recorded snapshot, so
drift does not report it as lost and `--revert` does not re-authorize it.

A group whose template declares no `SecurityGroupEgress` rule (no list, or
an empty `[]` one) and that no separate `AWS::EC2::SecurityGroupEgress` of its
stack names keeps the allow-all egress rule AWS creates with it, as
CloudFormation's group does, and drift
compares it: revoking it out of band is reported and `--revert` re-authorizes
it. A snapshot recorded before cdkd read that rule back holds no egress rule
for such a group and reports nothing until `cdkd state refresh-observed --yes`
re-reads it. An egress rule added from outside cdkd's state bucket (a
CloudFormation stack, the console) is reported too, and `--revert` revokes it.

A separate `AWS::EC2::SecurityGroupEgress` (the CDK's `disableInlineRules: true`
writes every rule that way) replaces that allow-all rule: as in CloudFormation,
creating one revokes it, IPv4 and IPv6, unless the stack declares the same rule.
An allow-all rule someone gave a description is left, with a warning.
Removing the separate rule later, or rolling back the deploy that added it, does
not bring the allow-all rule back, so the group ends with no egress.

For a group outside the stack (a nested stack is a separate one) cdkd leaves the
rule and warns when it creates the separate rule, because another stack may
declare the allow-all rule; CloudFormation revokes it there.

A stack deployed before cdkd revoked the rule still holds it. When the group's
snapshot lists the rule, a deploy warns, drift reports it, and `--revert` revokes
it. A stack without a snapshot (`--no-capture-observed-state`) gets neither: run
`cdkd state refresh-observed --yes` first. A leftover `::/0` rule gets neither on
a group whose separate rules allow all IPv4 egress and name no IPv6 range, prefix
list or ICMPv6, because AWS adds that rule there itself
([what is not reported as drift](cli-drift-not-compared.md#what-is-not-reported-as-drift)).

While a separate rule for all protocols has a secret or `NoEcho` address and the
group's snapshot lists no egress rule, drift does not compare the group's
egress, so an allow-all rule added outside cdkd is not reported there.

A rule your template does not list, which cdkd recorded in the group's
snapshot and AWS no longer holds, is not reported, and `--revert` never
re-authorizes it. Such a rule was added by something other than the group's
template, such as another stack whose own deploy has since revoked it. The
allow-all egress rule above is the exception.

The same rule covers the other resources that write into another resource's
property:

| Writing resource | Writes into | Drift leaves out |
| --- | --- | --- |
| `AWS::SNS::Subscription` | `AWS::SNS::Topic` `Subscription` | that subscription (matched by protocol and endpoint) |
| `AWS::ECS::ClusterCapacityProviderAssociations` | `AWS::ECS::Cluster` `CapacityProviders`, `DefaultCapacityProviderStrategy` | both lists, unless the cluster's template sets them |
| `AWS::IAM::Policy`, `RolePolicy`, `UserPolicy`, `GroupPolicy` | a role's, user's or group's inline `Policies` | that policy (matched by name; where cdkd reads the principal through Cloud Control, also by the document the stack recorded, so an edited document is reported as a change) |
| `AWS::EC2::EIPAssociation` | `AWS::EC2::EIP` `InstanceId` | the instance, unless the address's template sets it |
| `AWS::EC2::VolumeAttachment`, `NetworkInterfaceAttachment` | an `AWS::EC2::Instance`'s `Volumes` / `NetworkInterfaces`, where cdkd reads the instance through Cloud Control | that volume or interface (matched by id) |
| `AWS::AutoScaling::LifecycleHook` | `AWS::AutoScaling::AutoScalingGroup` `LifecycleHookSpecificationList` | that hook (matched by name) |
| `AWS::EMR::InstanceGroupConfig`, `InstanceFleetConfig` | `AWS::EMR::Cluster` `Instances` task groups and fleets | that group (matched by name and instance type) or fleet (by name) |
| `AWS::CloudFront::ContinuousDeploymentPolicy` | the staging `AWS::CloudFront::Distribution`'s `ContinuousDeploymentPolicyId` (CloudFront writes it) | the id of every distribution with `Staging: true`; the primary's is compared |
| `AWS::Route53::QueryLoggingConfig` | `AWS::Route53::HostedZone` `QueryLoggingConfig` | the config, unless the zone's template sets it |
| `AWS::AccessAnalyzer::ArchiveRule` | `AWS::AccessAnalyzer::Analyzer` `ArchiveRules` | that rule (matched by name) |

When state holds such a resource's value redacted (`***` or a
`{{resolve:...}}` reference), cdkd cannot tell its member by that value. It
then leaves out every member that may be that resource's: the member is not
printed, not recorded in the other resource's snapshot, and not removed by
`--revert`. The run prints which resource limits the comparison. A
member that cannot be that resource's (a rule with another kind of peer, a
policy of another name) is still compared. A security-group rule recorded with its
`sgr-` id is told apart by that id where the read can list the group's rule ids, so a rule someone adds on the same protocol
and ports is still reported, unless the group declares no rule of that
direction and [its snapshot holds none](cli-drift-not-compared.md#keys-recorded-empty);
the run then names the resource that limits the comparison. `--accept` warns and does not record it, and
`--revert` keeps it, says so and exits `2`: declare the rule on the group, or
revoke it yourself. A snapshot an older cdkd wrote with such a value is cleaned
by the next command that writes the stack's state, and drift does not print the
value meanwhile.

`cdkd drift`, `cdkd state refresh-observed` and `cdkd import` read the state of
the region's other stacks, and for IAM and Route 53 resources those of every
region, so they also recognize a redacted resource there.
When another stack's state cannot be read, a resource holding a member that
nothing explains gets no new snapshot (`refresh-observed` keeps the earlier
one), and the command says so and how to go on.

`cdkd deploy` and `cdkd rollback` read the other stacks only when a resource
they updated holds a member that is new since its last snapshot and that
nothing in the stack, and no AWS default, explains. An ordinary deploy reads
none, and neither does an update or a rollback that leaves alone a list the
resource declares itself, unless that list holds a secret of its own. If
another stack's state cannot be read then, the snapshot leaves that member out,
and cdkd names the stack: make its state readable (`cdkd state show <stack>`
prints why it is not) and run `cdkd state refresh-observed`. A member another
stack records as redacted is never stored, so each later update of a resource
that declares no such list, or whose snapshot of it differs from the template (a
difference recorded by `--accept`), reads the other stacks again. A stack whose deploy
is still running may have written its member before its record, so nothing
recognizes the member at that moment; `cdkd state refresh-observed` afterwards
removes it. A redacted resource in another region (IAM and Route 53 excepted)
or another state bucket is not recognized. For an EMR task group or fleet that
this stack declares too, only a secret in its `Configurations` is, and a
network interface attachment of an instance that declares it is not. A rule or policy with a secret that
left the template under a `Retain` policy, or by `cdkd state orphan`, is no
longer known to cdkd, so its member is recorded and reported as AWS holds it.

Two records can name one member: a policy the role declares and a separate one
with the same name, or a rule that moved from a separate resource into its
group. Where cdkd cannot tell whose value AWS held, the snapshot leaves the
member out. While both are there, drift does not compare it and `--revert` sends
it back as AWS holds it. Once only one of the two is left, drift compares a member the
template declares and the snapshot lacks with the template: it is no drift where
AWS holds what is declared, or AWS's default for what is omitted. Any other
value is reported, and `--revert` sends the declared one. A declared secret is
reported without its value; if it cannot be resolved, `--revert` leaves that
property as it is and says so. `cdkd state refresh-observed` records the member.
A snapshot can lack such a member for another reason, such as a removal recorded
by `--accept`; the same applies then.

### Writers in other stacks

These resources count wherever they are recorded: in the drifted stack, or in
another stack of the same state bucket and region (a role imported with
`Role.fromRoleArn` and granted from another stack, a cross-stack
`connections.allowFrom` rule). `cdkd drift` reads the other stacks' state
once per run, and only for a stack holding a type such a resource can write
into. When another stack's state cannot be read, holds a damaged resource
entry, or is a legacy record that names no region (and so may be this
region's), drift warns and names it, and `--revert` refuses each resource of
such a type in the drifted stack (exit `2`). Any cdkd write to that stack
migrates a legacy record. Until then drift still reports a property that
differs, but prints `<withheld: ...>`, in `--json` too, for a member that no
readable stack, declaration or AWS default explains, because it may be a secret
of the stack it could not read. `--accept` does not record such a property, and
starts no snapshot for a resource that has none yet and holds such a member: the
snapshot would hide what AWS lost beside it.

IAM and Route 53 are global, so for a stack holding one of their resources that
another resource can write into (a role, a hosted zone), this covers the stacks
of every region in the bucket: a policy a stack of another region attached is not
reported, and a stack there whose state cannot be read makes `--revert` refuse the
IAM and Route 53 resources of such a type.

A member nothing in those stacks writes is still reported, and `--revert` removes
only that member: it sends the members such a resource wrote as they are live,
so they are neither removed nor added again. When a deploy removes such a
resource of the same stack, or changes what it writes, the same deploy removes what it stopped
writing from the other resource's recorded snapshot. A writer in another stack
has no such deploy here, so a list member your template does not declare,
which the snapshot holds and AWS no longer holds (a subscription, a lifecycle
hook, an attachment, an archive rule), is not reported, and `--revert` never
adds it back; the security-group rule above is the same case, and so is a
member `cdkd drift --accept` recorded. IAM principals follow their own rule
above.

### Values an auto scaler sets

An auto scaler in the same stack changes a property your template also sets:
the template value is only the starting point. Drift compares such a property
at its live value, and `--revert` leaves it as it is, so a revert never lowers
capacity the scaler raised. For each such property whose value moved, `cdkd
drift` prints one line naming it and the scaler that owns it.

| Resource in the stack | Owns |
| --- | --- |
| `AWS::ApplicationAutoScaling::ScalableTarget` | the dimension it registers: a DynamoDB table's or index's `ProvisionedThroughput` capacity, an ECS service's `DesiredCount`, a Lambda alias's or version's provisioned concurrency, and the matching property for every other service it scales |
| `AWS::AutoScaling::ScalingPolicy` | its Auto Scaling group's `DesiredCapacity` |
| `AWS::AutoScaling::ScheduledAction` | its Auto Scaling group's `DesiredCapacity`, and the `MinSize` / `MaxSize` it sets |
| `AWS::ECS::CapacityProvider` with managed scaling | its Auto Scaling group's `DesiredCapacity` |

The scaler's own settings (`MinCapacity`, `MaxCapacity`, ...) are compared and
reverted as usual. A capacity change on a resource no scaler in the stack
targets is reported, as in CloudFormation.

An `AWS::Lambda::EventSourceMapping` deployed by an older cdkd can hold
`Enabled: false` in its recorded snapshot even though the mapping is enabled.
Drift does not report that difference while your template leaves `Enabled`
unset (or sets it to `true`) and the live mapping is enabled, so `--revert`
never disables the mapping because of it, and you do not need to run `--accept`
first. A template that sets `Enabled: false` is compared as usual. The old
snapshot stays in state until the next deploy that updates the mapping, or
until `cdkd state refresh-observed`. Until then, disabling such a mapping
outside cdkd is not reported either, because the snapshot already says
`false`.

An `AWS::AppSync::GraphQLSchema` changed by an older cdkd can hold the
schema the change replaced in its recorded snapshot, because that cdkd read
the schema before AppSync applied the new one. Drift does not report the
`Definition` difference while the live schema is the template's inline
`Definition`, or, for a schema from `DefinitionS3Location`, the body of that
S3 object (drift reads it once, only when the snapshot and the live schema
differ), so `--revert` never pushes the old schema back. A live schema other
than the declared one, or an S3 object drift cannot read, is reported as
usual. The next deploy that changes the schema, or
`cdkd state refresh-observed`, replaces the old snapshot.

## Reading the report

A stack with no drift prints one line:

```text
✓ MyStack (us-east-1): no drift detected (12 resources checked, 0 unsupported)
```

A stack with drift prints a block for the stack. This run found a deleted, a
drifted and a not-compared resource:

```text
⚠ MyStack (us-east-1): drift detected on 2 resources

  - LegacyTopic (AWS::SNS::Topic) — DELETED outside cdkd: AWS reports it does not exist.

  ~ AssetsBucket (AWS::S3::Bucket)
    - VersioningConfiguration.Status: Enabled
    + VersioningConfiguration.Status: Suspended


  1 resource(s) NOT fully compared — 1 not compared AT ALL (the read or comparison failed):
    ! ApiFunction (AWS::Lambda::Function) — the read or comparison threw, so NONE of its properties were compared
```

Reading it from the top:

- The first line counts the resources that drifted. A deleted resource counts.
- `- LegacyTopic` is a resource that no longer exists in AWS.
- `~ AssetsBucket` is a resource with a changed property. Under it, the `-`
  line is the value in cdkd state and the `+` line is the value AWS holds now.
- `! ApiFunction` is a resource cdkd could not compare. The text after the
  dash gives the reason. Here cdkd's read of the function failed, so the
  function may or may not have drifted.

A resource whose type cdkd cannot read back at all gets a `?` line, under
`reported as drift unknown`. Resources that matched are not listed.

### The five outcomes

Every resource ends in exactly one of these:

- **clean**: every recorded property was compared and matched.
- **drifted**: at least one property differs. Marked `~`.
- **deleted**: AWS reports that the resource does not exist. Marked `-`.
- **not compared**: nothing differed, but cdkd could not compare some or all
  of the resource's properties. Marked `!`, with the reason.
- **drift unknown**: cdkd has no way to read this resource type back from AWS.
  Marked `?` and counted as `unsupported` in the summary line.

cdkd reports a resource as deleted only when AWS itself answers that the
resource is not there. A read that was denied or throttled is reported as not
compared, never as deleted.

[cdkd drift: what was not compared](cli-drift-not-compared.md) explains each reason
on a `!` line and how to clear it.

### When there is no drift but not everything was compared

The `✓` appears only when cdkd fully compared every resource it drift-checks.
Custom resources are never drift-checked, and the line counts them separately
(see below). Otherwise the line starts with `⚠` and says how much was checked:

```text
⚠ MyStack (us-east-1): no drift detected, but 1 of 3 resources fully checked (2 only partially compared), 1 unsupported
```

Read that line as "no drift was found in the part cdkd could see". The block
below it names the resources that were not fully compared.

When cdkd could compare nothing in the stack, the line says so:

```text
⚠ MyStack (us-east-1): no drift detected, but NOTHING was compared — 0 of 1 resource checked (1 unsupported, 0 skipped)
```

A stack holding a drift unknown resource gets the `⚠` too, naming how many
could not be compared:

```text
⚠ MyStack (us-east-1): no drift detected in 4 resources checked, but 1 resource could not be compared (1 unsupported, drift unknown)
```

Two kinds of resource are left out of the "checked" count: unsupported ones
(drift unknown) and skipped ones. Custom resources (`Custom::*` and
`AWS::CloudFormation::CustomResource`) are always skipped. They get no line of
their own, but the summary line says how many it left out:

```text
✓ MyStack (us-east-1): no drift detected (3 resources checked, 0 unsupported) — excludes 1 custom resource, which cdkd does not drift-check
```

## Exit codes

In short: `0` means no drift, `1` means drift or a failed command, and `2`
means the comparison was incomplete or cdkd could not finish the job.

| Code | Mode | Meaning |
| --- | --- | --- |
| `0` | detection | Nothing drifted, and the comparison was complete, apart from the gaps listed below. |
| `0` | `--accept` / `--revert` | The run completed. |
| `1` | any | Drift was detected, or the command failed. |
| `2` | detection | Nothing drifted, but the comparison was incomplete. |
| `2` | `--revert` | One or more resources were not reverted. |
| `2` | `--accept` / `--revert` | The run refused a [deleted resource](cli-drift-accept-revert.md#deleted-resources). |

"Detection" is a run with neither `--accept` nor `--revert`. A deleted
resource counts as drift. A failed command is one that found no state, hit an
AWS error, or was given bad arguments. The table for every command is in
[Exit codes](cli-reference-exit-codes.md).

Three rules settle the cases the table leaves open:

- Drift outranks a missing comparison, so a run with both exits `1`.
- A drift unknown resource makes the comparison incomplete, so a run with one
  and no drift exits `2`.
- A few reasons for a missing comparison still exit `0`, because nothing can
  ever clear them: a skipped custom resource, a `{{resolve:...}}` spelling cdkd
  cannot resolve, and a `NoEcho` parameter value. The report still names them.
  A nested stack's row exits `0` too, because its own block compares it. The
  [lookup table](cli-drift-not-compared.md#why-a-resource-was-not-compared)
  gives the code for each reason.

Exit `0` from `--accept` or `--revert` says the run completed. It does not say
every resource was compared. When the comparison was incomplete, the run
prints `Comparison INCOMPLETE — nothing to accept/revert, and that is NOT a
clean bill of health` and names what was not compared.

To make CI fail unless everything was compared and nothing drifted, run
`cdkd drift` without `--accept` or `--revert` and require exit `0`. To accept a
known gap (for example a type cdkd cannot read yet) but still fail on drift,
treat `2` as a pass and fail on `1`. With `--json` the strict check is:

```bash
cdkd drift --all --json \
  | jq -e 'all(.[]; .drifted == [] and .deleted == [] and .notCompared == [] and .notSupported == [])'
```

## Resolving drift: `--accept` and `--revert`

Once drift is reported, you choose which side is right. `--accept` keeps the
AWS value and updates cdkd state to match. `--revert` keeps the state value
and changes AWS back.

```text diagram=drift-accept-revert
              Drift reported on a property
                           │
          ┌────────────────┴────────────────┐
          ▼                                 ▼
   --accept                          --revert
   state <- AWS                      AWS <- state
   record the live value             push the recorded value back
   AWS is not modified               through the resource's provider
```

| | `--accept` | `--revert` |
| --- | --- | --- |
| Use when | The AWS change is intended. | The AWS change should be undone. |
| Writes to | cdkd state only. | AWS. |
| Afterwards | `cdkd drift` reports clean. | `cdkd drift` reports clean. |

The two flags cannot be combined. Both take the same per-stack lock that
`cdkd deploy` takes, so a deploy cannot run at the same time. Both print a
plan and ask for confirmation, unless you pass `--yes`. On a stack with no
drift, both do nothing.

### Worked example: undo a console edit

Someone suspended versioning on `AssetsBucket` in the console, and the drift
report shows it as in the example above. To put it back:

::: steps
1. Preview the change

   ```bash
   cdkd drift MyStack --revert --dry-run
   ```

   ```text
   Plan (--revert): push cdkd state values back into AWS for MyStack (us-east-1):
     → provider.update on AssetsBucket (AWS::S3::Bucket): revert 1 property path
       VersioningConfiguration.Status: Suspended → Enabled
   --dry-run: AWS will NOT be modified. Re-run without --dry-run to apply.
   ```

   The arrow on the property line reads "from the value AWS has now, to the
   value cdkd recorded". `--dry-run` takes no lock, writes nothing, and exits
   `0`.

2. Apply it

   ```bash
   cdkd drift MyStack --revert --yes
   ```

   The run ends with:

   ```text
   Revert summary: 1 reverted.
   ```

3. Confirm the stack is clean

   ```bash
   cdkd drift MyStack
   ```
:::

If the console edit was intended, run `cdkd drift MyStack --accept --yes`
in place of step 2. Its plan shows the same property with the arrow pointing
the other way, because state is what changes:

```text
Plan (--accept): update cdkd state for MyStack (us-east-1):
  ~ AssetsBucket (AWS::S3::Bucket)
    VersioningConfiguration.Status: Enabled → Suspended
```

### What the two flags will not do

Neither flag acts on a resource AWS reports as deleted. `--revert` can only
update a resource that exists, and `--accept` does not remove a resource from
state. To bring a deleted resource back, see
[Deleted resources](cli-drift-accept-revert.md#deleted-resources).

Each flag also declines a few specific properties and resource types, and the
plan names every one before you confirm. The lists are in
[cdkd drift: accept and revert in detail](cli-drift-accept-revert.md).

## Options

| Flag | Default | Description |
| --- | --- | --- |
| `[stacks...]` | — | Stack name(s) to check, as physical CloudFormation names. Each stack's [nested stacks](cli-drift-nested-stacks.md) are checked with it. |
| `--all` | off | Check every stack in the state bucket. |
| `--json` | off | Emit the structured per-stack report on stdout, and nothing else. See [cdkd drift: JSON output](cli-drift-json.md). |
| `--accept` | off | Write the AWS-current values into cdkd state. Mutually exclusive with `--revert`. |
| `--revert` | off | Push cdkd state values back into AWS. Mutually exclusive with `--accept`. |
| `--dry-run` | off | With `--accept` or `--revert`: print the planned mutations and exit, without taking a lock or writing. |
| `--concurrency <number>` | `4` | Maximum concurrent provider updates during `--revert`. No effect on `--accept`. |
| `--stack-region <region>` | — | Region of the stack record to inspect. Required when one stack name has state in more than one region. |
| `-y`, `--yes` | off | Skip the confirmation prompt of `--accept` and `--revert`. |
| `--state-bucket <bucket>` | `CDKD_STATE_BUCKET` / `cdk.json` | S3 bucket holding the state records. |
| `--state-prefix <prefix>` | `cdkd` | S3 key prefix for state files. |
| `--profile <profile>` | — | AWS profile. |
| `--role-arn <arn>` | `CDKD_ROLE_ARN` | IAM role to assume for AWS API calls. |
| `--verbose` | off | Verbose logging. |

With no stack named and `--all` unset, the single stack in state is selected,
with its nested stacks.

`--region <region>` picks the region, ahead of `AWS_REGION` and your AWS
profile. See [Region resolution](cli-reference-region.md).

## Resource type coverage

Drift detection covers every resource type that cdkd can read back from AWS.
There are two ways cdkd reads a resource:

- with its own code for that type, which exists for the types in the table
  below;
- through the AWS Cloud Control API, for every other type Cloud Control can
  read.

A type that neither route can read is reported as drift unknown.

| Service | Types |
| --- | --- |
| `AWS::ApiGateway` | `Account`, `Authorizer`, `Deployment`, `Method`, `Resource`, `RestApi`, `Stage` |
| `AWS::ApiGatewayV2` | `Api`, `Authorizer`, `Integration`, `Route`, `Stage` |
| `AWS::AppConfig` | `Environment` |
| `AWS::AppSync` | `ApiKey`, `DataSource`, `GraphQLApi`, `GraphQLSchema`, `Resolver` |
| `AWS::AutoScaling` | `AutoScalingGroup` |
| `AWS::BedrockAgentCore` | `Browser`, `CodeInterpreter`, `Evaluator`, `Runtime` |
| `AWS::Budgets` | `Budget` |
| `AWS::CertificateManager` | `Certificate` |
| `AWS::CloudFormation` | `WaitCondition`, `WaitConditionHandle` |
| `AWS::CloudFront` | `CloudFrontOriginAccessIdentity`, `Distribution`, `OriginAccessControl` |
| `AWS::CloudTrail` | `Trail` |
| `AWS::CloudWatch` | `Alarm`, `AnomalyDetector` |
| `AWS::CodeBuild` | `Project` |
| `AWS::CodeCommit` | `Repository` |
| `AWS::Cognito` | `UserPool` |
| `AWS::Connect` | `Instance` |
| `AWS::DLM` | `LifecyclePolicy` |
| `AWS::DocDB` | `DBCluster`, `DBInstance`, `DBSubnetGroup` |
| `AWS::DynamoDB` | `GlobalTable`, `Table` |
| `AWS::EC2` | `EIP`, `Instance`, `InternetGateway`, `NatGateway`, `NetworkAcl`, `NetworkAclEntry`, `Route`, `RouteTable`, `SecurityGroup`, `SecurityGroupIngress`, `Subnet`, `SubnetNetworkAclAssociation`, `SubnetRouteTableAssociation`, `TransitGatewayMeteringPolicy`, `VPC`, `VPCEndpoint`, `VPCGatewayAttachment`, `VPNGatewayRoutePropagation` |
| `AWS::ECR` | `Repository` |
| `AWS::ECS` | `Cluster`, `Service`, `TaskDefinition` |
| `AWS::EFS` | `AccessPoint`, `FileSystem`, `MountTarget` |
| `AWS::ElastiCache` | `CacheCluster`, `SubnetGroup` |
| `AWS::ElasticLoadBalancingV2` | `Listener`, `ListenerCertificate`, `LoadBalancer`, `TargetGroup` |
| `AWS::EMR` | `Cluster`, `InstanceFleetConfig`, `InstanceGroupConfig` |
| `AWS::Events` | `Archive`, `EventBus`, `Rule` |
| `AWS::FraudDetector` | `Detector` |
| `AWS::FSx` | `FileSystem` |
| `AWS::GameLift` | `GameServerGroup` |
| `AWS::Glue` | `Connection`, `Crawler`, `Database`, `Job`, `SecurityConfiguration`, `Table`, `Trigger`, `Workflow` |
| `AWS::IAM` | `AccessKey`, `Group`, `InstanceProfile`, `ManagedPolicy`, `Policy`, `Role`, `User`, `UserToGroupAddition` |
| `AWS::Kinesis` | `Stream`, `StreamConsumer` |
| `AWS::KinesisFirehose` | `DeliveryStream` |
| `AWS::KMS` | `Alias`, `Key` |
| `AWS::LakeFormation` | `DataLakeSettings` |
| `AWS::Lambda` | `EventInvokeConfig`, `EventSourceMapping`, `Function`, `LayerVersion`, `MicrovmImage`, `NetworkConnector`, `Permission`, `Url`, `WebFunctionEndpoint`, `WebFunctionRevision` |
| `AWS::Lightsail` | `Alarm` |
| `AWS::Logs` | `Delivery`, `DeliveryDestination`, `DeliverySource`, `LogGroup` |
| `AWS::Neptune` | `DBCluster`, `DBInstance`, `DBSubnetGroup` |
| `AWS::Pipes` | `Pipe` |
| `AWS::RDS` | `DBCluster`, `DBInstance`, `DBProxy`, `DBProxyEndpoint`, `DBProxyTargetGroup`, `DBSubnetGroup` |
| `AWS::Route53` | `HostedZone`, `RecordSet`, `RecordSetGroup` |
| `AWS::S3` | `Bucket`, `BucketPolicy` |
| `AWS::S3Express` | `DirectoryBucket` |
| `AWS::S3Tables` | `Namespace`, `Table`, `TableBucket` |
| `AWS::S3Vectors` | `VectorBucket` |
| `AWS::Scheduler` | `Schedule` |
| `AWS::SecretsManager` | `Secret` |
| `AWS::ServiceDiscovery` | `HttpNamespace`, `PrivateDnsNamespace`, `PublicDnsNamespace`, `Service` |
| `AWS::SNS` | `Subscription`, `Topic`, `TopicPolicy` |
| `AWS::SQS` | `Queue`, `QueuePolicy` |
| `AWS::SSM` | `Document`, `Parameter` |
| `AWS::StepFunctions` | `StateMachine` |
| `AWS::WAFv2` | `WebACL` |

### Types cdkd deploys itself without a read-back

cdkd deploys one type with its own code but has no read-back for it:
`AWS::CloudFormation::Stack`. Such a row is a nested stack, and drift handles
it as described under [cdkd drift: nested stacks](cli-drift-nested-stacks.md);
drift never asks Cloud Control about it.

> [!NOTE]
> Several types above (`AWS::ApiGateway::Method`, `AWS::Route53::RecordSet`,
> `AWS::AppSync::DataSource` / `Resolver` / `ApiKey`, `AWS::Glue::Table`,
> `AWS::S3Tables::Namespace` / `Table`, and the EC2 sub-resources) have a
> composite, `|`-delimited physical id. Quote it on a shell command line. The
> per-type formats are in
> [Physical IDs in state](state-management-physical-ids.md#composite-ids-several-values-joined-with).

## What the human report does to a malformed value

The report prints text that comes from the state record and from AWS: stack
names, regions, logical ids, resource types, property paths and values. cdkd
treats all of that text as untrusted. A value crafted to look like a report
line, or to send control sequences to your terminal, is printed in a form that
cannot do either. The `--accept` and `--revert` plans follow the same rules.

| Text | What the report does |
| --- | --- |
| A control character in an identifier | Replaces it with a space. Cursor-movement and link escape sequences are removed whole. |
| An identifier longer than 255 characters | Cuts it and appends `...`. |
| A property value with a control character, edge whitespace, or a leading `"` | Prints it as a JSON string, such as `"abc\n"` or `" value "`. |
| Any other string value | Prints it unquoted and unchanged. |
| An object or list value | JSON-encodes it, with the same escaping. |
| A plan value containing `->` or an arrow character | Quotes it, so the only unquoted `→` on a plan line is the separator. |

Because of the third row, two values that differ only by a trailing newline, a
tab or padding print differently, so you can see the difference. Values that
differ only by another invisible character or a look-alike letter can still
print alike. The full rules are in
[cdkd drift internals](cli-drift-internals.md#what-the-human-report-does-to-a-malformed-value).

`--json` output is not altered this way; see
[cdkd drift: JSON output](cli-drift-json.md#streams-under-json).

## In this section

- [cdkd drift: what was not compared](cli-drift-not-compared.md): each reason on a
  `!` line, how to clear it, and the differences drift ignores on purpose.
- [cdkd drift: accept and revert in detail](cli-drift-accept-revert.md): what each
  flag declines, the revert summary, and recovering a deleted resource.
- [cdkd drift: secrets and redacted values](cli-drift-secrets.md): how drift
  compares a property that holds a secret, and why some show `***`.
- [cdkd drift: nested stacks](cli-drift-nested-stacks.md): how nested stacks appear
  in the report, and a nested stack whose record is missing.
- [cdkd drift: JSON output](cli-drift-json.md): the `--json` schema and what goes
  to stdout and stderr.

## Related

- [Detect and Fix Drift](drift.md): the same subject, summarised for a first read
- [State Store](state-management.md): the state schema, `observedProperties`, and `cdkd state refresh-observed`
- [`cdkd scrub`](cli-scrub.md): keeping secret plaintext out of the state records drift compares against
- [`cdkd diff`](cli-diff.md): the template-vs-state comparison
- [CLI Reference](cli-reference.md): every command and the full exit-code table
- [Troubleshooting](troubleshooting.md): what to do when a drift run fails
- [cdkd drift internals](cli-drift-internals.md): the rules behind the edge cases
