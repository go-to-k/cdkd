# cloudwatch-anomaly-detector

Integration test for issue [#1304](https://github.com/go-to-k/cdkd/issues/1304):
the `AWS::CloudWatch::AnomalyDetector` SDK provider.

The type is `NON_PROVISIONABLE` in the CloudFormation registry (no Cloud
Control handlers), so before the SDK provider cdkd's pre-flight rejected any
template declaring it. `PutAnomalyDetector` is an upsert keyed by the metric
descriptor; `DeleteAnomalyDetector` takes the same descriptor, so cdkd derives
a deterministic physical id from the descriptor. The AWS-assigned
`AnomalyDetectorId` the Put answers is recorded as an attribute: `Ref`,
`Fn::GetAtt AnomalyDetectorId` and `Fn::GetAtt Id` return it, as CloudFormation
does (go-to-k/cdkd#8604).

## Phases

1. **Deploy**: SQS queue + a single-metric anomaly detection model on its
   `NumberOfMessagesSent` metric; assert `DescribeAnomalyDetectors` returns it,
   and that the `Ref` / `GetAtt` outputs are its AWS id (not the physical id).
2. **Update** (`CDKD_TEST_UPDATE=true`): add a `Configuration`
   (MetricTimeZone + ExcludedTimeRanges) — the only in-place-mutable property
   per the registry schema (all descriptor fields are createOnly and classify
   as replacement). Both values are asserted via readback. Casing trap: the
   CFn property is `MetricTimeZone` (capital Z) but the SDK / wire field is
   `MetricTimezone` (lowercase z) — the provider re-keys it, and passing the
   CFn key through verbatim is a client-side silent drop (found live
   2026-07-31 when the first integ run's readback came back empty). This
   deploy runs under `TZ=Asia/Tokyo` with an offset-less range
   (`2026-01-01T00:00:00`, CFn's documented format) and asserts the exact UTC
   instants read back, so a host-local parse fails it (go-to-k/cdkd#5311).
3. **Destroy**: detector gone (and not back within three minutes, #8608), queue gone, state file gone.

## Run

```bash
STATE_BUCKET=cdkd-state-<accountId> ./verify.sh
```
