---
description: Provider delete path - context fields, outcomes, recursion and delegation
paths:
  - 'src/provisioning/providers/**'
---

# Provider Pattern - the delete path

Region check: [layout-provisioning.md](layout-provisioning.md). Masking: [provider-masking.md](provider-masking.md).

## `DeleteContext`

- `expectedRegion` — the region recorded at create time. Call `assertRegionMatch()` before treating a `*NotFound` as idempotent delete success. Also on `UpdateContext`; a no-op when absent.
- `forceDataDelete` — consent to destroy contained DATA, set only by replacement / recreate deletes under `--force-stateful-recreation`, never by `cdkd destroy`. Gate force-cleanup on it or a template-borne opt-in (`data-delete-intent.ts`), else surface AWS's not-empty error; never unconditional (verify CFn by A/B).
- `finalSnapshotIdentifier` — `DeletionPolicy: Snapshot`; the provider MUST create it. Only `ATOMIC_FINAL_SNAPSHOT_TYPES` receive it, `PRE_DELETE_SNAPSHOT_TYPES` are snapshotted engine-side, other Snapshot-tagged shapes are refused before any delete. Extend those sets (`final-snapshot.ts`); never ignore the field.
- `recordedAttributes` (`recordedCreateOnlyDrops` beside it, #6104) — the deleted record's attributes, from every caller (#4157). With a recorded id, refuse (non-retryable) a live holder with another id before deleting; absent = by-name delete.
- `deletionPolicy` — set only by destroy and the deploy's template-removal DELETE; absent elsewhere, so never read absence as `Delete` (#3993).
- `stackDestroy` — set only by `cdkd destroy` / `cdkd state destroy` and their nested children. `delete()` also runs for a deploy's removal, replacement and rollback, so behavior right only on a destroy (skip instead of drop, a whole-stack `state orphan` remedy) is gated on it (#4596).
- `resolveSecretDerivedPrincipals` — a DESTROY's vouch (a lone nested child's: evidence incomplete, #4887) that nothing else in the run attached the same inline policy / membership, so a secret-reference principal list may be resolved against its producer regions; a RESOLVED principal without the grant is a skip, never success (the value may rotate; `RemoveUserFromGroup` SUCCEEDS for a non-member, so membership is read first), unless this delete's own earlier attempt detached it (`retryMemo`, per resource) (#4150). A deploy (nested removal included) or rollback never sets it.

A delete bag CAN hold plaintext: `maskSecrets` any line naming a bag value or the physical id (#2007).

## Outcomes

Returning normally means THE RESOURCE IS GONE. An arm that issued no AWS call, or whose call failed, must not (nor a lenient `catch`): the runner would DROP the record and exit 0. The one exception is a resource ANOTHER record of the stack still holds past the operation (a shared `SecurityGroupIngress` rule, #4492): dropping the record is its delete.

- `{ outcome: 'skipped', reason }` (`compositeIdSkipResult()`, `composite-id.ts`) — the premise is "NOT destroyed", never "no AWS call was issued". The runner warns, counts `skippedCount`, emits `RESOURCE_SKIPPED`, KEEPS the record and exits 2 (a deploy too, unless `--allow-unaddressed`); never skip when the resource is known gone. A skip whose re-run needs what it depends on (a custom-resource handler) sets `retryNeedsDependencies`; a destroy keeps those (#8756).
- `{ outcome: 'partial', reason }` on `ResourceUpdateResult` — a create-then-delete replacement whose delete did not land; the engine records the survivor.
- `withIndeterminateGuard(result, guard)` (`src/deployment/delete-outcome.ts`) — a pre-flight guard that could not answer while the delete went ahead. Proceed rather than refuse (such probes need permissions a least-privilege caller may lack); name the GUARD, not the API or type: `deployments/*.jsonl` persists it as a user contract.

Keep `reason` a FIXED constant, the AWS message in the warning: a reason lands in an `Error` whose catch classifies "already deleted" by SUBSTRING.

A thrown failure that is not the resource's own not-found but may spell a needle (another object's `*NotFound`) takes `markNotGone` (#5228), which that catch refuses; never `markNonRetryable` only to block that read.

## Recursion and delegation

`NestedStackProvider.delete` returns `skipped` on `interrupted` or a child skip a record holds, and THROWS on `errorCount > 0` (a failed child fails the parent's row). On a `stackDestroy`, journaled-orphan-only skips: `deleted` + `leftInPlace`, count via `childUnaddressed` (#4738). The child name is template-controlled, so the throw avoids the already-deleted needles (`deleteSkippedMessage` lists them) AND is `markNonRetryable` (#1889). Its remedy must name the CHILD's state file.

A DELEGATING delete must `return await`. A REPLACE inside `update()` splits on ORDERING: create-then-delete cannot abort: it warns in orphan wording and reports `partial`, or under `retainOldOnReplace` returns once the copy exists (#9397); delete-then-create ABORTS before creating on both arms, or under the flag creates first or refuses unsent (#9407). The flag binds only a CloudFormation replacement (a changed create-only key); else pass `CFN_UPDATES_IN_PLACE` (#9424).

Never interpolate a provider-supplied `reason` into a thrown message: `retryable-errors.ts` classifies by SUBSTRING, so `does not exist` or `Rate exceeded` in it burns the backoff. Interpolate the TEMPLATE logical id only, and `markNonRetryable` it.

## Skip quality

- **EXHAUST every addressable source before skipping.** A skip keeps the record and repeats every run, so reading ONE source is a defect wherever a second holds the value. Order sources by what was DEPLOYED.
- **Validate a fallback source, or it is worse than the skip.** Apply the `typeof === 'string'` guard to BOTH sources: a truthy non-string coerces and can SUCCEED against the wrong resource. Check its REGION: a provider holds ONE client, so a cross-region ARN gets `ResourceNotFoundException`, which the idempotent arm reads as DELETED.
- **A guard that admits a record must open a path that DOES something.** A record reaching a body whose every branch is skipped returns `undefined`, i.e. DELETED: trace it to an AWS call, with the SAME truthiness spelling as the branches downstream.
- **A skip warning's remedy must be true on the path taken.** "Repair state.json and re-run" holds only where the record is kept (destroy, template-removal DELETE), not on a replacement or rollback one. Name `cdkd state orphan` via `stateOrphanRecordRemedy` (#4602).
