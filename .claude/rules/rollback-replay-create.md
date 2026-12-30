---
description: the rollback replay-CREATE bag and CC fallback-name fill
paths:
  - 'src/deployment/rollback-executor.ts'
  - 'src/deployment/rollback-executor/**'
---

# The replay-CREATE bag

Both arms live in the `reverse-replacement` branch
(`deployment/rollback-executor/replay-reverse-replacement.ts`, the re-create
in its `recreate.ts`): create-first,
and delete-new-first, reached from the name-collision catch or, up front, a
journaled `oldDeletedBeforeCreate` (#4690); the failed-op re-create
(#6958) fills names likewise.
**`effectiveProperties` is honoured** (#1682): `create()` gets
`previousState.properties`; a RETURNED bag replaces the record's `properties`
wholesale, none keeps it. Do not re-narrow that result type. Its
`attributes` are recorded too, after its `NoEcho` is registered
(`recordNoEchoAttributeValues`, #4434).
Its drift baseline is a fresh readback (`recreated`, #7129); none when the
create declared `NoEcho` or returned the LIVE new resource (#6731).

**When the ROUTING DECISION is `cc-api`, both arms run the bag through
`applyDefaultNameForFallback`** (#3199), filling a
`FALLBACK_NAME_RULES` name the recorded bag leaves unset as
`preparePropertiesForCcApi` does at the engine's three create sites;
otherwise the replay is a FOURTH create site sending no name, and AWS mints
one. The arm is picked by a CHANGED PHYSICAL ID (not journaled
`wasReplaced: false`, #4615, nor a moved id left live, #6120) or a changed
`Type` (fill keyed on the OLD type), so a create-only edit on a type whose id
is NOT its name lands here nameless; a handler rejecting that
fails the replay after delete-new-first dropped it.

Decisions:

- **The gate reads the registry's RETURNED `provisionedBy`**, not
  `previousState.provisionedBy`: the hint is absent on a pre-v7 record and a
  provider-less type routes to CC.
- **An SDK route is untouched**: its provider mints the name.
- **The fill lands ONLY on the bag handed to `create()`, never on
  `resolvedPrevProps`**; the record is rebuilt from `prevRecord`, so "a recorded
  bag never holds a generated name" survives.

Both entry points bind `withStackScope` (the record's id);
`replayPrefixScope` binds the OLD record's name generation, never the
replacement's (#5064). The prefix flag is the segment's (#4018) unless the old physical id shows the
OTHER flag created it: then both arms and the holder proof run under that one
(#4024).

**The failed-op re-create of a `RECREATE_MARKER_TYPES` type carries the op's
journaled `recreateToken` as a tag IN the creating call** (#9625): a later tag
call would leave a copy nothing proves. A re-run reading that token completes
the copy by `update()` against a baseline of declared entries only, never
replacing it. State is saved before the tag is removed; the tag is never
recorded.
