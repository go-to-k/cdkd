# iam-access-key

Integration test for the `AWS::IAM::AccessKey` SDK provider (issue #1323).

The type is NON_PROVISIONABLE in the CloudFormation registry (Cloud Control
has no handlers), so it needs a dedicated SDK provider. The fixture is the
documented CDK pattern for CI credentials: an `iam.User`, an `iam.AccessKey`,
and the key's `secretAccessKey` piped into a Secrets Manager secret.

The interesting part is `SecretAccessKey`: IAM returns it ONLY from
`CreateAccessKey` (no read-back API). cdkd treats it like a NoEcho custom
resource response (go-to-k/cdkd#8832): readers get the real value in the deploy
that creates the key, and state stores `***`. A reader added later is refused
before any AWS write; the remedy is a rotation (bump `Serial`).

## Phases

1. **create** (`deploy --all`) — deploy user + Active key + secret, and the
   consumer stack that imports the exported key, in ONE run (a cross-stack
   reader gets the key only in the run that creates it); assert the key is
   Active on AWS and the secret holds a resolved 40-char secret access key
   (no unresolved intrinsic).
   **1a** — no state object holds a key: the key records' attribute, the
   secret's `SecretString`, the nested parameter, the exported Output and the
   shared exports index entry are `***`. **1d** — diffs and `state show`
   print neither key; the consumer's state holds `***`; the consumer is
   destroyed. **1h** — the consumer deployed again in a later run (every
   reader new): `cdkd diff` warns, `cdkd deploy` refuses at plan time
   (`MASKED_CROSS_STACK_VALUE`), neither parameter nor the consumer's state
   exists. **1e** — a pre-#8832 record (plaintext, planted with s3api) is
   masked by a no-change deploy, and again by `cdkd scrub`. **1f**
   (`CDKD_TEST_LATE_READER=true`) — a new parameter reading the existing key:
   `cdkd diff` warns, `cdkd deploy` refuses, the parameter never exists.
   **1g** (`CDKD_TEST_ROTATE=true`, kept from here on) — the Serial bump
   rotates the key without `--force-stateful-recreation`: the deploy
   succeeds, the secret takes the new key, the old key is deleted. **1i**
   (`CDKD_TEST_SECRET_DESCRIPTION=true`) — only the secret's Description
   changes, then is dropped again: both deploys succeed without sending
   `SecretString` (the AWSCURRENT version id and the value are unchanged),
   state stays masked. **1j** (`CDKD_TEST_SECRET_JSON=true`) — the
   `SecretString` becomes JSON embedding the key (`Fn::Join`): `cdkd diff`
   warns, `cdkd deploy` refuses at plan time
   (`CREATE_ONLY_CREDENTIAL_UNAVAILABLE`), nothing changes in AWS.
   **1b** — the user has a console login profile whose password is a
   generated secret (go-to-k/cdkd#6755): drift is clean right after the
   deploy, drifted at `LoginProfile.PasswordResetRequired` once the flag is
   flipped out of band, and clean again once flipped back; the password
   appears in neither state nor drift output.
2. **update** (`CDKD_TEST_UPDATE=true`) — flip `Status` to `Inactive` (the
   only in-place-mutable property; `UserName` / `Serial` are createOnly).
   Assert the flip landed, the physical id survived, the Secrets Manager
   value is unchanged, and state still holds only `***`. The
   same update moves the user and a group from `/` to `/cdkd-moved/` (#3723:
   `Path` is mutable in place, and cdkd used to drop it); assert IAM holds the
   new path and state records the moved principals' ARNs. It also sets the
   login profile's `PasswordResetRequired` to `true`.
   **2c** (`CDKD_TEST_REMOVAL=true`, go-to-k/cdkd#7538) — `Path` removed from
   both (absent in the synthesized template), beside a companion tag / inline
   policy; both stay at `/cdkd-moved/` in place, as CloudFormation keeps them,
   and drift reports neither. The same phase drops the login profile's
   `PasswordResetRequired` (absent in the template, profile kept); IAM still
   reads `true`, as CloudFormation keeps it (go-to-k/cdkd#7898). **2d** (`CDKD_TEST_PATH_ROLLBACK=true`) —
   `/cdkd-rollback/` declared beside a queue SQS refuses; the rollback puts
   both back at `/cdkd-moved/` from the restored record's observed snapshot.
   **2e** (`CDKD_TEST_ROTATE=3` beside the same queue) — a rotation rolled
   back: the deploy fails, state holds no key (nor does any S3 version of the
   rollback journal), and a retry without the queue succeeds, leaving exactly
   the keys state records on both users.
   **2f** (`CDKD_TEST_USER_RENAME`, go-to-k/cdkd#9550) — `case` changes only
   the letter case of the user's name: refused at plan time, nothing changes.
   `true` renames the user (`--force-stateful-recreation`, which the user's
   replacement needs): `cdkd diff` has no credential warning, the key is
   replaced with its user, the secret signs as the new user, and the old user
   and key are gone.
3. **destroy** — assert both users (with their keys), the group, the secret,
   and the state file are gone.

No key is printed or passed on a command line: `verify.sh` compares against
needles in a mode-600 file (`grep -F -f`).

## Run

```bash
STATE_BUCKET=cdkd-state-<accountId> ./verify.sh
```
