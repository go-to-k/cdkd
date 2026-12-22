import { CdkdError } from '../../utils/error-handler.js';
import { markNonRetryable } from '../../deployment/retryable-errors.js';
import type { LockRecoveryContext } from '../lock-contention-message.js';
import type { StackState } from '../../types/state.js';
import { STATE_RESOURCES_MALFORMED, hasReadableOutputs, absentIfEmpty } from './core.js';
import { stackClause, inspectCommand, inspectClause } from './inspect-command.js';
import { inspectTail } from './orphan-refusal.js';

/**
 * Read-only commands only, applied at load. Absent `outputs` is valid (cdkd writes such records);
 * `null` is not.
 */
export function repairMalformedOutputsForReadOnly(state: StackState): boolean {
  if (hasReadableOutputs(state)) return false;
  state.outputs = {};
  return true;
}

const DEPLOY_REFUSES_OUTPUTS_SENTENCE =
  `'cdkd deploy' REFUSES this record when it loads it, over this same unreadable 'outputs' ` +
  `map, rather than rebuilding the map over it — repair the stored value before deploying.`;

export function malformedOutputsWarning(
  rawStackName: string,
  rawRegion: string,
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return (
    `${stackClause(stackName, region)} has no readable 'outputs' map — the ` +
    `record is malformed or truncated. Where the stored value is a string or a list, ` +
    `'Object.entries' walks it as readily as a map, so diffing it INVENTS a REMOVE row per ` +
    `character or element carrying the record's own characters; where it is a number, a boolean ` +
    `or null, it yields no comparison at all. Continuing with it EMPTY: every output this diff ` +
    `resolves is reported as an ADD and no stored key is reported as a REMOVE, which is not the ` +
    `same as the record holding none. ${DEPLOY_REFUSES_OUTPUTS_SENTENCE} ` +
    `${inspectClause(stackName, region, recovery)}See the stored value with: ` +
    inspectCommand(stackName, region, recovery)
  );
}

export function malformedOutputsRefusalMessage(
  rawStackName: string,
  rawRegion: string | undefined,
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return inspectTail(
    `${stackClause(stackName, region)} has no readable 'outputs' map — the ` +
      `record is malformed or truncated. This command can WRITE state, so it refuses rather than ` +
      `continuing: it REBUILDS the bag before saving, and 'Object.entries' walks a string or a ` +
      `list as readily as a map, so a six-character value would be saved back as a well-formed ` +
      `six-key map (a null one as an empty map). That replaces the only signal anything is wrong ` +
      `with a legitimate-looking record, permanently — and the next deploy republishes it into ` +
      `the shared exports index every other stack's Fn::ImportValue resolves against. Repair or ` +
      `remove the record first.`,
    stackName,
    region,
    recovery
  );
}

export function malformedExportSourceWarning(
  rawStackName: string,
  rawRegion: string,
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return (
    `${stackClause(stackName, region)} has no readable 'outputs' map or ` +
    `'exportNames' list — the record is malformed or truncated. It contributes NO exports to ` +
    `this region's index, which is not the same as the stack exporting none: an ` +
    `Fn::ImportValue of a name this stack really publishes will fail in the CONSUMER stack, ` +
    `naming that stack rather than this record. Continuing with the other producers — ` +
    `enumerating a string or a list here would instead publish one FABRICATED export per ` +
    `character or element. ${inspectClause(stackName, region, recovery)}See the stored values with: ` +
    inspectCommand(stackName, region, recovery)
  );
}

export function malformedExportNamesWarning(
  rawStackName: string,
  rawRegion: string,
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return (
    `${stackClause(stackName, region)} has an unusable 'exportNames' list — ` +
    `the record is malformed or truncated. It is read as an EMPTY export set, which is not the ` +
    `same as the record holding one: no stored key is reported as an export, so a row that ` +
    `should carry an '[export]' tag renders without it. Reading it as UNKNOWN instead would be ` +
    `worse — that falls back to the pre-v9 rule where every output name is importable. ${inspectClause(stackName, region, recovery)}See the ` +
    `stored value with: ` +
    inspectCommand(stackName, region, recovery)
  );
}

/**
 * Refuse rather than repair: saving a repaired bag launders the damage. Call at load, before any
 * read of the bag.
 */
export function refuseMalformedOutputs(
  state: Pick<StackState, 'outputs'>,
  stackName: string,
  region: string | undefined,
  recovery?: LockRecoveryContext
): void {
  if (hasReadableOutputs(state)) return;
  // markNonRetryable: a persisted record cannot change on retry, and a name in the message can
  // look transient.
  throw markNonRetryable(
    new CdkdError(
      malformedOutputsRefusalMessage(stackName, region, recovery),
      STATE_RESOURCES_MALFORMED
    )
  );
}

export function malformedDestroyOutputsRefusalMessage(
  rawStackName: string,
  rawRegion: string,
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return (
    `${stackClause(stackName, region)} has no readable 'outputs' map — the ` +
    `record is malformed or truncated. This command DELETES state, so it refuses rather than ` +
    `continuing: it reads this bag to decide whether the stack might export anything, and that ` +
    `decision gates the cross-stack check that refuses to delete a producer another stack still ` +
    `imports from. A string or a list invents one export name per character or element; a null, ` +
    `a number or a boolean reads as 'exports nothing' and SKIPS the check entirely, deleting the ` +
    `record while consumers still resolve against it. Repair or remove the record first. ` +
    `${inspectClause(stackName, region, recovery)}Inspect it with: ` +
    inspectCommand(stackName, region, recovery)
  );
}

/** Call at the top of the destroy, above the strong-reference decision this guard protects. */
export function refuseMalformedOutputsForDestroy(
  state: Pick<StackState, 'outputs'>,
  stackName: string,
  region: string,
  recovery?: LockRecoveryContext
): void {
  if (hasReadableOutputs(state)) return;
  // markNonRetryable: a persisted record cannot change on retry, and a name in the message can
  // look transient.
  throw markNonRetryable(
    new CdkdError(
      malformedDestroyOutputsRefusalMessage(stackName, region, recovery),
      STATE_RESOURCES_MALFORMED
    )
  );
}

export function malformedNestedChildOutputsRefusalMessage(
  rawChildStackName: string,
  rawRegion: string,
  recovery?: LockRecoveryContext
): string {
  const childStackName = absentIfEmpty(rawChildStackName);
  const region = absentIfEmpty(rawRegion);
  return (
    `${stackClause(childStackName, region, 'nested stack child')} has no readable ` +
    `'outputs' map — the record is malformed or truncated. The parent's 'Outputs.<Key>' ` +
    `attributes are REBUILT from this bag and persisted into the PARENT's record, and ` +
    `'Object.entries' walks a string or a list as readily as a map — so a six-character value ` +
    `would become six fabricated parent attributes that every Fn::GetAtt against this nested ` +
    `stack then resolves into live AWS calls. The deploy refuses rather than fabricating them. ` +
    `Repair or remove the child's record first. ${inspectClause(childStackName, region, recovery)}Inspect it with: ` +
    inspectCommand(childStackName, region, recovery)
  );
}

/** Refuse, never repair: the returned attributes are persisted into the parent's record. */
export function refuseMalformedNestedChildOutputs(
  state: Pick<StackState, 'outputs'>,
  childStackName: string,
  region: string,
  recovery?: LockRecoveryContext
): void {
  if (hasReadableOutputs(state)) return;
  // markNonRetryable: a persisted record cannot change on retry, and a name in the message can
  // look transient.
  throw markNonRetryable(
    new CdkdError(
      malformedNestedChildOutputsRefusalMessage(childStackName, region, recovery),
      STATE_RESOURCES_MALFORMED
    )
  );
}

export function malformedLocalOutputsWarning(
  rawStackName: string,
  rawRegion: string,
  recovery?: LockRecoveryContext
): string {
  const stackName = absentIfEmpty(rawStackName);
  const region = absentIfEmpty(rawRegion);
  return (
    `${stackClause(stackName, region)} has no readable 'outputs' map — the ` +
    `record is malformed or truncated. 'Object.entries' walks a string or a list as readily as ` +
    `a map, so reading it would hand this local run one FABRICATED output per character or ` +
    `element. Continuing with it EMPTY: every reference to an output of this record resolves to ` +
    `nothing and is dropped, which is not the same as the record holding none. ${inspectClause(stackName, region, recovery)}See the stored ` +
    `value with: ` +
    inspectCommand(stackName, region, recovery)
  );
}
