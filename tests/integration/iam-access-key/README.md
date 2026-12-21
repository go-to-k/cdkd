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

1. **create** — deploy user + Active key + secret; assert the key is Active on
   AWS and the secret holds a resolved 40-char secret access key (no
   unresolved intrinsic).
   **1a** — no state object holds a key: the key records' attribute, the
   secret's `SecretString`, the nested parameter and the exported Output are
   `***`. **1e** — a pre-#8832 record (plaintext, planted with s3api) is
   masked by a no-change deploy, and again by `cdkd scrub`. **1f**
   (`CDKD_TEST_LATE_READER=true`) — a new parameter reading the existing key:
   `cdkd diff` warns, `cdkd deploy` refuses, the parameter never exists.
   **1g** (`CDKD_TEST_ROTATE=true`, kept from here on) — the Serial bump
   rotates the key: the secret takes the new key, the old key is deleted.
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
   back: the deploy fails, state holds no key, and a retry without the queue
   succeeds, leaving exactly the keys state records on both users.
3. **destroy** — assert both users (with their keys), the group, the secret,
   and the state file are gone.

## Run

```bash
STATE_BUCKET=cdkd-state-<accountId> ./verify.sh
```
