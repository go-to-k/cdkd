# Drift of a property unset at a Cloud Control capture E2E Test

Real-AWS test for go-to-k/cdkd#8224: a Cloud Control read model leaves a
property that was never set out of its model, so the drift snapshot had no key
for it and `cdkd drift` reported a resource clean after the property was set
out of band. Each Cloud Control capture now records the schema's top-level
properties the read left out (`ccUnsetKeysAtCapture`), and drift compares them.

## What it does

1. `cdkd deploy -c phase=v1`: an S3 bucket and an SNS topic on the SDK route,
   and an Athena workgroup on Cloud Control (its default route). The workgroup
   is never updated afterwards: a Cloud Control update makes its read return
   `Description: ""`, which takes it off the path under test.
2. `cdkd deploy -c phase=v2 --recreate-via-cc-api CcBucket --recreate-via-cc-api CcTopic`:
   the bucket and topic move to Cloud Control. State records each on
   `cc-api`, with `VersioningConfiguration`, `DisplayName` and `Description`
   absent from the snapshot and named in `ccUnsetKeysAtCapture`.
3. `cdkd drift` is clean (exit 0): no phantom drift on the unset keys.
4. Out of band: bucket versioning enabled, a topic `DisplayName`, a workgroup
   `Description`.
5. `cdkd drift` reports all three (exit 1).
6. `cdkd drift --revert --yes` exits 2. It resets the workgroup's `Description`
   and the topic's `DisplayName`. The plan refuses to reset bucket versioning
   (`⊘ ... NOT reverted`), naming why: S3 cannot turn versioning off once
   enabled (measured, #8280). Versioning stays enabled.
7. Set the topic's display name again. `cdkd drift --accept --yes` records
   both the bucket and topic values. The next `cdkd drift` is clean.
8. `cdkd destroy`; every resource and `state.json` are gone.

## Run

```bash
/run-integ drift-cc-unset-keys
```
