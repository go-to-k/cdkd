import { Option } from 'commander';
import { parseStackRegion } from '../../options.js';
import { setupStateBackend } from '../state.js';
import type { StackStateRef } from '../../../state/s3-state-backend.js';
import { producerRecordKey } from '../../../state/record-keys.js';

export interface RollbackOptions {
  force?: boolean;
  yes?: boolean;
  orphan?: string[];
  revertFailed?: boolean;
  dropFailed?: string;
  skipFinalSnapshot?: boolean;
  removeProtection?: boolean;
  stackRegion?: string;
  stateBucket?: string;
  statePrefix: string;
  region?: string;
  profile?: string;
  roleArn?: string;
  verbose: boolean;
}

export function stackRegionOption(): Option {
  return new Option(
    '--stack-region <region>',
    'Region of the target stack when the same name has state in multiple regions'
  ).argParser(parseStackRegion);
}

export async function findJournalCandidates(
  backend: Awaited<ReturnType<typeof setupStateBackend>>['stateBackend'],
  prefix: string
): Promise<StackStateRef[]> {
  const keys = await backend.listRawKeys(`${prefix}/`);
  const refs: StackStateRef[] = [];
  const suffix = '/rollback-journal.json';
  const seen = new Set<string>();
  for (const key of keys) {
    if (!key.endsWith(suffix)) continue;
    const rest = key.slice(prefix.length + 1, key.length - suffix.length);
    const segments = rest.split('/');
    if (segments.length !== 2) continue;
    const [stackName, region] = segments;
    if (!stackName || !region) continue;
    const dedupe = producerRecordKey(stackName, region);
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    refs.push({ stackName, region });
  }
  return refs;
}
