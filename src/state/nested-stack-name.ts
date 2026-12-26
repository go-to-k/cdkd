import { createHash } from 'node:crypto';
import { stackInstanceIdOf } from './stack-instance-id.js';
import { stackIdTailFromInstanceId, stackIdTailOf } from './stack-id-tail.js';
import { displaySafe } from '../utils/display-safe.js';

/** Separates a nested child's logical id in its state record name; never in a CFn stack name. */
export const NESTED_RECORD_SEPARATOR = '~';

type RecordIdentity = { stackInstanceId?: unknown; migratedStackName?: unknown } | null | undefined;

const MAX_STACK_NAME_LENGTH = 128;
const SUFFIX_LENGTH = 12;
const SUFFIX_SPACE = 36n ** BigInt(SUFFIX_LENGTH);

export function isNestedRecordName(recordName: string): boolean {
  return recordName.includes(NESTED_RECORD_SEPARATOR);
}

export function nestedRecordParts(
  recordName: string
): { parentRecordName: string; logicalId: string } | undefined {
  const at = recordName.lastIndexOf(NESTED_RECORD_SEPARATOR);
  if (at < 0) return undefined;
  return { parentRecordName: recordName.slice(0, at), logicalId: recordName.slice(at + 1) };
}

/**
 * Changing this derivation changes a deployed nested child's `AWS::StackName` and every name
 * built from it. Hashes the StackId tail, never the instance id itself.
 */
export function nestedStackNameSuffix(
  childState: { stackInstanceId?: unknown } | null | undefined,
  recordName: string
): string {
  const id = stackInstanceIdOf(childState, recordName);
  const hash = createHash('sha256').update('AWS::StackName').update('\u0000');
  if (id === undefined) hash.update('legacy').update('\u0000').update(recordName);
  else hash.update(stackIdTailFromInstanceId(id));
  const value = hash.digest().readBigUInt64BE(0) % SUFFIX_SPACE;
  return value.toString(36).toUpperCase().padStart(SUFFIX_LENGTH, '0');
}

/**
 * The CloudFormation name a migrated child kept, else CloudFormation's `<Parent>-<LogicalId>-<SUFFIX>`,
 * its prefix cut to fit 128 characters.
 */
export function resolvedChildStackName(
  parentResolvedName: string,
  logicalId: string,
  childState: RecordIdentity,
  recordName: string
): string {
  const migrated = migratedStackNameOf(childState, recordName);
  if (migrated !== undefined) return migrated;
  const suffix = nestedStackNameSuffix(childState, recordName);
  const prefix = `${parentResolvedName}-${logicalId}`.slice(
    0,
    MAX_STACK_NAME_LENGTH - SUFFIX_LENGTH - 1
  );
  return `${prefix}-${suffix}`;
}

export function isCfnStackName(name: unknown): name is string {
  return typeof name === 'string' && /^[a-zA-Z][-a-zA-Z0-9]{0,127}$/.test(name);
}

/** A bad value must refuse, not fall back: the child's resources were named from it. */
export function migratedStackNameOf(
  childState: RecordIdentity,
  recordName: string
): string | undefined {
  const name = childState?.migratedStackName;
  if (name === undefined) return undefined;
  if (isCfnStackName(name)) return name;
  throw new Error(
    `The state record of ${displaySafe(recordName)} holds a migratedStackName that is not a ` +
      'CloudFormation stack name. cdkd does not derive another name, since resources may be named ' +
      'from it; restore the field from an earlier version of state.json.'
  );
}

/**
 * The stack's `AWS::StackName`. Never use it as a state, lock or MAC key: those stay the record
 * name. `readRecord` is called only for ancestors below the root.
 */
export async function resolvedStackNameOf(
  recordName: string,
  ownState: RecordIdentity,
  readRecord: (recordName: string) => Promise<RecordIdentity> | RecordIdentity
): Promise<string> {
  const parts = nestedRecordParts(recordName);
  if (parts === undefined) return recordName;
  const parentResolved = isNestedRecordName(parts.parentRecordName)
    ? await resolvedStackNameOf(
        parts.parentRecordName,
        await readRecord(parts.parentRecordName),
        readRecord
      )
    : parts.parentRecordName;
  return resolvedChildStackName(parentResolved, parts.logicalId, ownState, recordName);
}

/** `resolvedStackNameOf` over records already in memory. */
export function resolvedStackNameFrom(
  recordName: string,
  recordOf: (recordName: string) => RecordIdentity
): string {
  const parts = nestedRecordParts(recordName);
  if (parts === undefined) return recordName;
  return resolvedChildStackName(
    resolvedStackNameFrom(parts.parentRecordName, recordOf),
    parts.logicalId,
    recordOf(recordName),
    recordName
  );
}

/** A nested-stack context's parent `AWS::StackName`; `undefined` where a nested parent gave none. */
export function resolvedParentStackNameOf(ctx: {
  parentStackName: string;
  parentResolvedStackName?: (() => string | undefined) | undefined;
}): string | undefined {
  return (
    ctx.parentResolvedStackName?.() ??
    (isNestedRecordName(ctx.parentStackName) ? undefined : ctx.parentStackName)
  );
}

/** A memoized `ResolverContext.resolvedStackName`; ancestors are read only when it is called. */
export function stackNameResolverFor(
  recordName: string,
  ownState: RecordIdentity,
  readRecord: (recordName: string) => Promise<RecordIdentity> | RecordIdentity
): () => Promise<string> {
  let name: Promise<string> | undefined;
  return () => (name ??= resolvedStackNameOf(recordName, ownState, readRecord));
}

export function stateRecordReader(
  backend: {
    getState(
      stackName: string,
      region: string,
      options?: { readOnly?: boolean }
    ): Promise<{ state: { stackInstanceId?: unknown } } | null | undefined>;
  },
  region: string
): (recordName: string) => Promise<RecordIdentity> {
  return async (recordName) =>
    (await backend.getState(recordName, region, { readOnly: true }))?.state ?? null;
}

/**
 * `stackNameResolverFor` for a preview: a nested child its first deploy has not written yet has
 * no name, since the deploy mints the instance id the suffix derives from.
 */
export function previewStackNameResolverFor(
  recordName: string,
  ownState:
    | { stackInstanceId?: unknown; migratedStackName?: unknown; resources?: unknown }
    | null
    | undefined,
  readRecord: (recordName: string) => Promise<RecordIdentity> | RecordIdentity
): () => Promise<string> {
  const resources = ownState?.resources;
  const firstDeploy =
    isNestedRecordName(recordName) &&
    ownState?.stackInstanceId === undefined &&
    ownState?.migratedStackName === undefined &&
    (resources === null ||
      typeof resources !== 'object' ||
      Object.keys(resources as object).length === 0);
  if (!firstDeploy) return stackNameResolverFor(recordName, ownState, readRecord);
  return () => Promise.reject(new NestedStackNameNotYetKnownError());
}

/** A preview context's stack identity: the StackId tail, the resolved name, the override. */
export function previewStackPseudoFields(
  recordName: string,
  state: {
    stackInstanceId?: unknown;
    stackIdFromInstance?: unknown;
    migratedStackName?: unknown;
    resources?: unknown;
    signalReceiverStackId?: string | undefined;
  },
  backend: Parameters<typeof stateRecordReader>[0],
  region: string
): {
  stackIdTail: () => string | undefined;
  resolvedStackName: () => Promise<string>;
  stackIdOverride: () => string | undefined;
} {
  return {
    stackIdTail: () => stackIdTailOf(state, recordName),
    resolvedStackName: previewStackNameResolverFor(
      recordName,
      state,
      stateRecordReader(backend, region)
    ),
    stackIdOverride: () => state.signalReceiverStackId,
  };
}

export class NestedStackNameNotYetKnownError extends Error {
  constructor() {
    super("A nested stack's AWS::StackName is decided by its first deploy.");
    this.name = 'NestedStackNameNotYetKnownError';
  }
}

export class UnresolvedNestedStackNameError extends Error {
  constructor() {
    super(
      "Internal error: a nested stack's AWS::StackName or AWS::StackId was read where cdkd " +
        'cannot derive its name; please file an issue at https://github.com/go-to-k/cdkd/issues.'
    );
    this.name = 'UnresolvedNestedStackNameError';
  }
}
