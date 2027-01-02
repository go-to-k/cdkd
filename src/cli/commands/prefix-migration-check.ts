import { displayPhysicalId } from '../../provisioning/secret-physical-id.js';
import * as readline from 'node:readline/promises';
import { getLogger } from '../../utils/logger.js';
import { DeployCancelledError } from '../../utils/error-handler.js';
import { askQuestion, serializePrompt } from './confirm-prompt.js';
import {
  PATTERN_B_NAME_OPTIONS,
  PATTERN_B_NAME_PROPERTIES,
  generateResourceName,
  getExplicitSkipPrefix,
  withSkipPrefix,
  withStackScope,
} from '../../provisioning/resource-name.js';
import type { PrefixRenameDirection, StackState } from '../../types/state.js';
import type { DestructiveChange } from '../../analyzer/destructive-changes.js';

export interface PendingRename {
  logicalId: string;
  resourceType: string;
  oldPhysicalId: string;
  newPhysicalId: string;
}

interface PhysicalNameShape {
  nameOf: (physicalId: string) => string | undefined;
  withName: (physicalId: string, name: string) => string;
}

const NAME_IS_ID: PhysicalNameShape = { nameOf: (id) => id, withName: (_id, name) => name };

/**
 * Only types whose `update()` re-creates on a changed name; the other Pattern B types keep the
 * recorded name.
 */
const RENAMED_ON_UPDATE: ReadonlyMap<string, PhysicalNameShape> = new Map([
  ['AWS::IAM::Role', NAME_IS_ID],
  [
    'AWS::IAM::ManagedPolicy',
    {
      nameOf: (arn: string) => {
        if (!arn.startsWith('arn:') || !arn.includes(':policy/')) return undefined;
        return arn.split('/').at(-1);
      },
      withName: (arn: string, name: string) => [...arn.split('/').slice(0, -1), name].join('/'),
    },
  ],
]);

export function findPendingPrefixRenames(
  stackName: string,
  state: StackState | undefined,
  { toPrefixed = false }: { toPrefixed?: boolean } = {}
): PendingRename[] {
  if (!state) return [];

  const out: PendingRename[] = [];

  for (const [logicalId, resource] of Object.entries(state.resources)) {
    const shape = RENAMED_ON_UPDATE.get(resource.resourceType);
    if (shape === undefined) continue;
    if (typeof resource.physicalId !== 'string') continue;
    const recordedName = shape.nameOf(resource.physicalId);
    // No raw `${stackName}-` pre-filter: a nested child's `Parent~Child` is sanitized to
    // `Parent-Child-` in names.
    if (recordedName === undefined) continue;

    // Only user-supplied names lose the prefix; logical-id fallback names keep it.
    const nameProperty = PATTERN_B_NAME_PROPERTIES[resource.resourceType];
    if (!nameProperty) continue;
    const userSuppliedName = resource.properties?.[nameProperty];
    if (typeof userSuppliedName !== 'string' || userSuppliedName === '') continue;

    const nameOptions = PATTERN_B_NAME_OPTIONS[resource.resourceType];
    if (!nameOptions) continue;

    // Pin `withSkipPrefix(false)`: this runs inside deploy's scope, which may already skip the
    // prefix.
    const scope = { stackName, stackInstanceId: undefined, nameGenerations: undefined };
    const legacyName = withStackScope(scope, () =>
      withSkipPrefix(false, () =>
        generateResourceName(userSuppliedName, { ...nameOptions, userSupplied: true })
      )
    );
    const newName = withStackScope(scope, () =>
      withSkipPrefix(true, () =>
        generateResourceName(userSuppliedName, { ...nameOptions, userSupplied: true })
      )
    );

    const [fromName, toName] = toPrefixed ? [newName, legacyName] : [legacyName, newName];
    if (recordedName === toName) continue;

    if (recordedName !== fromName) continue;
    if (legacyName === newName) continue;

    out.push({
      logicalId,
      resourceType: resource.resourceType,
      oldPhysicalId: resource.physicalId,
      newPhysicalId: shape.withName(resource.physicalId, toName),
    });
  }

  return out;
}

export function prefixRenameIdsForPlan(
  stackName: string,
  state: StackState | undefined
): ReadonlyMap<string, PrefixRenameDirection> | undefined {
  const skipPrefix = getExplicitSkipPrefix();
  if (skipPrefix === undefined) return undefined;
  const toPrefixed = !skipPrefix;
  const direction: PrefixRenameDirection = toPrefixed ? 'adds-prefix' : 'drops-prefix';
  const ids = findPendingPrefixRenames(stackName, state, { toPrefixed }).map((r) => r.logicalId);
  return ids.length > 0 ? new Map(ids.map((id) => [id, direction])) : undefined;
}

export async function promptMigrationConfirm(
  renames: PendingRename[],
  opts: { yes?: boolean }
): Promise<boolean> {
  if (renames.length === 0) return true;

  const logger = getLogger();
  logger.warn('');
  logger.warn(
    `WARNING: --no-prefix-user-supplied-names will REPLACE ${renames.length} ` +
      `resource(s) whose AWS physical name is still prefixed with the stack name:`
  );
  for (const r of renames) {
    logger.warn(
      `  - ${r.logicalId} (${r.resourceType}): from ${displayPhysicalId(r.resourceType, r.oldPhysicalId)} to ${displayPhysicalId(r.resourceType, r.newPhysicalId)}`
    );
  }
  logger.warn(
    'These resources will be REPLACED because the new naming convention drops ' +
      'the stack-name prefix.'
  );

  if (opts.yes) return true;

  if (process.stdin.isTTY !== true) {
    throw new Error(
      '--no-prefix-user-supplied-names migration confirm prompt cannot run in a ' +
        'non-interactive environment. Pass --yes / -y to confirm the REPLACEMENT, ' +
        'or run the deploy from a real terminal.'
    );
  }

  return serializePrompt(async () => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    try {
      const answer = await askQuestion(rl, '\nContinue? (y/N): ');
      const trimmed = answer.trim().toLowerCase();
      if (trimmed === 'y' || trimmed === 'yes') return true;
      logger.info('Deploy cancelled — no resources modified.');
      return false;
    } finally {
      rl.close();
    }
  });
}

export interface PrefixMigrationGate {
  stateLoaded: (stackName: string, state: StackState | undefined) => Promise<void>;
  destructivePlan: (
    stackName: string,
    destructive: readonly DestructiveChange[],
    stage?: 'late'
  ) => Promise<void>;
  prompted: (stackName: string) => boolean;
}

export function createPrefixMigrationGate(opts: {
  stackName: string;
  skipPrefix: boolean;
  yes?: boolean;
}): PrefixMigrationGate | undefined {
  if (!opts.skipPrefix) return undefined;
  let pending: PendingRename[] = [];
  let asked = false;
  return {
    stateLoaded: async (gateStackName, state) => {
      if (gateStackName !== opts.stackName) return;
      pending = findPendingPrefixRenames(opts.stackName, state);
    },
    prompted: (gateStackName) => gateStackName === opts.stackName && asked,
    destructivePlan: async (gateStackName, destructive, stage) => {
      if (gateStackName !== opts.stackName) return;
      const replaced = new Set(
        destructive
          .filter(
            (c) =>
              c.stackName === opts.stackName &&
              (c.impact === 'WILL_REPLACE' || c.impact === 'MAY_REPLACE')
          )
          .map((c) => c.logicalId)
      );
      const renames = pending.filter((r) => replaced.has(r.logicalId));
      if (renames.length === 0) return;
      pending = pending.filter((r) => !replaced.has(r.logicalId));
      if (stage === 'late') {
        await promptMigrationConfirm(renames, { yes: true });
        return;
      }
      asked = opts.yes !== true;
      const proceed = await promptMigrationConfirm(renames, {
        ...(opts.yes !== undefined && { yes: opts.yes }),
      });
      if (!proceed) {
        throw new DeployCancelledError();
      }
    },
  };
}
