- **`cdkd rollback` finishes a segment a newer deploy's resources read**
  (issue [#9469](https://github.com/go-to-k/cdkd/issues/9469)). When two failed deploys
  left two journal segments, and a resource the newer deploy left in place still
  read something the older segment would change, the rollback refused the whole
  older segment: nothing of it was reverted. It now holds the operations those
  resources read, everything that must wait for them, the failed operations
  replayed after them, and every operation that may overwrite or take away
  something a held operation's record names. Where it cannot tell, it holds the
  operation. It rolls back the rest of the segment, keeps
  the segment in the journal, replays no older segment, and exits 2. The output
  names the held operations on a `HELD` line, with the reason each is held, and so does the rollback plan,
  which also names the older segments as not run. Run `cdkd deploy` to converge
  the stack, or run `cdkd rollback` again once nothing the newer deploy wrote
  reads the held operations. A nested stack's own rollback still refuses the
  segment whole.
  Changed: `src/deployment/rollback-executor/segment-holds.ts`,
  `src/deployment/rollback-executor/shared-name-neighbours.ts`,
  `src/cli/commands/rollback/segment-finish.ts`,
  `src/cli/commands/rollback/replay.ts`, `src/cli/commands/rollback/preview.ts`.
