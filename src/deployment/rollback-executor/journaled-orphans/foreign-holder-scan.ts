import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import type { StackState } from '../../../types/state.js';
import { idHidesMintedId, mintedIdPart } from '../../physical-id-classes.js';
import { physicalIdKey } from '../../replacement-name-holder/name-keys.js';
import {
  hasReadableOrphans,
  unreadableOrphanRecords,
} from '../../../state/malformed-resources-bag.js';
import { displayIdent, displaySafe, safeMsg } from '../../../utils/display-safe.js';

export type ForeignHolding =
  | { kind: 'held'; by: string }
  | { kind: 'unreadable'; what: string; retryable?: true; byAlias?: true }
  | undefined;

/** Fail closed: any record that cannot be read, listed or located makes every answer `unreadable`. */
export function makeForeignHolderScan(
  stateBackend: Pick<S3StateBackend, 'listStacks' | 'getState'>
): (self: {
  stackName: string;
  region: string;
}) => (resourceType: string, physicalId: string) => Promise<ForeignHolding> {
  type Scan = {
    holders: Map<string, Array<{ stackName: string; region: string }>>;
    hidden: Map<string, Array<{ stackName: string; region: string }>>;
    unreadable?: string;
  };
  let scan: Promise<Scan> | undefined;
  const key = (type: string, id: string): string =>
    JSON.stringify([type, mintedIdPart(type, physicalIdKey(type, id))]);
  const run = async (): Promise<Scan> => {
    const holders: Scan['holders'] = new Map();
    const hidden: Scan['hidden'] = new Map();
    let refs: Awaited<ReturnType<S3StateBackend['listStacks']>>;
    try {
      refs = await stateBackend.listStacks();
    } catch {
      return { holders, hidden, unreadable: 'the state bucket listing (it could not be read)' };
    }
    let unreadable: string | undefined;
    await Promise.all(
      refs.map(async (ref) => {
        const named = (why: string): string =>
          safeMsg`the state record of stack ${displayIdent(ref.stackName)} (${why})`;
        if (ref.region === undefined) {
          unreadable ??= named('its region cannot be read');
          return;
        }
        const region = ref.region;
        let state: StackState | undefined;
        try {
          state = (await stateBackend.getState(ref.stackName, region, { readOnly: true }))?.state;
        } catch {
          unreadable ??= named('it could not be read');
          return;
        }
        if (state === undefined) return;
        const resources: unknown = state.resources;
        if (
          resources !== undefined &&
          (typeof resources !== 'object' || resources === null || Array.isArray(resources))
        ) {
          unreadable ??= named('its resources cannot be read');
          return;
        }
        if (!hasReadableOrphans(state) || unreadableOrphanRecords(state).length > 0) {
          unreadable ??= named('its rollback-orphan records cannot be read');
          return;
        }
        const held: unknown[] = [
          ...Object.values((resources ?? {}) as Record<string, unknown>),
          ...(state.orphans ?? []).map((record) => record.state),
        ];
        for (const record of held) {
          const r = record as { resourceType?: unknown; physicalId?: unknown } | null;
          if (typeof r?.resourceType !== 'string' || typeof r.physicalId !== 'string') continue;
          const add = (to: Scan['holders'], k: string): void => {
            to.set(k, [...(to.get(k) ?? []), { stackName: ref.stackName, region }]);
          };
          add(holders, key(r.resourceType, r.physicalId));
          if (idHidesMintedId(r.resourceType, r.physicalId)) add(hidden, r.resourceType);
        }
      })
    );
    return { holders, hidden, ...(unreadable !== undefined && { unreadable }) };
  };
  return (self) => async (resourceType, physicalId) => {
    scan ??= run();
    const { holders, hidden, unreadable } = await scan;
    const foreign = (h: { stackName: string; region: string }): boolean =>
      !(h.stackName === self.stackName && h.region === self.region);
    const other = (holders.get(key(resourceType, physicalId)) ?? []).find(foreign);
    if (other) {
      return {
        kind: 'held',
        by: safeMsg`the state record of stack ${displayIdent(other.stackName)} (${displaySafe(other.region)})`,
      };
    }
    // An alias or an address names a resource of its own region only.
    const maybe = (hidden.get(resourceType) ?? []).find(
      (h) => foreign(h) && h.region === self.region
    );
    if (maybe && unreadable === undefined) {
      return {
        kind: 'unreadable',
        byAlias: true,
        what: safeMsg`the state record of stack ${displayIdent(maybe.stackName)} (${displaySafe(maybe.region)}) names one by an alias or address`,
      };
    }
    return unreadable === undefined ? undefined : { kind: 'unreadable', what: unreadable };
  };
}
