import {
  cdkdRemedy,
  commandHole,
  pasteableCommand,
  plainOrDescribed,
  withheldTargetClause,
  proseQuoted,
} from '../../../utils/pasteable-command.js';
import { type StackStateRef } from '../../../state/s3-state-backend.js';
import {
  displayIdent,
  displayStackName,
  isPasteableIdent,
  STACK_REF_MAX_CODE_POINTS,
} from '../../../utils/display-safe.js';

export interface StackDetail {
  stackName: string;
  region: string | null;
  /** null exactly when stateReadError is set. */
  resourceCount: number | null;
  lastModified: string | null;
  /** null when the lock could not be read. */
  locked: boolean | null;
  stateReadError: string | null;
  stateReadErrorKind: StateReadErrorKind | null;
  lockReadError: string | null;
}

/** Fixed text only: a caught parse error quotes state-body bytes, which may hold planted plaintext. */
function stateReadFailedReason(): string {
  return `state record could not be read; run ${proseQuoted(stateShowCommand(), '`')} for the error`;
}
export function lockReadFailedReason(): string {
  return `lock could not be read; run ${proseQuoted(stateShowCommand(), '`')} for the error`;
}
function stateShowCommand(): string {
  return cdkdRemedy('cdkd state show');
}
/** Legacy rows must not point to `state show`: it refuses them before reading the lock. */
export const LEGACY_LOCK_READ_FAILED_REASON = 'lock could not be read';
function resourcesMalformedReason(): string {
  return `resources is not a JSON object; run ${proseQuoted(cdkdRemedy('cdkd state show', '--json'), '`')} to see the record`;
}

export type StateReadErrorKind = 'read-failed' | 'resources-malformed';

export function stateReadReasons(): Record<StateReadErrorKind, string> {
  return {
    'read-failed': stateReadFailedReason(),
    'resources-malformed': resourcesMalformedReason(),
  };
}

export function stateDestroyTargets<T extends { region?: string | undefined }>(
  refs: readonly T[],
  stackRegion: string | undefined
): T[] | undefined {
  if (stackRegion) return refs.filter((r) => r.region === stackRegion || !r.region);
  return refs.length === 1 ? [...refs] : undefined;
}

export function resourceCountOrNull(resources: unknown): number | null {
  if (resources === undefined || resources === null) return 0;
  if (typeof resources !== 'object' || Array.isArray(resources)) return null;
  return Object.keys(resources).length;
}

/** Drops the error on purpose, so it can never be copied into a row. */
export async function readOrFailure<T>(
  read: () => Promise<T>
): Promise<{ ok: true; value: T } | { ok: false }> {
  try {
    return { ok: true, value: await read() };
  } catch {
    return { ok: false };
  }
}

/** lastModified is unvalidated, and toISOString() throws RangeError outside Date's range. */
export function isoTimestampOrNull(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export interface ResourceDetail {
  logicalId: string;
  resourceType: string;
  physicalId: string;
  dependencies: string[];
  attributes: Record<string, unknown>;
}

/**
 * Untrusted S3 key text: displayIdent blocks spoofed lines and ` (region)`, not shell-unsafe
 * input. Nested names can exceed 255.
 */
export function formatStackRefSafe(ref: StackStateRef): string {
  const name = displayIdent(ref.stackName, { maxCodePoints: STACK_REF_MAX_CODE_POINTS });
  return ref.region ? `${name} (${displayIdent(ref.region)})` : name;
}

export function listedStackName(stackName: string): string {
  return displayIdent(stackName, { maxCodePoints: STACK_REF_MAX_CODE_POINTS, listMember: true });
}

function listedRegion(region: string | undefined): string {
  return region === undefined ? '(legacy)' : displayIdent(region, { listMember: true });
}

/**
 * Beside pasteable lines, describe non-plain values: even quoted, padding can wrap into a
 * counterfeit row.
 */
export function describedStackRef(ref: StackStateRef): string {
  const name = plainOrDescribed(ref.stackName, 'stack name');
  return ref.region ? `${name} (${plainOrDescribed(ref.region, 'region')})` : name;
}

export function legacyRecordSubject(stackName: string): string {
  return isPasteableIdent(stackName)
    ? `Stack ${stackName}`
    : `A stack whose name is not a plain identifier (see ${proseQuoted(cdkdRemedy('cdkd state list', '--long'))})`;
}

export function legacyRecordRefusal(stackName: string): Error {
  const migrate = pasteableCommand('cdkd deploy', [
    { value: stackName, hole: 'stack', opts: { patternMatched: true, plainIdent: true } },
  ]);
  return new Error(
    `${legacyRecordSubject(stackName)} has only a legacy state record without a region. ` +
      `A cdkd write migrates it to the region-scoped layout; re-run this command ` +
      `after it.` +
      withheldTargetClause(migrate, 'stack', 'cdkd deploy') +
      `\nMigrate with: ${migrate.command}`
  );
}

export function stateListPointer(): string {
  return `${proseQuoted(cdkdRemedy('cdkd state list', '--long'))} shows the records as stored.`;
}

export function refIsDescribed(ref: StackStateRef): boolean {
  return !isPasteableIdent(ref.stackName) || (ref.region ? !isPasteableIdent(ref.region) : false);
}

export function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function describedStackSubject(stackName: string): string {
  return isPasteableIdent(stackName)
    ? `stack ${stackName}`
    : 'a stack whose name is not a plain identifier';
}

export function noStateInRegionError(
  stackName: string,
  requestedRegion: string,
  matches: readonly StackStateRef[],
  opts?: { described?: boolean }
): Error {
  const described = opts?.described === true;
  const subject = described
    ? describedStackSubject(stackName)
    : `stack ${displayStackName(stackName)}`;
  const requested = described
    ? plainOrDescribed(requestedRegion, 'region')
    : displayIdent(requestedRegion);
  const candidates = matches.map((r) =>
    r.region === undefined
      ? '(legacy)'
      : described
        ? plainOrDescribed(r.region, 'region')
        : listedRegion(r.region)
  );
  const anyDescribed =
    described &&
    [stackName, requestedRegion, ...matches.flatMap((r) => (r.region ? [r.region] : []))].some(
      (v) => !isPasteableIdent(v)
    );
  return new Error(
    `No state found for ${subject} in region ${requested}. ` +
      `Available regions: ${candidates.join(', ')}.` +
      (anyDescribed ? ` ${stateListPointer()}` : '')
  );
}

/**
 * Keep the remedy on its own line: pasting it together with a hostile name could run `$( )` from
 * the name.
 */
export function multipleRegionsError(
  stackName: string,
  matches: readonly StackStateRef[],
  remedy: string
): Error {
  return new Error(
    `Stack ${displayStackName(stackName)} has state in multiple regions: ` +
      `${matches.map((r) => listedRegion(r.region)).join(', ')}.\n${remedy}`
  );
}

export function resolveSingleRegion(
  stackName: string,
  refs: StackStateRef[],
  requestedRegion: string | undefined
): StackStateRef {
  const matches = refs.filter((r) => r.stackName === stackName);
  if (matches.length === 0) {
    throw new Error(
      `No state found for stack ${displayStackName(stackName)}.\n` +
        `Run ${proseQuoted(cdkdRemedy('cdkd state list'))} to see available stacks.`
    );
  }
  if (requestedRegion) {
    const ref = matches.find((r) => r.region === requestedRegion);
    if (!ref) throw noStateInRegionError(stackName, requestedRegion, matches);
    return ref;
  }
  if (matches.length === 1) return matches[0]!;
  throw multipleRegionsError(
    stackName,
    matches,
    `Re-run with --stack-region ${commandHole('region')} to disambiguate.`
  );
}
