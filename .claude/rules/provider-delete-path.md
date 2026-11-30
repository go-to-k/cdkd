---
description: Provider delete path - context fields, outcomes, recursion and delegation
paths:
  - 'src/provisioning/providers/**'
---

# Provider Pattern - the delete path

Region check: [layout-provisioning.md](layout-provisioning.md). Masking: [provider-masking.md](provider-masking.md).

## `DeleteContext`

- `expectedRegion` — the region recorded in state at create time. Call `assertRegionMatch()` before treating a `*NotFound` error as idempotent delete success. Also on `UpdateContext`; a no-op when absent.
- `forceDataDelete` — consent to destroy contained DATA, set only by replacement / recreate deletes under `--force-stateful-recreation`, never by `cdkd destroy`. Gate force-cleanup on it or a template-borne opt-in (`data-delete-intent.ts`), else surface AWS's not-empty error. Never unconditional; verify CFn by live A/B.
- `finalSnapshotIdentifier` — `DeletionPolicy: Snapshot`; the provider MUST create it. Only `ATOMIC_FINAL_SNAPSHOT_TYPES` receive it, `PRE_DELETE_SNAPSHOT_TYPES` are snapshotted engine-side, and other Snapshot-tagged shapes are refused before any delete. Extend those sets (`final-snapshot.ts`); never ignore the field.
- `recordedAttributes` (`recordedCreateOnlyDrops` beside it, #6104) — the deleted record's attributes, from every caller (#4157). With a recorded id, refuse (non-retryable) a live holder with another id before deleting; absent = by-name delete.
- `deletionPolicy` — set only by destroy and the deploy's template-removal DELETE; absent elsewhere, so never read absence as `Delete` (#3993).
- `stackDestroy` — set only by `cdkd destroy` / `cdkd state destroy` and their nested children. `delete()` also runs for a deploy's removal, replacement and rollback, so behavior right only on a destroy (skip instead of drop, a whole-stack `state orphan` remedy) is gated on it (#4596).
- `resolveSecretDerivedPrincipals` — a DESTROY's vouch (a lone nested child's: evidence incomplete, #4887) that nothing else in the run attached the same inline policy / membership, so a secret-reference principal list may be resolved against its producer regions; a RESOLVED principal without the grant is a skip, never success (the value may rotate; `RemoveUserFromGroup` SUCCEEDS for a non-member, so membership is read first), unless this delete's own earlier attempt detached it (`retryMemo`, one per resource) (#4150). A deploy (its nested-stack removal included) or rollback never sets it.

A delete bag CAN carry plaintext: `maskSecrets` any line naming a bag value or the physical id (#2007).

## Outcomes

Returning normally means THE RESOURCE IS GONE. An arm that issued no AWS call, or whose call failed, must not: the runner would print a deleted row, DROP the state record and exit 0. A lenient `catch` is the same defect. The one exception is a resource ANOTHER record of the stack still holds and outlives the operation with (a shared `SecurityGroupIngress` rule, #4492; a renamed construct's subscription ARN or queue / topic policy, `surviving-holders.ts`, #7371): dropping this record is the delete, so it returns normally without a call.

- `{ outcome: 'skipped', reason }` (`compositeIdSkipResult()`, `composite-id.ts`) — the premise is "NOT destroyed", never "no AWS call was issued". The runner warns, counts `skippedCount`, emits `RESOURCE_SKIPPED`, KEEPS the record and exits 2 (a deploy too, unless `--allow-unaddressed`); never skip when the resource is known gone.
- `{ outcome: 'partial', reason }` on `ResourceUpdateResult` — a create-then-delete replacement whose delete did not land; the engine records the survivor.
- `withIndeterminateGuard(result, guard)` (`src/deployment/delete-outcome.ts`) — a pre-flight guard that could not answer while the delete went ahead. Proceed rather than refuse (such probes need permissions a least-privilege caller may lack), and name the GUARD, not the API or type: it is persisted to `deployments/*.jsonl` as a user contract.

Keep `reason` a FIXED constant, the AWS message in the warning: a reason is rendered into an `Error` whose catch classifies "already deleted" by SUBSTRING.

A thrown failure that is not the resource's own not-found but may spell a needle (another object's `*NotFound`) takes `markNotGone` (#5228), which that catch refuses; never `markNonRetryable` only to block that read.

## Recursion and delegation

`NestedStackProvider.delete` returns `skipped` on `interrupted` or a child skip a record holds, and THROWS on `errorCount > 0` (an attempted-and-failed child fails the parent's row). On a `stackDestroy`, journaled-orphan-only skips: `deleted` + `leftInPlace`, count via `childUnaddressed` (#4738). The child name is template-controlled, so the throw avoids the already-deleted needles (`deleteSkippedMessage` lists them) AND is `markNonRetryable` (#1889). Its remedy must name the CHILD's state file.

A DELEGATING delete must `return await`. A REPLACE inside `update()` splits on ORDERING: create-then-delete cannot abort, so it warns in orphan wording and reports `partial`; delete-then-create must ABORT before creating the replacement, on BOTH the skip and the throw arm.

Never interpolate a provider-supplied `reason` into a thrown message: `retryable-errors.ts` classifies by SUBSTRING, so `does not exist` or `Rate exceeded` inside it burns the backoff schedule. Interpolate the TEMPLATE logical id only, and `markNonRetryable` it.

## Skip quality

- **EXHAUST every addressable source before skipping.** A skip preserves the record, warns, exits 2 and repeats forever, so reading ONE source is a defect wherever a second carries the same value. Order sources by what was DEPLOYED.
- **Validate a fallback source, or it is worse than the skip.** Apply the `typeof === 'string'` guard to BOTH sources: a truthy non-string coerces and the call can SUCCEED against the wrong resource. Check its REGION — a provider holds ONE client, so a cross-region ARN returns `ResourceNotFoundException`, which the idempotent arm reports as DELETED.
- **A guard that admits a record must open a path that DOES something.** A record reaching a body where every branch is skipped returns `undefined`, i.e. DELETED, so trace it to an AWS call and use the SAME truthiness spelling as the branches downstream.
- **A skip warning's remedy must be true on the path taken.** "Repair state.json and re-run" holds only where the record is kept (destroy, template-removal DELETE), not on a replacement or rollback one. Name `cdkd state orphan` via `stateOrphanRecordRemedy` (#4602).
