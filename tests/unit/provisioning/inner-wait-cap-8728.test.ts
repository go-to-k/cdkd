/**
 * go-to-k/cdkd#8728: an inner wait sized from the slow-type table or the Cloud
 * Control poll cap must take the user's explicit `--resource-timeout`, or a
 * value the user raised lifts only the outer deadline and the wait still stops
 * at its own cap (a Verified Access endpoint and a Microsoft AD directory
 * stopped at 900 s).
 *
 * Two halves: every such wait reads its cap through `innerWaitCapMs` (a scan
 * of `src/`, with each other reader named and reasoned), and `innerWaitCapMs`
 * answers at least the explicit value for every type the table lists and for
 * a type it does not.
 */
import { describe, it, expect, afterEach } from 'vite-plus/test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  SLOW_CC_OPERATION_TYPES,
  innerWaitCapMs,
  slowCcOperationTimeoutMs,
  type ResourceOperation,
} from '../../../src/provisioning/slow-cc-operation-timeouts.js';
import {
  clearResolvedResourceTimeouts,
  setResolvedResourceTimeouts,
} from '../../../src/provisioning/resource-timeout-registry.js';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const HOUR_MS = 60 * 60 * 1000;
const OPERATIONS: ResourceOperation[] = ['CREATE', 'UPDATE', 'DELETE'];
const TYPES = [...SLOW_CC_OPERATION_TYPES, 'AWS::S3::Bucket', 'AWS::SQS::Queue'];

/**
 * The floor sources an inner wait must not read bare. A reader on a line
 * without `innerWaitCapMs(` must be listed below with its reason.
 */
const FLOOR_SOURCES = /\bslowCcOperationTimeoutMs\(|\bMAX_WAIT_TIME_MS\b|\bRDS_DELETE_WAIT_MS\b/;

const OTHER_READERS: Readonly<Record<string, string>> = {
  'src/provisioning/slow-cc-operation-timeouts.ts': 'defines the floor and innerWaitCapMs',
  'src/provisioning/cloud-control-provider.ts': 'declares MAX_WAIT_TIME_MS',
  'src/provisioning/providers/rds/shared.ts': 'defines RDS_DELETE_WAIT_MS from the floor',
  'src/deployment/deploy-engine/resource-budget.ts':
    'the OUTER deploy deadline, where a per-type override already wins',
  'src/cli/commands/destroy-runner/delete-resource.ts':
    'the OUTER destroy deadline, where a per-type override already wins',
  // The open PR #8727 holds this file; follow-up go-to-k/cdkd#8731.
  'src/provisioning/providers/rds/cluster-delete.ts':
    'reads RDS_DELETE_WAIT_MS bare until its file is free',
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

describe('inner waits sized from the slow-type floor (#8728)', () => {
  it('read the cap through innerWaitCapMs, or are a named reader', () => {
    const bare: string[] = [];
    const readers = new Set<string>();
    for (const path of sourceFiles(join(ROOT, 'src'))) {
      const file = relative(ROOT, path);
      readFileSync(path, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          const code = line.trim();
          if (code.startsWith('*') || code.startsWith('//') || code.startsWith('/*')) return;
          if (!FLOOR_SOURCES.test(code) || code.includes('innerWaitCapMs(')) return;
          if (code.startsWith('import ')) return;
          if (OTHER_READERS[file] !== undefined) readers.add(file);
          else bare.push(`${file}:${i + 1}: ${code}`);
        });
    }
    expect(bare).toEqual([]);
    // A listed reader that no longer reads bare leaves the list.
    expect([...readers].sort()).toEqual(Object.keys(OTHER_READERS).sort());
  });
});

describe('innerWaitCapMs (#8728)', () => {
  afterEach(() => clearResolvedResourceTimeouts());

  it('keeps the own cap and the floor when the user set nothing', () => {
    for (const type of TYPES) {
      for (const op of OPERATIONS) {
        expect(innerWaitCapMs(type, op, 900_000)).toBe(
          Math.max(900_000, slowCcOperationTimeoutMs(type, op))
        );
      }
    }
  });

  it('rises to an explicit per-type value above it, for every listed type and operation', () => {
    for (const type of TYPES) {
      setResolvedResourceTimeouts({ perTypeMs: { [type]: 5 * HOUR_MS } });
      for (const op of OPERATIONS) expect(innerWaitCapMs(type, op, 900_000)).toBe(5 * HOUR_MS);
    }
  });

  it('rises to an explicit bare value above it', () => {
    setResolvedResourceTimeouts({ globalMs: 4 * HOUR_MS });
    for (const type of TYPES) {
      for (const op of OPERATIONS) expect(innerWaitCapMs(type, op, 900_000)).toBe(4 * HOUR_MS);
    }
  });

  it('never falls below its own cap for a smaller explicit value (the outer deadline fires first)', () => {
    setResolvedResourceTimeouts({ globalMs: 60_000, perTypeMs: { 'AWS::S3::Bucket': 60_000 } });
    for (const type of TYPES) {
      for (const op of OPERATIONS) {
        expect(innerWaitCapMs(type, op, 900_000)).toBe(
          Math.max(900_000, slowCcOperationTimeoutMs(type, op))
        );
      }
    }
  });

  it('gives the two types that outlived the poll cap a 60-minute create floor', () => {
    for (const type of ['AWS::EC2::VerifiedAccessEndpoint', 'AWS::DirectoryService::MicrosoftAD']) {
      expect(slowCcOperationTimeoutMs(type, 'CREATE')).toBe(HOUR_MS);
    }
  });
});
