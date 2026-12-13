- **Drift on SDK-route resources catches out-of-band sets of unset properties.**
  `cdkd drift` now reports a console change to a property the deploy left
  unset on a resource cdkd manages through its own SDK code, such as
  an SNS subscription's `FilterPolicy`, a Lambda function's reserved
  concurrency or an SQS queue's `RedriveAllowPolicy`. The SDK read leaves an
  unset property out, so drift reported the resource clean. Each SDK provider
  now declares the properties its read reports whenever set
  (`getDriftReadbackKeys`, required of every provider that reads back), the
  capture lists the declared ones the read lacked, and drift compares them as
  on the Cloud Control route (#8224). `--revert` removes such a property where
  the provider resets it on removal, and otherwise refuses the resource before
  any update; `--accept` records the live value. No added AWS call, no schema
  bump (`provisioning/cc-unset-at-capture.ts`, #8234).
