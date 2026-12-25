# Drift of a property an SDK provider read left out as unset E2E Test

Real-AWS test for go-to-k/cdkd#8234: an SDK provider's `readCurrentState`
leaves a property that was never set out of its read, so the drift snapshot had
no key for it and `cdkd drift` reported the resource clean after the property
was set out of band. Each provider now declares the keys its read reports
whenever set (`getDriftReadbackKeys`), the capture records the declared keys
the read left out (`ccUnsetKeysAtCapture`), and drift compares them.

## What it does

1. `cdkd deploy`: a CloudWatch alarm, an SQS queue, an SNS topic with an SQS
   subscription, a Lambda function (with its role) and an IAM user with no
   declared tags, all on the SDK route. State holds `RedriveAllowPolicy`,
   `FilterPolicy`, `ReservedConcurrentExecutions` and the user's `Tags`
   nowhere in the snapshots. Also an ECS cluster, a KMS key, a WebSocket API
   route and a CloudWatch Logs delivery destination (#8448), whose schema
   write-only `ServiceConnectDefaults`, `RotationPeriodInDays`,
   `RequestParameters` and `DeliveryDestinationPolicy` the reads report
   whenever set; none is set at deploy.
2. `cdkd drift` is clean (exit 0): no phantom drift on the unset keys.
   Switch the alarm to percentile p99. Verify that drift reports the change
   and `--revert` restores Average, displacing the percentile (#8266).
   Repeat with a metric query and check that the single metric returns.
3. Out of band: the queue's `RedriveAllowPolicy`, the subscription's
   `FilterPolicy`, the function's reserved concurrency, a tag on the user;
   the cluster's default Service Connect namespace, key rotation every 90
   days, a route request parameter and a destination policy (#8448).
4. `cdkd drift` reports all eight (exit 1); each capture listed its key. The
   user's capture right after cdkd's own write used to drop `Tags` when the
   template declared none (#8283).
5. `cdkd drift --revert --yes` (exit 0): each key is measured to reset when
   the revert sends it absent (#8280), so all eight are updated and AWS reads
   back unset (no redrive-allow policy, no filter policy, no reserved
   concurrency, no user tag; no default namespace, rotation off, no route
   parameter, no destination policy); `cdkd drift` is then clean. The Cloud
   Map namespace ECS created is deleted by `verify.sh`.
6. Keys a read recorded EMPTY rather than leaving out (#8568): a bare S3
   bucket's `WebsiteConfiguration` and `Tags`, a second queue's `Tags` and
   `RedrivePolicy` (to the first), the function's and the key's `Tags`.
   `cdkd state refresh-observed --yes` first records the bucket's baseline,
   which its create-time capture can miss (#8569). Each is set out of band; `cdkd drift` reports them (exit 1), and
   `cdkd drift --revert --yes` writes each recorded empty value back with no
   resource refused: no website, no out-of-band tag, no redrive policy.
   `cdkd drift` is then clean.
   Then values the reads return and drift used to leave out (#9286): an
   authenticator app on a user pool, an expiration policy on a parameter, a
   filter on an event source mapping, an input template on a pipe, a role, a
   cache time and simple responses on an HTTP API authorizer, a scope on
   an API method and a method setting on a stage that declares none (#9287). `cdkd drift` reports each (exit 1), `--revert` clears
   each, and `cdkd drift` is then clean.
7. The queue's `RedriveAllowPolicy` is set again; `cdkd drift --accept --yes`
   records it and `cdkd drift` is clean.
8. `cdkd destroy`; every resource and `state.json` are gone.

## Run

```bash
/run-integ drift-sdk-unset-keys
```
