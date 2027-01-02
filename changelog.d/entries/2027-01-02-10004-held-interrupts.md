- **One Ctrl-C no longer strands the lock of a revert or a piped deploy** (issues
  [#10004](https://github.com/go-to-k/cdkd/issues/10004), recurrence of
  [#1348](https://github.com/go-to-k/cdkd/issues/1348), and
  [#10006](https://github.com/go-to-k/cdkd/issues/10006)). `drift --revert` had no
  interrupt handler, so the process ended at once: the lock stayed for up to 30
  minutes and what the finished reverts returned was not recorded. `drift
  --accept`, `import`, `orphan`, `scrub`, `state orphan` and `state
  refresh-observed` had the same gap. cdkd now holds the signal from the lock
  request to the release, then ends with the same exit code as before. A revert
  starts no further resource, finishes the ones in progress, saves state and says
  how many it reverted; an import stops before it writes state, and before the
  Retain update when that has not started. A question waiting for an answer ends
  too, also when the output is piped. A second Ctrl-C
  force-quits and prints the unlock command.
  `cdkd deploy | tee log` ended with exit code 0 when Ctrl-C ended `tee`, with the
  lock held and resources missing from state. A command that took the lock now
  runs to its end when the reader of its output leaves.
  Changed: `src/state/lock-interrupt-guard.ts` (new), `src/state/lock-manager.ts`,
  `lock-manager/acquire.ts`, `src/cli/pipe-close-handler.ts`,
  `src/cli/commands/drift/revert.ts`, `drift/plan.ts`, `import/locked-import.ts`.
  Tests: `tests/unit/state/lock-interrupt-guard-10004.test.ts`, the model
  `specs/tla/held-interrupt`, integ `drift-revert-interrupt`.
