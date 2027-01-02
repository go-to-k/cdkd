- **`cdkd drift` no longer reports an empty value AWS leaves out** (issue
  [#10023](https://github.com/go-to-k/cdkd/issues/10023)) — after a deploy that
  failed with `--no-rollback` and was fixed forward, or without a snapshot,
  drift reported for good a declared `Tags: []`, `KmsKeyArn: ''` or
  `LifecyclePolicy: {}` that AWS reads back as absent, an encryption or TTL
  setting declared off on a DynamoDB table, a hosted zone name with an
  upper-case letter and a network ACL `RuleAction: ALLOW`. These are now one
  value, also against a snapshot an older cdkd recorded. An environment variable
  or another map key set to `''` is still reported once it is gone.
