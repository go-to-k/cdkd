import { getLogger } from '../../../utils/logger.js';
import { type LockRecoveryContext } from '../../../state/lock-contention-message.js';
import {
  hasReadableResources,
  isReadableBag,
  malformedRenderedContainersWarning,
  malformedResourcesWarning,
  repairMalformedResourcesForReadOnly,
  type RenderedStateContainer,
} from '../../../state/malformed-resources-bag.js';
import type { StackState } from '../../../types/state.js';
import type { CdkdStateStackTreeWithLock } from './show.js';

export const SKIPPED_DIGEST_PREVIEW_LEN = 12;

export const UNSERIALIZABLE = '(unserializable)';

export function sortedSkippedOutputs(state: StackState): [string, string][] {
  return Object.entries(state.skippedOutputs ?? {}).sort(([a], [b]) => a.localeCompare(b));
}

export function rendersSkippedBlock(state: StackState): boolean {
  return Object.keys(state.skippedOutputs ?? {}).length > 0;
}

export function skippedOutputsLegend(): string[] {
  return [
    '',
    'The last deploy could not resolve the keys listed under `Skipped outputs:`',
    'above, and recorded a digest of their template inputs. While the record',
    'binds and a key is still absent from the stored outputs, `cdkd diff`',
    'previews it as ABSENT — no row, no warning. A key whose earlier value',
    'was retained is also stored under `Outputs:` here, where the record does',
    'NOT suppress it: the ordinary rules apply, up to `cdkd diff` suppressing',
    'its whole Outputs section if the key still cannot resolve.',
    'Binding rule: `bindingSkippedOutputs` in src/analyzer/skipped-outputs.ts.',
  ];
}

const RENDERED_CONTAINER_ORDER: readonly RenderedStateContainer[] = [
  'outputs',
  'skippedOutputs',
  'attributes',
  'properties',
];

const SHOW_RENDERED_CONTAINERS: ReadonlySet<RenderedStateContainer> = new Set(
  RENDERED_CONTAINER_ORDER
);

export const RESOURCES_RENDERED_CONTAINERS: ReadonlySet<RenderedStateContainer> = new Set([
  'attributes' as const,
]);

/** Absent or null containers are not malformed. Callers must repair the `resources` bag first. */
export function repairRenderedContainers(
  state: StackState,
  walked: ReadonlySet<RenderedStateContainer>,
  stackName: string,
  region: string,
  logger: ReturnType<typeof getLogger>,
  recovery: LockRecoveryContext
): void {
  const repaired = new Set<RenderedStateContainer>();
  const emptyIfUnwalkable = (
    owner: Record<string, unknown>,
    name: RenderedStateContainer
  ): void => {
    if (!walked.has(name)) return;
    const container = owner[name];
    if (container === undefined || container === null) return;
    if (isReadableBag(container)) return;
    owner[name] = {};
    repaired.add(name);
  };

  const record = state as unknown as Record<string, unknown>;
  emptyIfUnwalkable(record, 'outputs');
  emptyIfUnwalkable(record, 'skippedOutputs');
  if ((walked.has('attributes') || walked.has('properties')) && isReadableBag(state.resources)) {
    for (const entry of Object.values(state.resources) as unknown[]) {
      if (!isReadableBag(entry)) continue;
      const fields = entry as Record<string, unknown>;
      emptyIfUnwalkable(fields, 'attributes');
      emptyIfUnwalkable(fields, 'properties');
    }
  }

  if (repaired.size === 0) return;
  logger.warn(
    malformedRenderedContainersWarning(
      stackName,
      region,
      RENDERED_CONTAINER_ORDER.filter((name) => repaired.has(name)),
      recovery
    )
  );
}

/** Call only after every --json branch: --json must emit the stored record unrepaired. */
export function repairRecordForTextRender(
  state: StackState,
  stackName: string,
  region: string,
  logger: ReturnType<typeof getLogger>,
  recovery: LockRecoveryContext
): void {
  if (repairMalformedResourcesForReadOnly(state)) {
    logger.warn(malformedResourcesWarning(stackName, region, recovery));
  }
  repairRenderedContainers(state, SHOW_RENDERED_CONTAINERS, stackName, region, logger, recovery);
}

export function repairTreeForTextRender(
  node: CdkdStateStackTreeWithLock,
  logger: ReturnType<typeof getLogger>,
  recovery: LockRecoveryContext
): void {
  repairRecordForTextRender(node.state, node.stackName, node.region, logger, recovery);
  for (const child of node.children) repairTreeForTextRender(child, logger, recovery);
}

/** For --json: warn (stderr) about unreadable nodes, which look like leaves, but never repair them. */
export function warnUnreadableTreeNodes(
  node: CdkdStateStackTreeWithLock,
  logger: ReturnType<typeof getLogger>,
  recovery: LockRecoveryContext
): void {
  if (!hasReadableResources(node.state)) {
    logger.warn(malformedResourcesWarning(node.stackName, node.region, recovery));
  }
  for (const child of node.children) warnUnreadableTreeNodes(child, logger, recovery);
}
