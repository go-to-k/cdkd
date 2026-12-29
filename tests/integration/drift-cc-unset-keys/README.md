# Drift of a property unset at a Cloud Control capture E2E Test

Real-AWS test for go-to-k/cdkd#8224: a Cloud Control read model leaves a
property that was never set out of its model, so the drift snapshot had no key
for it and `cdkd drift` reported a resource clean after the property was set
out of band. Each Cloud Control capture now records the schema's top-level
properties the read left out (`ccUnsetKeysAtCapture`), and drift compares them.

## What it does

1. `cdkd deploy -c phase=v1`: an S3 bucket, an SNS topic and a CloudWatch alarm on the SDK route,
   and an Athena workgroup, an SES contact list and a configuration set on Cloud
   Control (their default route). SES allows one contact list per account and
   Region, so the run needs a Region with none. Phase v2
   leaves the workgroup untouched so its captured state omits `Description`.
   A Cloud Control update before the drift test would record `Description: ""`.
2. `cdkd deploy -c phase=v2 --recreate-via-cc-api CcBucket --recreate-via-cc-api CcTopic --recreate-via-cc-api CcAlarm`:
   the bucket, topic and alarm move to Cloud Control. State records each on
   `cc-api`, with `VersioningConfiguration`, `DisplayName`, `ActionConfiguration` and `Description`
   absent from the snapshot and named in `ccUnsetKeysAtCapture`.
3. `cdkd drift` is clean (exit 0): no phantom drift on the unset keys.
4. Enable bucket versioning and alarm tag propagation out of band. Set the
   topic display name and workgroup description. Alarm actions stay disabled.
   Set the contact list's `AttributesSchema` and the configuration set's `ContactListOptions`.
5. `cdkd drift` reports all six (exit 1).
6. `cdkd drift --revert --yes` exits 2. It resets the workgroup's `Description`,
   the topic's `DisplayName`, the alarm's `ActionConfiguration` (#8040), the
   contact list's `AttributesSchema` and the configuration set's `ContactListOptions` (#9678).
   The plan refuses to reset bucket versioning
   (`⊘ ... NOT reverted`), naming why: S3 cannot turn versioning off once
   enabled (measured, #8280). Versioning stays enabled.
7. Set the topic's display name and the configuration set's `ContactListOptions`
   again. `cdkd drift --accept --yes` records them and the bucket value. The next `cdkd drift` is clean.
8. `cdkd destroy`; every resource and `state.json` are gone. The configuration set
   goes before the contact list it names: SES refuses the other order.

## Run

```bash
/run-integ drift-cc-unset-keys
```
