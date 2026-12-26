import { canonicalizeRegion } from '../utils/aws-partition.js';

/**
 * Every state-bucket key cdkd writes, built in one place: the writers call these, and the
 * ownership check that guards a teardown derives its key shapes from them
 * (`src/cli/commands/state-bucket-ownership.ts`). A new key belongs here, or that check reads it
 * as someone else's object.
 */

export const STACK_INSTANCE_SIBLING_FILE = 'stack-instance.json';
export const REGISTRY_ROOT = '_cdkd-registry';
export const GC_MARKER_ROOT = '_cdkd-gc';
export const MIGRATE_TMP_PREFIX = 'cdkd-migrate-tmp';

export function stateKey(prefix: string, stackName: string, region: string): string {
  return `${prefix}/${stackName}/${region}/state.json`;
}

/** The pre-region layout: still read, and deleted on the next save. */
export function legacyStateKey(prefix: string, stackName: string): string {
  return `${prefix}/${stackName}/state.json`;
}

export function rollbackJournalKey(prefix: string, stackName: string, region: string): string {
  return `${prefix}/${stackName}/${region}/rollback-journal.json`;
}

export function stackInstanceKey(prefix: string, stackName: string, region: string): string {
  return `${prefix}/${stackName}/${region}/${STACK_INSTANCE_SIBLING_FILE}`;
}

export function createTokenLedgerKey(prefix: string, stackName: string, region: string): string {
  return `${prefix}/${stackName}/${region}/create-tokens.json`;
}

export function retainedKey(prefix: string, stackName: string, region: string): string {
  return `${prefix}/${stackName}/${region}/retained.json`;
}

/** `region` undefined is the legacy layout, kept for cleaning up old locks only. */
export function lockKey(prefix: string, stackName: string, region: string | undefined): string {
  return region === undefined
    ? `${prefix}/${stackName}/lock.json`
    : `${prefix}/${stackName}/${region}/lock.json`;
}

export function deploymentEventsKey(
  prefix: string,
  stackName: string,
  region: string,
  runId: string
): string {
  return `${prefix}/${stackName}/${region}/deployments/${runId}.jsonl`;
}

export function deploymentEventsIndexKey(
  prefix: string,
  stackName: string,
  region: string
): string {
  return `${prefix}/${stackName}/${region}/deployments/index.json`;
}

export function refactorMarkerKey(prefix: string): string {
  return `${prefix}/_refactor/pending.json`;
}

export function exportIndexKey(prefix: string, region: string): string {
  return `${prefix}/_index/${region}/exports.json`;
}

export function registryMarkerKey(stackName: string, region: string): string {
  return `${REGISTRY_ROOT}/${region}/${stackName}.json`;
}

export function gcMarkerKey(region: string): string {
  return `${GC_MARKER_ROOT}/${canonicalizeRegion(region)}.json`;
}

export function migrateTmpKey(stackName: string, stamp: string, ext: string): string {
  return `${MIGRATE_TMP_PREFIX}/${stackName}/${stamp}.${ext}`;
}
