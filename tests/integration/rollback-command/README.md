# rollback-command integration test

End-to-end real-AWS validation for the standalone `cdkd rollback` command
(issue [#1183](https://github.com/go-to-k/cdkd/issues/1183)) — reverting a
failed `--no-rollback` / interrupted deploy back to its pre-deploy state via
the persisted rollback journal.

Run it with `/run-integ rollback-command` (never invoke `cdkd deploy` /
`cdkd rollback` / `cdkd destroy` by hand — the skill encodes deploy + rollback
+ destroy + orphan verification in one block).

## What it exercises

- **Phase 1 (update + create rollback)**: deploy v1 clean → deploy v2
  (`MARKER_VALUE=v2` + a new `Extra` param + injected SQS failure) under
  `--no-rollback` → assert a `rollback-journal.json` was written and the
  completed ops landed on AWS (Marker=v2, Extra exists) → `cdkd rollback
  --force` → assert Marker reverted to v1, Extra deleted, journal gone, state
  back to the v1 resource set, and `cdkd events` shows a `rollback` run =
  `SUCCEEDED`.
- **Phase R (reverse-replacement, issue
  [#1199](https://github.com/go-to-k/cdkd/issues/1199))**: deploy with
  `REPLACE_SUFFIX=b` (+ injected create failure) under `--no-rollback
  --force-stateful-recreation` — the create-only SSM parameter Name change
  REPLACES `ReplaceParam` (new `-replace-b` created) before the deploy
  fails; the old `-replace-a` waits for the cleanup phase the failed deploy
  never reaches, so it survives untouched and state keeps it as superseded
  (go-to-k/cdkd#6374) → `cdkd rollback --force` REVERSES the replacement:
  `-replace-a` re-adopted untouched, `-replace-b` deleted, journal gone,
  exit 0.
- **Phase F (`--revert-failed`, issue
  [#1198](https://github.com/go-to-k/cdkd/issues/1198))**: deploy with
  `MARKER_VALUE=vF` + `INJECT_UPDATE_FAIL=true` under `--no-rollback` — the
  Marker update completes, then `RevertQueue`'s UPDATE fails (out-of-range
  `messageRetentionPeriod`) → assert the journal segment carries
  `failedOperations[]` with the pre-op state (retention 3600) AND the
  attempted properties (9999999) → `cdkd rollback --force --revert-failed`
  → Marker back to v1, the failed queue force-reverted to retention 3600,
  journal gone, exit 0.
- **Phase O (a create that succeeded at AWS and then failed, issue
  [#1710](https://github.com/go-to-k/cdkd/issues/1710))**: deploy with
  `INJECT_ORPHAN_CREATE=true` under `--no-rollback` — `OrphanStream`'s
  `CreateStream` succeeds, then AWS rejects its retention follow-up (9000
  hours, above the 8760 maximum) → assert the stream exists, state has no
  record of it, and the journal's failed op carries the stream name with
  `physicalIdRecoveredFromError: true` → `cdkd rollback --force
  --revert-failed` → the stream is gone, journal gone, exit 0. Then the default
  paths ([#4584](https://github.com/go-to-k/cdkd/issues/4584)): the same deploy
  with the automatic rollback deletes the stream; with `ORPHAN_RETAIN=true`
  (`DeletionPolicy: Retain`) it keeps it; and after `--no-rollback`, a plain
  `cdkd rollback --force` deletes it. A later successful deploy
  ([#4600](https://github.com/go-to-k/cdkd/issues/4600)): after `--no-rollback`,
  a deploy without `INJECT_ORPHAN_CREATE` (a changes deploy) succeeds and deletes
  the stream, with `ORPHAN_RETAIN=true` (a no-change deploy) keeps it, and a
  fix-forward keeping `OrphanStream` under another name (`ORPHAN_FIX_FORWARD=true`)
  deletes the first stream once the provider's live read proves it is not the
  new one ([#4606](https://github.com/go-to-k/cdkd/issues/4606)), keeps the
  new one and exits 0. When the stream is deleted by hand and its name re-created
  before that deploy ([#4655](https://github.com/go-to-k/cdkd/issues/4655)), the
  new stream's creation time differs from the one journaled, so the deploy keeps
  it, warns and exits 2. Each asserts the journal gone.
- **Phase P (a replacement whose new resource was created and then failed,
  issue [#4604](https://github.com/go-to-k/cdkd/issues/4604))**: deploy with
  `WITH_REPLACE_STREAM=true` (`ReplaceStream`, `-replace-stream-a`), then flip
  `REPLACE_STREAM_SUFFIX=b` with `REPLACE_STREAM_FAIL=true` under
  `--no-rollback`: the replacement creates `-replace-stream-b` and its 9000-hour
  retention follow-up fails → assert both streams exist, state still records
  `-a`, and the journal carries `-b` as a proven orphan naming `-a` as the
  replaced record → `cdkd rollback --force --revert-failed` deletes `-b` and
  leaves `-a` ACTIVE and in state, settling the failed UPDATE as a no-op (the
  old stream was never written to), so the journal is gone; the same deploy
  with the automatic rollback does too. A plain deploy then removes `-a`.
- **Phase S (a removal's failed delete in the cleanup phase, issues
  [#6969](https://github.com/go-to-k/cdkd/issues/6969),
  [#7209](https://github.com/go-to-k/cdkd/issues/7209) and
  [#7310](https://github.com/go-to-k/cdkd/issues/7310))**: deploy with
  `WITH_SKIP_PAIR=true` (a `SkipBucket` holding one object, no
  `autoDeleteObjects`, and a `SkipDoomed` parameter depending on it) → deploy
  without the pair, WITH the automatic rollback enabled: `SkipDoomed`'s DELETE
  completes and `SkipBucket`'s fails, which, as in CloudFormation's cleanup
  phase, keeps the deploy → assert exit 2, `SkipBucket` still recorded, no
  rollback journal, and a run with the bucket's `RESOURCE_FAILED` but no
  `ROLLBACK_*` event → empty the bucket and deploy plainly to converge. This
  phase used to drive an automatic rollback that skipped `SkipDoomed`'s
  completed DELETE ([#3338](https://github.com/go-to-k/cdkd/issues/3338)); a
  deploy now deletes removals only after it succeeded. The skip a deploy can
  still reach, a delete-first replacement whose new create left an orphan
  under another id, has no known vehicle through a provider's error-path mark
  (a name-keyed id equals the old one, and the minted-id providers checked
  delete their partial create). A fired `--resource-timeout` during a minted-id
  create's wait (e.g. an ALB `Scheme` flip under `--replace`) is an unprobed
  candidate. The unit suite pins that the journal keeps the segment
  (`deploy-engine-rollback-journal.test.ts`).
- **Phase 2 (initialDeploy path)**: first-ever failing `--no-rollback` deploy
  of a second stack → `cdkd rollback --force` deletes the created parameter AND
  removes `state.json` entirely.
- **Phase 3**: a `--no-rollback` `INJECT_ORPHAN_CREATE` deploy leaves the
  stream recorded only in the journal; destroy stack 1 clean, the stream
  deleted ([#4584](https://github.com/go-to-k/cdkd/issues/4584)), 0 orphans.
- **Phase D ([#4633](https://github.com/go-to-k/cdkd/issues/4633))**: the same
  orphan stream; `cdkd destroy` run as a fixture-made role that may not call
  `kinesis:DeleteStream` fails, keeps the stream and its journal entry, and
  names `cdkd rollback --drop-failed OrphanStream` → refused drops (unknown id,
  no terminal) leave the journal unchanged → the drop removes only that entry →
  `cdkd destroy` exits 0 with the stream left in AWS → the fixture removes the
  stream and the role.

## Failure injection

Both stacks add an `AWS::SQS::Queue` with an out-of-range
`messageRetentionPeriod` (valid range `[60, 1209600]`) when `INJECT_FAIL=true`,
wired to depend on every other resource so those complete first — guaranteeing
the rollback journal records real work. `INJECT_UPDATE_FAIL=true` instead
flips the always-present `RevertQueue`'s retention to the out-of-range value so
the failure lands on an UPDATE (the `--revert-failed` target). See
`lib/rollback-command-stack.ts` for the env-gated resource set
(`MARKER_VALUE` / `WITH_EXTRA` / `REPLACE_SUFFIX` / `INJECT_FAIL` / `INJECT_ORPHAN_CREATE` /
`INJECT_UPDATE_FAIL` / `WITH_REPLACE_STREAM` / `WITH_SKIP_PAIR`).
