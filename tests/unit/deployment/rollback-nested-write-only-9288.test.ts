/**
 * go-to-k/cdkd#9288: a rollback re-sent an unchanged key that is write-only only through a member
 * it does not hold, and the handler reset what the template never declared. The real rollback
 * executor drives the real Cloud Control provider over a live model held here, for a completed and
 * a failed update; the scan at the end covers every rollback call that updates a resource.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

type Bag = Record<string, unknown>;
type PatchOp = { op: string; path: string; value?: unknown };

const cloudControl = vi.hoisted(() => vi.fn());
const cloudFormation = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: cloudControl, config: { region: async () => 'us-east-1' } },
    cloudFormation: { send: cloudFormation },
  }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));
vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

import {
  replayFailedOperations,
  replayRollback,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import type { ResourceState } from '../../../src/types/state.js';

const TYPE = 'AWS::S3Express::DirectoryBucket';
const SCHEMA = JSON.stringify({
  primaryIdentifier: ['/properties/BucketName'],
  properties: { BucketName: {}, Tags: {}, LifecycleConfiguration: {}, Other: {} },
  readOnlyProperties: ['/properties/Other/Status'],
  writeOnlyProperties: ['/properties/LifecycleConfiguration/Rules/*/ExpiredObjectDeleteMarker'],
});
const RULES = { Rules: [{ Id: 'r', Status: 'Enabled', ExpirationInDays: 30 }] };
const MARKER = { Rules: [{ Id: 'r', Status: 'Enabled', ExpiredObjectDeleteMarker: true }] };
const tags = (Value: string): Bag[] => [{ Key: 'k', Value }];
const bag = (value: string, lifecycle: Bag = RULES): Bag => ({
  BucketName: 'b',
  LifecycleConfiguration: lifecycle,
  Tags: tags(value),
});

let live: Bag;
let patches: PatchOp[][];
let afterPatch: () => void;

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  setLevel: vi.fn(),
  child: () => logger,
} as unknown as RollbackExecutorContext['logger'];

beforeEach(() => {
  live = structuredClone(bag('new'));
  patches = [];
  afterPatch = () => undefined;
  cloudFormation.mockResolvedValue({ Schema: SCHEMA });
  cloudControl.mockImplementation(
    async (command: { constructor: { name: string }; input: Bag }) => {
      switch (command.constructor.name) {
        case 'UpdateResourceCommand': {
          const patch = JSON.parse(command.input['PatchDocument'] as string) as PatchOp[];
          patches.push(patch);
          for (const op of patch) {
            const key = op.path.split('/')[1]!;
            if (op.op === 'remove') delete live[key];
            else live[key] = op.value;
          }
          afterPatch();
          return { ProgressEvent: { RequestToken: 't' } };
        }
        case 'GetResourceRequestStatusCommand':
          return { ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'b' } };
        case 'GetResourceCommand':
          return {
            ResourceDescription: { Identifier: 'b', Properties: JSON.stringify(live) },
          };
        default:
          return {};
      }
    }
  );
});

const record = (properties: Bag, extra: Partial<ResourceState> = {}): ResourceState => ({
  physicalId: 'b',
  resourceType: TYPE,
  properties,
  attributes: {},
  dependencies: [],
  provisionedBy: 'cc-api',
  ...extra,
});

async function rollBack(
  arm: 'completed' | 'failed',
  restored: ResourceState,
  moved: Bag = {}
): Promise<void> {
  const provider = new CloudControlProvider();
  vi.spyOn(provider, 'sleep').mockResolvedValue(undefined);
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger,
    providerRegistry: {
      getProviderFor: () => ({ provider, provisionedBy: 'cc-api' }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
    recordEvent: vi.fn(),
  };
  const forward = { ...restored.properties, Tags: tags('new'), ...moved };
  const op = {
    logicalId: 'B',
    changeType: 'UPDATE',
    resourceType: TYPE,
    physicalId: 'b',
    previousState: restored,
  };
  if (arm === 'completed') {
    const state = { B: record(forward) };
    await replayRollback([op as unknown as CompletedOperation], state, 'stack', ctx);
  } else {
    const failed = { ...op, attemptedProperties: forward } as unknown as FailedOperation;
    await replayFailedOperations([failed], { B: structuredClone(restored) }, 'stack', ctx);
  }
}

const sentKeys = (): string[] => patches.flat().map((op) => op.path.split('/')[1]!);
const OBSERVED = bag('old');

describe.each(['completed', 'failed'] as const)(
  'the rollback of a %s update (go-to-k/cdkd#9288)',
  (arm) => {
    it('sends the changed key alone', async () => {
      await rollBack(arm, record(bag('old'), { observedProperties: OBSERVED }));
      expect(sentKeys()).toEqual(['Tags']);
      expect(live['Tags']).toEqual(tags('old'));
    });

    it.each<[string, ResourceState]>([
      ['the record holds no snapshot', record(bag('old'))],
      [
        'the snapshot came from an SDK provider',
        record(bag('old'), { observedProperties: OBSERVED, provisionedBy: 'sdk' }),
      ],
      [
        'the snapshot lacks the key',
        record(bag('old'), { observedProperties: { Tags: tags('old') } }),
      ],
      [
        'the record proves the read omits the key',
        record(bag('old'), {
          observedProperties: OBSERVED,
          ccReadModelOmittedKeys: ['LifecycleConfiguration'],
        }),
      ],
      [
        'the value holds the write-only member',
        record(bag('old', MARKER), { observedProperties: OBSERVED }),
      ],
    ])('still sends the key when %s', async (_label, restored) => {
      await rollBack(arm, restored);
      expect(sentKeys()).toContain('LifecycleConfiguration');
    });

    it('sends the left-out key back when the update cleared it', async () => {
      afterPatch = () => {
        if (patches.length === 1) delete live['LifecycleConfiguration'];
      };
      await rollBack(arm, record(bag('old'), { observedProperties: OBSERVED }));
      expect(patches.map((patch) => patch.map((op) => op.path))).toEqual([
        ['/Tags'],
        ['/LifecycleConfiguration'],
      ]);
      expect(live['LifecycleConfiguration']).toEqual(RULES);
    });

    it('sends the left-out key back when the update being undone had cleared it', async () => {
      const other = (Mode: string): Bag => ({ Other: { Mode, Status: 's' } });
      live = { ...bag('new'), ...other('new') };
      delete live['LifecycleConfiguration'];
      const before = { ...bag('old'), Other: { Mode: 'old' } };
      await rollBack(
        arm,
        record(before, { observedProperties: { ...OBSERVED, ...other('old') } }),
        { Other: { Mode: 'new' } }
      );
      // Carrying the read-only member read the live model before the send.
      expect(patches[0]).toContainEqual(expect.objectContaining({ path: '/Other' }));
      expect(live['LifecycleConfiguration']).toEqual(RULES);
    });
  }
);

describe('every rollback call that updates a resource passes the restored snapshot (#9288)', () => {
  const dir = resolve(__dirname, '../../../src/deployment/rollback-executor');
  const files = (readdirSync(dir, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts'));
  const calls = files.flatMap((file) => {
    const source = readFileSync(join(dir, file), 'utf8');
    return [...source.matchAll(/(?<!function )updateWithRollbackRetry\(/g)].map((match) => ({
      file,
      body: source.slice(match.index, source.indexOf('logOnlyNeedlesFor', match.index)),
    }));
  });

  it('finds the four calls', () => {
    expect(calls.map((call) => call.file).sort()).toEqual([
      'recreate-marker.ts',
      'replay-failed.ts',
      'replay-put-back.ts',
      'replay-revert.ts',
    ]);
  });

  it('has no other call that updates through a provider', () => {
    const direct = files.filter((file) =>
      /\bprovider\.update\(|updateLeavingSharedIds\(/.test(readFileSync(join(dir, file), 'utf8'))
    );
    expect(direct).toEqual(['replay-retry.ts']);
  });

  it.each(calls)('$file', ({ body }) => {
    expect(body).toMatch(/\.\.\.restoredObservedContext\(/);
  });
});
