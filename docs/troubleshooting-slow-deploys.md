---
title: Slow deploys, throttling and retries
description: "Find why a cdkd deploy is slow, what cdkd retries and for how long, and what to do when the retries run out."
---

# Slow deploys, throttling and retries

cdkd deploys independent resources in parallel and retries the errors that
usually clear by themselves. This page explains what limits a deploy's speed,
what cdkd retries and for how long, and how to read the line it prints when
it stops retrying.

On this page:

- [Deployment is Slow](#deployment-is-slow)
- [Cloud Control API Rate Limit](#cloud-control-api-rate-limit)
- [A name is still held by the resource you just deleted](#a-name-is-still-held-by-the-resource-you-just-deleted)
- ["cdkd stopped waiting for it" — a network outage during a Cloud Control operation](#cdkd-stopped-waiting-for-it-a-network-outage-during-a-cloud-control-operation)

## Deployment is Slow

A deploy is slower than it should be when a handful of independent resources
takes well over a minute, or when adding resources that do not depend on each
other lengthens the deploy roughly in proportion.
[Benchmarks](benchmarks.md) has the figures to compare against.

There are four usual causes:

| Cause | How to check |
| --- | --- |
| A long dependency chain | [Inspect the dependency graph](#inspect-the-dependency-graph) |
| A resource on the slower Cloud Control route | [Resources on the Cloud Control route](#resources-on-the-cloud-control-route) |
| Cloud Control throttling | `Rate exceeded` under `--verbose`; see [Cloud Control API Rate Limit](#cloud-control-api-rate-limit) |
| Asset publishing | Slow asset steps before provisioning starts; see the asset flags under [Cloud Control API Rate Limit](#cloud-control-api-rate-limit) |

To see which step takes the time, [measure where the time goes](#measure-where-the-time-goes).
To see which resources take it, [find the slowest resources](#find-the-slowest-resources).

### Find the slowest resources

Every deploy and destroy records how long each resource took, so you can
rank the resources of a finished run without deploying again. The newest run
comes first in `cdkd events`; its id goes to `--run`:

```bash
run=$(cdkd events MyStack --json | jq -r '.runs[0].runId')
cdkd events MyStack --run "$run" --json | jq -r '
  map(select(.logicalId and .durationMs)) | sort_by(-.durationMs) | .[]
  | "\(.durationMs)ms  \(.stackName)/\(.logicalId) (\(.resourceType)) \(.operation) [\(.provisionedBy // "?")]"'
```

```text
371619ms  MyStack/AuroraWriter (AWS::RDS::DBInstance) CREATE [sdk]
79210ms  MyStack/VpcEndpoint (AWS::EC2::VPCEndpoint) CREATE [cc-api]
1840ms  MyStack/Uploads5E5E9B2F (AWS::S3::Bucket) CREATE [sdk]
```

| Part | What it means |
| --- | --- |
| `durationMs` | How long the resource's create, update or delete took, failed and skipped attempts included |
| `[sdk]` / `[cc-api]` | The route cdkd used; see [Resources on the Cloud Control route](#resources-on-the-cloud-control-route) |
| `[?]` | The record does not say which route was used |
| A nested stack's resources | Listed in the parent's run under the nested stack's `stackName`; the parent's `AWS::CloudFormation::Stack` row includes their time |
| Rollback steps | Carry no duration, so a rollback's own steps are not listed |

Without `jq`, `cdkd events MyStack --run "$run"` prints the same events in
the order they ran, each `RESOURCE_SUCCEEDED` row ending in its duration.
[Deployment Event Format](deployment-events-format.md) lists every field.

### Measure where the time goes

`CDKD_PHASE_TIMINGS=1` makes a deploy end with a report of where its time
went. It makes no AWS call of its own.

```bash
CDKD_PHASE_TIMINGS=1 cdkd deploy MyStack
```

Trimmed to its main lines:

```text
Phase timings (CDKD_PHASE_TIMINGS=1):
  run (16.10s wall)
    node startup + module load         328ms   2%
    synth + state bucket prep          1.70s  11%
    assets + stacks, summary          13.43s  83%
  stack MyStack (us-east-1) (12.61s wall)
    lock acquire                       592ms   5%
    state load                         389ms   3%
    diff                                 1ms   0%
    resource create                   13.40s  x5, max 8.21s (Table AWS::DynamoDB::Table)
    resource DAG                       8.22s  65%
    final state save                   1.25s  10%
```

| Line | What it means |
| --- | --- |
| A line with `%` | One step of the run, one after another; the steps add up to the scope's wall time |
| A line with `x<n>` | A repeated operation: its count, the total, and its slowest occurrence |
| `resource DAG` | All resource operations, run in parallel |
| `resource create` / `update` / `delete` | The provider calls, added up; they overlap, so the total can exceed the wall time |
| `state saves`, `cloud control polls`, `provider waits` | Steps inside the state saves, the Cloud Control waits and a provider's own waits, added up across the run |

When most of the time is in `resource DAG`, the slowest resource decides the
deploy, unless the stack has more independent resources than `--concurrency`
(default 20). The `ready, waiting for a --concurrency slot` line shows how long
resources waited for a free slot, creates, updates and deletes added up; when
it is large, raise `--concurrency`. Time in the other steps is cdkd's own work, mostly round trips to the
state bucket.

### Inspect the dependency graph

A dry-run deploy with `--verbose` builds the graph and stops before touching
AWS:

```bash
cdkd deploy MyStack --dry-run --verbose
```

```text
... DEBUG [DagBuilder] Dependency graph built: 4 nodes, 3 edges
... DEBUG [DagBuilder] Level 0: 2 resources - Bucket, Table
... DEBUG [DagBuilder] Level 1: 1 resources - Role
... DEBUG [DagBuilder] Level 2: 1 resources - Function
... DEBUG [DagBuilder] Execution levels computed: 3 levels
✓ Dry run completed - no actual changes made
```

A level is a group of resources that do not depend on each other. Resources
in a chain cannot run at the same time, so a graph with many levels and few
resources per level is what slows a deploy down. A real deploy prints the same
figure in one line:
`Deploying 4 resource(s) (DAG: 3 levels, max parallel: 20)`.

During a deploy each resource starts as soon as its own dependencies
complete, so cdkd does not wait for a whole level to finish. A destroy works
the same way in reverse: a resource is deleted as soon as every resource that
depends on it is gone, so one slow delete does not hold back unrelated ones.

### Remove dependencies the template does not need

cdkd works out the order from the `Ref` and `Fn::GetAtt` references in the
template. An explicit `addDependency` between resources that do not use each
other adds nothing except a wait:

```typescript
const bucket = new s3.Bucket(this, 'Bucket');
const role = new iam.Role(this, 'Role', {
  assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
});
// delete this line: the role does not use the bucket
role.node.addDependency(bucket);
```

### Resources on the Cloud Control route

```bash
cdkd state show MyStack
```

```text
MyTopic
  Type: AWS::SNS::Topic
  PhysicalID: arn:aws:sns:us-east-1:123456789012:MyTopic
  ProvisionedBy: cc-api
```

`ProvisionedBy: cc-api` means cdkd manages the resource through the Cloud
Control API, which is slower than one of cdkd's own SDK providers. cdkd sends
a resource there when its template carries a top-level property the SDK
provider does not send, and the resource stays there on later deploys.

Whether you need to act depends on the type:

- For some types cdkd moves the resource back by itself. Once cdkd covers
  every property the resource uses, the next deploy that changes the resource
  moves it back in place. See
  [`cdkd diff` shows `[returning to SDK provider]`](troubleshooting-mismatch.md#cdkd-diff-shows-returning-to-sdk-provider).
- For any other type, move it yourself with
  `--recreate-via-sdk-provider <LogicalId>`. This flag destroys and recreates
  the resource.

`--recreate-via-sdk-provider` refuses while the template still carries the
property that sent the resource to Cloud Control. Remove the property, or
pass `--prefer-sdk-route <Type>:<Prop>` to accept that the property is
dropped.
[Provisioning Layers](provisioning-layers.md) explains the two layers, and
[cdkd deploy: safety & compatibility flags](cli-deploy-safety.md) the flags.

## Cloud Control API Rate Limit

```
ProvisioningError: Failed to create resource MyTopic
Caused by: CREATE failed for MyTopic: Rate exceeded
```

The Cloud Control API throttled the request (`ThrottlingException`). AWS
publishes no rate quota for Cloud Control, but it throttles when requests
arrive too fast, and a stack with many independent resources issues many
calls at once.

cdkd retries a throttled request by itself, so you normally see this message
only under `--verbose` or after the retries are used up. If throttling fails
the deploy, lower the concurrency:

```bash
# default 20, concurrent resource operations
cdkd deploy MyStack --concurrency 4

# default 4, concurrent stacks
cdkd deploy --all --stack-concurrency 2
```

Asset publishing has its own limits: `--asset-publish-concurrency` (default 8)
and `--image-build-concurrency` (default 4).

### What cdkd retries

cdkd retries create, update and delete operations during `cdkd deploy`, and
the replays `cdkd rollback` and `cdkd drift --revert` perform. The schedule
depends on the kind of error:

| Kind of error | Examples | Retries | Total wait |
| --- | --- | --- | --- |
| Throttling and transient | Rate limits, a resource still leaving `Pending`, HTTP 500 / 502 / 503 / 504 | 8, backing off 1s to 8s | 47s |
| IAM propagation | `cannot be assumed`, `not authorized to perform`, `Invalid IAM Instance Profile`, `not authorized to access the Log Destination`, `is not authorized to create managed-rule`, and any service saying it could not assume, invoke or use a role, or that a role is invalid (`Unable to assume role`, `Operations role ARN ... isn't valid`) | 26, every 0.25s to 2s | 47.75s |
| A name still held by a deleted resource | `QueueDeletedRecently`, Step Functions `StateMachineDeleting` | 8, backing off 2s to 10s | 64s |
| A Cloud Control failure that names no reason, while a role it references was created or updated by this deploy under two minutes ago | `Error occurred during operation 'AWS::SageMaker::Image ...'`, `Invalid request provided: CREATE` | 6, backing off 5s to 20s | 95s |

An access denial that says the call was refused `with an explicit deny` (by a
service control policy, a permissions boundary, a bucket policy or any other
policy's `Deny` statement) is not retried on the schedules above, even though
its message contains `not authorized to perform`: waiting does not lift a
`Deny`. cdkd fails on the first answer, and an S3 bucket error names the policy
type. A few resources keep a small retry of their own outside these schedules,
such as the `AWS::ApiGateway::Account` CloudWatch-role update and a custom resource's re-invoke
described below.

The reads behind cdkd's safety checks have a retry of their own: whether a
generated name is already taken, whether an RDS restore source is the
resource a replacement deletes first, who holds a resource a rollback
re-adopts or deletes, whether a resource an earlier failed update left
changing has settled, and which account a destroy of an account-pinned stack
runs under. Such a read is retried only when it is throttled, up to
four times, backing off 1s to 8s (15s in all). Any other failure decides the
check at once.

Below all of these, every AWS call waits at most 10 seconds for its network
connection to open. A connection the network silently drops fails that
attempt, and the AWS SDK retries it on a new connection, so a dropped
connect costs seconds instead of the operating system's connect timeout
(about two minutes on Linux). Only the connect is bounded: a call that is
connected and waiting for AWS's answer, such as a custom resource handler
that runs for minutes, is not cut short.

Two kinds of resource are outside this retry: custom resources (`Custom::*`
and `AWS::CloudFormation::CustomResource`) and nested stacks
(`AWS::CloudFormation::Stack`).

A custom resource has its own retry. When your handler returns `FAILED` with a
reason that looks like a missing permission, cdkd invokes the handler again.
`CDKD_CR_AUTHZ_MAX_RETRIES` sets how many times (default 2, at most 10), and
`0` turns this off.

### Reading the "gave up after" line

When the retries run out, cdkd prints one line at the default log level:

```text
MyFunction: gave up after 26 IAM-propagation retries over 47.75s of propagation backoff (the full propagation budget) - The role defined for the function cannot be assumed by Lambda.
```

When cdkd can see how the AWS SDK parsed the failing response, the line ends
with a bracketed summary:

```text
MyQueuePolicy: gave up after 5 IAM-propagation retries over 5.75s of propagation backoff - Failed to create SQS queue policy MyQueuePolicy: InternalFailure. Re-run with --verbose for AWS's own message. [name=InternalFailure http=500 requestId=ebf581cc-6072-5ffc-943a-e33312488615]
```

What the line tells you:

- **It ends with `(the full propagation budget)`.** cdkd retried to the end of
  its schedule. Usually IAM took longer than 47.75s to propagate. Re-run the
  deploy. If it happens again, open an issue and include the line.
- **It ends the same way, but AWS also uses the message for permanent
  problems.** Then the cause is a real misconfiguration, such as the Step
  Functions
  [log-destination](troubleshooting-permissions.md#the-state-machine-iam-role-is-not-authorized-to-access-the-log-destination)
  error. Fix what the AWS message names. Re-running never succeeds.
- **It has no budget note and a low retry count.** Something ended the retries
  early: an explicit deny, or an error cdkd could not classify. Read the
  bracket. Report it if the status is a 5xx other than 500 / 502 / 503 / 504,
  or if the bracket shows `no-$metadata`.
- **It says `transient server-error retries (HTTP 5xx)`.** The retries were
  spent on transient server errors and not on IAM propagation. Re-run.
- **There is no such line at all.** The retry never started. Either cdkd did
  not recognise the error, or the resource is a custom resource or a nested
  stack. Report the unrecognised wording, unless the resource is one of those
  two types.

Details of the line:

- `Re-run with --verbose for AWS's own message.` means cdkd shows only the
  error's name, because AWS's text can name your account and role. `--verbose`
  prints the full text.
- `UnknownError` in place of a message is the AWS SDK's placeholder for a
  response with no message text.
- The bracket is often the whole diagnosis: `name` and `http` are what cdkd
  classifies on, and `requestId` is what AWS support needs.
- `no-$metadata` in place of `http=` means the failure never reached the SDK's
  error parsing: a network or protocol failure.
- The seconds count propagation backoff only. A throttle in between uses an
  attempt without counting, so the retry count on a full-budget line can be
  below 26.
- `--verbose` prints each attempt with its running total
  (`attempt 15/26, 25.75s backoff through this attempt`).
- The line can appear during `cdkd rollback` and an automatic rollback as well
  as during `cdkd deploy`.

[Troubleshooting internals](troubleshooting-internals.md) has the exact
schedules and the custom-resource retry rules.

## A name is still held by the resource you just deleted

A destroy followed straight away by a deploy fails on a name that looks free:

```
ProvisioningError: Failed to create resource MyQueue
Caused by: You must wait 60 seconds after deleting a queue before you can create another with the same name.
```

Some services keep a name reserved for a while after the delete returns. cdkd
retries the create for 64 seconds, so usually you never see this error.

| Type | Window |
| --- | --- |
| `AWS::SQS::Queue` | 60s, stated by the service |
| `AWS::StepFunctions::StateMachine` | About 23s of `status: DELETING` on an idle machine |
| `AWS::S3::Bucket` | Bucket names are global and released asynchronously |

Wait and re-run. When the retries run out, the line says so:

```
MyQueue: gave up after 8 name-cooldown retries over 64.00s waiting for the name to be released (the full name-cooldown budget) - <the AWS message>
```

You can hit the Step Functions case without having declared a state machine.
Any CDK app that uses `custom_resources.Provider` with an `isCompleteHandler`
contains one.

### Name errors that waiting does not fix

cdkd does not retry these, so do not wait for them:

- ELBv2 `DuplicateLoadBalancerName` and DynamoDB's create-side refusal, which
  mean the resource still exists.
- A Secrets Manager name scheduled for deletion, which can be held for 7 to 30
  days.

### During a `--replace`

During a `--replace` the retry runs once per replacement attempt, so a
custom-named SQS queue can appear to hang for up to about 11 minutes.

## "cdkd stopped waiting for it" — a network outage during a Cloud Control operation

```text
CREATE of Dbwriter9B286E50 was accepted by Cloud Control API, but cdkd stopped
waiting for it (cdkd could not reach Cloud Control API for 121s: connect
ECONNREFUSED 100.72.0.178:443). The operation may still be running in AWS, and
cdkd has NO state record for it: when the failed deploy records the request in
the stack's rollback journal, the next cdkd deploy, destroy or rollback checks
how it ended, and otherwise any resource it creates is untracked. Check what it
did with:
  aws cloudcontrol get-resource-request-status --request-token <token> --region ap-northeast-1
```

Your connection dropped while a Cloud Control operation was running. A VPN
that reconnects is the usual cause.

Cloud Control runs an operation inside AWS and gives cdkd a request token.
cdkd asks for the result with that token until the operation finishes, and
the operation continues whether or not cdkd can reach AWS. cdkd keeps trying
for about two minutes without a connection. After that it gives up, and it
does not know how the operation ended.

The same message, with `(CREATE timeout for <LogicalId> after 7200s; ...)` or
`(the per-resource deadline for <LogicalId> (--resource-timeout) was about to run out ...)`, means the
create outlived cdkd's polling limit or your
[`--resource-timeout`](cli-deploy-tuning.md#per-resource-timeout). Raise the
limit for the type, such as `--resource-timeout AWS::MSK::Cluster=3h`.

For a create, cdkd records the request token in the stack's rollback journal.
The deploy's automatic rollback checks the request first, waiting while it is
still running, and deletes the resource it made, unless its `DeletionPolicy`
keeps it, before the resources it depends on. The next `cdkd deploy`, `cdkd destroy` or `cdkd rollback` of the stack reads
the request's status before doing anything else, waiting while it is still
running:

| How the create ended | What cdkd does |
| --- | --- |
| It made the resource, the next `cdkd deploy` still declares it with the same properties (none of them a secret), and cdkd can prove the resource is that create's: AWS minted its id, or its creation time falls inside the request's run | The deploy takes the resource over instead of creating another, and records it in state as if the create had returned |
| It made the resource, and AWS minted its id, in any other case | Records it as a resource the failed deploy created, and prints its physical id. `cdkd destroy`, `cdkd rollback --revert-failed` and the next successful deploy delete it as its `DeletionPolicy` directs |
| It made the resource, its id is a name (one you or cdkd chose, or an ARN built from one), and the row above does not apply | Records it the same way, but cdkd cannot prove the resource under that name is still the one the create made, so every command names it in a warning instead of deleting or taking it over. A deploy that creates the resource again asks for the same name: [`cdkd import`](import.md) it (`--resource <LogicalId>=<id>`) or delete it in AWS, then re-run |
| It made nothing | Forgets the request; the deploy creates the resource again |
| Cloud Control no longer has the request | Warns and forgets it. Requests expire after seven days, and a request is not visible from another account or region. Look for the resource in the console, then import or delete it |
| Still running, or its status cannot be read for now (for `cdkd deploy`, also the resource it made under a fixed name) | Refuses the command, and prints the status command for a request. Re-run once the request has finished |

A replacement's new copy is a create too: when cdkd stopped waiting for it, the
request is recorded beside the resource it was replacing, whose state record
stays. The rows above apply, except that the next deploy never takes the new
copy over (the record still names the old one): it is recorded as the
replacement's new copy and deleted, or named, as above.

If the status can never be read (the request belongs to an account you can no
longer reach), check the resource by hand, then remove the request from the
journal with the `cdkd rollback <stack> --drop-failed <logicalId>` command the
refusal prints.

### After an update or a delete

Only a create, a replacement's included, can leave a resource without a state
record. After an update or
a delete the resource still has its record, so re-running `cdkd deploy` or
`cdkd destroy` finishes the job once the network is back.

If the same deploy also reported `Failed to save partial state before
rollback` or `Failed to write rollback journal`, the outage took those too. See
[After a failed or interrupted deploy](troubleshooting.md#after-a-failed-or-interrupted-deploy).

## Related

- [Troubleshooting](troubleshooting.md): the common problems and the list of
  every troubleshooting page
