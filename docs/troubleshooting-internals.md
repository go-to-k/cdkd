---
title: Troubleshooting internals
description: "The mechanisms behind the Troubleshooting entries: lock acquisition, retry schedules, orphan prevention, and proxy handling."
unlisted: true
---

# Troubleshooting internals

The [Troubleshooting](troubleshooting.md) pages give the fix for each error.
This page holds the mechanism behind some of those entries, for someone
changing cdkd or reading a run closely. Nothing here is needed to apply a fix.

## Lock acquisition

`cdkd deploy`, `cdkd rollback` and `cdkd scrub` retry a held lock 3 times at
2-second intervals: 4 attempts, about 6 seconds. Two refinements:

- When an attempt fails but cdkd then finds no lock, the holder released it in
  between. cdkd tries again at once without counting that as a retry, up to 3
  extra attempts per command.
- Past those, an attempt that finds no readable lock waits the same 2 seconds.
  If the last one still fails, the message says `No lock could be read after
  the last failed attempt` instead of naming a holder. A `lock.json` that is
  not a readable lock also fails this way.

The commands that write state without deploying fail fast on contention:
`cdkd destroy`, `cdkd state destroy`, `cdkd import`, `cdkd export`,
`cdkd orphan`, `cdkd drift --accept`, `cdkd drift --revert` and
`cdkd state refresh-observed`. The exception is `cdkd export`'s nested-stack
children, which retry 6 times at 5-second intervals, a ceiling of about 30
seconds.

Nested-stack children are locked separately. A child teardown reached from
`cdkd deploy` (because the template no longer declares the child) or from
`cdkd rollback` fails fast on the child's lock, even though the parent's lock
was acquired with retry.

`cdkd orphan` and `cdkd state orphan` differ in how they treat the lock:

| Command | Lock behaviour |
| --- | --- |
| `cdkd orphan '<path>'...` | Takes the lock; fails fast when it is held |
| `cdkd state orphan '<stack>'...` | Takes no lock; refuses while one is held; `--force` deletes that lock, including a live one |
| `cdkd state orphan '<stack>' --resource <logicalId>` | Takes the lock like `cdkd orphan`; `--force` does not bypass a held one |

### The lock record

`lock.json` holds `owner`, `timestamp`, `expiresAt` and an optional
`operation`. `expiresAt` is what the expiry check, the `expires in` clause of
the error and the renewal loop all read. It is `timestamp` plus the 30-minute
TTL, rewritten every 2 minutes while the holder runs. The TTL therefore
measures silence, not duration: it tolerates fourteen consecutive missed
renewals before it lapses. A truncated `lock.json` with no `expiresAt` is
treated as expired.

### Signals

`deploy`, `destroy`, `state destroy` and `rollback` handle both `SIGINT` and
`SIGTERM`. The first signal finishes in-flight operations, saves state and
releases the lock. On a deploy it also records a rollback journal, except
during the cleanup phase, after every change and output landed: the deploy
already succeeded, so it records none, and what the cleanup had not deleted
stays in state for the next deploy.

A command with no handler of its own (`drift --revert`, `drift --accept`,
`import`, `orphan`, `scrub`, `state orphan`, `state refresh-observed`) is held
by the lock itself: from the lock request to the release, the signal waits, and
it ends the process once the last lock is released. `drift --revert` starts no
further resource in that time, and `import` stops before the Retain update of
`--migrate-from-cloudformation` or before it writes state; once it has begun to
write, it finishes. A confirmation prompt ends at the first signal.

GitHub Actions escalates `SIGINT` to `SIGTERM` about 7.5 s later and to
`SIGKILL` about 2.5 s after that. A job whose in-flight AWS operation outlasts
that window is killed before the lock release runs.

A second signal force-quits with exit `130` (`143` where the lock holds a
`SIGTERM`). `destroy` and `state destroy`
fire an un-awaited lock release. `deploy` does not attempt one, because a
deploy may hold locks on several stacks. `rollback` has no second-signal path:
further signals are absorbed by its graceful handler, so stopping it takes
`SIGKILL`, and the lock then has to be cleared.

## The state save and its conflict check

The write of `state.json` is guarded by an S3 precondition on the ETag cdkd
read. A conflicting write is refused instead of overwritten, and cdkd does not
retry the save: a re-run re-reads state and plans against whatever the other
writer left. The lock excludes other cdkd processes; the ETag precondition is
a separate guard on the object.

## Cross-region state bucket

When the state bucket is in a different region from the SDK client, S3
answers a HEAD request with an empty-body 301. The AWS SDK v3 region-redirect
middleware does not handle that response, and the protocol parser produces a
synthetic `Unknown` exception with the literal message `UnknownError`.

cdkd avoids the condition by looking up the bucket region with
`GetBucketLocation` (a GET, which does not hit the same path), unless a
successful existence check already named the region, and rebuilding its S3
clients for that region. Three components do this before any
operation: the state backend, the lock manager, and the custom-resource
response path that reads the pre-signed `ResponseURL`.

On the state-bucket path cdkd rewrites the synthetic error into a sentence
keyed on the HTTP status, which names the region. The lock path does not
rewrite and surfaces the raw 301.

## How cdkd prevents orphans

1. **In-memory state update per resource.** Each resource updates the
   in-memory state as soon as it is provisioned.
2. **Partial state save per resource.** After each successful resource the
   state is persisted to S3, serialized through a save chain to avoid ETag
   conflicts. A crash mid-deploy therefore loses at most the in-flight
   operations.
3. **Save before rollback.** If a resource fails, cdkd saves the in-memory
   state to S3 before attempting rollback, so resources completed concurrently
   with the failed one are tracked.
4. **Save after rollback.** After rollback completes, or is skipped with
   `--no-rollback`, state is saved again.
5. **Rollback journal.** On a `--no-rollback` failure, an interruption, or
   before an automatic rollback, cdkd writes `rollback-journal.json` beside
   `state.json`, recording which operations completed. `cdkd rollback` replays
   it.

### The journal's lifetime

- The next successful deploy and `cdkd destroy` delete the journal. Each first
  deletes, per its `DeletionPolicy`, any resource a failed create made that
  only the journal records.
- A successful deploy that cannot act on such a resource keeps the journal,
  reduced to that entry where it can. One that a state record may own is
  warned about and left in AWS. Either way the deploy exits `2`.
- After a clean automatic rollback the journal is reduced to a failed-only
  segment instead of deleted. The completed operations are already reverted,
  but the failed resource's pre-operation record is kept so
  `cdkd rollback --revert-failed` can still revert a possibly half-applied
  resource. The next successful deploy clears it.
- An automatic rollback that skipped an operation it could not revert
  (a `ROLLBACK_RESOURCE_SKIPPED` event) is not clean and keeps the full
  journal.
- A nested stack's successful deploy keeps its journal until the top-level
  stack's deploy succeeds, so a failure of the parent can revert the child.

### `cdkd rollback` exit `2`

A partial rollback exits `2`. Besides failed operations (journal kept) and
operations skipped with a warning (segment cleared, `ROLLBACK_RESOURCE_SKIPPED`
recorded), two more cases exit `2`:

- A reverted operation left a resource cdkd no longer tracks: a new copy
  retained by `UpdateReplacePolicy: Retain`, or one whose delete failed. Its
  `ROLLBACK_RESOURCE_SUCCEEDED` event carries the survivor's id and a `reason`.
- A reverse-replacement whose re-create returned the live new resource, so the
  replacement was not fully reversed. Its event carries a `reason` only.

## Retry schedules

cdkd retries create, update and delete operations during `cdkd deploy` and
the replays performed by `cdkd rollback` and `cdkd drift --revert`. The
schedule is chosen per error class.

| Class | Schedule | Retries | Sleep |
| --- | --- | --- | --- |
| Throttling and transient | `1s, 2s, 4s, 8s, 8s, 8s, 8s, 8s` | 8 | 47s |
| IAM propagation | `0.25s, 0.5s, 1s, 2s, 2s, ...` | 26 | 47.75s |
| Name cooldown | `2s, 4s, 8s, 10s, 10s, 10s, 10s, 10s` | 8 | 64s |
| Opaque failure against a fresh principal | `5s, 10s, 20s, 20s, 20s, 20s` | 6 | 95s |

**Throttling and transient** covers rate limits, a resource still leaving
`Pending`, an async delete releasing a dependency, and HTTP 500 / 502 / 503 /
504, the same four the AWS SDK's own retry strategy treats as transient. For a
create of a type whose provider declares the create idempotent (a put of the
whole document keyed by its parent: `AWS::S3::BucketPolicy`,
`AWS::SQS::QueuePolicy`, `AWS::SNS::TopicPolicy`,
`AWS::Lambda::EventInvokeConfig`), it also covers a connection reset, a broken
pipe and a client-side timeout after the request was sent. Any other create
stops on those, because one that may have landed is not made twice.

**IAM propagation** covers `Invalid IAM Instance Profile`, `cannot be
assumed`, `not authorized to perform`, `Policy Error: PrincipalNotFound`,
`not authorized to access the Log Destination`, `is not authorized to create
managed-rule` (a Step Functions `.sync` integration's first deploy in a
region), `does not have a trust relationship allowing`, a resource policy
refused for naming a role the same deploy just created (S3, SNS, SQS, KMS,
Secrets Manager, ECR, Backup, EFS, EventBridge) and similar. It also covers
the SHAPES a service's refusal of a seconds-old role takes, matched as patterns
over one sentence rather than one wording per service
([#8059](https://github.com/go-to-k/cdkd/issues/8059)): a negation then
`assume` / `invoke` / `use` / `pass` then `role` (`Error trying to assume
role`, `Cannot assume role`, `was unable to assume the given role`), the role
called invalid or misconfigured (`IamFleetRole is invalid`, `is not configured
properly`, `is unable to be assumed`), and a resource that could not be reached
through the given role. A message that also says `with an explicit
deny` is excluded and not retried at all: a policy's `Deny` does not
propagate away ([#4969](https://github.com/go-to-k/cdkd/issues/4969)). cdkd creates an IAM entity and consumes it
one to three seconds later, faster than IAM propagates, and this class usually
resolves in single-digit seconds. The dense schedule re-probes about every 2
seconds instead of idling through a 4s or 8s step. Its window is slightly
longer than the generic one, so nothing that recovers under the generic
schedule stops recovering.

A few of these patterns are also emitted for permanent problems. On those the
budget is spent and the permanent failure surfaces afterwards. The Step
Functions log-destination rejection is the main example.

**Opaque failure against a fresh principal**
([#8106](https://github.com/go-to-k/cdkd/issues/8106)) is decided on where the
role came from, not on wording: some Cloud Control handlers refuse a
seconds-old role with a sentence that names nothing (`Error occurred during
operation 'AWS::MediaPackage::PackagingGroup'.`, `Invalid request provided:
CREATE`, `Resource of type 'AWS::AppSync::SourceApiAssociation' with identifier
'null' did not stabilize.`). A Cloud Control create or update whose failure text explains nothing
(an `ErrorCode` such as `GeneralServiceException` or `InvalidRequest`, and no
word beyond the operation, the type, its identifier and the handler framework's
own fixed sentences) is retried when its
template properties reference an IAM role, instance profile or role policy
this deploy created or updated less than 120 seconds earlier. A failure
once that principal is older is not retried. It runs only inside `cdkd deploy`: deletes,
`cdkd destroy` and rollback replays do not get it.

**Any refusal against a principal created in this deploy**
([#8803](https://github.com/go-to-k/cdkd/issues/8803)) widens that rule past
opaque text: when the role, instance profile or policy the write references
was CREATED (not only updated) by this deploy less than 120 seconds earlier,
including a replacement's new copy,
an AWS refusal of the create or update is retried on the IAM-propagation
schedule whatever it says. The wording table missed one service sentence per
audit (Ground Station's `Unable to validate provided Kinesis Data Stream.` was
the third). The cost: a create that is genuinely broken and references such a
role fails after that budget, not at once. Never retried this way: a message
naming an explicit deny or an `ExternalId`, a request AWS refused on its shape
(`N validation error(s) detected: ... Member must ...`), a name collision, cdkd's own
refusals and server faults, an operation whose wait cdkd abandoned, and a
Cloud Control create that may have made a resource (no remnant identifier and a code other than `InvalidRequest`,
`AccessDenied`, `InvalidCredentials` or `NotFound`). The same scope applies:
`cdkd deploy` only.

**A role AWS could not assume after it accepted the request**
([#9346](https://github.com/go-to-k/cdkd/issues/9346)) covers `AWS::ECS::Service`.
ECS accepts the service and fails its deployment later (`ECS was unable to
assume role ...`), so there is no refused request to match. cdkd reads the role
from the service's events and sends the request again when this deploy wrote
that role, the role's trust policy names the service that assumes it, and the
role was under 120 seconds old when AWS accepted the request. It retries at
most 3 times, after 10, 20 and 30 seconds. A create is repeated only after cdkd
deleted the failed service; an update keeps the service and starts another
deployment. A new role that can never be assumed (a condition in its trust
policy, for example) costs those retries before the same error surfaces.
`cdkd deploy` only, and never with `--no-wait`.

**Name cooldown** covers `QueueDeletedRecently`, Step Functions'
`StateMachineDeleting` and S3's `conflicting conditional operation`. It is a
separate class because SQS's own message names a 60-second window, and a 47s
budget against a 60s window does not converge.

### Counters on the give-up line

- The seconds on the line count propagation backoff only. An interleaved
  throttle's own wait is excluded, so the figure compares against the 47.75s
  budget and is not total elapsed time.
- A throttle mid-sequence consumes an attempt without counting as a
  propagation retry, so the budget can run out at 25 or fewer retries.
- A sequence that spent its budget on transient server errors says
  `transient server-error retries (HTTP 5xx)`, and a mixed one reports both.
- A rollback's reverse-replacement re-create, the arm that revives the old
  resource after a replacement failed, retries on the same dense schedule and
  prints the same line.

### Providers outside the outer retry

`Custom::*` / `AWS::CloudFormation::CustomResource` and
`AWS::CloudFormation::Stack` are never wrapped by the outer schedule, so no
give-up line is produced for them. A custom resource's Lambda handler is an
ordinary `AWS::Lambda::Function` and does retry on the outer schedule.

The custom-resource provider retries internally, on two separate budgets:

| Failure | Budget |
| --- | --- |
| The handler returns `FAILED` with an authorization-shaped reason | `CDKD_CR_AUTHZ_MAX_RETRIES` re-invocations (default 2, clamped to 10) |
| An authorization-shaped error thrown by an SDK call the provider makes before the request reaches the handler | 26 retries over 47.75s, as the outer schedule |

A re-invocation re-runs the user's handler, so that budget stays small. A
pre-delivery throw reached no handler. `CDKD_CR_AUTHZ_MAX_RETRIES=0` disables
re-invocations only; it does not disable the pre-delivery retry or the retry
of the response-placeholder `PutObject`.

Two cases are never replayed:

- A throw after the invoke was accepted. The handler is running and will write
  to that attempt's response URL.
- The readiness waiters, which have already polled `lambda:GetFunction` for
  their own 600 seconds. A permanent denial there surfaces after one waiter
  timeout.

`AWS::CloudFormation::Stack` has no internal retry.

### Cloud Control polling

Polling is a different mechanism from the retry above. It waits for an
accepted operation to finish, on a `1s, 1.5s, 2.25s, 3.4s, 5.1s, 7.6s, 10s`
schedule (a 1.5x multiplier capped at 10s), for the time the resource type's
schema gives the operation: 15 minutes to 2 hours, and 2 hours when the schema
gives none. See
[which limit applies](cli-deploy-tuning.md#which-limit-applies-to-a-resource).

When cdkd cannot reach Cloud Control, the AWS SDK retries a few times and cdkd
re-polls the same request token for up to two more minutes. For the
deletion-protection flip that `cdkd destroy --remove-protection` does first,
the allowance is ten seconds, since that step is best-effort and the delete
reports on it. A local-address failure (`EADDRNOTAVAIL`, seen under heavy
parallel load) is treated like an outage: checking the status is a read, so
cdkd re-polls.

## Routing between the SDK provider and Cloud Control

A resource recorded `provisionedBy: cc-api` stays on Cloud Control on later
deploys. A cdkd release that adds SDK coverage for the property that sent it
there does not move it back by itself, because doing so for every type would
mean destroy-and-recreate churn on each release.

Types carrying an `'sdk-coverage'` exemption are the exception: Cloud Control
manages the type but is slower, and cdkd covers every property the resource
uses, so the next mutating deploy moves it back in place.

`cdkd diff` annotates routing with `[via CC API: <property>]`,
`[via CC API: sticky]` and `[returning to SDK provider]`. The last one does
not share the `via CC API:` prefix because the resource is leaving Cloud
Control.

A type exempt for the opposite reason, because Cloud Control cannot manage it
correctly, moves for correctness, logs a different line and ignores
`--pin-cc-api`.

## Ambiguous creates

The AWS SDK retries HTTP 5xx responses by default. For create calls that carry
no idempotency token, cdkd turns that retry off so the failure reaches its own
retry, which first looks for what the failed attempt may have made.

`CreateDistribution` is handled through `CallerReference`, CloudFront's
idempotency key. cdkd sends a value that is stable across every attempt of
one logical create, so CloudFront refuses the replay. `ListDistributions`
returns `Comment` but not `CallerReference`, so cdkd reads the configuration of
each distribution with the same `Comment` and uses the one that has the
reference it sent.

An AppConfig environment has neither a token nor a creation date. After a
refused replay cdkd uses the existing environment only when this run of the
same stack created its application.

## Proxy handling

The AWS SDK for JavaScript v3 does not read the proxy environment variables
the way botocore (the AWS CLI) and Go's `net/http` do. Its
[guide](https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/node-configuring-proxies.html)
states that a proxy is supplied "through a third-party HTTP agent" by whoever
constructs the client. cdkd therefore installs a routing agent on every SDK
client it builds.

Node's `NODE_USE_ENV_PROXY=1` is not a substitute. It rewires the global
agent, while every SDK client builds its own.

On spelling precedence, the AWS CLI prefers the lower-case variable as cdkd
does, while Go's `net/http` prefers the upper-case one.

A CIDR entry in `NO_PROXY` is ignored because a hostname never contains `/`,
so the entry falls into the exact-match branch and can never match.

## S3 endpoint overrides and path-style addressing

The AWS SDK for JavaScript v3 honours an S3 endpoint override but keeps
building virtual-hosted URLs against it (`http://<bucket>.s3:4566/<key>`),
which an S3 emulator usually cannot answer. It also ignores the profile's
`s3 = addressing_style` setting. cdkd therefore applies the AWS CLI's rule to
every S3 client it builds, plus the AWS CDK CLI's `CDK_S3_FORCE_PATH_STYLE`:

| Configuration | Addressing |
| --- | --- |
| No S3 endpoint override, no `addressing_style` | Virtual-hosted, unchanged |
| An override: `AWS_ENDPOINT_URL_S3`, `AWS_ENDPOINT_URL`, or `endpoint_url` (in the profile or its `services` section) | Path-style: `http://s3:4566/<bucket>/<key>` |
| An override plus `addressing_style = virtual` | Virtual-hosted |
| `addressing_style = path` | Path-style, with or without an override |
| `CDK_S3_FORCE_PATH_STYLE` set to any non-empty value | Path-style, even with `addressing_style = virtual` |

`AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=true` turns the override off, and with
it the override-driven path-style switch (`addressing_style = path` and
`CDK_S3_FORCE_PATH_STYLE` still apply). The profile is the one `--profile` or `AWS_PROFILE`
selects. As in the AWS CLI, `addressing_style` is read from the profile's
`s3` section in the config file, unless the same profile in the shared
credentials file has an `s3` section, which then replaces it. With
`--verbose`, cdkd prints a line saying why path-style is on.

`CDK_S3_FORCE_PATH_STYLE` behaves exactly as in the AWS CDK CLI: any
non-empty value turns path-style on, including `false` and `0`. Unset it, or
set it to the empty string, to leave the decision to the table above.

```ini
[profile emulator]
endpoint_url = http://localhost:4566
s3 =
  addressing_style = virtual   # opt back out of path-style
```

Path-style does not apply to S3 Express directory buckets; their URLs are the
same either way.

### The custom-resource response endpoint

A custom resource's handler sends its result to a pre-signed S3 URL cdkd
generates. When cdkd reaches the emulator under one name and the handler's
Lambda must use another, set `CDKD_CR_S3_ENDPOINT_URL`. It is modelled on
the AWS CDK CLI's `AWS_ENDPOINT_URL_S3_FOR_CLOUDFORMATION`, which does the same
for the template URL the CDK CLI hands to CloudFormation; cdkd applies it to
the custom-resource response URL instead.

```bash
AWS_ENDPOINT_URL_S3=http://localhost:4566 \
CDKD_CR_S3_ENDPOINT_URL=http://s3:4566 \
  cdkd deploy   # cdkd uses localhost; the response URL is signed for s3:4566
```

| `CDKD_CR_S3_ENDPOINT_URL` | Effect |
| --- | --- |
| Unset or empty | The response URL uses cdkd's own S3 endpoint |
| An `http://` or `https://` URL | Only the response URL is signed for it, path-style unless `addressing_style = virtual` without `CDK_S3_FORCE_PATH_STYLE` |
| Anything else (no scheme, user info, a query) | The custom resource fails before it is invoked, naming the variable |

The URL is signed for that host rather than rewritten afterwards, because the
host is part of the signature.

> [!WARNING]
> CDK's Node.js custom-resource handlers (for example S3 `autoDeleteObjects`,
> `AwsCustomResource` and the `Provider` framework) send their response over
> https to port 443, whatever scheme and port the response URL carries. Against
> an endpoint such as `http://s3:4566` or `https://s3:8443` they cannot respond,
> and the custom resource waits until it times out. Inline handlers using the
> `cfn-response` (Node.js) or `cfnresponse` (Python) module cdkd adds to their
> code use the full URL and are unaffected; a Node.js function that Cloud Control
> API created has AWS's module, which does not. cdkd warns once per run when
> `CDKD_CR_S3_ENDPOINT_URL` is not https on port 443. For CDK's Node.js handlers,
> serve the emulator's S3 over TLS on port 443 (for example behind a
> TLS-terminating proxy), and set `CDKD_CR_S3_ENDPOINT_URL=https://<host>`.

The handlers verify the proxy's certificate with Node's default TLS settings,
so the Lambda runtime must trust it. Either point `NODE_EXTRA_CA_CERTS` at a
PEM file of the CA inside the Lambda container, or, against the emulator only,
turn verification off with `NODE_TLS_REJECT_UNAUTHORIZED=0` so a self-signed
certificate works.

If the emulator cannot set environment variables on every Lambda container,
set `NODE_TLS_REJECT_UNAUTHORIZED` from the CDK app with an aspect. The aspect
below turns verification off for every Lambda function in the app, not only
the custom-resource handlers, so apply it only when you deploy to the
emulator, never to real AWS. `LOCAL_EMULATOR` is a variable you set yourself
for emulator deployments:

```ts
import { Aspects, CfnResource, IAspect } from 'aws-cdk-lib';
import { IConstruct } from 'constructs';

class InsecureTlsForEmulator implements IAspect {
  visit(node: IConstruct) {
    if (node instanceof CfnResource && node.cfnResourceType === 'AWS::Lambda::Function') {
      node.addPropertyOverride('Environment.Variables.NODE_TLS_REJECT_UNAUTHORIZED', '0');
    }
  }
}

if (process.env.LOCAL_EMULATOR) Aspects.of(app).add(new InsecureTlsForEmulator());
```

## Related

- [Troubleshooting](troubleshooting.md)
- [State Store](state-management.md)
- [Roll Back a Failed Deploy](rollback.md)
- [Provisioning Layers](provisioning-layers.md)
