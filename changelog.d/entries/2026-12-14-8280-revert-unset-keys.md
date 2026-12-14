- **`drift --revert` resets properties left unset at deploy time.**
  Where a reset was measured on AWS, revert now puts such a property back
  instead of refusing it. After #8238 and
  #8254, drift reported an out-of-band value on such a property, but revert
  refused most of them. Each (route, type, key) now has a measured verdict:
  sending the key absent resets it (an SQS queue's `RedriveAllowPolicy`, an SNS
  subscription's `FilterPolicy`, a Lambda function's reserved concurrency, and
  more), writing a value resets it (a REST API's `Description` set to `""`),
  or AWS cannot unset it (S3 versioning, which can only be suspended; the
  refusal now says so). Every other pair keeps the refusal and is listed in a
  shrink-only baseline that a generated test holds against the whole
  population. An IAM user's undeclared `Tags` are no longer compared on their
  absence: a capture after cdkd's own write omits them whatever IAM holds
  (`provisioning/unset-revert-verdicts.ts`,
  `scripts/unset-revert-unmeasured-baseline.txt`, #8280).
