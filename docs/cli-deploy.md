---
title: cdkd deploy
description: "What cdkd deploy does, every cdkd deploy flag and where it is explained, the concurrency flags, and how long a deploy waits for each resource type."
---

# cdkd deploy

`cdkd deploy` creates or updates the stacks of a CDK app. This page is the
entry to the deploy pages: it lists every deploy flag with a link to where the
flag is explained. It also covers the two settings people tune most, which are
how many operations run at once and how long cdkd waits before it treats a
resource as done.

```bash
# default waits, default concurrency
cdkd deploy MyStack

# every top-level stack
cdkd deploy --all

# skip the stabilization waits
cdkd deploy MyStack --no-wait

# also wait everywhere CloudFormation waits
cdkd deploy MyStack --full-wait

# more parallel resource operations
cdkd deploy MyStack --concurrency 20

# more stacks at once
cdkd deploy --all --stack-concurrency 8
```

## What a deploy does

A deploy synthesizes the CDK app and publishes the file and container assets
its stacks use. For each stack, it compares the synthesized template with the
state cdkd recorded on the previous deploy, and then creates, updates or
deletes the resources that differ. Resources that do not depend on each other
are handled in parallel.

cdkd holds a lock on the stack while it works, so that two runs cannot change
the same stack at once. If a resource fails, cdkd rolls back what the deploy
had done to that stack, unless you pass `--no-rollback`.

Under `--aws-emulator`, a deploy into an emulator that has no cdkd state
bucket creates it first, and creates the asset storage for each stack's
region without a prompt. See
[Bootstrap in AWS Emulator](cli-bootstrap.md#bootstrap-in-aws-emulator).

## Stack tags

A stack's tags (`tags` in the CDK `StackProps`, or tags added to the stack
with `Tags.of(stack)`) are applied to every resource of the stack that takes
tags, as CloudFormation applies the stack tags `cdk deploy` passes it:

```ts
new MyStack(app, 'MyStack', { tags: { team: 'platform', costCenter: 'cc-1234' } });
```

| Case | What cdkd does |
| --- | --- |
| A resource declares the same tag key | The resource's own value is kept. |
| A list-shaped tag property (`[{ Key, Value }]`) or a map-shaped one (`{ key: value }`) | The tags are added in the shape the resource type uses, under the property its registry schema names (`UserPoolTags` for a Cognito user pool, for example). |
| An Auto Scaling group | Each stack tag is sent with `PropagateAtLaunch: true`. |
| A DynamoDB global table (`AWS::DynamoDB::GlobalTable`) | The tags are added to every replica's `Tags`, including a replica that declares none; a replica's own value is kept on a shared key. |
| A type whose registry schema says `taggable: false`, or `tagUpdatable: false` (such as `AWS::EC2::PlacementGroup`) | No stack tags, as in CloudFormation. |
| A type whose registry schema makes its tags create-only, but whose service can change them: S3 Access Grants, MediaLive templates and signal maps, HealthOmics annotation and variant stores, Route 53 Recovery Control panels and SageMaker projects | The tags are added at create. A later change goes through the service's tag API and keeps the resource, for a tag the resource declares too, where CloudFormation replaces the resource ([Tags changed in place](cloudformation-compatibility.md#tags-changed-in-place)). MediaLive, Route 53 Recovery Control and SageMaker tags use the Resource Groups Tagging API, which needs `tag:TagResources` and `tag:UntagResources` beside the service's own tag permissions. |
| Any other type whose tags are create-only although its schema says `tagUpdatable: true` (such as `AWS::CloudFront::AnycastIpList`) | No stack tags, with a warning: a later stack-tag change would replace the resource. Declare the tags on the resource instead. |
| Custom resources | No stack tags. |
| A nested stack | Its resources get the parent's stack tags plus the nested stack resource's own `Tags`, which win on a shared key. A tag value built from a secret reaches the nested stack as its `{{resolve:...}}` reference. A tag whose value holds a secret cdkd cannot pass down that way, such as a `NoEcho` parameter's value, is not applied, and cdkd warns: it does not write a secret to state. |
| Only the stack tags changed | The resources are updated in place: a changed or added tag is applied, and a tag removed from the stack is removed from each resource that did not declare it. A nested stack is updated for its resources too. |
| More than 50 tags, a key starting with `aws:` in any case, a key over 128 or a value over 256 characters, or an empty key or value | The deploy stops before any change, naming the stack and the tag, as CloudFormation refuses such stack tags. |

`--tags KEY=VALUE` (`-t`, repeatable) replaces the tags of every selected
stack for this deploy, as `cdk deploy --tags` does. The AWS CDK CLI marks it
deprecated, since the tags belong in the app; it is here for scripts that
still pass it.

| Case | What cdkd does |
| --- | --- |
| At least one `KEY=VALUE` | Those tags are used in place of each stack's own `StackProps.tags`; the two are not merged. |
| No flag | The top-level `tags` of the project's `cdk.json` (a `[{"Key": ..., "Value": ...}]` list of strings; `~/.cdk.json` is not read) is used the same way, when present and non-empty. Otherwise each stack keeps its own tags. |
| An argument without `=` | A warning, and the argument is ignored. |
| Only empty strings (`--tags ""`) | Each stack keeps its own tags; `cdk.json` is not read. |
| An empty key or value (`=v`, `k=`) | The deploy stops before any change, as CloudFormation refuses an empty tag key or value. |
| A key given twice | The last value is used. |
| A later deploy without the flag | The resources go back to the stack's own tags, as with CloudFormation. |

[`cdkd import`](import-reference.md#options) and [`cdkd export`](cli-export.md#options)
take the same flag and read the same `cdk.json` key, so a stack deployed with
`--tags` is imported or exported with those tags. `cdk import` has no
`--tags`; it never sends stack tags to an IMPORT changeset.

`cdkd diff` takes the same flag, so its preview matches the deploy.

The tags are part of what cdkd records for each resource, so
[`cdkd drift`](cli-drift.md) compares them, as CloudFormation drift detection
does, and [`cdkd diff`](cli-diff.md) shows them.

cdkd reads each resource type's tagging rules from its CloudFormation registry
schema, which needs `cloudformation:DescribeType`. Without that permission, or
when AWS throttles the lookup, it uses the rules in its bundled copy of the
registry, which covers every public `AWS::` type. For a type the copy lacks, or
whose `Tags` property is newer than the copy, a resource whose cdkd state holds
one of the stack's current tags there keeps getting them. Any other resource of
a type the copy lacks is left as the template declares it, with a warning. A
resource whose tag property is an intrinsic function (an `Fn::If`, say), or
holds a tag whose key is not a literal, is left as the template declares it,
with a warning. A stack with no tags makes no extra calls.

[`cdkd import`](import.md#after-the-import) records each resource with the
stack tags merged in, and [`cdkd export`](cli-export.md#stack-tags) gives the
CloudFormation stack it creates the same stack tags.

## Options

Run `cdkd deploy --help` for the same list in the terminal. The flags are
grouped here by what they control.

### Which stacks to deploy

[Selecting stacks](cli-list.md#selecting-stacks) explains how names and
patterns are matched.

| Flag | Default | Description |
| --- | --- | --- |
| `[stacks...]`, `--stack <name>` | the only stack | Stacks to deploy: CDK display paths with wildcards, or exact physical names. |
| `--all` | `false` | Deploy every top-level stack. |
| `-e`, `--exclusively` | `false` | Deploy only the requested stacks, without their dependencies. |

Without `-e`, cdkd also deploys the stacks the requested ones depend on. A
dependency that CloudFormation manages and cdkd holds nothing of is
[left to CloudFormation](mixed-estates.md#both-stacks-in-one-cdk-app).

### Concurrency and waits

These six flags are explained on this page.

| Flag | Default | Description |
| --- | --- | --- |
| `--concurrency <number>` | `20` | Maximum concurrent resource operations per stack. |
| `--stack-concurrency <number>` | `4` | Maximum concurrent stack deployments. |
| `--asset-publish-concurrency <number>` | `8` | Maximum concurrent asset publishes (S3 uploads and ECR pushes). |
| `--image-build-concurrency <number>` | `4` | Maximum concurrent Docker image builds. |
| `--no-wait` | off | Skip the stabilization waits cdkd performs by default. See [Wait modes](#wait-modes). |
| `--full-wait` | off | Also wait everywhere CloudFormation waits. See [Wait modes](#wait-modes). |

### What the run changes

| Flag | Default | Description |
| --- | --- | --- |
| `--dry-run` | `false` | Preview resource changes or, when resources are unchanged, [output and export changes](stack-outputs.md#preview-output-changes). |
| `--skip-assets` | `false` | Skip asset publishing. |
| `--no-rollback` | rollback on | Leave a failed deploy in place and skip the automatic rollback. See [Roll Back a Failed Deploy](rollback.md). |
| [`--allow-change <selector>`](cli-diff.md#allow-change) | `cdk.json` | Pre-approve matching changes for `--require-approval`. Repeatable. |
| `--require-approval <level>` | `never` | Ask before `any-change`, `broadening` or `destructive` changes. See [cdkd deploy: safety & compatibility flags](cli-deploy-safety.md). |
| `-O`, `--outputs-file <path>` | none | Write every deployed stack's outputs to a JSON file. Also read from `outputsFile` in `cdk.json`. See [Write outputs to a file](stack-outputs.md#write-outputs-to-a-file). |
| `-t`, `--tags <key=value>` | the stack's tags | Replace every selected stack's tags. Repeatable. Also read from `tags` in `cdk.json`. Deprecated in the AWS CDK CLI. See [Stack tags](#stack-tags). |

### Assets

| Flag | Default | Description |
| --- | --- | --- |
| `--no-auto-asset-storage` | auto-create on | Do not create cdkd asset storage on the first deploy into a region. See [Auto-create on first deploy](cli-bootstrap.md#auto-create-on-first-deploy). |
| `--use-cdk-bootstrap-assets` | `false` | Publish to the CDK bootstrap bucket and repository. See [Keeping CDK bootstrap destinations](cli-bootstrap.md#keeping-cdk-bootstrap-destinations). |

### Tuning

| Flag | Default | Description |
| --- | --- | --- |
| `--resource-warn-after <duration>` | `5m` | Warn about one slow resource operation. See [Per-resource timeout](cli-deploy-tuning.md#per-resource-timeout). |
| `--resource-timeout <duration>` | `30m`, longer through Cloud Control | Abort one slow resource operation. See [Per-resource timeout](cli-deploy-tuning.md#per-resource-timeout). |
| `--prefix-user-supplied-names` | `false` | Prefix declared physical names with the stack name. See [`--prefix-user-supplied-names`](cli-deploy-tuning.md#prefix-user-supplied-names). |
| `--no-capture-observed-state` | capture on | Skip recording the drift baseline. See [`--no-capture-observed-state`](cli-deploy-tuning.md#no-capture-observed-state). |
| `--update-policy`, `--no-update-policy` | skipped | Honor, or skip, the `UpdatePolicy` attributes cdkd supports. See [`--update-policy`](cli-deploy-tuning.md#update-policy). |
| `--no-aggressive-vpc-parallel` | relaxation on | Keep CDK's defensive VPC route ordering. See [`--no-aggressive-vpc-parallel`](cli-deploy-tuning.md#no-aggressive-vpc-parallel). |
| `--strict`, `--ignore-errors` | `false` | Fail on CDK warning annotations, or never fail on annotations. See [CDK annotation messages](cli-deploy-tuning.md#cdk-annotation-messages). |

### Safety and compatibility

[cdkd deploy: safety & compatibility flags](cli-deploy-safety.md) explains every
flag in this group, except `--skip-final-snapshot`, which is on
[cdkd destroy](cli-destroy.md).

| Flag | Default | Description |
| --- | --- | --- |
| `--replace` | `false` | Deprecated, removed in v1.0.0. Replace a resource whose in-place update AWS rejects. |
| `--replace-resource <logicalId>` | | Deprecated, removed in v1.0.0. Plan one resource's update as a replacement, for a property AWS will not update in place. |
| `--force-stateful-recreation` | `false` | Deprecated, removed in v1.0.0. Accept possible data loss when replacing a stateful resource or a type that can hold something the template does not. |
| `--recreate-via-cc-api <logicalId>`, `--recreate-via-sdk-provider <logicalId>` | | Destroy and recreate one resource on the other provisioning route. |
| `--pin-cc-api <logicalId>` | | Keep one resource on the Cloud Control route. |
| `--prefer-sdk-route <entries>` | | Keep a resource on the SDK provider when a property would route it to Cloud Control. |
| `--allow-unsupported-types <types>` | | Attempt types cdkd reports unsupported through Cloud Control. |
| `--strict-getatt` | `false` | Fail on an `Fn::GetAtt` cdkd cannot construct, or an Output it cannot resolve. |
| `--no-cfn-fallback` | fallback on | Do not look up cross-stack references in CloudFormation, nor whether it manages a dependency stack: that stack is deployed. |
| `--allow-unaddressed` | `false` | Exit `0` when the deploy left a resource unaddressed. |
| `--skip-final-snapshot` | `false` | Delete `DeletionPolicy: Snapshot` resources without the final snapshot. |

### Shared with other commands

The [CLI Reference](cli-reference.md#options-every-command-takes) explains
these.

| Flag | Description |
| --- | --- |
| `-a`, `--app`, `--output`, `-c`, `--context`, `--lookups`, `--no-lookups` | Where the CDK app is and how it is synthesized. |
| `--state-bucket`, `--state-prefix` | Where state is stored. |
| `--profile`, `--role-arn`, `-y`, `--yes`, `--verbose` | Shared by every command. |

## Wait modes

Many AWS resources keep working after the API call that creates them returns.
A NAT gateway stays `pending` for a minute or two, and a CloudFront
distribution takes 3 to 15 minutes to report `Deployed`. A wait mode decides
how much of that cdkd sits through before it calls the resource done.

```bash
cdkd deploy MyStack               # default
cdkd deploy MyStack --no-wait     # return as early as possible
cdkd deploy MyStack --full-wait   # wait as long as CloudFormation would
```

| Mode | What cdkd waits for |
| --- | --- |
| `--no-wait` | Nothing beyond the AWS API call returning, except the [waits every mode keeps](cli-deploy-waits.md#the-waits-no-wait-never-skips) and the [waits the deploy itself needs](cli-deploy-waits.md#when-the-deploy-needs-a-resource-it-did-not-wait-for). |
| default | Whatever is still undecided when the API call returns: a result a later step of the same deploy needs, or an outcome that can still fail, such as an ECS service's rollout. |
| `--full-wait` | Everything CloudFormation waits for. |

The default skips a wait only when the outcome is settled once AWS accepts the
call and the wait changes only when the resource starts serving. Today that is
four waits:

- a CloudFront distribution reaching `Deployed`;
- a Multi-AZ RDS DB cluster leaving `storage-optimization` after an instance
  class or storage change. The cluster already serves on its new class and
  storage while RDS optimizes the storage in the background, which can take
  hours;
- an RDS DB instance in `storage-optimization` reading `available` after an
  update changed its parameter group or a reboot applied it. The instance
  serves meanwhile;
- a Route 53 change reaching `INSYNC`. The new zone, record or VPC association
  is readable and usable by later calls at once; only its propagation to every
  Route 53 DNS server takes 24-37 seconds (78-81 seconds for a VPC
  association).
[Choose a Wait Mode](wait-modes.md#why-the-default-waits-for-ecs-but-not-cloudfront)
explains the rule.

To choose, ask whether anything after the deploy needs the resource to be
serving:

- Use the default for ordinary work.
- Use `--no-wait` when nothing runs next and nothing is waiting on completion,
  such as a preview environment. Cutting billed CI minutes is a good reason to
  use it in CI.
- Use `--full-wait` when a smoke test, a DNS cutover or a follow-on job runs
  as soon as the deploy returns.

`--no-wait` and `--full-wait` cannot be combined, and cdkd rejects the pair
before any AWS call. Both apply to the whole run and cannot be limited to one
resource type. `cdkd destroy` accepts neither.

## Wait behaviour by resource type

The table lists every resource type whose behaviour differs between the modes.
The two flags do not affect any other type. The last two columns show what
CloudFormation and Terraform do, for comparison.
[Asynchronous provider operations](_generated/async-operation-waits.md) lists,
per AWS call, whether cdkd waits for it at all.

| Resource type | `--no-wait` | Default | `--full-wait` | CloudFormation | Terraform |
| --- | --- | --- | --- | --- | --- |
| `AWS::CloudFront::Distribution` | same as default | Return after the create / update call | Wait for `Deployed` (3-15 min) | Waits | Waits (`wait_for_deployment`, default true) |
| `AWS::ECS::Service` | Return after `CreateService` / `UpdateService` | Wait for steady state; a failed or rolled-back rollout fails the deploy | same as default | Waits for steady state | Does not wait (`wait_for_steady_state`, default false) |
| `AWS::CertificateManager::Certificate` | Return while `PENDING_VALIDATION` | Wait for `ISSUED` | same as default | Waits | Does not wait (waiting is a separate `aws_acm_certificate_validation` resource) |
| `AWS::RDS::DBCluster` / `DBInstance` | Return after the create or update call (a `Fn::GetAtt` of an instance's port, certificate details or standby zone that the update changed waits for the change); an instance update leaving its parameter group `pending-reboot` still waits for it to settle, then reboots and returns, a cluster update changing its Data API (`EnableHttpEndpoint`) setting still waits for `available`, which that call needs, and so does a create or update whose `AssociatedRoles` change, which attaching or detaching a role needs, or that starts or stops an instance's automated backup replication (`AutomaticBackupReplicationRegion`), which those calls need (one moving or changing a replication also waits for the old one to stop), and a cluster update removing `GlobalClusterIdentifier` waits for the cluster to leave its global cluster and be `available`; a read replica, or an instance restored from a snapshot (`DBSnapshotIdentifier` / `DBClusterSnapshotIdentifier`) or to a point in time (`RestoreTime` / `UseLatestRestorableTime` / `SourceDBInstanceAutomatedBackupsArn` / `SourceDbiResourceId`), whose create needs CloudFormation's follow-up `ModifyDBInstance` waits for `available` (a restored instance waits for `available` even with no follow-up: a create-first replacement deletes the old instance, which the restore may still be reading, as soon as the create returns), and an instance update removing `SourceDBInstanceIdentifier` or `SourceDBClusterIdentifier` waits for the promotion; a cluster restored to a point in time (`SourceDBClusterIdentifier` / `SourceDbClusterResourceId`) or from a snapshot (`SnapshotIdentifier`) waits for `available`, which CloudFormation's follow-up `ModifyDBCluster` needs, then returns after it | Wait for `available` (5-10 min; an instance restored from a snapshot or to a point in time, like a restored cluster, up to the `--resource-timeout` deadline when it allows more than 30 minutes; a point-in-time or snapshot restore before and after its follow-up `ModifyDBCluster`, then for a declared Data API to read on) and for declared local write forwarding to be on and declared global write forwarding (`EnableGlobalWriteForwarding`) to leave `enabling`, and a cluster created `WithExpressConfiguration` for the writer instance RDS creates with it to be `available`; an update removing `GlobalClusterIdentifier` waits for the detach, and one removing `SourceDBInstanceIdentifier` or `SourceDBClusterIdentifier` for the promotion; an update waits for a cluster's major `EngineVersion` upgrade to finish, for a changed cluster port, security groups, an instance's port, CA certificate (`CACertificateIdentifier`, beside `CertificateRotationRestart: true`, as CloudFormation counts it, or on an engine version that rotates certificates without a restart) or Multi-AZ setting (until the standby's zone reads back), CloudWatch Logs exports, an instance's processor features or additional storage volumes (`AdditionalStorageVolumes`, also until a removed volume is gone and the instance is `available`, as CloudFormation waits; an instance still in `storage-optimization` after a primary storage change keeps that wait going, so raise `--resource-timeout 'AWS::RDS::DBInstance=<n>m'` for one), Data API (`EnableHttpEndpoint`), local or global write forwarding, backtrack window, network mode (`EnableVPCNetworking` / `EnableInternetAccessGateway`, until the cluster reports it with nothing pending), or Multi-AZ DB cluster instance class or storage setting to apply (a Multi-AZ DB cluster in `storage-optimization` counts as applied), and reboots an instance left `pending-reboot`, waiting for `in-sync` (on an update, an instance in `storage-optimization` counts as `available` for that wait and the parameter group settle before it); a create or update waits for each attached or detached role (`AssociatedRoles`) to read back, and for a started or stopped automated backup replication to read back | as default, and a Multi-AZ DB cluster instance class or storage change, and an instance parameter group settle or reboot, also wait for `available`, out of `storage-optimization` | Waits | Waits |
| `AWS::DocDB::DBCluster` / `DBInstance` | Return after the create or update call; a restore with a follow-up `ModifyDBCluster` still waits for `available`, which the follow-up needs | Wait for `available` (5-10 min); an update waits for a cluster's major `EngineVersion` upgrade to finish, for a changed cluster port or security groups to apply, and for a changed log export, `NetworkType`, `StorageType`, serverless scaling, CA certificate or Performance Insights setting to read back | same as default | Waits | Waits |
| `AWS::Neptune::DBCluster` / `DBInstance` | Return after the create or update call; a cluster whose `AssociatedRoles` change still waits for `available`, which attaching or detaching a role needs, as does a restore with a follow-up `ModifyDBCluster` | Wait for `available` (5-10 min); an update waits for a cluster's major `EngineVersion` upgrade to finish, for changed cluster security groups to apply, and for a changed role, log export, `NetworkType` or `PubliclyAccessible` to read back | same as default | Waits | Waits |
| `AWS::ElastiCache::CacheCluster` | Return after the create call; an update still waits for `available` | Wait for `available` | same as default | Waits | Waits |
| `AWS::EC2::NatGateway` | Return while `pending` | Wait for `available` (1-2 min) | same as default | Waits | Waits |
| `AWS::EC2::VPCEndpoint` | Return while `pending`, on create and after a `ModifyVpcEndpoint` update; an update that adds a subnet, security group or route table first waits until the endpoint left `pending`, or EC2 can drop the added id; a custom resource the endpoint is upstream of, and a `Fn::GetAtt` of `DnsEntries` or `NetworkInterfaceIds` after such an update, still wait for it; another dependent that calls the service through the endpoint at deploy time can fail until it is `available` | Wait for `available` (an Interface endpoint 30-50 s); an endpoint that turns `failed`, `rejected`, `expired`, `partial`, `deleting` or `deleted` fails the deploy | same as default | Waits | Waits |
| `AWS::EC2::Instance` | Return while `pending`; a create declaring `Volumes` or `SsmAssociations` still waits for `running`, which attaching a volume or associating a document needs; an update that stops the instance (an `InstanceType`, `UserData`, `PrivateDnsNameOptions.HostnameType`, `Affinity`, `HostId`, `KernelId` or `RamdiskId` change) still waits for `stopped`, then returns after the start; each `Volumes` attach or detach still waits for the attachment to read `attached` or to go | Wait for `running` (30-60 s), on create and after an update's stop and start, and for each `Volumes` attachment to read `attached` (or, on a detach, to go) | same as default | Waits | Waits |
| `AWS::ElasticLoadBalancingV2::LoadBalancer` | Return while `provisioning` | Wait for `active` (90-180 s) | same as default | Waits | Waits |
| `AWS::Lambda::MicrovmImage` | Return while `CREATING` | Wait for `CREATED` | same as default | Waits | n/a |
| `AWS::BedrockAgentCore::Runtime` | Return while `CREATING` / `UPDATING`; a runtime endpoint created or updated on it still waits for `READY`, which AWS requires | Wait for `READY`; a `CREATE_FAILED` or `UPDATE_FAILED` runtime fails the deploy | same as default | Waits | Waits |
| `AWS::Events::Archive` | Return while `CREATING` / `UPDATING` | Wait for the archive to leave `CREATING` / `UPDATING` (`ENABLED` or `DISABLED`); a `CREATE_FAILED` or `UPDATE_FAILED` archive fails the deploy | same as default | Waits | Does not wait |
| `AWS::Lambda::EventSourceMapping` | Return while `Creating` / `Updating` | Wait for the mapping to leave `Creating` / `Updating` (`Enabled`, or `Disabled` for `Enabled: false`); a mapping that settles opposite to the `Enabled` the call sent draws a warning, and one that reads `Deleting` fails the deploy | same as default | Waits | Waits |
| `AWS::DynamoDB::Table` / `GlobalTable` with `KinesisStreamSpecification` or `ContributorInsightsSpecification` | Return while the Kinesis destination reads `ENABLING` / `UPDATING` and Contributor Insights `ENABLING` / `DISABLING` | Wait for the destination to read `ACTIVE` (15-20 s; a GlobalTable precision change about 3 min) and Contributor Insights `ENABLED` / `DISABLED` (1-2 s); `ENABLE_FAILED` or `FAILED` fails the deploy | same as default | Waits | Waits (separate `aws_dynamodb_kinesis_streaming_destination` / `aws_dynamodb_contributor_insights` resources) |
| `AWS::Connect::Instance` | Return while `CREATION_IN_PROGRESS`, once the instance accepts dependent calls (about 20 s after `CreateInstance`) and once the declared `Attributes` are written; only a `false` for a member the instance turns on by itself (`ContactLens`, `EarlyMedia` and six others) waits until those defaults land (about 40 s), since an earlier write would be overwritten; a `Fn::GetAtt` of `ServiceRole` still waits for `ACTIVE`, since the role exists only then | Wait for `ACTIVE` (about 55-85 s), then write again any declared attribute a late default overwrote; a `CREATION_FAILED` instance fails the deploy | same as default | Waits | Waits |
| `AWS::GameLift::GameServerGroup` | Return while `NEW` / `ACTIVATING`; a `Fn::GetAtt` of `AutoScalingGroupArn` still waits for `ACTIVE`, since the Auto Scaling group exists only then | Wait for `ACTIVE` (about 35 s); an `ERROR` group fails the deploy and is deleted | same as default | Waits | Waits |
| `AWS::Lambda::Alias` with `--update-policy` and `CodeDeployLambdaAliasUpdate` | Waits, as the default does | Wait for the CodeDeploy deployment that shifts the alias to the new version to succeed; a failed or stopped deployment fails the deploy | same as default | Waits | n/a |
| `AWS::Route53::HostedZone` / `RecordSet` / `RecordSetGroup` | same as default | Return while the change is `PENDING` | Wait for `INSYNC` (24-37 s per zone or record change, 78-81 s per VPC association); a wait that runs out warns | Waits | Waits |
| `AWS::EC2::Instance` monitoring, metadata options or IAM instance profile change | Return after the call | Wait for the change to read back (about 1 s) | same as default | Waits | Waits |
| `AWS::ECS::Cluster` with `ServiceConnectDefaults` | Return while `PROVISIONING` | Wait for `ACTIVE` with its attachments `UPDATE_COMPLETE` (about 20 s); a failed attachment fails the deploy | same as default | Waits | Waits |
| `AWS::EFS::AccessPoint` / `FileSystem` `BackupPolicy` | Return while `creating` / `ENABLING` / `DISABLING` | Wait for `available` / the requested status (1-2 s) | same as default | Waits | Waits |
| `AWS::RDS::DBProxyTargetGroup` | Return while the targets read `REGISTERING` | Wait for every registered target to read `AVAILABLE` (about 10 s, up to about 6 min on a new proxy); a connection or authentication failure fails the deploy | same as default | Waits | Does not wait |
| `AWS::EMR::InstanceGroupConfig` with `AutoScalingPolicy` | Return while `PENDING` / `ATTACHING` | Wait for `ATTACHED` (10-15 s); a `FAILED` policy fails the deploy | same as default | Waits | Waits |
| `AWS::AutoScaling::AutoScalingGroup` with `--update-policy` | Start the instance refresh an `AutoScalingRollingUpdate` or `AutoScalingInstanceRefresh` asks for, then return; an `AutoScalingReplacingUpdate` still waits for the new group's instances before deleting the old group | Wait for the refresh to succeed; a failed or cancelled refresh fails the deploy | same as default | Waits | Starts a refresh (`instance_refresh`) and does not wait |

Under `--no-wait`, a wait the table skips still runs when the deploy itself
needs the resource. A `Fn::GetAtt` of a value that exists only once the
resource is ready, such as an RDS or ElastiCache endpoint or an EC2 instance's
IP address, waits for it. A custom resource waits, before its handler is
invoked, for each such resource upstream of it through `DependsOn`, `Ref` or
`Fn::GetAtt`. A resource that only depends on one does not wait, unless
AWS refuses its call until the other is ready. See
[When the deploy needs a resource it did not wait for](cli-deploy-waits.md#when-the-deploy-needs-a-resource-it-did-not-wait-for).

[cdkd deploy: wait mode details](cli-deploy-waits.md) explains what each early
return leaves unfinished, and what `--full-wait` does when a wait runs out.

### Edge cases

- A subnet with `Ipv6CidrBlock` or `Ipv6IpamPoolId` waits for its IPv6
  association in every mode, before DNS64 wiring and observed-state capture. In-place CIDR changes also
  wait for disassociation and association. See
  [wait mode details](cli-deploy-waits.md).

- An RDS proxy and a proxy endpoint wait for `available` in every mode after a
  create, and after an update that calls `ModifyDBProxy` or
  `ModifyDBProxyEndpoint` (a tag-only change does not wait), because RDS
  refuses the next modify or delete while one is `modifying`. See
  [wait mode details](cli-deploy-waits.md#the-waits-no-wait-never-skips).

- **Types that are not in the table can still wait.** A DynamoDB table, an EFS
  file system and an EMR cluster, among others, wait for their own readiness
  on create in every mode, because cdkd needs the result.
- **A Lambda Managed Instances function waits in every mode**, `--no-wait`
  included. A create waits for `$LATEST.PUBLISHED`, the version it publishes,
  which takes minutes because that launches capacity. An update waits for each
  publish and scaling change, and a delete waits until the function is gone. A
  wait ends at `--resource-timeout`.
- **`AWS::S3::Bucket` waits for each S3 Metadata table it turns on, in every
  mode**, up to five minutes: the table ARNs are `Fn::GetAtt` values. A table
  that S3 reports `FAILED`, or one still unsettled at the limit, gets a warning
  and the deploy continues. CloudFormation also completes over a table an
  earlier bucket of the same name left behind, the one failure measured, and S3
  kept the ARN of each table failed that way. A table with no ARN when the wait
  ends fails an `Fn::GetAtt` on it, and the warning says so.
- **`AWS::Route53::HostedZone` waits for accelerated recovery to settle in
  every mode**, `--no-wait` included, on create and on update, whenever a
  deploy turns `HostedZoneFeatures.EnableAcceleratedRecovery` on or off: the
  zone refuses record changes until it reads `ENABLED` or `DISABLED` (about
  four minutes), and CloudFormation waits the same way.
- **An `AWS::RDS::DBInstance` update reboots the instance when its parameter
  group reads `pending-reboot` afterwards, in every mode.** A changed
  `DBParameterGroupName` always leaves it so. A static parameter edited in the
  group does too, and the next deploy that updates the instance reboots it;
  editing the group alone reboots nothing. CloudFormation reboots the same way.
  Under `--no-wait` cdkd returns once the reboot starts.
- **`AWS::AppSync::GraphQLSchema` waits for AppSync to apply the schema in
  every mode**, `--no-wait` included, on create and on a schema change: until
  `GetSchemaCreationStatus` leaves `PROCESSING` the API still serves the
  previous schema, and a schema AppSync refuses (`FAILED`) fails the deploy, as
  in CloudFormation. See
  [wait mode details](cli-deploy-waits.md#the-waits-no-wait-never-skips).
- **`AWS::Lambda::NetworkConnector` waits for `ACTIVE` in every mode.** AWS
  rejects a web function revision that uses a connector still in `PENDING`, so
  an early return would only move the wait into a failure. See
  [cdkd deploy: wait mode details](cli-deploy-waits.md#aws-lambda-networkconnector).
- **A regional NAT gateway's `AvailabilityZoneAddresses` update does not wait
  for its addresses to settle, in any mode.** CloudFormation waits about five
  minutes per zone. cdkd waits only where AWS would refuse the next call, and
  then in every mode, `--no-wait` included, up to 15 minutes in all:
  - re-adding an address that AWS is still releasing waits for the release;
  - releasing an address that is still being associated, such as a rollback
    right after the deploy that added it, waits for the association;
  - releasing the gateway's last associated address waits until another
    address the template keeps has associated.
- **CloudFront, `AWS::Lambda::MicrovmImage`, `AWS::BedrockAgentCore::Runtime`,
  `AWS::Events::Archive`, `AWS::Connect::Instance`, `AWS::EC2::VPCEndpoint` and
  `AWS::GameLift::GameServerGroup`
  through Cloud Control.** cdkd provisions common resource types by calling
  the service's own API, and the rest through the AWS Cloud Control API. The
  early return in the table applies only to the first route. A resource of
  these types that is routed through Cloud Control waits for its final state
  whatever the flag.

## The same stack name under another state prefix

A stack name is one deployment per account and region, as in CloudFormation.
A deploy enforces that in two places, and refuses when a check fails:

- **Before a create under a generated name.** For a queue, topic, log group,
  alarm, EventBridge rule, S3 bucket, ECS cluster, load balancer, target
  group or state machine, the deploy looks the name up first. If a resource
  holds the name and nothing this stack records names it, that create is
  refused with `GENERATED_NAME_HELD`. On a stack with a `stackInstanceId`,
  a planned replacement of one of these types is checked the same way at the
  new resource's next generated name. See
  [Name check before a create](state-store-name-check.md).
- **Against the stack registry.** A first deploy claims the stack's marker in
  the state bucket, and refuses when the marker names another prefix. A later
  deploy reads the marker only when its plan deletes or replaces a resource,
  or adds or updates a nested stack. See
  [Stack registry](state-store-registry.md).

An ordinary redeploy that creates and replaces nothing pays for neither check:
it looks no name up and makes no registry request.

When the deploy fails, its automatic rollback keeps a resource it created,
and does not delete it, if another prefix holds the stack or the check cannot
run. [One stack name per account and region](state-store.md#one-stack-name-per-account-and-region)
explains why.

## In this section

- [cdkd deploy: wait mode details](cli-deploy-waits.md): what `--no-wait` leaves
  unfinished for each resource type, what `--full-wait` adds, and the waits a
  destroy always performs.
- [cdkd deploy: the stack lock](cli-deploy-lock.md): what the lock covers, why a
  second deploy can start while resources are still coming up, and what that
  deploy runs into.
- [cdkd deploy: a damaged state record](cli-deploy-damaged-state.md): why a deploy
  refuses with `STATE_RESOURCES_MALFORMED`, and how to recover.
- [cdkd deploy: custom resources](cli-deploy-custom-resources.md): a changed
  `ServiceToken`, and a custom-resource delete that cdkd skipped.
- [cdkd deploy: tuning](cli-deploy-tuning.md): timeouts, resource names, the drift
  baseline and CDK annotations.
- [cdkd deploy: safety & compatibility flags](cli-deploy-safety.md): replacements
  and the guards around them.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Every resource was deployed. |
| `1` | The deploy failed. |
| `2` | The stack deployed, but resources were left unaddressed. |
| `129` | The terminal was closed (`SIGHUP`) mid-deploy. |
| `130` | Force-quit with a second {kbd:ctrl+c}, or the `SIGTERM` a cancelled CI job sends after its `SIGINT`. |

Exits `129` and `130` record what the deploy changed so far in the rollback
journal before exiting, so `cdkd rollback` can revert it once the lock is
released with `cdkd force-unlock`. See
[A deploy that was killed](cli-rollback-limitations.md#a-deploy-that-was-killed).

Exit `1` covers bad arguments (including `--no-wait` with `--full-wait`), an
auth failure, a synthesis crash, a refused state record, a deploy refused
because it would change an export another stack imports
([A refused deploy](cross-stack-references.md#a-refused-deploy)), and a
resource failure that the automatic rollback then handled.

Exit `2` means a delete was skipped, a replacement's old resource survives,
or a replacement for a changed `NoEcho` value was refused because another state
prefix records the stack (or that check could not run). cdkd keeps the state, and running the deploy again usually clears
the code. `--allow-unaddressed` turns this exit into `0`.

An ECS service that never stabilizes, or whose deployment circuit breaker fails
or rolls back the rollout, fails the deploy, so the deploy exits with `1` and
not with `2`; under `--no-wait` cdkd does not wait for it. A CloudFront wait
under `--full-wait` that runs out does not fail the deploy. [Exit codes](cli-reference-exit-codes.md) has the table for
every command.

## Related

- [`cdkd validate`](cli-validate.md): the problems that would stop a deploy, before you run it
- [`cdkd diagnose`](cli-diagnose.md): why a deploy failed
- [Choose a Wait Mode](wait-modes.md): the same choice, summarized for a first read
- [Roll Back a Failed Deploy](rollback.md): what the automatic rollback reverts when a deploy fails
- [State Store](state-management.md): the lock's layout, TTL and renewal
- [Benchmarks](benchmarks.md): what the wait modes cost in wall-clock time
