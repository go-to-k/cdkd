---
title: cdkd destroy
description: "What cdkd destroy deletes, what it keeps or refuses to delete, how to preview it, and what is left afterwards."
---

# cdkd destroy

`cdkd destroy` deletes the AWS resources of a stack and then removes cdkd's
record of that stack. It asks for confirmation first. It also refuses to
delete anything that would lose data unless you opted in: a bucket that still
holds objects, a database with deletion protection on, a resource whose
`DeletionPolicy` is `Retain` or `Snapshot`.

```bash
# one stack, with a confirmation prompt
cdkd destroy MyStack

# every stack under a Stage, no prompt
cdkd destroy 'MyStage/*' --yes

# every top-level stack in the CDK app
cdkd destroy --all -f

# turn deletion protection off first
cdkd destroy MyStack --remove-protection

# skip the DeletionPolicy: Snapshot snapshots
cdkd destroy MyStack --skip-final-snapshot

# no CDK app needed, reads state only
cdkd state destroy MyStack --yes
```

cdkd decides what to delete from the stack's **state record**: the
`state.json` file in the state bucket that lists every resource cdkd deployed
for the stack. [`cdkd state destroy`](cli-state-writing.md#cdkd-state-destroy) reads
only that record, so it works without the CDK app. These pages apply to both
commands unless a section says otherwise.

## Preview what a destroy will remove

There is no `--dry-run`. Run the command without `--yes` instead: cdkd prints
every resource it would delete and waits for your answer. If you answer `n`,
cdkd has locked nothing and deleted nothing.

```text
$ cdkd destroy MyStack

Resources to be deleted (2):
  - Queue (AWS::SQS::Queue)
  - Handler (AWS::Lambda::Function)

Resources kept in AWS by their DeletionPolicy (1):
  - Uploads (AWS::S3::Bucket), DeletionPolicy: Retain

Are you sure you want to destroy stack MyStack and delete all 2 resources (1 kept in AWS by their DeletionPolicy)? (Y/n): y
  ✓ Handler (AWS::Lambda::Function) deleted
  ✓ Queue (AWS::SQS::Queue) deleted
  ⊘ Uploads (AWS::S3::Bucket) retained as mystack-uploads-1a2b3c4d5e6f — DeletionPolicy: Retain

✓ Stack MyStack destroyed (2 deleted, 1 retained, 0 errors)
```

The output above is trimmed to the lines you act on. In this run the bucket
has `DeletionPolicy: Retain`, so cdkd left it in AWS and stopped tracking it.

To see the same list without starting a destroy, run
[`cdkd state resources MyStack`](cli-state.md#cdkd-state-resources).

## What a destroy does, in order

```text diagram=destroy-flow
 Select stacks, plus every stack that depends on one (unless -e);
 a stack that depends on another goes first
   │
   ▼
 Checks that refuse before anything changes
   terminationProtection, an output another stack still imports,
   a damaged state record, no --yes on a non-interactive stdin
   │
   ▼
 List the resources and ask to confirm
   │
   ▼
 Take the stack lock, delete resources (dependents first)
   Retain    → left in AWS, record dropped
   Snapshot  → final snapshot taken, then deleted
   │
   ├─ every delete confirmed ─────▶ state.json and lock.json removed, exit 0
   │                                (event history kept unless --purge-events)
   │
   └─ a delete failed or was skipped, or Ctrl-C
                                 ─▶ state.json kept with what is left, exit 2
```

Each resource ends in one of five ways, and the summary line counts them:

| Summary line | The resource in AWS | Its entry in the state record |
| --- | --- | --- |
| `N deleted` | Gone | Removed |
| `N retained` | Kept, because of `DeletionPolicy: Retain` | Removed once the whole destroy succeeds |
| `N skipped` | May still exist | Kept |
| `N blocked` | Kept, not deleted | Kept |
| `N errors` | May still exist | Kept |

A delete AWS refuses for a reason that can pass, such as a dependency still
being removed, is retried 3 times over about 35 seconds. A delete AWS throttles
waits longer, up to 10 minutes in all, because AWS accepts only a few writes a second
for some types, such as Route 53 records. Neither retry runs past
`--resource-timeout`, and Ctrl-C ends the wait of a throttled one.

When a delete fails, cdkd does not delete the resources that resource depends
on, directly or through others. They are counted as `blocked`.
CloudFormation's `DELETE_FAILED` keeps them too: the failed resource may still
need them to be deleted later, as an ECS gateway needs its infrastructure
role. Resources that the failed resource does not depend on are still deleted.
A custom resource whose handler refused the delete, or could not be reached,
blocks the same way: the re-run sends the `Delete` to that handler again, so
its Lambda function and role are kept for it.

A run with skipped resources or errors exits `2` and keeps `state.json`, cut
down to the resources that are left. Running the same command again continues
from there. A failed delete is retried by the re-run, and the blocked resources
are deleted once it succeeds. A
[skipped resource](cli-destroy-skipped.md) other than such a custom resource
needs its state entry repaired first.

## What is left after a clean destroy

A destroy that exits `0` can still leave these behind:

- **Resources with a policy an older cdkd recorded unresolved.** An older cdkd
  stored a `DeletionPolicy` such as `Fn::If` without its value. The destroy
  keeps such a resource and says so; `cdkd deploy` records the value.
  An old copy that a replacement left under such an `UpdateReplacePolicy` is
  also kept: delete it yourself, because cdkd no longer tracks it.
- **Resources with `DeletionPolicy: Retain`.** The policy asks cdkd to keep
  them. cdkd no longer tracks them, so delete them in AWS when you are done.
- **A nested stack with `DeletionPolicy: Retain`.** Like CloudFormation, cdkd
  keeps it as a stack of its own, named `<parent>-<id>-retained-<hash>`, and
  prints that name. The same holds for a deploy that removes the row, or a
  rollback of the row's create. Delete its resources with
  `cdkd state destroy <that name>`. A row added back under the same id gets a
  new, empty nested stack. A nested stack that exports values, whose rollback journal
  still records failed operations, or whose create-token ledger names creates
  no record holds yet, is not kept. The destroy
  or deploy fails, and the row stays. If the move is interrupted, re-run the
  same command to finish it; until then cdkd refuses to deploy, delete,
  export or import that nested stack, and to delete the kept one.
- **Final snapshots of `DeletionPolicy: Snapshot` resources.** AWS bills for
  them. Delete them in AWS, or pass `--skip-final-snapshot` next time. See
  [final snapshots](cli-destroy-guards.md#deletionpolicy-snapshot-final-snapshots-on-delete-skip-final-snapshot).
- **The stack's deployment-event history.** cdkd keeps it so you can look back
  at what happened. Remove it with
  [`--purge-events`](#purge-events-also-delete-deployment-event-history-on-destroy).
- **Resources an earlier rollback kept.** A rollback leaves a
  `DeletionPolicy: Retain` resource in AWS and notes it in the state record.
  The destroy lists these resources before the prompt and then stops tracking
  them. Delete them in AWS. An access key among them stays recorded in the
  stack's `retained.json`, so no IAM user delete removes it. When that file
  cannot be written, or a state record or rollback journal that names
  `AWS::IAM::AccessKey` cannot be read, the destroy keeps the state and fails
  ([what a rollback cannot bring back](rollback.md#what-a-rollback-cannot-bring-back)).
  The removal reuses the reads the destroy already makes under the stack's
  lock, so a stack with no access key costs no extra S3 read, in the legacy
  layout too. One whose files name `AWS::IAM::AccessKey` (as a type or as any
  value) costs one more read of each such file. A stack whose last rollback
  kept a rotated key but could not save its result refuses until `cdkd rollback` does.
- **Stacks inside a CDK Stage, when you passed `--all`.** `--all` selects
  top-level stacks only. Use `cdkd destroy 'MyStage/*'` or `'**'`.

## What can stop a destroy

Each of these refuses or fails the destroy until you act. The linked section
says what to do.

| What stops it | What you see | Read |
| --- | --- | --- |
| No `--yes` and no terminal | `NON_INTERACTIVE_CONFIRM`, exit `1` | [Non-interactive runs](cli-destroy-prompts.md#non-interactive-runs) |
| `terminationProtection: true` on the stack, in the code or at its last deploy | `STACK_TERMINATION_PROTECTION`, exit `2` | [`--remove-protection`](#remove-protection-bypass-deletion-protection-on-destroy) |
| Another stack imports one of its outputs | `STACK_HAS_ACTIVE_IMPORTS` | [Use Another Stack's Outputs](cross-stack-references.md) |
| A bucket or ECR repository that still holds data | That resource fails, exit `2` | [Non-empty buckets and repositories](cli-destroy-guards.md#non-empty-s3-buckets-and-ecr-repositories) |
| Deletion protection on a resource | That resource fails with the AWS error, exit `2` | [`--remove-protection`](#remove-protection-bypass-deletion-protection-on-destroy) |
| A recorded setting that may protect a resource | cdkd refuses that delete, exit `2` | [Clear the setting before retrying](cli-destroy-protection.md#settings-cdkd-cannot-clear) |
| An Auto Scaling group with an instance protected from scale in, in `Standby` or retained | That group fails, exit `2` | [Auto Scaling groups with running instances](cli-destroy-protection.md#auto-scaling-groups-with-running-instances) |
| An Aurora cluster created with express configuration that still has an instance you added | That cluster is refused, exit `2` | [Aurora clusters created with express configuration](cli-destroy-guards.md#aurora-clusters-created-with-express-configuration) |
| A `Snapshot` resource cdkd cannot snapshot | That resource is refused, exit `2` | [When cdkd refuses to delete](cli-destroy-guards.md#when-cdkd-refuses-to-delete) |
| A nested stack named directly | Refused, exit `2` | [Nested stacks](#nested-stacks) |
| Another `--state-prefix` records the same stack | Refused before any prompt or delete | [The same stack name under another state prefix](#the-same-stack-name-under-another-state-prefix) |
| A damaged state record | `STATE_RESOURCES_MALFORMED`, exit `1` | [A damaged state record](cli-destroy-edge-cases.md#a-damaged-state-record-refuses-the-destroy) |
| Another command changed the stack's resources, superseded copies or rollback orphans, or deleted its record, after the destroy read its state and before it took the stack lock | `STATE_CHANGED`, exit `1`, nothing deleted; re-run the destroy | — |
| An unfinished `cdkd refactor` move involves the stack | `REFACTOR_UNFINISHED`, exit `1` | [If a refactor is interrupted](cli-refactor.md#if-a-refactor-is-interrupted) |
| The resource under a recorded name is not the one cdkd created | That resource is refused, exit `2` | [Resources deleted by name](#resources-deleted-by-name) |

For `terminationProtection`, the other way through is to set it to `false` in
your CDK code and redeploy. For an imported output, destroy the importing
stack first.

## Resources deleted by name

Many types are deleted by the name their state record holds. For some of
them cdkd also compares an id that AWS assigns at create and never reuses,
such as an IAM role's `RoleId`, a DynamoDB table's `TableId` (global tables
included) or a DocumentDB or Neptune cluster's `ClusterResourceId`, with the live
one before the delete. Where AWS assigns no id (a pipe, a schedule or a schedule
group, an S3 vector bucket or index, an RDS or Redshift snapshot, a serverless
cache, an Athena workgroup, a Lightsail domain, a SageMaker experiment and
others) it compares the creation time. Where the only value AWS assigns is part
of an ARN or an endpoint (a Lightsail database, disk or bucket, an EventBridge
connection, a classic load balancer and others) it compares that. When they
differ, the resource holding the name is not the one cdkd created. cdkd sends no
delete, keeps the record, and prints the `cdkd state orphan` command that drops
it.

For the old copy of a replaced resource there is no such command, because the
logical id names its replacement. cdkd leaves the other resource alone and stops
tracking the old copy. Where cdkd cannot tell whether the old copy still exists
(an RDS, DocumentDB or Neptune cluster or instance, an IAM user or group, a
DynamoDB table, a schedule, a log group, and types not checked), cdkd keeps
tracking it. Each deploy then tries again, and `cdkd destroy` deletes the rest of
the stack and keeps that one entry. When `cdkd state show --json` holds no
resource and no other `supersededResources` entry, and not before, end it with
`cdkd state orphan MyStack --stack-region us-east-1`.

Every other name-addressed type is deleted by its name alone: an SNS topic,
an SQS queue, a Lambda function and an SSM parameter among them. cdkd cannot
tell the resource it created from one created under the same name after it
was deleted, and deletes whichever holds the name. A record written before
cdkd recorded the id is deleted by name the same way.

If you delete a resource of a deployed stack by hand and create another under
its name, drop the stack's record of it before the next destroy:

```bash
cdkd state orphan MyStack --stack-region us-east-1 --resource MyTopic
```

## The same stack name under another state prefix

`cdkd destroy` and `cdkd state destroy` read the stack's marker in the
[stack registry](state-store-registry.md) before any prompt or delete. They
refuse when the marker names another `--state-prefix` that holds the stack,
because that record may name the same resources.

Decide which record you are keeping, and drop the other with the command the
refusal prints. `cdkd state orphan` never deletes a resource:

```bash
cdkd state orphan MyStack --stack-region us-east-1 --state-prefix team-a
```

Then run the destroy again.

A successful destroy removes the marker with the record. A resource the destroy
keeps (`RemovalPolicy.RETAIN`) is printed with the physical id it is left in
AWS as. It is also listed in `retained.json` beside the record's key, unless
its template sets its name. The next deploy starts a new lifetime of the stack,
whose generated names differ, so it creates new resources beside the kept ones
without a warning, as CloudFormation does. To manage a kept resource again,
adopt it with [`cdkd import`](import.md) before that deploy.
`cdkd state orphan` empties that list.

A destroy that keeps nothing still leaves a `retained.json`: when the stack
had none, it writes one holding an empty list
(`{"retainedVersion":1,"resources":[]}`), and an existing one stays as it is.
The file is never deleted: on a stack first deployed before generated names
carried a suffix, its absence sends the next deploy to the stack's earlier
`state.json` versions and deployment history instead. Leave the file alone;
[One stack name per account and region, internals](state-store-internals.md)
has the full rules.

A destroy that keeps an access key under `DeletionPolicy: Retain`, as a
rollback orphan in the state, or as a failed create in the rollback journal,
writes it to `retained.json` before it deletes that record, so a later delete of
its IAM user keeps the key. If that write fails, the destroy keeps the state,
names the key and exits non-zero: run it again once the state bucket is
writable. A deploy or rollback that keeps an access key writes it there too,
which ends the older-cdkd history license for that stack the same way a
destroy does.

A destroy by an older cdkd wrote no `retained.json`; the next deploy creates
beside what it kept in the same way.

If S3 denies access to the marker, the destroy warns and falls back to
listing the bucket's prefixes.

## Options

| Flag | Default | Description |
| --- | --- | --- |
| `[stacks...]` | — | Stack name(s) to destroy: CDK display paths with `*` / `**`, or exact physical names. |
| `--stack <name>` | — | A single stack name, as an alternative to the positional argument. |
| `--all` | off | Destroy every top-level stack in the CDK app (Stage stacks: `'**'`). |
| `-e`, `--exclusively` | off | Destroy only the stacks you name, not the stacks that depend on them. |
| `-y`, `--yes` | off | Answer the confirmation prompts automatically. |
| `-f`, `--force` | off | Same as `--yes` on `cdkd destroy`. |
| `--remove-protection` | off | Turn deletion protection off before each delete. |
| `--skip-final-snapshot` | off | Delete `DeletionPolicy: Snapshot` resources without the final snapshot (data loss). |
| `--no-local-custom-resources` | run locally | Under `--aws-emulator`, invoke custom resource functions in the emulator's own runtime instead of the official Lambda runtime image in Docker. See [Custom resources run on your machine](aws-emulator.md#custom-resources-run-on-your-machine). |
| `--purge-events` | off | After a clean destroy, also delete the stack's deployment-event history. |
| `--allow-unsupported-types <types>` | — | Comma-separated resource types to attempt through Cloud Control although cdkd reports them unsupported. |
| `--resource-warn-after <duration>` | `5m` | Warn when one resource delete runs long. Repeatable, and accepts `TYPE=DURATION`. |
| `--resource-timeout <duration>` | [`30m`, longer through Cloud Control](cli-deploy-tuning.md#which-limit-applies-to-a-resource) | Abort one resource delete that runs long. Repeatable, and accepts `TYPE=DURATION`. |
| `-a`, `--app <command>` | `cdk.json` / `CDKD_APP` | CDK app command, or a pre-synthesized cloud assembly directory. |
| `--output <path>` | `cdk.out` | Synthesis output directory. |
| `--state-bucket <bucket>` | `CDKD_STATE_BUCKET` / `cdk.json` | S3 bucket holding the state records. |
| `--state-prefix <prefix>` | `cdkd` | S3 key prefix for state files. |
| `--profile <profile>` | — | AWS profile. |
| `--role-arn <arn>` | `CDKD_ROLE_ARN` | IAM role to assume for AWS API calls. |
| `-c`, `--context <key=value>` | — | Context values, repeatable. |
| `--lookups`, `--no-lookups` | on | With `--no-lookups`, synthesis fails when the app needs a context lookup, instead of calling AWS. |
| `--verbose` | off | Verbose logging. |

The two `--resource-*` flags share their syntax with `cdkd deploy`; see
[per-resource timeout](cli-deploy-tuning.md#per-resource-timeout).

## Stack selection

You name stacks the same way as in every other command. The full pattern
syntax is in [stack selection](cli-list.md#selecting-stacks).

| You pass | It selects |
| --- | --- |
| Nothing, in an app with a single stack | That stack |
| `MyStage/Api` | The stack at that CDK display path |
| `MyStage-Api` | The stack with that exact physical CloudFormation name |
| `'MyStage/*'` | Every stack one level under `MyStage` |
| `'**'` | Every stack in the app, Stage stacks included |
| `--all` | Every top-level stack, as `cdk destroy --all` does |

### Stacks that depend on a selected stack

As `cdk destroy` does, cdkd also destroys every deployed stack that depends on
a stack you select, directly or through other stacks. The dependencies are the
ones the CDK app records in its cloud assembly: a cross-stack reference, a
`crossRegionReferences` reference, or an explicit `stack.addDependency()`.
The run names the added stacks before it starts:

```text
Also destroying 1 stack(s) that depend on the selected stack(s) (pass -e / --exclusively to destroy only the named stacks): Consumer (depends on Producer)
Found 2 stack(s) to destroy: Consumer (depends on Producer), Producer
```

An added stack names the stack you selected that it depends on, directly or
through other stacks.

Pass `-e` / `--exclusively` to destroy only the stacks you name. A stack that
depends on them then stays deployed and keeps references to what was deleted.

A dependent that is not deployed is not added; one whose state record of its
name is in another region than the app pins is not added either. A stack you
name that is not deployed still adds its deployed dependents, as in the AWS CDK
CLI. The selection does not grow upstream: `cdkd destroy Consumer` leaves
`Producer` running.

`--remove-protection` applies only to the stacks you name. An added stack with
termination protection is refused, and so are the stacks it depends on in that
run. Name it to remove its protection too.

### Order

cdkd destroys a stack before every stack it depends on: a dependency in the
cloud assembly, or a reference it finds in the templates (`Fn::ImportValue`,
`Fn::GetStackOutput`). This holds for the stacks you name too, in any order
you name them.

When a dependent is not destroyed (you answered `n` at its prompt, it is
termination-protected, or its destroy failed), cdkd does not destroy the
stacks it depends on through the cloud assembly in that run, and warns:

```text
Not destroying stack Producer: Consumer depends on it and was not destroyed in this run.
```

A stack whose output another stack still imports is refused on its own; see
[What can stop a destroy](#what-can-stop-a-destroy).

`--all` does not reach into a CDK Stage. It leaves the stacks inside a Stage
running and names them in one warning line, except a Stage stack that depends
on a top-level stack, which is destroyed with it. If every stack of the app is
inside a Stage, `--all` is refused; use `'**'`.

A name that matches nothing is reported with a warning, as in the AWS CDK CLI.

Display paths and wildcards need the CDK app to synthesize. When it does not,
see [Destroying without a working CDK app](cli-destroy-edge-cases.md#destroying-without-a-working-cdk-app).

### Nested stacks

A nested stack cannot be destroyed by name. Destroy its parent, which deletes
the nested stack with it.

`cdkd destroy '<child>'` is refused because the parent would still list the
nested stack as one of its resources. The parent's next deploy would then try
to create the nested stack's resources again.

If you do want to remove only the child and leave the parent pointing at
nothing, use `cdkd state destroy '<child>'`.

### Edge cases

- **A name that belongs to another app.** A stack that is in the state bucket
  but is not a stack of this app (a nested stack, or another app's stack that
  shares the bucket) gets its own warning and is skipped. This applies when you
  pass it beside names that did match.
- **A record of the name in another region.** A stack is destroyed only in the
  region it targets: its `env.region`, or for an env-agnostic stack the region
  you name with `--region` or `AWS_REGION`. When the name's only state is in
  another region, that state belongs to another deployment (the same app
  deployed per region, or a stack whose `env.region` you changed), so cdkd warns
  and skips the stack without touching it, as `cdk destroy` finds no stack
  there. To destroy that deployment, run destroy from an app targeting its
  region, or use `cdkd state destroy <stack> --stack-region <region>`. An
  env-agnostic stack with an inferred region (your profile or
  `AWS_DEFAULT_REGION`) still destroys the name's only record wherever it is.

## Confirmation

`cdkd destroy` lists the resources and asks before it deletes anything. The
default answer is yes (`Y/n`). `--yes` / `-y` and `--force` / `-f` skip the
prompt.

```bash
cdkd destroy MyStack --yes   # CI
```

Without a terminal (a piped, redirected or CI run) cdkd cannot ask, so it
refuses with `NON_INTERACTIVE_CONFIRM` and exit `1` unless you passed `--yes`.
Piping `y` into the command does not work.

[cdkd destroy: confirmation prompts](cli-destroy-prompts.md) covers the wording of
the prompt, what a refused run has and has not done, and the other commands
that follow the same rule. No refused prompt leaves a partial change or a held
lock behind.

## `--remove-protection`: bypass deletion protection on destroy

For the supported settings below, cdkd normally sends the delete as it is and AWS rejects it for a
resource that has deletion protection on. With the flag, cdkd turns the
protection off on each resource and then deletes it. You do not need to edit
the CDK code, redeploy, or use the console. The flag cannot override
[a setting that cdkd cannot safely clear](cli-destroy-protection.md#settings-cdkd-cannot-clear).

```bash
cdkd destroy MyStack --remove-protection
cdkd destroy --all --remove-protection -y
cdkd state destroy MyStack --remove-protection -y   # without the CDK app
```

Under this flag the prompt says how many resources will lose their protection,
and its default answer changes to no (`y/N`).

The flag turns off two kinds of protection:

- **`terminationProtection` on the stack.** cdkd logs a warning that names the
  stack and continues. The protection counts when the CDK code sets it, and
  when the stack was last DEPLOYED with it: as in CloudFormation, code that
  dropped the setting protects nothing until it is redeployed. Each deploy
  records the setting in the stack's state, which is how `cdkd state destroy`,
  with no CDK app, refuses a protected stack too.
- **Deletion protection on a resource** of one of the types below.

| Resource type | Protection field | Call that turns it off |
| --- | --- | --- |
| `AWS::Logs::LogGroup` | `DeletionProtectionEnabled` | `PutLogGroupDeletionProtection` |
| `AWS::RDS::DBInstance` | `DeletionProtection` | `ModifyDBInstance` with `ApplyImmediately` |
| `AWS::RDS::DBCluster` | `DeletionProtection` | `ModifyDBCluster` with `ApplyImmediately` |
| `AWS::DocDB::DBCluster` | `DeletionProtection` | `ModifyDBCluster` with `ApplyImmediately` (DocDB) |
| `AWS::Neptune::DBCluster` | `DeletionProtection` | `ModifyDBCluster` with `ApplyImmediately` (Neptune) |
| `AWS::Neptune::DBInstance` | `DeletionProtection` | `ModifyDBInstance` with `ApplyImmediately` (Neptune) |
| `AWS::DynamoDB::Table` | `DeletionProtectionEnabled` | `UpdateTable`, then a wait until `ACTIVE` |
| `AWS::DynamoDB::GlobalTable` | `DeletionProtectionEnabled`, on the table and on each cross-region replica | `UpdateTable`, then a wait until `ACTIVE`; for a replica, `UpdateTable` in its region just before the replica is dropped, turned back on if the drop is refused |
| `AWS::EC2::Instance` | `DisableApiTermination` | `ModifyInstanceAttribute` |
| `AWS::ElasticLoadBalancingV2::LoadBalancer` | attribute `deletion_protection.enabled` | `ModifyLoadBalancerAttributes` |
| `AWS::Cognito::UserPool` | `DeletionProtection` (`ACTIVE` / `INACTIVE`) | `UpdateUserPool` |
| `AWS::AutoScaling::AutoScalingGroup` | `DeletionProtection` | `UpdateAutoScalingGroup` |
| `AWS::EMR::Cluster` | `Instances.TerminationProtected` | `SetTerminationProtection` |
| `AWS::DSQL::Cluster` | `DeletionProtectionEnabled` | Cloud Control `UpdateResource` |
| `AWS::NeptuneGraph::Graph` | `DeletionProtection` | Cloud Control `UpdateResource` |
| `AWS::SMSVOICE::ProtectConfiguration` | `DeletionProtectionEnabled` | Cloud Control `UpdateResource` |
| `AWS::VerifiedPermissions::PolicyStore` | `DeletionProtection` (`{Mode: ENABLED\|DISABLED}`) | Cloud Control `UpdateResource` |
| `AWS::EKS::Cluster` | `DeletionProtection` | Cloud Control `UpdateResource` |
| `AWS::RDS::GlobalCluster` | `DeletionProtection` | Cloud Control `UpdateResource` |
| `AWS::DocDB::GlobalCluster` | `DeletionProtection` | Cloud Control `UpdateResource` |

One flag covers every type in the table. Protection that is not in the table,
such as a CloudFront distribution or S3 bucket retention, is left on. The
table is limited to the cases where AWS offers a synchronous call that turns
the protection off.

Two rows do more than the table says:

- **An Auto Scaling group** also has `DisableApiTermination` turned off on
  each instance it launched. cdkd then deletes the group with
  `ForceDelete=true`, so AWS terminates its running instances.
- **A Cognito user pool** needs its other settings sent back with the change.
  See [Cognito user pools](cli-destroy-protection.md#cognito-user-pools).

A DocDB instance has no protection field, so only the DocDB cluster is listed.

[cdkd destroy: deletion protection](cli-destroy-protection.md) covers what happens
when turning the protection off fails, how cdkd puts the protection back after
a failed delete, and the commands to put it back by hand.

## `--purge-events`: also delete deployment-event history on destroy

A destroy removes `state.json` and `lock.json` but keeps the stack's
deployment-event history, the log of what each deploy and destroy did. The
history lives under the stack's `deployments/` prefix in the state bucket, so
the bucket is not empty after a teardown. `--purge-events` deletes the history
too:

```bash
cdkd destroy MyStack --purge-events -y
```

The purge runs only after a clean, uninterrupted destroy of that stack. A
failed or interrupted destroy keeps its events, because you need them for the
retry. With several stacks, each cleanly destroyed stack is purged on its own.

`cdkd state destroy` does not take this flag. Use
[`cdkd events prune '<stack>' --all`](cli-events.md) instead, which also works
for a stack that is already destroyed.

### Edge cases

- **The purge fails.** cdkd logs a warning. The destroy already succeeded and
  still exits `0`.
- **{kbd:ctrl+c} after the stack was fully destroyed.** The purge still runs,
  because nothing is left to retry and the run reports success.
- **A versioned state bucket.** The purge also deletes the earlier versions
  under the stack's `deployments/` prefix, including streams an earlier delete
  left behind a delete marker. That needs `s3:ListBucketVersions` and
  `s3:DeleteObjectVersion`. Without them the destroy still succeeds and a
  warning prints first. What the purge does not reach is listed in
  [Earlier versions on the versioned state bucket](cli-events.md#earlier-versions-on-the-versioned-state-bucket).

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Everything was destroyed. |
| `1` | Hard error, including a confirmation prompt refused on a non-interactive stdin. |
| `2` | Partial: resources failed or were skipped, or the run was interrupted with work left. `state.json` is preserved; re-run to finish. |
| `130` | Force-quit by {kbd:ctrl+c}. A stack lock may be left behind. See [Interrupting a destroy](cli-destroy-edge-cases.md#interrupting-a-destroy-ctrl-c-sigterm). |

The full cross-command table is in the [CLI Reference](cli-reference.md).

## In this section

- [cdkd destroy: data guards and final snapshots](cli-destroy-guards.md): why a
  non-empty bucket or repository fails the destroy, and how
  `DeletionPolicy: Snapshot` and `--skip-final-snapshot` work.
- [cdkd destroy: deletion protection](cli-destroy-protection.md): how
  `--remove-protection` behaves, and how to put a guard back.
- [cdkd destroy: confirmation prompts](cli-destroy-prompts.md): the prompt, CI
  runs, and every other command that prompts before a change.
- [cdkd destroy: skipped resources](cli-destroy-skipped.md): what `N skipped`
  means, each cause, and how to finish the destroy.
- [cdkd destroy: interruption and damaged state](cli-destroy-edge-cases.md):
  {kbd:ctrl+c}, a state record cdkd refuses to read, and destroying without a
  working CDK app.

## Related

- [CLI Reference](cli-reference.md) — every command and the full exit-code table
- [`cdkd state`](cli-state.md) — the flags of `cdkd state destroy`, and the rest of the state command family
- [Orphan Instead of Destroy](orphan-vs-destroy.md) — when to drop state instead of deleting resources
- [`cdkd rollback`](cli-rollback.md) — reverting a failed or interrupted deploy
- [State Store](state-management.md) — state records, locks, and force-unlock
- [Review Past Deploys](deployment-events.md) — the history `--purge-events` deletes
- [Troubleshooting](troubleshooting.md) — what to do when a destroy fails
