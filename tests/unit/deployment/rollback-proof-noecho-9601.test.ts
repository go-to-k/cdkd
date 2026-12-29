/**
 * go-to-k/cdkd#9601: the digest of a record the automatic rollback put back is of the record state
 * saves. In memory the record may hold a value the template now gives as `NoEcho`, and a digest of
 * that would let anyone who reads the journal check a guess of it.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import { restoredFingerprint } from '../../../src/state/newer-ids.js';

const SECRET = vi.hoisted(() => 'noecho-plaintext-9601');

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
const arn = (name: string) => `arn:aws:lambda:us-east-1:123456789012:function:${name}`;
const fnProps = (name: string, password: unknown, mode = 'v1') => ({
  FunctionName: name,
  Environment: { Variables: { MODE: mode, PASSWORD: password } },
});

describe('the automatic rollback digests the record it saves (go-to-k/cdkd#9601)', () => {
  let live: Set<string>;
  let journal: unknown[][];

  beforeEach(() => {
    vi.clearAllMocks();
    lines.length = 0;
    live = new Set(['fn-old']);
    journal = [];
  });

  function buildEngine(stored: string, nested = false) {
    const password = stored === SECRET ? { Ref: 'Pw' } : stored;
    const provider = {
      create: vi.fn(async (logicalId: string, _type: string, props: Record<string, unknown>) => {
        if (logicalId === 'Fail') throw new Error('create failed: Fail');
        const name = String(props['FunctionName']);
        live.add(name);
        return { physicalId: name, attributes: { Arn: arn(name) } };
      }),
      update: vi.fn(async (_l: string, physicalId: string) => ({ physicalId, wasReplaced: false })),
      delete: vi.fn(async (_logicalId: string, physicalId: string) => {
        live.delete(physicalId);
      }),
      getAttribute: vi.fn(),
      // AWS echoes a function's environment in plaintext.
      readCurrentState: vi.fn(async (physicalId: string) =>
        live.has(physicalId) ? fnProps(physicalId, SECRET) : RESOURCE_NOT_FOUND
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
          properties: fnProps('fn-old', stored),
          attributes: {},
          dependencies: [],
          provisionedBy: 'sdk',
        },
      },
      outputs: {},
      lastModified: 0,
    };
    const template: CloudFormationTemplate = {
      Parameters: { Pw: { Type: 'String', NoEcho: true } },
      Resources: {
        Fn: { Type: LAMBDA, Properties: fnProps('fn-old', password, 'v2') },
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
          currentProperties: fnProps('fn-old', stored),
          desiredProperties: fnProps('fn-old', password, 'v2'),
          propertyChanges: [
            { path: 'Environment', oldValue: 'v1', newValue: 'v2', requiresReplacement: false },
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
        hasChanges: vi.fn().mockReturnValue(!nested),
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
      {
        dryRun: false,
        concurrency: 1,
        ...(nested && {
          parentStackInfo: { parentStack: 'Parent', parentLogicalId: 'Child', parentRegion: 'us-east-1' },
        }),
      } as never,
      'us-east-1',
      {
        updateForStack: vi.fn().mockResolvedValue(undefined),
        prefetch: vi.fn().mockResolvedValue(undefined),
        lookup: vi.fn().mockResolvedValue(null),
        loadCount: 1,
        patchEntry: vi.fn().mockResolvedValue(undefined),
      } as never
    );
    return { engine, template, saveState, provider, changes };
  }

  it.each([
    ['a value the template now gives as NoEcho', SECRET],
    ['no secret', 'plain'],
  ])('with %s', async (_label, stored) => {
    const { engine, template, saveState, provider } = buildEngine(stored);
    await expect(engine.deploy(STACK, template)).rejects.toThrow(/Fail/);
    expect(provider.update).toHaveBeenCalledTimes(2);

    const saved = (saveState.mock.calls.at(-1)![2] as StackState).resources['Fn']!;
    const pops = journal.filter(([name]) => name === 'popRollbackJournalSegment');
    expect(pops).toHaveLength(1);
    const digest = (pops[0]![6] as Record<string, string> | undefined)?.['Fn'];
    // A record that is saved masked has none.
    expect(digest).toBe(restoredFingerprint(saved));
    expect(digest === undefined).toBe(stored === SECRET);
    expect(JSON.stringify([saveState.mock.calls, journal])).not.toContain(SECRET);
  });

  it('hands the journal the records as state saves them, for the ids no op wrote', async () => {
    const { engine, template, changes } = buildEngine(SECRET);
    changes.set('Fn', { ...changes.get('Fn')!, changeType: 'NO_CHANGE', propertyChanges: [] });
    await expect(engine.deploy(STACK, template)).rejects.toThrow(/Fail/);

    const append = journal.find(([name]) => name === 'appendRollbackJournalSegment')!;
    // Nothing of Fn's is journaled; another op's `reads` may name the logical id.
    expect(JSON.stringify(append[3], (key, value) => (key === 'reads' ? undefined : value))).not.toContain('"Fn"');
    const saved = (append[5] as () => Record<string, ResourceState>)();
    expect(saved['Fn']!.physicalId).toBe('fn-old');
    expect(JSON.stringify(saved)).not.toContain(SECRET);
    expect(restoredFingerprint(saved['Fn']!)).toBeUndefined();
  });

  it('hands them over from a nested stack with nothing to change', async () => {
    const { engine, template, changes, provider } = buildEngine('plain', true);
    changes.delete('Fail');
    delete template.Resources['Fail'];
    changes.set('Fn', { ...changes.get('Fn')!, changeType: 'NO_CHANGE', propertyChanges: [] });
    await engine.deploy(STACK, template);
    expect(provider.update).not.toHaveBeenCalled();

    const append = journal.find(([name]) => name === 'appendRollbackJournalSegment')!;
    const saved = (append[5] as () => Record<string, ResourceState>)();
    expect(saved['Fn']!.properties).toEqual(fnProps('fn-old', 'plain'));
  });
});
