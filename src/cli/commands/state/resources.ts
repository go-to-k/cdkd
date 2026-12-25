import { Command } from 'commander';
import { commonOptions, regionOption, stateOptions } from '../../options.js';
import { getLogger, reserveStdoutForPayload } from '../../../utils/logger.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import { withErrorHandling } from '../../../utils/error-handler.js';
import { displayIdent, stringifyJsonPayload } from '../../../utils/display-safe.js';
import {
  formatLockExpiry,
  formatLockOperation,
  formatLockOwner,
} from '../../../state/lock-contention-message.js';
import {
  malformedResourcesWarning,
  repairMalformedResourcesForReadOnly,
} from '../../../state/malformed-resources-bag.js';
import { stripForDisplay } from '../../../utils/regexp.js';
import {
  displayPhysicalId,
  displaySecretSegmentsOfState,
  withSecretPhysicalIdsMaskedInState,
} from '../../../provisioning/secret-physical-id.js';
import type { LockInfo, ResourceState } from '../../../types/state.js';
import {
  type ResourceDetail,
  formatStackRefSafe,
  legacyRecordRefusal,
  resolveSingleRegion,
} from './refs.js';
import { type StateSetup, setupStateBackend, renderRecovery, stackRegionOption } from './setup.js';
import {
  UNSERIALIZABLE,
  RESOURCES_RENDERED_CONTAINERS,
  repairRenderedContainers,
} from './show-containers.js';
import { borrowedSecretSegments } from './borrowed-secret-segments.js';
import { writeStdout } from '../../../utils/terminal-write.js';

async function stateResourcesCommand(
  stackName: string,
  options: {
    long: boolean;
    json: boolean;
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
    await printStackResources(stackName, options, setup);
  } finally {
    setup.dispose();
  }
}

export async function printStackResources(
  stackName: string,
  options: Parameters<typeof stateResourcesCommand>[1],
  setup: StateSetup
): Promise<void> {
  const logger = getLogger();
  const refs = await setup.stateBackend.listStacks();
  const ref = resolveSingleRegion(stackName, refs, options.stackRegion);
  if (!ref.region) {
    throw legacyRecordRefusal(stackName);
  }
  const stateResult = await setup.stateBackend.getState(stackName, ref.region, { readOnly: true });
  if (!stateResult) {
    throw new Error(
      `No state found for stack ${formatStackRefSafe(ref)} in s3://${setup.bucket}/${setup.prefix}/. ` +
        `Run ${proseQuoted(cdkdRemedy('cdkd state list'))} to see available stacks.`
    );
  }

  // `resources` is unvalidated: repair at load and warn; this read-only command must not refuse.
  if (repairMalformedResourcesForReadOnly(stateResult.state)) {
    logger.warn(malformedResourcesWarning(stackName, ref.region, renderRecovery(options, setup)));
  }
  if (options.long || options.json) {
    repairRenderedContainers(
      stateResult.state,
      RESOURCES_RENDERED_CONTAINERS,
      stackName,
      ref.region,
      logger,
      renderRecovery(options, setup)
    );
  }
  const borrowed =
    options.long || options.json
      ? await borrowedSecretSegments(
          [{ stackName, region: ref.region, state: stateResult.state }],
          setup.stateBackend,
          (message) => logger.warn(message),
          { nestedRows: true }
        )
      : [];
  const resources = withSecretPhysicalIdsMaskedInState(stateResult.state, [
    ...displaySecretSegmentsOfState(stateResult.state),
    ...borrowed,
  ]).resources;
  const details: ResourceDetail[] = (
    Object.entries(resources) as Array<[string, ResourceState | null]>
  )
    .map(([logicalId, entry]) => {
      const resource = (entry ?? {}) as ResourceState;
      return {
        logicalId,
        resourceType: resource.resourceType,
        physicalId: resource.physicalId,
        dependencies: resource.dependencies ?? [],
        attributes: resource.attributes ?? {},
      };
    })
    .sort((a, b) => a.logicalId.localeCompare(b.logicalId));

  if (options.json) {
    process.stdout.write(`${stringifyJsonPayload(details)}\n`);
    return;
  }

  if (details.length === 0) {
    return;
  }

  if (options.long) {
    const lines: string[] = [];
    for (const detail of details) {
      lines.push(stripForDisplay(detail.logicalId));
      lines.push(`  Type: ${formatAttributeValue(detail.resourceType)}`);
      lines.push(
        `  PhysicalID: ${formatAttributeValue(displayPhysicalId(detail.resourceType, detail.physicalId))}`
      );
      lines.push(`  Dependencies: ${formatDependencyList(detail.dependencies)}`);
      const attrEntries = Object.entries(detail.attributes);
      if (attrEntries.length === 0) {
        lines.push('  Attributes: (none)');
      } else {
        lines.push('  Attributes:');
        for (const [k, v] of attrEntries) {
          lines.push(`    ${stripForDisplay(k)}: ${formatAttributeValue(v)}`);
        }
      }
      lines.push('');
    }
    if (lines[lines.length - 1] === '') {
      lines.pop();
    }
    writeStdout(`${lines.join('\n')}\n`);
    return;
  }

  const rows = details.map((d) => ({
    logicalId: stripForDisplay(d.logicalId),
    resourceType: formatAttributeValue(d.resourceType),
    physicalId: formatAttributeValue(d.physicalId),
  }));
  const idWidth = Math.max(...rows.map((r) => r.logicalId.length));
  const typeWidth = Math.max(...rows.map((r) => r.resourceType.length));
  for (const row of rows) {
    writeStdout(
      `${row.logicalId.padEnd(idWidth)}  ${row.resourceType.padEnd(typeWidth)}  ${displayPhysicalId(row.resourceType, row.physicalId)}\n`
    );
  }
}

/**
 * Record values are unchecked: strips all control characters (newlines too) and survives
 * non-strings.
 */
export function formatAttributeValue(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return stripForDisplay(String(value));
  }
  // stringify can throw RangeError on deeply nested JSON that parsed fine.
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    json = undefined;
  }
  return json === undefined ? UNSERIALIZABLE : stripForDisplay(json);
}

export function formatIdentField(value: unknown, maxCodePoints?: number): string {
  if (typeof value !== 'string') return formatAttributeValue(value);
  return displayIdent(value, maxCodePoints === undefined ? undefined : { maxCodePoints });
}

/** Render elements one at a time: join() throws on an element like {"toString": null}. */
export function formatDependencyList(deps: unknown): string {
  if (Array.isArray(deps)) {
    return deps.length > 0 ? deps.map((dep) => formatAttributeValue(dep)).join(', ') : '(none)';
  }
  return deps === undefined ? '(none)' : formatAttributeValue(deps);
}

export function formatLastModified(value: unknown): string {
  try {
    return new Date(value as string | number).toISOString();
  } catch {
    return formatAttributeValue(value);
  }
}

export function formatLockSummary(lockInfo: LockInfo | null): string {
  if (!lockInfo) return 'unlocked';
  // Raw owner or operation text could make a live lock read as expired.
  const opStr = lockInfo.operation
    ? ` (operation: ${formatLockOperation(lockInfo.operation)})`
    : '';
  return `locked by ${formatLockOwner(lockInfo.owner)}${opStr}, ${formatLockExpiry(lockInfo.expiresAt)}`;
}

export function createStateResourcesCommand(): Command {
  const cmd = new Command('resources')
    .description("List resources recorded in a stack's state")
    .argument('<stack>', 'Stack name (physical CloudFormation name)')
    .option('-l, --long', 'Include dependencies and attributes per resource', false)
    .option('--json', 'Output as JSON', false)
    .addOption(stackRegionOption())
    .action(withErrorHandling(stateResourcesCommand));

  [...commonOptions, ...stateOptions].forEach((opt) => cmd.addOption(opt));

  cmd.addOption(regionOption);

  return cmd;
}
