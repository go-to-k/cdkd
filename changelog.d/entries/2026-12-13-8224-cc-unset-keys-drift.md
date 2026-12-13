- **`cdkd drift` now reports a property set out of band that was never set at
  deploy time on a resource managed through Cloud Control**, such as an S3
  bucket's `VersioningConfiguration` or an SNS topic's `DisplayName` after
  `--recreate-via-cc-api`. A Cloud Control read leaves unset properties out,
  so the snapshot had no key for them and drift reported the resource clean.
  Each Cloud Control capture now records the schema's top-level properties
  the read left out (`ccUnsetKeysAtCapture`, no schema bump, no added AWS
  call), and drift compares one AWS later reports with a value that is not
  empty, the schema default, read-only members or service tags alone, and on
  a key no other resource type writes. `--revert` removes such a property
  where the type's removal is measured to clear it, and otherwise refuses the
  resource before any update; `--accept` records the live value. Records
  captured earlier get the list on their next changing deploy or from
  `cdkd state refresh-observed` (`provisioning/cc-unset-at-capture.ts`,
  `drift/revert-unset-keys.ts`, #8224).
