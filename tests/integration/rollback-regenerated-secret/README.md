# rollback-regenerated-secret

Integration test for [#6591](https://github.com/go-to-k/cdkd/issues/6591): when a
failed deploy's automatic rollback restores a Secrets Manager secret whose
`GenerateSecretString` the deploy changed, AWS generates a new password, as in
CloudFormation's rollback. A resource reading that secret through a
`{{resolve:secretsmanager:...}}` reference must be restored with that new
password, not the one from before the deploy.

## Fixture

`CdkdRollbackRegeneratedSecret` (`lib/rollback-regenerated-secret-stack.ts`):

- v1 (default): a generated secret (`passwordLength: 20`) and a Lambda whose
  `PW` environment variable is `secret.secretValueFromJson('password')`.
- v2 (`ROLLBACK_SECRET_FAIL=true`): `passwordLength: 24`, `PLAIN` changed, and an
  `AWS::SQS::Queue` with `MessageRetentionPeriod: 10` (valid range
  `[60, 1209600]`) that depends on the function, so both updates complete
  before the queue's create fails.

## Automated run (`verify.sh`)

Env: `AWS_REGION` (default `us-east-1`), `STATE_BUCKET` (required).

1. Deploy v1. Assert the function's `PW` equals the secret's password.
2. Deploy v2 and assert it fails. Assert the rollback regenerated the secret (a
   new 20-character password; the premise), the function's `PW` equals that new
   password, `PLAIN` is back to `one`, neither the log nor state carries the
   plaintext, no queue is left, and `cdkd drift` is clean.
3. Deploy v3 (`ROLLBACK_SECRET_FAIL=reader`, issue
   [#6597](https://github.com/go-to-k/cdkd/issues/6597)): the same secret and
   `PLAIN` changes, and the function's own update fails (`MemorySize: 20000`).
   Assert the rollback regenerated the secret again, the failed function's `PW`
   equals the new password, `PLAIN` is back to `one`, no plaintext in the log or
   state, and `cdkd drift` is clean.
4. Deploy v4 (`ROLLBACK_SECRET_FAIL=into-ref`, issue
   [#7441](https://github.com/go-to-k/cdkd/issues/7441)): the `Hold` SSM
   parameter moves from `plain-v1` into the secret's reference, with the failing
   queue after it. Assert the rollback restored it, AWS and the state record both
   hold `plain-v1`, and no plaintext is in the log or state. Then deploy the same
   change without the queue (`into-ref-ok`) and assert the parameter now holds
   the secret's password.
5. Deploy v5 (`ROLLBACK_SECRET_FAIL=nested`, issue
   [#9124](https://github.com/go-to-k/cdkd/issues/9124)): a secret in a nested
   stack changes, and the update of the parent's function that reads it fails.
   Assert the rollback regenerated the secret and names the function and
   `cdkd drift <stack> --revert`; run that command and assert the function holds
   the new password.
6. Destroy and assert the functions, the parameter, the secrets and the state record are gone,
   then sweep the state prefix's object versions.

Secret values are compared inside the script and never printed.
