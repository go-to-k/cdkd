import { isGlobalType } from './sibling-redacted-baselines.js';
import { cdkdRemedy, proseQuoted } from '../utils/pasteable-command.js';
import { SIBLING_WRITE_PAIRS } from '../provisioning/sibling-owned-members.js';
import { UNREVIEWED_SIBLING_WRITERS } from '../provisioning/unreviewed-sibling-writers.generated.js';
import { isReadableResourceEntry } from '../state/malformed-resources-bag.js';
import { injectiveKey, producerRecordKey } from '../state/record-keys.js';
import type { S3StateBackend, StackStateRef } from '../state/s3-state-backend.js';
import type { ReadCurrentStateContext } from '../types/resource.js';
import type { ResourceState, StackState } from '../types/state.js';
import { droppedMembers, droppedRedactedSiblings } from './sibling-redacted-baselines.js';

export type WriterRecord = NonNullable<ReadCurrentStateContext['siblings']>[string];

export function writerStackLabel(
  source: { stackName: string; region: string },
  region: string
): string {
  return source.region === region ? source.stackName : `${source.stackName} (${source.region})`;
}

export interface CrossStackWriters {
  /**
   * Keyed `injectiveKey(stackName, logicalId)`, so it never equals a logical id of the drifted
   * stack.
   */
  siblings: Record<string, WriterRecord>;
  unreadableWriterStacks: string[];
  /** Unreadable stacks of other regions: only a global service's record there matters here. */
  unreadableElsewhere?: string[];
  /** Custom resources of this region's other stacks, for a stack `siblings` was not loaded for. */
  customResourceWriters?: Record<string, WriterRecord>;
  /** Other stacks of this region whose custom resources could not be read for that check. */
  customResourceWritersUnreadable?: string[];
}

const isCustomResourceType = (type: string): boolean =>
  type.startsWith('Custom::') || type === 'AWS::CloudFormation::CustomResource';

/** A custom resource whose properties are absent or not a map cannot be read for what it names. */
const unreadableCustomResource = (entry: ResourceState): boolean =>
  isCustomResourceType(entry.resourceType) &&
  (typeof entry.properties !== 'object' ||
    entry.properties === null ||
    Array.isArray(entry.properties));

/** The unreadable stacks that may write onto a resource of this type. */
export function unreadableStacksFor(writers: CrossStackWriters, resourceType: string): string[] {
  return [
    ...writers.unreadableWriterStacks,
    ...(isGlobalType(resourceType) ? (writers.unreadableElsewhere ?? []) : []),
  ];
}

export const readableStateHint = (): string =>
  "Make that state readable ('cdkd state show <stack>' prints why it is not)";

export const unreadableStacksRemedy = (stackName: string): string =>
  `${readableStateHint()}, then run ` +
  `${proseQuoted(cdkdRemedy('cdkd state refresh-observed', stackName))}.`;

export const NO_CROSS_STACK_WRITERS: CrossStackWriters = Object.freeze({
  siblings: Object.freeze({}) as Record<string, WriterRecord>,
  unreadableWriterStacks: Object.freeze([]) as unknown as string[],
});

export function writerLabel(key: string): string {
  if (!key.startsWith('[')) return key;
  try {
    const parts: unknown = JSON.parse(key);
    return Array.isArray(parts) && parts.length === 2 && parts.every((p) => typeof p === 'string')
      ? `${parts[0]}/${parts[1]}`
      : key;
  } catch {
    return key;
  }
}

const LOAD_CONCURRENCY = 8;

const WRITABLE_PARENT_TYPES: ReadonlySet<string> = new Set([
  ...SIBLING_WRITE_PAIRS.filter((p) => p.verdict !== 'none').map((p) => p.parent),
  ...UNREVIEWED_SIBLING_WRITERS.keys(),
]);

export function isWritableParentType(resourceType: string): boolean {
  return WRITABLE_PARENT_TYPES.has(resourceType);
}

export type CrossStackWriterLoader = (
  stackName: string,
  region: string,
  state: Pick<StackState, 'resources'>
) => Promise<CrossStackWriters>;

type Loaded =
  | { ok: true; resources: Record<string, unknown>; dropped?: Record<string, unknown> }
  | { ok: false };

export function createCrossStackWriterLoader(
  stateBackend: Pick<S3StateBackend, 'getState'>,
  refs: readonly StackStateRef[],
  opts: { customResourceWriters?: boolean } = {}
): CrossStackWriterLoader {
  const cache = new Map<string, Promise<Loaded>>();
  const load = (ref: { stackName: string; region: string }): Promise<Loaded> => {
    const key = producerRecordKey(ref.stackName, ref.region);
    let pending = cache.get(key);
    if (pending === undefined) {
      pending = stateBackend.getState(ref.stackName, ref.region, { readOnly: true }).then(
        (result): Loaded => {
          const resources: unknown = result?.state?.resources;
          if (result === null || result === undefined) return { ok: true, resources: {} };
          return typeof resources === 'object' && resources !== null && !Array.isArray(resources)
            ? {
                ok: true,
                resources: resources as Record<string, unknown>,
                dropped: {
                  ...droppedMembers(result.state),
                  ...droppedRedactedSiblings(result.state),
                },
              }
            : { ok: false };
        },
        (): Loaded => ({ ok: false })
      );
      cache.set(key, pending);
    }
    return pending;
  };
  return async (stackName, region, state) => {
    const holdsParent = Object.values(state.resources ?? {}).some(
      (r) => isReadableResourceEntry(r) && isWritableParentType((r as ResourceState).resourceType)
    );
    const others = refs.filter(
      (r): r is { stackName: string; region: string } =>
        r.region === region && r.stackName !== stackName
    );
    // A region-less v1 record may be this region's, so report it unreadable unless the stack also
    // has a record here.
    const migrated = new Set(refs.filter((r) => r.region === region).map((r) => r.stackName));
    const legacyUnreadable = refs
      .filter(
        (r) => r.region === undefined && r.stackName !== stackName && !migrated.has(r.stackName)
      )
      .map((r) => r.stackName);
    if (!holdsParent) {
      if (opts.customResourceWriters !== true) return NO_CROSS_STACK_WRITERS;
      const customResourceWriters: Record<string, WriterRecord> = {};
      const unreadable = [...legacyUnreadable];
      for (let i = 0; i < others.length; i += LOAD_CONCURRENCY) {
        const batch = others.slice(i, i + LOAD_CONCURRENCY);
        for (const { ref, rec } of await Promise.all(
          batch.map(async (ref) => ({ ref, rec: await load(ref) }))
        )) {
          if (!rec.ok) {
            unreadable.push(ref.stackName);
            continue;
          }
          for (const [lid, res] of Object.entries(rec.resources)) {
            if (!isReadableResourceEntry(res)) {
              unreadable.push(ref.stackName);
              continue;
            }
            const entry = res as ResourceState;
            if (!isCustomResourceType(entry.resourceType)) continue;
            if (unreadableCustomResource(entry)) {
              unreadable.push(ref.stackName);
              continue;
            }
            customResourceWriters[injectiveKey(ref.stackName, lid)] = {
              resourceType: entry.resourceType,
              physicalId: entry.physicalId,
              properties: entry.properties ?? {},
              attributes: entry.attributes ?? {},
            };
          }
        }
      }
      if (Object.keys(customResourceWriters).length === 0 && unreadable.length === 0) {
        return NO_CROSS_STACK_WRITERS;
      }
      return {
        ...NO_CROSS_STACK_WRITERS,
        customResourceWriters,
        ...(unreadable.length > 0 && {
          customResourceWritersUnreadable: [...new Set(unreadable)].sort(),
        }),
      };
    }
    const unreadableWriterStacks: string[] = [...legacyUnreadable];
    const otherRegions = Object.values(state.resources).some(
      (r) =>
        isReadableResourceEntry(r) &&
        isGlobalType((r as ResourceState).resourceType) &&
        isWritableParentType((r as ResourceState).resourceType)
    )
      ? refs.filter(
          (r): r is { stackName: string; region: string } =>
            r.region !== undefined && r.region !== region
        )
      : [];
    others.push(...otherRegions);
    const unreadableElsewhere: string[] = [];
    const unreadableCustom: string[] = [];
    const loaded: Array<{ ref: { stackName: string; region: string }; rec: Loaded }> = [];
    for (let i = 0; i < others.length; i += LOAD_CONCURRENCY) {
      const batch = others.slice(i, i + LOAD_CONCURRENCY);
      loaded.push(
        ...(await Promise.all(batch.map(async (ref) => ({ ref, rec: await load(ref) }))))
      );
    }
    const siblings: Record<string, WriterRecord> = {};
    for (const { ref, rec } of loaded) {
      const here = ref.region === region;
      const label = writerStackLabel(ref, region);
      const unreadable = here ? unreadableWriterStacks : unreadableElsewhere;
      if (!rec.ok) {
        unreadable.push(label);
        continue;
      }
      let damaged = false;
      for (const [lid, res] of Object.entries({ ...rec.resources, ...rec.dropped })) {
        if (!isReadableResourceEntry(res)) {
          damaged = true;
          continue;
        }
        const entry = res as ResourceState;
        if (!here && !isGlobalType(entry.resourceType)) continue;
        if (here && unreadableCustomResource(entry)) unreadableCustom.push(label);
        siblings[injectiveKey(label, lid)] = {
          resourceType: entry.resourceType,
          physicalId: entry.physicalId,
          properties: entry.properties ?? {},
          attributes: entry.attributes ?? {},
          ...(entry.observedProperties !== undefined && {
            observedProperties: entry.observedProperties,
          }),
        };
      }
      if (damaged) unreadable.push(label);
    }
    const customUnreadable =
      opts.customResourceWriters === true
        ? [...new Set([...unreadableWriterStacks, ...unreadableCustom])].sort()
        : [];
    return {
      siblings,
      unreadableWriterStacks: [...new Set(unreadableWriterStacks)].sort(),
      ...(customUnreadable.length > 0 && { customResourceWritersUnreadable: customUnreadable }),
      ...(unreadableElsewhere.length > 0 && {
        unreadableElsewhere: [...new Set(unreadableElsewhere)].sort(),
      }),
    };
  };
}

/** For a command that did not list the stacks yet: lists them only when a record needs it. */
export async function loadCrossStackWriters(
  stateBackend: Pick<S3StateBackend, 'getState' | 'listStacks'>,
  stackName: string,
  region: string,
  state: Pick<StackState, 'resources'>
): Promise<CrossStackWriters> {
  const holdsParent = Object.values(state.resources ?? {}).some(
    (r) => isReadableResourceEntry(r) && isWritableParentType((r as ResourceState).resourceType)
  );
  if (!holdsParent) return NO_CROSS_STACK_WRITERS;
  const refs = await stateBackend.listStacks();
  return createCrossStackWriterLoader(stateBackend, refs)(stackName, region, state);
}
