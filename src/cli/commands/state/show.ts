import { Command } from 'commander';
import { commonOptions, regionOption, stateOptions } from '../../options.js';
import { getLogger, reserveStdoutForPayload } from '../../../utils/logger.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { refusedBaselineRemedy } from '../refused-baseline-remedy.js';
import { withErrorHandling } from '../../../utils/error-handler.js';
import { LockManager } from '../../../state/lock-manager.js';
import {
  displayStackName,
  stringifyJsonPayload,
  truncateCodePoints,
  STACK_REF_MAX_CODE_POINTS,
} from '../../../utils/display-safe.js';
import { producerRecordKey } from '../../../state/record-keys.js';
import { stripForDisplay } from '../../../utils/regexp.js';
import { buildCdkdStateStackTree, type CdkdStateStackTree } from '../export.js';
import type { LockInfo, StackState, ResourceState } from '../../../types/state.js';
import { withStackInstanceIdWithheld } from '../../../state/stack-instance-id.js';
import {
  displayPhysicalId,
  displaySecretSegmentsOfState,
  withSecretPhysicalIdsMaskedInState,
} from '../../../provisioning/secret-physical-id.js';
import { formatStackRefSafe, legacyRecordRefusal, resolveSingleRegion } from './refs.js';
import { borrowedSecretSegments, type PrintedRecord } from './borrowed-secret-segments.js';
import { type StateSetup, setupStateBackend, renderRecovery, stackRegionOption } from './setup.js';
import {
  formatAttributeValue,
  formatIdentField,
  formatDependencyList,
  formatLastModified,
  formatLockSummary,
} from './resources.js';
import {
  SKIPPED_DIGEST_PREVIEW_LEN,
  UNSERIALIZABLE,
  sortedSkippedOutputs,
  rendersSkippedBlock,
  skippedOutputsLegend,
  repairRecordForTextRender,
  repairTreeForTextRender,
  warnUnreadableTreeNodes,
} from './show-containers.js';
import { withoutRecordedOidcSecrets } from '../../../provisioning/providers/elbv2/oidc-secret.js';
import { writeStdout } from '../../../utils/terminal-write.js';

async function stateShowCommand(
  stackName: string,
  options: {
    json: boolean;
    showNested: boolean;
    stateBucket?: string;
    statePrefix: string;
    region?: string;
    stackRegion?: string;
    profile?: string;
    roleArn?: string;
    verbose: boolean;
  }
): Promise<void> {
  const logger = getLogger();
  if (options.verbose) logger.setLevel('debug');

  // Reserve stdout before setupStateBackend, which can log an INFO line.
  if (options.json) {
    reserveStdoutForPayload();
  }

  const setup = await setupStateBackend(options);
  try {
    await printStackShow(stackName, options, setup);
  } finally {
    setup.dispose();
  }
}

export async function printStackShow(
  stackName: string,
  options: Parameters<typeof stateShowCommand>[1],
  setup: StateSetup
): Promise<void> {
  const logger = getLogger();
  const refs = await setup.stateBackend.listStacks();
  const ref = resolveSingleRegion(stackName, refs, options.stackRegion);
  if (!ref.region) {
    throw legacyRecordRefusal(stackName);
  }

  const [stateResult, lockInfo] = await Promise.all([
    setup.stateBackend.getState(stackName, ref.region, { readOnly: true }),
    setup.lockManager.getLockInfo(stackName, ref.region),
  ]);

  if (!stateResult) {
    throw new Error(
      `No state found for stack ${formatStackRefSafe(ref)} in s3://${setup.bucket}/${setup.prefix}/. ` +
        `Run ${proseQuoted(cdkdRemedy('cdkd state list'))} to see available stacks.`
    );
  }

  if (options.showNested) {
    const tree: CdkdStateStackTree = await buildCdkdStateStackTree(
      stackName,
      ref.region,
      setup.stateBackend,
      stateResult.state,
      renderRecovery(options, setup)
    );
    const treeWithLocks = await loadLocksForTree(tree, setup.lockManager, lockInfo);
    const borrowed = await borrowedSecretSegments(
      treeNodesOf(treeWithLocks),
      setup.stateBackend,
      (message) => logger.warn(message),
      { nestedRows: false }
    );

    if (options.json) {
      warnUnreadableTreeNodes(treeWithLocks, logger, renderRecovery(options, setup));
      process.stdout.write(
        `${stringifyJsonPayload(treeToShowJson(treeWithLocks, [...treeSecretSegments(treeWithLocks), ...borrowed]))}\n`
      );
      return;
    }

    repairTreeForTextRender(treeWithLocks, logger, renderRecovery(options, setup));
    const lines = renderTreeWithChildren(treeWithLocks, borrowed);
    writeStdout(`${lines.join('\n')}\n`);
    return;
  }

  const segments = [
    ...displaySecretSegmentsOfState(stateResult.state),
    ...(await borrowedSecretSegments(
      [{ stackName, region: ref.region, state: stateResult.state }],
      setup.stateBackend,
      (message) => logger.warn(message),
      { nestedRows: true }
    )),
  ];
  if (options.json) {
    process.stdout.write(
      `${stringifyJsonPayload({ state: withStackInstanceIdWithheld(withSecretPhysicalIdsMaskedInState(withoutRecordedOidcSecrets(stateResult.state), segments)), lock: lockInfo })}\n`
    );
    return;
  }

  repairRecordForTextRender(
    stateResult.state,
    stackName,
    ref.region,
    logger,
    renderRecovery(options, setup)
  );
  writeStdout(`${renderStateBlock(stateResult.state, lockInfo, true, segments).join('\n')}\n`);
}

/** Callers must run repairRecordForTextRender over the record first. */
function renderStateBlock(
  recordState: StackState,
  lockInfo: LockInfo | null,
  withLegend: boolean,
  secretSegments: readonly string[]
): string[] {
  const state = withSecretPhysicalIdsMaskedInState(recordState, secretSegments);
  const lines: string[] = [];

  // Strip or format every record-derived string: unchecked fields can forge rows or throw.
  lines.push(`Stack: ${formatIdentField(state.stackName, STACK_REF_MAX_CODE_POINTS)}`);
  if (state.region) lines.push(`  Region: ${formatIdentField(state.region)}`);
  lines.push(`  Version: ${state.version}`);
  lines.push(`  Last Modified: ${formatLastModified(state.lastModified)}`);
  lines.push(`  Lock: ${formatLockSummary(lockInfo)}`);
  if (state.parentStack !== undefined) {
    const parentRegionStr = state.parentRegion ? ` (${formatIdentField(state.parentRegion)})` : '';
    const logicalIdStr =
      state.parentLogicalId !== undefined
        ? `, logical id: ${formatIdentField(state.parentLogicalId)}`
        : '';
    lines.push(
      `  Parent: ${formatIdentField(state.parentStack, STACK_REF_MAX_CODE_POINTS)}${parentRegionStr}${logicalIdStr}`
    );
  }

  const outputEntries = Object.entries(state.outputs ?? {});
  if (outputEntries.length > 0) {
    lines.push('');
    lines.push('Outputs:');
    for (const [k, v] of outputEntries) {
      lines.push(`  ${stripForDisplay(k)}: ${formatAttributeValue(v)}`);
    }
  }

  if (rendersSkippedBlock(state)) {
    lines.push('');
    lines.push('Skipped outputs:');
    for (const [k, digest] of sortedSkippedOutputs(state)) {
      const fullDigest = formatAttributeValue(digest);
      const cut = truncateCodePoints(fullDigest, SKIPPED_DIGEST_PREVIEW_LEN);
      const shownDigest =
        cut.truncated && fullDigest !== UNSERIALIZABLE ? `${cut.text}…` : fullDigest;
      lines.push(`  ${stripForDisplay(k)}: ${shownDigest}`);
    }
    if (withLegend) lines.push(...skippedOutputsLegend());
  }

  const resourceEntries = (Object.entries(state.resources) as Array<[string, ResourceState | null]>)
    .map(([logicalId, entry]): [string, ResourceState] => [
      logicalId,
      (entry ?? {}) as ResourceState,
    ])
    .sort(([a], [b]) => a.localeCompare(b));
  lines.push('');
  lines.push(`Resources (${resourceEntries.length}):`);
  for (const [logicalId, resource] of resourceEntries) {
    lines.push('');
    lines.push(stripForDisplay(logicalId));
    lines.push(`  Type: ${formatAttributeValue(resource.resourceType)}`);
    lines.push(
      `  PhysicalID: ${formatAttributeValue(displayPhysicalId(resource.resourceType, resource.physicalId))}`
    );
    const provisionedBy = resource.provisionedBy ?? '(sdk, legacy default)';
    lines.push(`  ProvisionedBy: ${formatAttributeValue(provisionedBy)}`);
    if (resource.observedBaselineRefused === true) {
      const remedy = refusedBaselineRemedy(resource);
      lines.push(
        `  ObservedBaseline: REFUSED by 'cdkd import' — no baseline will be captured` +
          (remedy === undefined
            ? ` (deploy a change to this resource to restore one)`
            : `. ${remedy}`)
      );
    }
    lines.push(`  Dependencies: ${formatDependencyList(resource.dependencies)}`);

    const attrEntries = Object.entries(resource.attributes ?? {});
    if (attrEntries.length === 0) {
      lines.push('  Attributes: (none)');
    } else {
      lines.push('  Attributes:');
      for (const [k, v] of attrEntries) {
        lines.push(`    ${stripForDisplay(k)}: ${formatAttributeValue(v)}`);
      }
    }

    const propEntries = Object.entries(resource.properties ?? {});
    if (propEntries.length === 0) {
      lines.push('  Properties: (none)');
    } else {
      lines.push('  Properties:');
      for (const [k, v] of propEntries) {
        lines.push(`    ${stripForDisplay(k)}: ${formatAttributeValue(v)}`);
      }
    }
  }
  return lines;
}

export interface CdkdStateStackTreeWithLock {
  stackName: string;
  region: string;
  state: StackState;
  lock: LockInfo | null;
  children: CdkdStateStackTreeWithLock[];
}

async function loadLocksForTree(
  tree: CdkdStateStackTree,
  lockManager: LockManager,
  rootLock: LockInfo | null
): Promise<CdkdStateStackTreeWithLock> {
  const nodeKey = (node: { stackName: string; region: string }): string =>
    producerRecordKey(node.stackName, node.region);
  const rootKey = nodeKey(tree);
  const flat: CdkdStateStackTree[] = [];
  const collect = (node: CdkdStateStackTree): void => {
    flat.push(node);
    for (const child of node.nestedChildren.values()) collect(child);
  };
  collect(tree);

  const lockByKey = new Map<string, LockInfo | null>();
  lockByKey.set(rootKey, rootLock);
  await Promise.all(
    flat.map(async (node) => {
      const key = nodeKey(node);
      if (key === rootKey) return;
      try {
        lockByKey.set(key, await lockManager.getLockInfo(node.stackName, node.region));
      } catch {
        lockByKey.set(key, null);
      }
    })
  );

  const decorate = (node: CdkdStateStackTree): CdkdStateStackTreeWithLock => ({
    stackName: node.stackName,
    region: node.region,
    state: node.state,
    lock: lockByKey.get(nodeKey(node)) ?? null,
    children: [...node.nestedChildren.values()].map(decorate),
  });
  return decorate(tree);
}

function treeOwesSkippedLegend(node: CdkdStateStackTreeWithLock): boolean {
  return rendersSkippedBlock(node.state) || node.children.some(treeOwesSkippedLegend);
}

function renderTreeWithChildren(
  root: CdkdStateStackTreeWithLock,
  borrowed: readonly string[]
): string[] {
  const lines: string[] = [];
  const segments = [...treeSecretSegments(root), ...borrowed];
  lines.push(...renderStateBlock(root.state, root.lock, false, segments));
  appendDescendants(root.children, lines, segments);
  if (treeOwesSkippedLegend(root)) lines.push(...skippedOutputsLegend());
  return lines;
}

function appendDescendants(
  children: readonly CdkdStateStackTreeWithLock[],
  out: string[],
  segments: readonly string[]
): void {
  for (const child of children) {
    out.push('');
    out.push(`Nested stack: ${displayStackName(child.stackName)}`);
    out.push(...renderStateBlock(child.state, child.lock, false, segments));
    appendDescendants(child.children, out, segments);
  }
}

interface StateShowJson {
  state: StackState;
  lock: LockInfo | null;
  children: StateShowJson[];
}

function treeToShowJson(
  node: CdkdStateStackTreeWithLock,
  segments: readonly string[]
): StateShowJson {
  return {
    state: withStackInstanceIdWithheld(
      withSecretPhysicalIdsMaskedInState(withoutRecordedOidcSecrets(node.state), segments)
    ),
    lock: node.lock,
    children: node.children.map((child) => treeToShowJson(child, segments)),
  };
}

/** Union over all nodes: a child can hold a secret key that only the parent's record names. */
function treeSecretSegments(node: CdkdStateStackTreeWithLock): string[] {
  return [
    ...displaySecretSegmentsOfState(node.state),
    ...node.children.flatMap((child) => treeSecretSegments(child)),
  ];
}

function treeNodesOf(node: CdkdStateStackTreeWithLock): PrintedRecord[] {
  return [
    { stackName: node.stackName, region: node.region, state: node.state },
    ...node.children.flatMap((child) => treeNodesOf(child)),
  ];
}

export function createStateShowCommand(): Command {
  const cmd = new Command('show')
    .description('Show the full cdkd state record for a stack (metadata, outputs, resources)')
    .argument('<stack>', 'Stack name (physical CloudFormation name)')
    .option('--json', 'Output the raw state and lock as JSON', false)
    .option(
      '--show-nested',
      'Recursively show every nested-stack child under the target stack',
      false
    )
    .addOption(stackRegionOption())
    .action(withErrorHandling(stateShowCommand));

  [...commonOptions, ...stateOptions].forEach((opt) => cmd.addOption(opt));

  cmd.addOption(regionOption);

  return cmd;
}
