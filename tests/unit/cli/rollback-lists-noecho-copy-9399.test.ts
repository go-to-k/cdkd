/**
 * go-to-k/cdkd#9399: `cdkd rollback` lists a replaced Lambda function's new copy that holds a
 * NoEcho value, as state holds it, when a custom resource whose handler it is keeps its own new
 * copy listed. The NoEcho value never reaches a saved state, the rollback journal or a log line,
 * and the next deploy deletes the custom resource's copy before its handler's, sending the masked
 * record. Driven through the real command and the real executor.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState } from '../../../src/types/state.js';
import { readAtKeyRegion } from '../_state-read-double.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';

const lines = vi.hoisted(() => [] as string[]);
const logger = vi.hoisted(() => {
  const l: Record<string, unknown> = {};
  const sink = (...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  };
  Object.assign(l, {
    debug: vi.fn(sink),
    info: vi.fn(sink),
    warn: vi.fn(sink),
    error: vi.fn(sink),
    setLevel: vi.fn(),
    child: () => l,
  });
  return l;
});
vi.mock('../../../src/utils/logger.js', () => ({ getLogger: () => logger }));
vi.mock('../../../src/provisioning/register-providers.js', () => ({
  loadProviderClasses: vi.fn(async () => ({})),
  registerAllProviders: vi.fn(),
}));

const provider = vi.hoisted(() => ({
  create: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
  readCurrentState: vi.fn(),
}));
vi.mock('../../../src/provisioning/provider-registry.js', () => ({
  ProviderRegistry: vi.fn(() => ({
    getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
    getProvider: () => provider,
    setCustomResourceResponseBucket: vi.fn(),
  })),
}));
const recorded = vi.hoisted(() => ({ events: [] as Array<Record<string, unknown>> }));
vi.mock('../../../src/cli/commands/deployment-events-run.js', () => ({
  startRunRecorder: () => ({
    record: (e: Record<string, unknown>) => recorded.events.push(e),
    finalize: vi.fn().mockResolvedValue(undefined),
  }),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  AwsClients: vi.fn(() => ({ destroy: vi.fn() })),
  setAwsClients: vi.fn(),
  runWithStackAwsClients: (_c: unknown, fn: () => unknown) => fn(),
  getAwsClients: vi.fn(() => ({})),
}));
vi.mock('../../../src/provisioning/nested-stack-context.js', () => ({
  withNestedStackContext: (_ctx: unknown, fn: () => unknown) => fn(),
}));
vi.mock('../../../src/provisioning/resource-name.js', () => ({
  fallbackNamePathFor: () => undefined,
  withNameGeneration: (_binding: unknown, fn: () => unknown) => fn(),
  isNameGeneration: (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
  stackInstanceNameSuffix: () => '000000000000',
  withStackScope: (_name: string, fn: () => unknown) => fn(),
  withSkipPrefix: (_skip: boolean, fn: () => unknown) => fn(),
  getCurrentSkipPrefix: () => true,
  explicitNamePropertyFor: () => undefined,
}));

const setupMock = vi.fn();
vi.mock('../../../src/cli/commands/state.js', async () => {
  const actual = await vi.importActual<typeof import('../../../src/cli/commands/state.js')>(
    '../../../src/cli/commands/state.js'
  );
  return { ...actual, setupStateBackend: (...args: unknown[]) => setupMock(...args) };
});

import { rollbackCommand } from '../../../src/cli/commands/rollback.js';
import {
  deleteSupersededEntry,
  supersededDependentsFirst,
  supersededResourcesOf,
} from '../../../src/deployment/superseded-resources.js';

const REGION = 'us-east-1';
const STACK = 'S';
const LAMBDA = 'AWS::Lambda::Function';
const CR = 'Custom::Seeder';
const SECRET = 'noecho-plaintext-9399';
const LEAF = ['Environment', 'Variables', 'PASSWORD'];
const arn = (name: string) => `arn:aws:lambda:${REGION}:123456789012:function:${name}`;

const handler = (name: string, masked: boolean) => ({
  physicalId: name,
  resourceType: LAMBDA,
  properties: {
    FunctionName: name,
    Environment: { Variables: { MODE: 'v2', ...(masked && { PASSWORD: '***' }) } },
  },
  attributes: { Arn: arn(name) },
  dependencies: [],
  provisionedBy: 'sdk' as const,
  ...(masked && { noEchoLeaves: [LEAF] }),
});
const seeder = (id: string, fn: string) => ({
  physicalId: id,
  resourceType: CR,
  properties: { ServiceToken: arn(fn) },
  attributes: {},
  dependencies: ['Fn'],
  provisionedBy: 'sdk' as const,
});

let saved: StackState[];
let journalCalls: unknown[][];
let live: Set<string>;
let deletes: string[];

function install(): StackState {
  // The failed deploy renamed Fn and gave it a NoEcho environment value; Seeder followed it.
  const record: StackState = {
    version: 9,
    stackName: STACK,
    region: REGION,
    resources: { Fn: handler('fn-new', true), Seeder: seeder('seed-new', 'fn-new') },
    outputs: {},
    lastModified: 1,
  };
  const ops = [
    {
      logicalId: 'Fn',
      changeType: 'UPDATE',
      resourceType: LAMBDA,
      provisionedBy: 'sdk',
      physicalId: 'fn-new',
      previousState: handler('fn-old', false),
      oldResourceRetained: false,
    },
    {
      logicalId: 'Seeder',
      changeType: 'UPDATE',
      resourceType: CR,
      provisionedBy: 'sdk',
      physicalId: 'seed-new',
      previousState: seeder('seed-old', 'fn-old'),
      oldResourceRetained: false,
    },
  ];
  const journal = (name: string) =>
    vi.fn(async (...args: unknown[]) => {
      journalCalls.push([name, ...args]);
      return 0;
    });
  const backend = {
    getRegistryMarker: vi.fn().mockResolvedValue(null),
    claimRegistryMarker: vi.fn().mockResolvedValue('claimed'),
    lockUnderPrefix: vi.fn().mockResolvedValue(false),
    listTopLevelPrefixes: vi.fn().mockResolvedValue([]),
    recordUnderPrefix: vi.fn().mockResolvedValue('absent'),
    listStacks: vi.fn().mockResolvedValue([{ stackName: STACK, region: REGION }]),
    listRawKeys: vi.fn().mockResolvedValue([]),
    getState: vi.fn().mockResolvedValue(readAtKeyRegion(structuredClone(record), REGION)),
    addRollbackJournalEvidence: vi.fn(async () => undefined),
    loadRollbackJournal: vi.fn().mockResolvedValue({
      journalVersion: 1,
      stackName: STACK,
      region: REGION,
      segments: [{ operations: ops }],
    }),
    saveState: vi.fn(async (_stack: string, _region: string, state: StackState) => {
      saved.push(structuredClone(state));
      return `etag-${saved.length + 1}`;
    }),
    popRollbackJournalSegment: journal('popRollbackJournalSegment'),
    setRollbackJournalFailedOperations: journal('setRollbackJournalFailedOperations'),
    deleteState: vi.fn().mockResolvedValue(undefined),
    deleteRollbackJournal: journal('deleteRollbackJournal'),
  };
  setupMock.mockResolvedValue({
    stateBackend: { ...backend, prefix: 'cdkd' },
    lockManager: {
      acquireLockWithRetry: vi.fn().mockResolvedValue(undefined),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    },
    awsClients: {},
    region: REGION,
    bucket: 'b',
    prefix: 'cdkd',
    exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
    dispose: vi.fn(),
  });
  return record;
}

const opts = () =>
  ({ yes: true, stateBucket: 'b', region: REGION }) as unknown as Parameters<
    typeof rollbackCommand
  >[1];

describe('cdkd rollback lists a NoEcho handler copy a listed custom resource reads (#9399)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    saved = [];
    journalCalls = [];
    lines.length = 0;
    deletes = [];
    live = new Set(['fn-new', 'seed-new']);
    provider.create.mockImplementation(
      async (_logicalId: string, type: string, props: Record<string, unknown>) => {
        const id = type === LAMBDA ? String(props['FunctionName']) : 'seed-old';
        live.add(id);
        return { physicalId: id, attributes: type === LAMBDA ? { Arn: arn(id) } : {} };
      }
    );
    provider.delete.mockImplementation(async (_logicalId: string, physicalId: string) => {
      if (physicalId === 'seed-new') {
        throw new Error('InternalFailure: the custom resource handler did not answer');
      }
      deletes.push(physicalId);
      live.delete(physicalId);
    });
    provider.update.mockImplementation(async (_l: string, physicalId: string) => ({
      physicalId,
      wasReplaced: false,
      attributes: {},
    }));
    // AWS echoes a function's environment in plaintext; only the new copy holds the value.
    provider.readCurrentState.mockImplementation(async (physicalId: string) =>
      !live.has(physicalId)
        ? RESOURCE_NOT_FOUND
        : physicalId.startsWith('fn-')
          ? {
              FunctionName: physicalId,
              Environment: {
                Variables: { MODE: 'v2', ...(physicalId === 'fn-new' && { PASSWORD: SECRET }) },
              },
            }
          : { ServiceToken: arn(physicalId === 'seed-new' ? 'fn-new' : 'fn-old') }
    );
  });

  it('keeps the handler copy listed as state held it, and no NoEcho value reaches state, the journal or a log line', async () => {
    const loaded = install();
    await rollbackCommand(STACK, opts()).catch(() => undefined);

    const last = saved.at(-1)!;
    const listed = supersededResourcesOf(last);
    expect(listed.map((e) => [e.logicalId, e.state.physicalId]).sort()).toEqual([
      ['Fn', 'fn-new'],
      ['Seeder', 'seed-new'],
    ]);
    expect(listed.find((e) => e.logicalId === 'Fn')!.state).toEqual(loaded.resources['Fn']);
    expect(live.has('fn-new')).toBe(true);
    expect(deletes).not.toContain('fn-new');

    for (const body of saved) expect(JSON.stringify(body)).not.toContain(SECRET);
    expect(journalCalls.length).toBeGreaterThan(0);
    expect(JSON.stringify(journalCalls)).not.toContain(SECRET);
    expect(JSON.stringify(recorded.events)).not.toContain(SECRET);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.filter((line) => line.includes(SECRET))).toEqual([]);
  });

  it("the next deploy deletes the custom resource's copy before its handler's, sending the masked record", async () => {
    install();
    await rollbackCommand(STACK, opts()).catch(() => undefined);
    const listed = supersededResourcesOf(saved.at(-1)!);
    const order = supersededDependentsFirst(listed).map((e) => e.state.physicalId);
    expect(order).toEqual(['seed-new', 'fn-new']);

    const fn = listed.find((e) => e.logicalId === 'Fn')!;
    const sent = vi.fn(async () => undefined);
    const outcome = await deleteSupersededEntry(fn, {
      provider: { delete: sent } as never,
      region: REGION,
      withDeadline: (_ctx: unknown, run: () => Promise<unknown>) => run(),
    } as never);
    expect(outcome).toMatchObject({ kind: 'deleted' });
    const [, physicalId, , properties, context] = sent.mock.calls[0] as unknown as [
      string,
      string,
      string,
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(physicalId).toBe('fn-new');
    expect(JSON.stringify(properties)).toContain('***');
    expect(JSON.stringify(properties)).not.toContain(SECRET);
    expect(context['recordedNoEchoLeaves']).toEqual([LEAF]);
  });
});
