/**
 * go-to-k/cdkd#9399, a regression guard: the automatic rollback already lists a replaced Lambda
 * function's new copy this deploy made (in memory it carries no `noEchoLeaves`) while a listed
 * custom resource copy whose handler it is still reads it. The copy is saved masked: its NoEcho
 * value reaches no saved state, no rollback journal write and no log line, and the next deploy
 * deletes the custom resource's copy first.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import {
  supersededDependentsFirst,
  supersededResourcesOf,
} from '../../../src/deployment/superseded-resources.js';

const SECRET = vi.hoisted(() => 'noecho-plaintext-auto-9399');

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

const lines = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const sink = vi.fn((...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  });
  const fns = {
    setLevel: vi.fn(),
    debug: sink,
    info: sink,
    warn: sink,
    error: sink,
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation((props: unknown) =>
      Promise.resolve(
        JSON.parse(JSON.stringify(props ?? {}), (_k, v: unknown) =>
          v !== null && typeof v === 'object' && (v as { Ref?: unknown }).Ref === 'Pw' ? SECRET : v
        )
      )
    ),
    resolveParameters: vi.fn().mockResolvedValue({ Pw: SECRET }),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

vi.mock('p-limit', () => ({
  default: vi.fn(() => <T>(fn: () => T) => fn()),
}));

const STACK = 'App';
const LAMBDA = 'AWS::Lambda::Function';
const LEAF = ['Environment', 'Variables', 'PASSWORD'];
const arn = (name: string) => `arn:aws:lambda:us-east-1:123456789012:function:${name}`;
const fnProps = (name: string, password: unknown) => ({
  FunctionName: name,
  Environment: { Variables: { MODE: 'v2', PASSWORD: password } },
});

describe('the automatic rollback lists a NoEcho new copy masked (go-to-k/cdkd#9399)', () => {
  let live: Set<string>;
  let journal: unknown[][];

  beforeEach(() => {
    vi.clearAllMocks();
    lines.length = 0;
    live = new Set(['fn-old']);
    journal = [];
  });

  function buildEngine() {
    const provider = {
      create: vi.fn(async (logicalId: string, _type: string, props: Record<string, unknown>) => {
        if (logicalId === 'Fail') throw new Error('create failed: Fail');
        const name = String(props['FunctionName']);
        live.add(name);
        return { physicalId: name, attributes: { Arn: arn(name) } };
      }),
      update: vi.fn(),
      delete: vi.fn(async (_logicalId: string, physicalId: string) => {
        live.delete(physicalId);
      }),
      getAttribute: vi.fn(),
      // AWS echoes a function's environment in plaintext.
      readCurrentState: vi.fn(async (physicalId: string) =>
        live.has(physicalId)
          ? fnProps(physicalId, physicalId === 'fn-new' ? SECRET : '***-old')
          : RESOURCE_NOT_FOUND
      ),
    };
    const state: StackState = {
      version: STATE_SCHEMA_VERSION_CURRENT,
      region: 'us-east-1',
      stackName: STACK,
      resources: {
        Fn: {
          physicalId: 'fn-old',
          resourceType: LAMBDA,
          properties: fnProps('fn-old', '***'),
          attributes: {},
          dependencies: [],
          provisionedBy: 'sdk',
          noEchoLeaves: [LEAF],
        },
      },
      outputs: {},
      lastModified: 0,
      // An earlier deploy's custom resource copy whose delete failed: its handler is Fn.
      supersededResources: [
        {
          logicalId: 'Seeder',
          supersededAt: 1,
          state: {
            physicalId: 'seed-0',
            resourceType: 'Custom::Seeder',
            properties: { ServiceToken: arn('fn-new') },
            attributes: {},
            dependencies: ['Fn'],
            provisionedBy: 'sdk',
          },
        },
      ],
    };
    const template: CloudFormationTemplate = {
      Parameters: { Pw: { Type: 'String', NoEcho: true } },
      Resources: {
        Fn: { Type: LAMBDA, Properties: fnProps('fn-new', { Ref: 'Pw' }) },
        Fail: { Type: 'AWS::SQS::Queue', Properties: {}, DependsOn: ['Fn'] },
      },
    } as unknown as CloudFormationTemplate;
    const changes = new Map<string, ResourceChange>([
      [
        'Fn',
        {
          logicalId: 'Fn',
          changeType: 'UPDATE',
          resourceType: LAMBDA,
          currentProperties: fnProps('fn-old', '***'),
          desiredProperties: fnProps('fn-new', { Ref: 'Pw' }),
          propertyChanges: [
            { path: 'FunctionName', oldValue: 'fn-old', newValue: 'fn-new', requiresReplacement: true },
          ],
        },
      ],
      [
        'Fail',
        {
          logicalId: 'Fail',
          changeType: 'CREATE',
          resourceType: 'AWS::SQS::Queue',
          desiredProperties: {},
          propertyChanges: [],
        },
      ],
    ]);
    const deps: Record<string, string[]> = { Fn: [], Fail: ['Fn'] };
    const saveState = vi.fn().mockResolvedValue('etag-1');
    const journaled = (name: string, value: unknown) =>
      vi.fn(async (...args: unknown[]) => {
        journal.push([name, ...args]);
        return value;
      });
    const engine = new DeployEngine(
      {
        getState: vi.fn().mockResolvedValue({ state, etag: 'etag-0' }),
        saveState,
        readOwnStateWrite: vi.fn().mockResolvedValue({ kind: 'own', etag: 'etag-own' }),
        stackRef: vi.fn((stack: string, region: string) => `${stack} (${region})`),
        appendRollbackJournalSegment: journaled('appendRollbackJournalSegment', undefined),
        deleteRollbackJournal: journaled('deleteRollbackJournal', undefined),
        reduceRollbackJournalToFailedOperations: journaled('reduceRollbackJournalToFailedOperations', 1),
        popRollbackJournalSegment: journaled('popRollbackJournalSegment', 0),
      } as never,
      {
        acquireLockWithRetry: vi.fn().mockResolvedValue(true),
        releaseLock: vi.fn().mockResolvedValue(undefined),
      } as never,
      {
        buildGraph: vi.fn().mockReturnValue({}),
        getExecutionLevels: vi.fn().mockReturnValue([['Fn'], ['Fail']]),
        getDirectDependencies: vi.fn((_dag: unknown, id: string) => deps[id] ?? []),
      } as never,
      {
        calculateDiff: vi.fn().mockResolvedValue(changes),
        hasChanges: vi.fn().mockReturnValue(true),
        filterByType: vi.fn((c: Map<string, ResourceChange>, type: string) =>
          [...c.values()].filter((x) => x.changeType === type)
        ),
      } as never,
      {
        getProvider: vi.fn().mockReturnValue(provider),
        getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
        ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
      } as never,
      { dryRun: false, concurrency: 1 } as never,
      'us-east-1',
      {
        updateForStack: vi.fn().mockResolvedValue(undefined),
        prefetch: vi.fn().mockResolvedValue(undefined),
        lookup: vi.fn().mockResolvedValue(null),
        loadCount: 1,
        patchEntry: vi.fn().mockResolvedValue(undefined),
      } as never
    );
    return { engine, template, saveState, provider };
  }

  it('saves the listed new copy masked, and the value reaches no state, journal or log line', async () => {
    live.add('seed-0');
    const { engine, template, saveState, provider } = buildEngine();
    await expect(engine.deploy(STACK, template)).rejects.toThrow(/Fail/);

    // The deploy sent the value to AWS: the run did hold it.
    expect(JSON.stringify(provider.create.mock.calls)).toContain(SECRET);
    const last = saveState.mock.calls.at(-1)![2] as StackState;
    expect(last.resources['Fn']!.physicalId).toBe('fn-old');
    const listed = supersededResourcesOf(last).find((e) => e.state.physicalId === 'fn-new');
    expect(listed?.logicalId).toBe('Fn');
    expect(listed!.state.properties).toEqual(fnProps('fn-new', '***'));
    expect(listed!.state.noEchoLeaves).toEqual([LEAF]);

    expect(saveState.mock.calls.length).toBeGreaterThan(1);
    for (const call of saveState.mock.calls) expect(JSON.stringify(call)).not.toContain(SECRET);
    expect(journal.length).toBeGreaterThan(0);
    expect(JSON.stringify(journal)).not.toContain(SECRET);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.filter((line) => line.includes(SECRET))).toEqual([]);

    // The next deploy: the custom resource's copy goes before its handler's.
    expect(supersededDependentsFirst(supersededResourcesOf(last)).map((e) => e.state.physicalId)).toEqual(
      ['seed-0', 'fn-new']
    );
  });
});
