import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import type { DeployEngine } from '../deploy-engine.js';
import type { ResourceState, StackState, SupersededResourceRecord } from '../../types/state.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { displayStackName, safeMsg } from '../../utils/display-safe.js';
import { withPrintingSecrets } from '../resource-secrets-scope.js';
import { orphanRecordsPrintingBag } from '../secret-name-needles.js';
import { supersededResourcesOf } from '../superseded-resources.js';
import { inRunStackKey } from '../export-change-guard.js';
import type { S3StateBackend } from '../../state/s3-state-backend.js';
import { owedCredentialCopies } from './owed-credential-copies.js';
import { credentialHeldCopies } from './credential-held-superseded.js';

/** Mutates in place: other holders share these objects and removal matches by identity. */
export function markHeldForConsumers(host: Pick<StackState, 'supersededResources'>): boolean {
  let changed = false;
  for (const entry of supersededResourcesOf(host)) {
    if (entry.heldForConsumers === true) continue;
    entry.heldForConsumers = true;
    changed = true;
  }
  return changed;
}

export async function carriedNotHeldByConsumers(
  engine: DeployEngine,
  stackName: string,
  carried: readonly SupersededResourceRecord[],
  live: Record<string, ResourceState>,
  host?: Pick<StackState, 'supersededResources'>,
  dropped?: Set<SupersededResourceRecord>
): Promise<SupersededResourceRecord[]> {
  const owed = new Set(
    owedCredentialCopies(carried, live, engine.replacementRun.owedReadersAbove, engine.logger)
  );
  const checked = carried.filter((entry) => entry.heldForConsumers === true && !owed.has(entry));
  const [credentialHeld, consumers] = await Promise.all([
    credentialHeldCopies(engine, carried, host, dropped, engine.logger, owed),
    checked.length === 0 ? undefined : consumersNaming(engine, stackName, checked, live),
  ]);
  if (consumers === undefined) return carried.filter((entry) => !credentialHeld.has(entry));
  const { named, unread } = consumers;
  const kept = new Set<SupersededResourceRecord>();
  for (const entry of checked) {
    const names = [...(named.get(entry) ?? []), ...unread];
    if (names.length === 0) continue;
    kept.add(entry);
    const { physicalId, resourceType } = entry.state;
    withPrintingSecrets(orphanRecordsPrintingBag([entry]), () =>
      engine.logger.info(
        safeMsg`  Old ${entry.logicalId} (${displayPhysicalId(resourceType, physicalId)}) was not deleted: ${names.join(', ')} (importing this stack's outputs) still uses it. cdkd keeps it in state; deploy those stacks, and the next deploy of this one deletes it`
      )
    );
  }
  return carried.filter((entry) => !kept.has(entry) && !credentialHeld.has(entry));
}

export interface ConsumerRecordsReader {
  readonly stateBackend: Pick<S3StateBackend, 'listStacks' | 'getState'>;
  readonly stackRegion: string;
}

export async function oldCopiesKeptForConsumers(
  reader: ConsumerRecordsReader,
  stackName: string,
  state: Pick<StackState, 'supersededResources' | 'resources'> | null | undefined,
  inRun: ReadonlySet<string> | undefined
): Promise<Map<SupersededResourceRecord, string[]>> {
  const checked = supersededResourcesOf(state).filter((entry) => entry.heldForConsumers === true);
  if (checked.length === 0) return new Map();
  const { named } = await consumersNaming(
    reader,
    stackName,
    checked,
    state?.resources ?? {},
    (ref, refRegion) => inRun?.has(inRunStackKey(ref, refRegion)) === true
  );
  return new Map([...named].filter(([, names]) => names.length > 0));
}

export function oldCopiesKeptByThisDeploy(
  engine: DeployEngine,
  stackName: string,
  state: Pick<StackState, 'supersededResources' | 'resources'>
): Promise<Map<SupersededResourceRecord, string[]>> {
  return oldCopiesKeptForConsumers(engine, stackName, state, engine.options.inRunStacks);
}

async function consumersNaming(
  reader: ConsumerRecordsReader,
  stackName: string,
  entries: readonly SupersededResourceRecord[],
  live: Record<string, ResourceState>,
  skip?: (stackName: string, region: string) => boolean
): Promise<{ named: Map<SupersededResourceRecord, string[]>; unread: string[] }> {
  const region = canonicalizeRegion(reader.stackRegion);
  const named = new Map<SupersededResourceRecord, string[]>();
  const unread: string[] = [];
  let refs: Awaited<ReturnType<ConsumerRecordsReader['stateBackend']['listStacks']>>;
  try {
    refs = await reader.stateBackend.listStacks();
  } catch {
    unread.push('a stack cdkd could not list');
    return { named, unread };
  }
  const shared = new Set(Object.values(live ?? {}).flatMap((record) => needlesOf(record)));
  const needles = new Map(
    entries.map(
      (entry) => [entry, needlesOf(entry.state).filter((needle) => !shared.has(needle))] as const
    )
  );
  const readOne = async (ref: (typeof refs)[number]): Promise<void> => {
    const refRegion = ref.region ?? reader.stackRegion;
    if (ref.stackName === stackName && canonicalizeRegion(refRegion) === region) return;
    if (skip?.(ref.stackName, refRegion) === true) return;
    const display = displayStackName(ref.stackName);
    let state: StackState | undefined;
    try {
      state = (await reader.stateBackend.getState(ref.stackName, refRegion, { readOnly: true }))
        ?.state;
    } catch {
      unread.push(`${display} (its state could not be read)`);
      return;
    }
    if (state === undefined || !readsFrom(state, stackName, region)) return;
    const leaves = leafStrings(state.resources);
    for (const [entry, own] of needles) {
      if (own.some((needle) => leaves.some((leaf) => names(leaf, needle)))) {
        named.set(entry, [...(named.get(entry) ?? []), display]);
      }
    }
  };
  for (let at = 0; at < refs.length; at += READ_CONCURRENCY) {
    await Promise.all(refs.slice(at, at + READ_CONCURRENCY).map(readOne));
  }
  return { named, unread };
}

const READ_CONCURRENCY = 16;

const PLAIN_STACK_NAME = /^[A-Za-z][A-Za-z0-9-]*$/;

function readsFrom(state: StackState, producer: string, region: string): boolean {
  const named = (ref: { sourceStack?: unknown; sourceRegion?: unknown }): boolean =>
    ref.sourceStack === producer &&
    typeof ref.sourceRegion === 'string' &&
    canonicalizeRegion(ref.sourceRegion) === region;
  const isRef = (ref: unknown): ref is { sourceStack?: unknown; sourceRegion?: unknown } =>
    typeof ref === 'object' && ref !== null;
  return (
    (state.imports ?? []).some((ref) => isRef(ref) && named(ref)) ||
    (state.outputReads ?? []).some(
      (ref) =>
        isRef(ref) &&
        (named(ref) ||
          typeof ref.sourceStack !== 'string' ||
          !PLAIN_STACK_NAME.test(ref.sourceStack))
    )
  );
}

function needlesOf(record: ResourceState): string[] {
  const out = new Set<string>([record.physicalId]);
  for (const value of Object.values(record.attributes ?? {})) {
    if (typeof value === 'string' && value.length >= 8 && !/^\d+$/.test(value)) out.add(value);
  }
  return [...out].filter((needle) => needle !== '');
}

function leafStrings(resources: Record<string, ResourceState>): string[] {
  const out: string[] = [];
  const walk = (value: unknown, depth: number): void => {
    if (depth > 64) return;
    if (typeof value === 'string') out.push(value);
    else if (Array.isArray(value)) for (const item of value) walk(item, depth + 1);
    else if (typeof value === 'object' && value !== null) {
      for (const item of Object.values(value)) walk(item, depth + 1);
    }
  };
  for (const record of Object.values(resources ?? {})) {
    if (typeof record === 'object' && record !== null) walk(record.properties, 0);
  }
  return out;
}

function names(leaf: string, needle: string): boolean {
  for (let at = leaf.indexOf(needle); at !== -1; at = leaf.indexOf(needle, at + 1)) {
    const before = at === 0 ? '' : leaf[at - 1]!;
    const after = leaf[at + needle.length] ?? '';
    if (!/[A-Za-z0-9_-]/.test(before) && !/[A-Za-z0-9_-]/.test(after)) return true;
  }
  return false;
}
