---
title: "cdkd deploy: tuning"
description: "cdkd deploy tuning flags: per-resource warn and timeout budgets, physical name prefixing, observed-state capture, VPC dependency relaxation, and CDK annotation handling."
---

# cdkd deploy: tuning

These `cdkd deploy` flags change how long one resource may run, what cdkd
names resources, how much it records for drift detection, how it orders VPC
work, and whether it honors a template's `UpdatePolicy`. For the full list of
deploy flags, see [cdkd deploy](cli-deploy.md#options).

```bash
# abort a stuck resource sooner
cdkd deploy MyStack --resource-timeout 10m
cdkd deploy MyStack --resource-timeout AWS::RDS::DBCluster=2h

# prefix declared names with the stack name
cdkd deploy MyStack --prefix-user-supplied-names

# skip the drift baseline
cdkd deploy MyStack --no-capture-observed-state

# honor the template's UpdatePolicy
cdkd deploy MyStack --update-policy

# keep CDK's VPC route ordering
cdkd deploy MyStack --no-aggressive-vpc-parallel

# fail on CDK warning annotations too
cdkd deploy MyStack --strict
```

## Options

| Flag | Default | Description |
| --- | --- | --- |
| `--resource-warn-after <duration>` or `<TYPE>=<duration>` | `5m` | Warn when one resource operation runs longer than this. Repeatable. |
| `--resource-timeout <duration>` or `<TYPE>=<duration>` | `30m`; up to 2h 15m [through Cloud Control](#which-limit-applies-to-a-resource) | Abort one resource operation that runs longer than this. Repeatable. |
| `--prefix-user-supplied-names` | `false` | Prefix physical names you declared with the stack name. |
| `--no-capture-observed-state` | capture on | Skip recording each resource's current AWS properties as the drift baseline. |
| `--update-policy`, `--no-update-policy` | skipped | Honor, or skip, the `UpdatePolicy` attributes cdkd supports. |
| `--no-aggressive-vpc-parallel` | relaxation on | Keep CDK's `DependsOn` edges from VPC Lambdas onto private-subnet routes. |
| `--strict` | `false` | Also fail when a stack carries CDK warning annotations. |
| `--ignore-errors` | `false` | Print CDK annotations but never fail the run. |
| `--no-local-custom-resources` | run locally | Under `--aws-emulator`, invoke custom resource functions in the emulator's own runtime instead of the official Lambda runtime image in Docker. See [Custom resources run on your machine](aws-emulator.md#custom-resources-run-on-your-machine). |

Some of these flags work on other commands too:

| Flags | Also accepted by |
| --- | --- |
| `--resource-warn-after`, `--resource-timeout` | `cdkd destroy`, `cdkd state destroy` |
| `--strict`, `--ignore-errors` | `cdkd synth` |
| `--no-local-custom-resources` | `cdkd destroy`, `cdkd state destroy`, `cdkd rollback` |
| The rest | `cdkd deploy` only |

## Per-resource timeout

cdkd puts a time limit on every create, update and delete, so that one stuck
resource cannot block the run forever. Two flags set the limit:
`--resource-warn-after` prints a warning, and `--resource-timeout` gives up.
They apply to `cdkd deploy`, `cdkd destroy` and `cdkd state destroy`.

```bash
# Warn sooner and give up sooner in a fast dev loop
cdkd deploy MyStack --resource-warn-after 90s --resource-timeout 10m

# Keep the default, and raise it only for types known to take longer
cdkd deploy MyStack \
  --resource-timeout AWS::CloudFront::Distribution=1h \
  --resource-timeout AWS::RDS::DBCluster=2h
```

When an operation passes the `--resource-warn-after` threshold, its progress
line gains `[taking longer than expected, Nm+]` (`Ns+` below a minute) and cdkd
logs a `WARN` line.
The operation keeps running.

When an operation passes the `--resource-timeout` threshold, the deploy or
destroy fails. The usual handling of a failure follows: a deploy rolls back,
and state is kept. The error names the resource, its type, the region, the
elapsed time and the operation:

```text
Resource MyBucket (AWS::S3::Bucket) in us-east-1 timed out after 30m during CREATE (elapsed 30m).
This may indicate a stuck Cloud Control polling loop, hung Custom Resource, or
slow ENI provisioning. Re-run with --resource-timeout AWS::S3::Bucket='<DURATION>'
to bump the budget for this resource type only, or --verbose to see the
underlying provider activity.
```

Some deletes run outside the resource's own create or update: the old copy of a
replaced resource, deleted after the rest of the deploy succeeds, and what an
earlier failed deploy left behind. Each of them gets its own time. When one of
them passes the timeout, cdkd prints a warning with the same error, and keeps
the resource recorded wherever it was (the state, the rollback journal or the
create-token ledger). A deploy still succeeds. The next `cdkd deploy` or
`cdkd destroy` tries the delete again, except that a deploy takes back a
resource only the create-token ledger names instead of deleting it. A destroy
counts the timeout as a failed delete or keeps the state for it.

A final snapshot taken before such a delete has its own limit of 60 minutes. An
old custom resource whose handler is in the same stack may not get a second try
after a destroy: when the handler is already gone, the next destroy warns you to
delete by hand what the custom resource manages.

After the timeout, cdkd's own retry of that operation sends no new attempt,
and neither do `cdkd destroy`'s delete loop or any provider's own retry or
wait loop (a status poll, an AWS waiter, a retry on a busy or propagating
resource): a loop that was waiting stops at the timeout and reports the
operation as not finished, never as done or deleted. A loop that was retrying
an AWS refusal reports that refusal. `cdkd destroy` also gives up before the
timeout when its next attempt could not start in time. Under
`--remove-protection`, a destroy attempt already promised (it is what puts the
protection back if AWS refuses the delete) is still sent when a stalled process
wakes up after the timeout.

What can still reach AWS after the timeout: an AWS call already in flight
when the timeout fired (it may finish on the AWS side), and the straight-line
calls remaining in a step that was running when it fired; no retry or poll
sends one. A loop that
sends a write per round (a retry, or one call per tag, policy or page of
objects) checks the timeout before each write, so it sends none of its later
ones. A custom resource handler still running when the timeout fired may
write its response afterwards; the state bucket's lifecycle rule and
`cdkd gc` remove that object.

A cleanup that must finish runs to its end after the timeout: deleting what a
failed create left behind, putting back a protection `--remove-protection`
turned off, a setting a failed update already changed (a Cognito user pool's
MFA, an EC2 instance the failed update stopped, an inline IAM policy whose
re-put failed, a subnet's cleared IP auto-assign settings), cancelling an Auto
Scaling instance refresh, a terminated instance's SSM associations, the rest
of an SNS subscription's attribute update once it cleared the filter policy,
a function setting a custom resource re-run changed, and the custom
resource's response object. A rollback that follows keeps its own retries.

A change made in two halves (a detach then an attach, a disable then an
enable, a stop then a start) is checked against the timeout once, before
its first half. Once AWS accepted that half, the second half, or putting
back the first when the second fails, still goes out after the timeout, and
its waits run on their own bound. An inline policy respelled with a different
document is put back instead, under its old name and document. When the
recorded document cannot be put back (it holds a dynamic reference or was not
recorded), cdkd reads the live one before the delete and puts that back; if
that read fails or returns no policy document, nothing is deleted and the
deploy stops. Ctrl-C there puts
the first half back where it can, or finishes the second, before cdkd stops.

### Value format

Both flags are repeatable, and each use takes one of two forms:

| Form | Example | Effect |
| --- | --- | --- |
| A bare duration | `30m` | Sets the default for every type. The last one wins. |
| `TYPE=DURATION` | `AWS::CloudFront::Distribution=1h` | Overrides the default for that type only. |

A duration is a number followed by `s`, `m` or `h`, such as `30s`, `90s`, `5m`
or `1.5h`. cdkd rejects these values before anything runs:

- a zero or negative duration, or one with a missing or unknown unit;
- a `TYPE` that does not look like `AWS::Service::Resource`;
- a warn threshold that is not less than its timeout, for the default or for
  one type.

If you lower `--resource-timeout` below `5m` and pass no
`--resource-warn-after`, cdkd lowers the warn threshold to
`min(5m, half the timeout)` and logs the value it chose.

### Which limit applies to a resource

A `TYPE=DURATION` override always wins. Without one, cdkd compares the default
with a minimum it keeps for certain slow types, and uses the larger of the
two. The default is the bare duration you pass. If you pass none, it depends
on how cdkd runs the operation:

| Operation | Default limit |
| --- | --- |
| Through an SDK provider | 30 minutes |
| Through [Cloud Control](supported-resources.md) | The time the type's schema gives the operation (`timeoutInMinutes`), 2 hours if it gives none; never less than 15 minutes or more than 2 hours. cdkd polls for that long, and the limit on the whole operation is 15 minutes longer. An update gets the longest of its create, update and delete. When it replaces the resource, the create and the delete each get their own time. |
| A nested stack | None. Every resource in the nested stack has its own limit. |

Any value you pass applies to all three, so `--resource-timeout 1h` also ends
a nested stack that takes longer than an hour in total. To raise the limit of
one type and keep these defaults, use the `TYPE=DURATION` form.

These are the minimums:

| Types | Built-in minimum |
| --- | --- |
| `AWS::CloudFormation::CustomResource` | 1 hour |
| `AWS::DynamoDB::Table`, `AWS::DynamoDB::GlobalTable` | 30 minutes; 75 minutes for an update |
| `AWS::RDS::DBCluster` | 60 minutes; 90 minutes for an update |
| `AWS::EFS::FileSystem` | 45 minutes for creation and updates, since an update can create a replacement. Under a shorter `--resource-timeout`, cdkd still polls a create for up to 30 minutes. |
| `AWS::EKS::Cluster` | 30 minutes for creation and deletion |
| `AWS::EC2::VerifiedAccessEndpoint`, `AWS::DirectoryService::MicrosoftAD` | 60 minutes for creation |
| Slow types such as `AWS::OpenSearchService::Domain`, Redshift, ElastiCache and MemoryDB clusters, and Image Builder images | 60 minutes |

The minimums exist for these reasons:

- cdkd polls an asynchronous custom-resource handler (the `isCompleteHandler`
  pattern) for up to an hour, or longer under a larger `--resource-timeout`
  for the custom resource's type.
- A DynamoDB table delete stacks several polling waits that share one
  allowance, which grows with a larger `--resource-timeout`. A table update can wait out DynamoDB's TimeToLive rate limit:
  AWS refuses a second TTL change for up to an hour after the previous one,
  and cdkd, like CloudFormation, retries the change every minute until AWS
  accepts it. A rollback or `cdkd drift --revert`, which run without a
  resource timeout, wait until AWS accepts.
- EFS waits for initial replication to finish when you create a replication
  source. Even an empty file system can take more than 15 minutes. EKS
  control plane creation and deletion can also take that long, and so can
  creating a Verified Access endpoint or a Microsoft AD directory.
- Deleting one of the slow types routinely takes 15 to 30 minutes.
- Changing an ElastiCache cache cluster's node type is an in-place update
  that cdkd waits out, and a large node can scale for longer than 30 minutes.
- Changing a Multi-AZ RDS DB cluster's instance class or storage is an
  in-place update that cdkd waits out. RDS applies it to the three instances
  one at a time, with a failover, which can take longer than 30 minutes.

The default for an SDK provider is `30m` and not `1h` so that one stuck
resource of an ordinary type does not hold the stack for an hour. A Cloud
Control operation gets the longer time CloudFormation gives it, because many
of those types take 15 to 50 minutes when nothing is wrong. Some schemas allow
36 hours. cdkd stops at 2 hours, so that a stuck resource there does not hold
the stack for longer than that.

While a Cloud Control operation runs, cdkd logs a `Still waiting` line every 10
minutes, after `--resource-warn-after` has passed. It names the operation, the time so far and the limit. To stop
earlier, pass a shorter `--resource-timeout`, or press Ctrl-C twice: the first
one lets the operation finish.

#### Edge cases

- **Custom resources get their full hour under the default `30m`.** To make
  them abort sooner, name the type:

  ```bash
  cdkd deploy MyStack --resource-timeout AWS::CloudFormation::CustomResource=5m
  ```

- **Some minimums apply to every operation on a type.** The DynamoDB
  30-minute minimum exists for deletes, but `--resource-timeout 5m` does not
  shorten a table's create or update limit either. Use
  `--resource-timeout AWS::DynamoDB::Table=5m` for that.
- **A short `--resource-timeout` does not shorten Cloud Control polling below
  15 minutes or the type's minimum.** The limit on the whole operation still
  ends the deploy at the value you set. A value above the polling limit raises
  it.
- **A rollback has only the polling limits.** `cdkd rollback` and the automatic
  rollback put no limit on the whole operation. Each Cloud Control operation
  they run ends at its polling limit.
- **A Cloud Control create stops polling shortly before its time limit** (30
  seconds, or a quarter of a shorter limit), so the failed deploy can record
  the request. The automatic rollback then checks how the create ended before
  it deletes anything: it waits for the create to finish and deletes the
  resource it made first, unless its `DeletionPolicy` keeps it.
  If cdkd still cannot tell how the create ended, the rollback journal keeps
  the request, and the next `cdkd deploy`, `cdkd destroy` or `cdkd rollback`
  checks it again. One Ctrl-C stops that check and keeps the request.

### Waits with a limit of their own

`--resource-timeout` also reaches the [ECS service steady-state
wait](cli-deploy-waits.md#ecs-service-steady-state) the default runs and the
waits [`--full-wait`](cli-deploy-waits.md#what-full-wait-adds) adds, so that a
wait does not give up before the limit you raised:

| Wait | Limit |
| --- | --- |
| Cloud Control create, update and delete status polling | The default above, 15 minutes to 2 hours. With an explicit `--resource-timeout`: the larger of 15 minutes (or the type's minimum above) and that value. |
| An SDK provider's wait for its resource's create, update or delete (a NAT gateway or load balancer becoming available, an RDS, DocumentDB or Neptune cluster or instance being deleted, an FSx file system, an EMR cluster, a DynamoDB table or global table, an ElastiCache cache cluster, a Route 53 zone's Accelerated Recovery) | The larger of the wait's own limit and an explicit `--resource-timeout` for the type, ending shortly before the resource's time limit. |
| A wait for a deleted resource to disappear, and the AppSync schema, VPC endpoint, transit gateway metering policy, EventBridge archive, GameLift game server group, SSM document, Connect instance, EventBridge pipe and event source mapping waits, and the DynamoDB table and replica waits for a delete to finish (within the delete's allowance) | Half of an explicit `--resource-timeout`, lower or higher than the wait's own limit. |
| ECS service steady state (default and `--full-wait`) | The larger of 600 seconds and the resolved `--resource-timeout`. |
| CloudFront `Deployed` (`--full-wait`) | The larger of 20 minutes and the resolved `--resource-timeout`. |
| Multi-AZ RDS DB cluster `available` after a class or storage change (`--full-wait`) | The larger of 90 minutes and a bare `--resource-timeout`; a `TYPE=DURATION` value for `AWS::RDS::DBCluster` replaces it. A storage optimization can take hours: raise it, such as `--resource-timeout AWS::RDS::DBCluster=6h`. |

## `--prefix-user-supplied-names`

By default cdkd creates a resource with the exact name you declared in CDK
code. This role, in stack `MyStack`, is named `my-role`:

```ts
new iam.Role(this, 'DeployRole', {
  roleName: 'my-role',
  assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
});
```

With `--prefix-user-supplied-names`, cdkd puts the stack name in front of the
declared name, which gives `MyStack-my-role`. The flag affects only the types
in the first row:

| Types | Default | With the flag |
| --- | --- | --- |
| IAM Role, User, Group, InstanceProfile, ManagedPolicy; ELBv2 LoadBalancer, TargetGroup | `my-role` | `MyStack-my-role` |
| Lambda Function, S3 Bucket, SNS Topic, SQS Queue, DynamoDB Table, Logs LogGroup, Events Rule, and the rest | `my-bucket` | No effect |
| Any type, when you declared no name | `MyStack-LogicalId-<hash>` | No effect |

Names that cdkd generates keep the stack-name prefix either way, because the
prefix is what makes them unique across stacks.

### Where to set it

| Where | Setting |
| --- | --- |
| Command line | `--prefix-user-supplied-names` |
| Environment | `CDKD_PREFIX_USER_SUPPLIED_NAMES=true` |
| `cdk.json` | `context.cdkd.prefixUserSuppliedNames: true` |

cdkd uses the first one that is set, in that order. `cdkd diff` reads the
same three, so it previews the naming the deploy uses.

```json
{
  "context": {
    "cdkd": { "prefixUserSuppliedNames": true }
  }
}
```

### What the flag does not do

- **It cannot be limited to one resource.** cdkd decides it once per deploy,
  and it applies to every name generated in that run.
- **It does not rename an existing resource by itself.** Changing the setting
  later makes the next deploy that updates an IAM role or managed policy
  replace it under the other name. The other types keep the name they were
  created with.

### Edge cases

- **Rollback after a failed deploy.** A deploy that fails records the setting
  in its rollback journal, the file in the state bucket that lists what the
  failed deploy did. [`cdkd rollback`](cli-rollback.md) then creates resources
  again under the names that deploy would have used, and you do not pass the
  flag again.
- **The deprecated opposite flag.** `--no-prefix-user-supplied-names`,
  `CDKD_NO_PREFIX_USER_SUPPLIED_NAMES` and
  `context.cdkd.noPrefixUserSuppliedNames` ask for what is already the
  default. Setting one prints a deprecation warning and changes nothing.
- **A stack first deployed before v0.94.0.** Earlier versions prefixed
  declared names by default, so a deploy on a newer version can replace a
  role or managed policy it updates. See
  [cdkd deploy: names prefixed before v0.94.0](cli-deploy-tuning-name-migration.md).

## `--no-capture-observed-state`

After each create or update succeeds, `cdkd deploy` reads the resource back
from AWS and records its current properties in state. That record is the
**drift baseline**: the picture of the resource that
[`cdkd drift`](drift.md) later compares AWS against.
`--no-capture-observed-state` skips the read.

```bash
cdkd deploy MyStack --no-capture-observed-state
```

Without the baseline, drift can compare only the properties you put in the
template. A change made in the console to a property you never set is then
invisible. Use the flag when deploy speed matters more than that.

The capture costs little. The reads run in the background, and the deploy
waits for the outstanding ones once, just before the final state save. That
adds roughly 200 to 300 ms in total.

To turn the capture off for a whole project, set it in `cdk.json`:

```json
{
  "context": {
    "cdkd": { "captureObservedState": false }
  }
}
```

The command-line flag wins over `cdk.json`, and `cdk.json` wins over the
default of `true`.

### Refreshing the baseline without deploying

To record a fresh baseline for resources that no upcoming deploy will touch,
run:

```bash
cdkd state refresh-observed MyStack
```

### Edge cases

- **Resources recorded by cdkd before v0.47.** Those records have no baseline.
  The first deploy that loads such a record fills the baseline in, with the
  same background reads, and later deploys are unaffected. A property the
  template sets that AWS holds differently keeps the recorded value there, so
  `cdkd drift` reports it.
  `--no-capture-observed-state` skips this as well.
- **A rollback that restores a resource.** When a failed deploy's rollback
  puts an updated resource back as it was, cdkd reads that resource back and
  records it as the new baseline, so `cdkd drift` compares against what the
  restore left in AWS. A property the restore sent that AWS did not take keeps
  the restored value in the baseline, so `cdkd drift` reports it.
  `--no-capture-observed-state` skips this read too.
  `cdkd rollback` has no such flag and always takes it.
- **One read that the flag does not skip.** When a
  [`NoEcho` custom resource](state-management-secrets.md#custom-resource-responses-marked-noecho)
  runs again, and another resource holds its value in a property that cannot
  change in place, cdkd reads that resource back to decide whether it must be
  replaced. cdkd compares the result in memory and never stores it.

## `--update-policy`

A template's `UpdatePolicy` is skipped by default; it is honored with
`--update-policy`. Skipped, cdkd applies each update in one step.
`--no-update-policy` skips it even when `cdk.json` turns it on.

```bash
cdkd deploy MyStack --update-policy
```

| Policy | With `--update-policy` |
| --- | --- |
| `AutoScalingScheduledAction` (`IgnoreUnmodifiedGroupSizeProperties: true`) | An Auto Scaling group update sends only the size properties the template changed. |
| `AutoScalingRollingUpdate` | A launch template, launch configuration, subnet or placement group change replaces the instances with an instance refresh, and the deploy waits for it. |
| `AutoScalingInstanceRefresh` | The same changes, plus `MixedInstancesPolicy` and the Availability Zones, start the instance refresh the policy declares, and the deploy waits for it. |
| `AutoScalingReplacingUpdate` (`WillReplace: true`) | The rolling update's changes create a new group, wait for its instances to be in service, then delete the old one. |
| `CodeDeployLambdaAliasUpdate` | A Lambda alias's `FunctionVersion` change shifts the alias through a CodeDeploy deployment, and the deploy waits for it. |
| Any other `UpdatePolicy` | Still skipped. |

A refresh needs the `autoscaling:StartInstanceRefresh`,
`autoscaling:DescribeInstanceRefreshes` and `autoscaling:CancelInstanceRefresh`
permissions. A CodeDeploy deployment needs `codedeploy:CreateDeployment`
(with `codedeploy:GetDeploymentConfig`, `codedeploy:GetApplicationRevision`
and `codedeploy:RegisterApplicationRevision`, which the IAM reference lists
as its dependent actions), `codedeploy:GetDeployment`,
`codedeploy:GetDeploymentGroup`, `codedeploy:ListDeployments`,
`codedeploy:StopDeployment`, `lambda:GetAlias` and `lambda:UpdateAlias`. `--no-wait` starts a refresh
without waiting; a CodeDeploy deployment is waited for anyway. How a rolling update maps
onto a refresh, and how a rollback reverts one, is in
[`UpdatePolicy` is opt-in](supported-features.md#updatepolicy-is-opt-in).

To turn it on for a whole project, set it in `cdk.json`:

```json
{
  "context": {
    "cdkd": { "updatePolicy": true }
  }
}
```

The command-line flag wins over `cdk.json`. With neither set, cdkd skips
the policy and prints a one-line hint on each update that a policy
`--update-policy` would honor applies to. See
[`UpdatePolicy` is opt-in](supported-features.md#updatepolicy-is-opt-in).

## `--no-aggressive-vpc-parallel`

By default cdkd starts work on a Lambda function in a VPC without waiting for
the private subnet's NAT route. `--no-aggressive-vpc-parallel` restores the
order that CDK asked for.

```bash
cdkd deploy MyStack --no-aggressive-vpc-parallel   # keep CDK's ordering
```

The background is that CDK adds defensive `DependsOn` edges from VPC Lambdas,
and from the resources around them, onto the private subnet's default route
and route-table association. cdkd drops those edges by default, so work that
does not need the route can start while the NAT gateway is still coming up.

The case that gains most is a CloudFront distribution whose origin is a Lambda
Function URL. With the edges dropped, the distribution and the NAT route are
created in parallel. How much time that saves depends on the wait mode:

| Wait mode | With the edges dropped |
| --- | --- |
| `--full-wait` | The deploy takes the longer of the NAT and CloudFront waits, not their sum. |
| default | The deploy finishes at about the same time, but CloudFront propagation starts minutes earlier. |

Dropping the edges is safe because the calls that use a VPC Lambda during a
deploy accept the function while its network interface is still being
provisioned. `CreateFunctionUrlConfig`, `AddPermission` and
`CreateEventSourceMapping` all succeed. A Lambda-backed custom resource, which
invokes the function, waits for the function to report `Active` first,
whatever this flag says.

An edge whose dependent is upstream of a custom resource or a nested stack is
kept, in every wait mode: the custom resource's handler (or one in the nested
stack) runs during the deploy and may need the route, and the NAT gateway
behind it, when it does. So a custom resource's VPC handler function is
created after the subnet's default route, as CDK asked, and under `--no-wait`
the custom resource also waits for that NAT gateway to be `available` before
it is invoked. Every other function, role, URL and event source mapping is
still created in parallel with the NAT gateway.

### When to opt out

- **A VPC Lambda is invoked during the deploy by something other than a
  custom resource upstream of it**, such as an SNS topic or a Step Functions
  task, and you want the NAT route up before the function is hit. cdkd keeps
  the edge only for a function upstream of a custom resource or a nested
  stack.
- **You want to avoid a slow rollback.** Suppose a Lambda's network interface
  fails to provision after the deploy has started creating a distribution
  against its Function URL. The rollback then has to delete both, and deleting
  a distribution takes around five minutes.

### Which edges are dropped

cdkd drops only the `DependsOn` edges between these type pairs. It leaves
`Ref` and `Fn::GetAtt` edges alone, and every other `DependsOn` as well.

| Depender (`from`) | Dependee (`to`) |
| --- | --- |
| `AWS::IAM::Role` | `AWS::EC2::Route` / `AWS::EC2::SubnetRouteTableAssociation` |
| `AWS::IAM::Policy` | `AWS::EC2::Route` / `AWS::EC2::SubnetRouteTableAssociation` |
| `AWS::Lambda::Function` | `AWS::EC2::Route` / `AWS::EC2::SubnetRouteTableAssociation` |
| `AWS::Lambda::Url` | `AWS::EC2::Route` / `AWS::EC2::SubnetRouteTableAssociation` |
| `AWS::Lambda::EventSourceMapping` | `AWS::EC2::Route` / `AWS::EC2::SubnetRouteTableAssociation` |

The flag affects deploys only. `cdkd destroy` orders deletes the same way with
or without it.

## CDK annotation messages

`cdkd synth` and `cdkd deploy` handle CDK `Annotations` the way the CDK CLI
does: an error annotation stops the run, and a warning or info annotation is
printed.

```ts
import { Annotations } from 'aws-cdk-lib';

Annotations.of(this).addWarning('Bucket has no lifecycle rule');
Annotations.of(this).addError('A retention period is required');
```

| Annotation | Printed as | Effect |
| --- | --- | --- |
| `addError(...)` | `[Error at /Construct/Path] message` | The run prints `Found errors` and exits non-zero. Nothing is deployed. |
| `addWarning(...)` | `[Warning at /Construct/Path] message` | The run proceeds, unless `--strict` is set. |
| `addInfo(...)` | `[Info at /Construct/Path] message` | The run proceeds. |

Which stacks cdkd checks depends on the command:

- `cdkd deploy` checks the stacks it will deploy, including dependencies it
  pulled in, before it changes anything in AWS. An error annotation on a stack
  outside that selection does not block the deploy, as with `cdk deploy`.
- `cdkd synth` checks every stack, or only the stack you named.
- `cdkd diff`, `cdkd list`, `cdkd import` and the other commands that
  synthesize do not fail on error annotations.

### `--strict`

`--strict` makes a warning annotation fail the run too. The run prints
`Found warnings (--strict mode)` and exits non-zero. Info messages never fail
a run. When errors and warnings are both present, the run fails with
`Found errors`.

### `--ignore-errors`

`--ignore-errors` prints every annotation but never fails the run. As the CDK
CLI says of its own flag, this ignores synthesis errors, "which will likely
produce an invalid deployment". When you pass `--strict` as well, `--strict`
wins, and both warnings and errors fail the run.

## Related

- [cdkd deploy](cli-deploy.md): every deploy flag, and the wait modes
- [cdkd deploy: safety & compatibility flags](cli-deploy-safety.md): the guards and their escape hatches
- [cdkd destroy](cli-destroy.md): the destroy side of the timeout flags
- [Detect and Fix Drift](drift.md): what the observed-state baseline is for
