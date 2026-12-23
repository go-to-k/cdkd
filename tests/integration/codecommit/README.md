# CodeCommit Repository Example

Integ probe for the `AWS::CodeCommit::Repository` SDK provider
(issues #1045 / #1065 / #1066). The type is `ProvisioningType:
NON_PROVISIONABLE`, so cdkd's
Cloud Control fallback cannot handle it — pre-fix, the pre-flight rejected it
outright. CodeCommit returned to General Availability on 2025-11-24.

## Configuration

One stack:

- **CodeCommit Repository**: description + two tags (`env`, `team`), a `Code`
  seed (the `seed/` directory unpacked into the initial commit on `main`), and
  a `Triggers` entry notifying the SNS topic on all repository events. Free
  (no per-repository charge at this scale).
- **SNS Topic + TopicPolicy**: the trigger destination; the policy grants
  `codecommit.amazonaws.com` `sns:Publish` so CodeCommit can validate the
  trigger at `PutRepositoryTriggers` time (an explicit dependency puts the
  policy before the trigger).

## Features Tested in cdkd

1. **Create**: `CreateRepository` with `RepositoryDescription` + `Tags`
   (CFn `Tag[]` list converted to CodeCommit's `Record<string, string>` map).
2. **Ref parity**: CFn's `Ref` returns the repository ID (a GUID), while the
   provider's physical id is the repository NAME (all CodeCommit APIs are
   name-based). The `RepositoryId` attribute stored at create time is
   recovered by the intrinsic resolver; the stack output pins the GUID.
3. **In-place rename**: CFn marks `RepositoryName` "Update requires: No
   interruption" (the registry schema's `createOnlyProperties` is empty), so
   an UPDATE with a new name must issue `UpdateRepositoryName` — verified by
   asserting the repository ID survives the rename.
4. **Drift** (issue #1065): `readCurrentState` maps `GetRepository` +
   `ListTagsForResource` back to the flat CFn `RepositoryDescription` /
   `KmsKeyId` / `Tags` inputs. A freshly-deployed repo reports zero drift; an
   out-of-band `UpdateRepositoryDescription` is detected as drift (exit 1),
   then reverted so state and AWS realign.
5. **Code seed** (issue #1066, create-only): the `seed/` directory is zipped
   as a CDK file asset and unpacked into the repository's initial commit via
   `CreateCommit` — verified by `GetFile README.md` after deploy.
6. **Triggers** (issue #1066, mutable): an SNS-backed trigger applied via
   `PutRepositoryTriggers` on create — verified by `GetRepositoryTriggers`.
7. **Update**: `UpdateRepositoryDescription`, plus tag change AND tag
   REMOVAL via `UntagResource` (the ECR issue #981 regression class).
8. **Destroy**: `DeleteRepository` + SNS topic + state cleanup.
9. **Recorded identity** (issue #4157): a repository recreated out of band
   under the recorded name is refused by an in-place update and by destroy
   (nothing written, nothing deleted, record kept); `cdkd orphan` plus a free
   `RepositoryName` recovers. Destroy refuses too when its role may delete the
   repository but not read it (issue #8981).

## Run

```bash
STATE_BUCKET=<your-cdkd-state-bucket> ./verify.sh
```

Phases: (1) deploy + assert description/tags/Ref-id + Code seed (GetFile) +
Triggers (GetRepositoryTriggers), (1b) drift clean after deploy → out-of-band
description change detected as drift → revert, (2) `CDKD_TEST_UPDATE=true`
re-deploy with rename + description change + `env` tag change + `team` tag
removal, (2b) replace the repository out of band with a foreign one →
update refused → destroy refused → `cdkd orphan` + a fresh name deploys a new
repository, (3) destroy + assert the repository, SNS topic, and state file are
gone.

If Phase 1 fails with a new-customer access error, the AWS account has not
been (re-)enabled for CodeCommit — the provider cannot be integ-verified on
that account.
