export { ReplacementRunState } from './replacement/run-state.js';
export type { ReplacementDeps } from './replacement/run-state.js';
export {
  replacementDeleteContext,
  prepareFinalSnapshotForDelete,
  prepareCreateFirstFinalSnapshot,
} from './replacement/delete-context.js';
export { replaceDeleteFirstAndRecreate } from './replacement/delete-first.js';
export { typeChangeNameQuestion, checkedReplacementNameChange } from './replacement/name-change.js';
export { createFirstThenDeleteOld } from './replacement/create-first.js';
export { deleteReplacedAfterCreate } from './replacement/delete-replaced.js';
export {
  retryDeferredReplacedDeletes,
  warnUnretriedReplacedDeletes,
} from './replacement/deferred-deletes.js';
export type {
  CarriedOldCopy,
  CleanupRemoval,
  CleanupRemovals,
  DeferredReplacedDelete,
} from './replacement/deferred-deletes.js';
