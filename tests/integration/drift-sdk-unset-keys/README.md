# Drift of a property an SDK provider read left out as unset E2E Test

Real-AWS test for go-to-k/cdkd#8234: an SDK provider's `readCurrentState`
leaves a property that was never set out of its read, so the drift snapshot had
no key for it and `cdkd drift` reported the resource clean after the property
was set out of band. Each provider now declares the keys its read reports
whenever set (`getDriftReadbackKeys`), the capture records the declared keys
the read left out (`ccUnsetKeysAtCapture`), and drift compares them.

## What it does

1. `cdkd deploy`: a CloudWatch alarm, an SQS queue, an SNS topic with an SQS
   subscription and a Lambda function (with its role), all on the SDK route. State holds
   `RedriveAllowPolicy`, `FilterPolicy` and `ReservedConcurrentExecutions`
   nowhere in the snapshots.
2. `cdkd drift` is clean (exit 0): no phantom drift on the unset keys.
   Switch the alarm to percentile p99. Verify that drift reports the change
   and `--revert` restores Average, displacing the percentile (#8266).
   Repeat with a metric query and check that the single metric returns.
3. Out of band: the queue's `RedriveAllowPolicy`, the subscription's
   `FilterPolicy`, the function's reserved concurrency.
4. `cdkd drift` reports all three (exit 1); each capture listed its key.
5. `cdkd drift --revert --yes` (exit 2): no provider resets these on removal,
   so all three are refused in the plan (`⊘ ... NOT reverted`) and nothing is
   sent. AWS still holds the values.
6. `cdkd drift --accept --yes` records them; `cdkd drift` is clean.
7. `cdkd destroy`; every resource and `state.json` are gone.

## Run

```bash
/run-integ drift-sdk-unset-keys
```
