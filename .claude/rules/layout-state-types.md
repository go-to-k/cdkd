---
description: cdkd state layer and shared type definitions
paths:
  - 'src/state/**'
  - 'src/types/**'
---

# State and types

- **state-prefix.ts** — `DEFAULT_STATE_PREFIX` (`'cdkd'`) and
  `CUSTOM_RESOURCE_RESPONSE_PREFIX`, homed in STATE, re-exported by
  `src/cli/commands/state-file-keys.ts`. Only the DEFAULT (`--state-prefix` overrides it); whole-bucket listings
  do NOT scope to it.
- **state-key-layout.ts** — every state-bucket key builder; the ownership
  check derives its shapes from it, so a key built elsewhere reads as foreign,
  refusing a teardown.
- **s3-noncurrent-version-purge.ts** / **s3-replication-purge-gap.ts**:
  [state-version-purge.md](state-version-purge.md).
  **lock-contention-message.ts**, **lock-holder-liveness.ts**:
  [lock-contention-message.md](lock-contention-message.md).
  **malformed-resources-bag.ts**:
  [state-malformed-containers.md](state-malformed-containers.md).
- **state-bucket-lifecycle.ts** — merges the response expiry rule (#2353),
  never PUTs an unread config. **token-free-state.ts**: [state-schema.md](state-schema.md).
- **export-index-region.ts** — a cross-region index entry yields to ANY
  producer of the consumer's region (#9249).
- **state-save-conflict.ts** — a failed conditional `state.json` save's only
  retry: it writes only over a body this process sent
  (`readOwnStateWrite`), never re-PUTs under a freshly read ETag (#7523).
- **earlier-state-versions.ts** — READ-only noncurrent `state.json` versions.
  `stateVersionsBefore` leaves no gap: callers read "never changed since"
  (#9001).
- **stack-registry.ts** — `_cdkd-registry/<region>/<stack>.json` names a
  top-level stack's ONE prefix (#4705).
  Every write is conditional (`If-None-Match` / `If-Match`, the release
  `If-Match` on the version read); any claim but a first deploy's fresh one
  runs the prefix scan first. `listTopLevelPrefixes`
  must skip `_cdkd-registry/`. `retained.json` (resources a destroy, deploy or rollback kept) is
  a `state.json` sibling that `deleteState` must NOT sweep: it exists to
  outlive the record.
- **nested-stack-name.ts** — a nested child's `AWS::StackName`; keys keep the record name.

- **types/rollback-journal.ts** — journal types, `parseRollbackJournal`,
  `UnknownRollbackJournalVersionError`
  (#1183); `leftLiveReads` and a segment's `leftLiveCopies` (#9767) live in `types/rollback-journal-left-live-reads.ts`, union-only merges; `recreatedLinks` (#9741) and `safeMoveKey` in `types/rollback-journal-recreated-links.ts`. `splitImportedOps` and the op-identity helpers are in `types/rollback-journal-op-identity.ts`. The journal is a
  SIBLING of `state.json` at `{prefix}/{stack}/{region}/rollback-journal.json`,
  NOT part of the state schema (its own `journalVersion`). It goes through `S3StateBackend.*RollbackJournal`,
  and `deleteState` deletes it before the record, fail-closed. `create-tokens.json` is the second
  sibling (`src/state/create-token-ledger.ts`, #4438):
  `deleteState` deletes it FIRST and fails closed: an outliving ledger would
  hand a kept resource to the next deploy. `saveState` tells
  the bound ledger (`notifyStateSaved`) so it carries `stateRecorded`; a deploy
  finding no record replaces such a ledger, never resumes it.
  **stack-instance-id.ts**'s `stack-instance.json` (#5064) is the third: read
  only while `state.json` is absent, deleted by the first save holding its id
  and, fail-closed, by `deleteState`. **name-generation.ts**,
  **stack-id-tail.ts**: [state-schema.md](state-schema.md).

  `parseRollbackJournal` validates the op shape the executor keys on and the
  records it dereferences, refusing by INDEX and TYPE, no value echoed; not
  `provisionedBy` (it would lock `cdkd rollback` out of cdkd's own journal).

  Each segment records the deploy's `skipPrefix`; every replay of a segment
  runs inside `withSkipPrefix(<it>)`, or a re-create derives a different name
  than the deploy sent (#4018).
  Per op, a `SENT_NAME_REWRITTEN` type's re-create, holder proof and in-place
  revert then run under the flag that reproduces its OWN physical id
  (`replayPrefixChoice`, #4024):
  an earlier deploy may have created it under the other one.
