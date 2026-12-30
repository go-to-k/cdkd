/**
 * go-to-k/cdkd#7524, the deploy side, through the real `DeployEngine` and
 * `DiffCalculator`: a deploy that SUCCEEDS over a rollback journal names every
 * segment of it in the save that ends the deploy (`supersededJournalSegments`),
 * before the journal delete, so a delete that never runs (a kill) or fails
 * leaves nothing `cdkd rollback` replays. A deploy that FAILS never stamps: the
 * older segments stay the rollback's to replay.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const logged = vi.hoisted(() => ({ info: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn((m: unknown) => logged.info.push(String(m))),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

const SSM = 'AWS::SSM::Parameter';
const STACK = 'Stamp7524';
const REGION = 'us-east-1';

/** The failed deploy's segment the journal still holds. */
const SEGMENT = {
  timestamp: 1000,
  runId: 'run-failed',
  reason: 'no-rollback-failure',
  initialDeploy: false,
  operations: [
    {
      logicalId: 'P',
      changeType: 'CREATE',
      resourceType: SSM,
      physicalId: 'p-phys',
      properties: { Type: 'String', Value: 'v1' },
      provisionedBy: 'sdk',
    },
  ],
};

const record = (value: string, stamp?: StackState['supersededJournalSegments']): StackState => ({
  version: STATE_SCHEMA_VERSION_CURRENT,
  region: REGION,
  stackName: STACK,
  resources: {
    P: {
      physicalId: 'p-phys',
      resourceType: SSM,
      properties: { Type: 'String', Value: value },
      observedProperties: { Type: 'String', Value: value },
      attributes: {},
      dependencies: [],
      provisionedBy: 'sdk',
    },
  },
  outputs: {},
  exportNames: [],
  ...(stamp !== undefined && { supersededJournalSegments: stamp }),
  lastModified: 0,
});

const template = (value: string): CloudFormationTemplate =>
  ({
    Resources: { P: { Type: SSM, Properties: { Type: 'String', Value: value } } },
  }) as unknown as CloudFormationTemplate;

let backend: Record<string, ReturnType<typeof vi.fn>>;
let provider: Record<string, ReturnType<typeof vi.fn>>;

function deploy(
  state: StackState,
  tpl: CloudFormationTemplate,
  journal: unknown,
  options: Record<string, unknown> = {}
): Promise<unknown> {
  backend['getState']!.mockResolvedValue({ state, etag: 'etag-old' });
  backend['loadRollbackJournal']!.mockResolvedValue(journal);
  const engine = new DeployEngine(
    backend as never,
    {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      listRetiringExports: vi.fn(async () => undefined),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    } as never,
    {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([['P']]),
      getDirectDependencies: vi.fn().mockReturnValue([]),
    } as never,
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    { dryRun: false, ...options },
    REGION
  );
  return engine.deploy(STACK, tpl);
}

const savedRecords = (): StackState[] =>
  backend['saveState']!.mock.calls.map((c) => c[2] as StackState);

const journalOf = (...segments: unknown[]) => ({
  journalVersion: 1,
  stackName: STACK,
  region: REGION,
  segments,
});

describe('a successful deploy names the journal segments it superseded (go-to-k/cdkd#7524)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    logged.info.length = 0;
    backend = {
      getState: vi.fn(),
      listStacks: vi.fn().mockResolvedValue([{ stackName: STACK, region: REGION }]),
      saveState: vi.fn().mockResolvedValue('etag-new'),
      loadRollbackJournal: vi.fn(),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi.fn().mockResolvedValue(undefined),
      // The delete after the success fails (#7524's second path).
      deleteRollbackJournal: vi.fn().mockResolvedValue(false),
      markRollbackJournalSuperseded: vi.fn().mockResolvedValue(undefined),
    };
    provider = {
      create: vi.fn(),
      update: vi.fn().mockResolvedValue({ physicalId: 'p-phys', attributes: {} }),
      delete: vi.fn(),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn().mockResolvedValue(undefined),
    };
  });

  it('the change path: the final save names the segment, before the journal delete', async () => {
    await expect(deploy(record('v1'), template('v2'), journalOf(SEGMENT))).resolves.toBeDefined();

    expect(provider['update']).toHaveBeenCalledTimes(1);
    const last = savedRecords().at(-1)!;
    expect(last.resources['P']!.properties).toEqual({ Type: 'String', Value: 'v2' });
    expect(last.supersededJournalSegments).toEqual([{ timestamp: 1000, runId: 'run-failed' }]);
    // The save landed before the delete was tried.
    expect(backend['saveState']!.mock.invocationCallOrder.at(-1)!).toBeLessThan(
      backend['deleteRollbackJournal']!.mock.invocationCallOrder[0]!
    );
  });

  it('the no-change path: a journal with an unnamed segment costs one save, which names it', async () => {
    await deploy(record('v1'), template('v1'), journalOf(SEGMENT));

    expect(provider['update']).not.toHaveBeenCalled();
    expect(backend['saveState']).toHaveBeenCalledTimes(1);
    expect(savedRecords()[0]!.supersededJournalSegments).toEqual([
      { timestamp: 1000, runId: 'run-failed' },
    ]);
  });

  describe('an id a segment goes back to by its record alone (#9713)', () => {
    const type = 'Custom::Tenant';
    const copy = (physicalId: string) => ({ physicalId, resourceType: type, properties: { Of: physicalId } });
    const owing = () =>
      ({
        ...record('v1'),
        supersededResources: [{ logicalId: 'T', supersededAt: 1, state: copy('t-1') }],
      }) as StackState;
    const moved = journalOf({
      ...SEGMENT,
      operations: [
        {
          logicalId: 'T',
          changeType: 'UPDATE',
          resourceType: type,
          physicalId: 't-2',
          properties: { Of: 't-2' },
          previousState: copy('t-1'),
          wasReplaced: true,
          oldPhysicalIdLeftForCleanup: true,
        },
      ],
    });
    const etagsSent = () =>
      backend['saveState']!.mock.calls.map((c) => (c[3] as { expectedEtag?: string }).expectedEtag);

    it('the no-change path names the segment before it deletes the id, and saves on from there', async () => {
      let stampedAtDelete: unknown;
      provider['delete']!.mockImplementation(async () => {
        stampedAtDelete = savedRecords().at(-1)?.supersededJournalSegments;
        return undefined;
      });
      backend['saveState']!.mockResolvedValueOnce('etag-stamp');
      await deploy(owing(), template('v1'), moved);
      expect(provider['delete']).toHaveBeenCalledTimes(1);
      expect(stampedAtDelete).toEqual([{ timestamp: 1000, runId: 'run-failed' }]);
      expect(savedRecords().at(-1)!.supersededResources ?? []).toEqual([]);
      expect(etagsSent()).toEqual(['etag-old', 'etag-stamp']);
    });

    it('a save that landed but lost its answer is saved over, and the id is deleted', async () => {
      backend['readOwnStateWrite'] = vi.fn(async () => ({ kind: 'own', etag: 'etag-own' }));
      backend['saveState']!.mockRejectedValueOnce(new Error('PreconditionFailed'));
      await deploy(owing(), template('v1'), moved);
      expect(etagsSent().slice(0, 2)).toEqual(['etag-old', 'etag-own']);
      expect(provider['delete']).toHaveBeenCalledTimes(1);
    });

    it('a save that fails deletes nothing, and the deploy goes on', async () => {
      backend['readOwnStateWrite'] = vi.fn(async () => ({ kind: 'foreign' }));
      backend['stackRef'] = vi.fn(() => STACK);
      backend['saveState']!.mockRejectedValue(new Error('AccessDenied'));
      await deploy(owing(), template('v1'), moved);
      expect(provider['delete']).not.toHaveBeenCalled();
    });

    it.each(['v1', 'v2'])('a nested child never does (template value %s)', async (value) => {
      await deploy(owing(), template(value), moved, {
        parentStackInfo: { parentStack: 'Root', parentLogicalId: 'Child', parentRegion: REGION },
      }).catch(() => undefined);
      expect(savedRecords().length).toBeGreaterThan(0);
      expect(savedRecords().filter((r) => r.supersededJournalSegments !== undefined)).toEqual([]);
    });
  });

  it('the no-change path writes nothing for an already named segment or no journal', async () => {
    await deploy(record('v1', [{ timestamp: 1000, runId: 'run-failed' }]), template('v1'), journalOf(SEGMENT));
    expect(backend['saveState']).not.toHaveBeenCalled();

    vi.clearAllMocks();
    await deploy(record('v1'), template('v1'), null);
    expect(backend['saveState']).not.toHaveBeenCalled();
  });

  it('a failed deploy never stamps: its saves carry the record stamp as it was', async () => {
    provider['update']!.mockRejectedValue(new Error('boom'));
    const earlier = [{ timestamp: 1 }];

    await expect(
      deploy(record('v1', earlier), template('v2'), journalOf(SEGMENT), { noRollback: true })
    ).rejects.toThrow();

    expect(savedRecords().length).toBeGreaterThan(0);
    for (const saved of savedRecords()) expect(saved.supersededJournalSegments).toEqual(earlier);
  });

  it.each([
    ['change', 'v2'],
    ['no-change', 'v1'],
  ])('the %s path REPLACES a carried stamp with the segments read now', async (_path, value) => {
    await deploy(record('v1', [{ timestamp: 1 }]), template(value), journalOf(SEGMENT));

    expect(savedRecords().at(-1)!.supersededJournalSegments).toEqual([
      { timestamp: 1000, runId: 'run-failed' },
    ]);
  });

  it('the change path drops the stamp when no journal was there', async () => {
    await deploy(record('v1', [{ timestamp: 1 }]), template('v2'), null);

    expect(Object.hasOwn(savedRecords().at(-1)!, 'supersededJournalSegments')).toBe(false);
  });

  it('a nested child never stamps: its parent may still replay its older segments', async () => {
    await deploy(record('v1'), template('v2'), journalOf(SEGMENT), {
      parentStackInfo: { parentStack: 'Root', parentLogicalId: 'Child', parentRegion: REGION },
    }).catch(() => undefined);

    expect(savedRecords().length).toBeGreaterThan(0);
    for (const saved of savedRecords()) {
      expect(Object.hasOwn(saved, 'supersededJournalSegments')).toBe(false);
    }
  });

  it('the deploy-start note for a fully superseded journal gives no "Revert it with" advice', async () => {
    await deploy(
      record('v1', [{ timestamp: 1000, runId: 'run-failed' }]),
      template('v1'),
      journalOf(SEGMENT)
    );
    expect(logged.info.some((l) => l.includes('outlived a later successful deploy'))).toBe(true);
    expect(logged.info.some((l) => l.includes('Revert it with'))).toBe(false);

    // One unnamed segment beside it: the usual advice.
    logged.info.length = 0;
    await deploy(
      record('v1', [{ timestamp: 1000, runId: 'run-failed' }]),
      template('v1'),
      journalOf(SEGMENT, { ...SEGMENT, timestamp: 2000, runId: 'run-later' })
    );
    expect(logged.info.some((l) => l.includes('Revert it with'))).toBe(true);
    expect(logged.info.some((l) => l.includes('outlived'))).toBe(false);
  });
});
