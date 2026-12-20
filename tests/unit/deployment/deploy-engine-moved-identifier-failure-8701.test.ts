/**
 * go-to-k/cdkd#8701, through the real `DeployEngine`: a Cloud Control update
 * whose send moved a record set's identifier (#8695) and that then failed
 * (a #7099 escalation, the #8098 bound) is recorded at the MOVED identifier,
 * with the identifier fields it sent, in state and in the failed op's journal
 * entry. Kept at the old one, the record addressed nothing: `--revert-failed`,
 * drift and destroy hit NotFound.
 */
import { describe, it, expect, vi } from 'vite-plus/test';

const log = vi.hoisted(() => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: (): unknown => fns,
  };
  return fns;
});
vi.mock('../../../src/utils/logger.js', () => ({ getLogger: () => log }));
vi.mock('../../../src/utils/aws-clients.js', () => {
  const clients = (region: string): Record<string, unknown> => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    credentialConfig: {},
    config: { region: () => Promise.resolve(region) },
    withRegion: (target: string) => clients(target),
  });
  return { getAwsClients: () => clients('us-east-1') };
});
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn(() => ({
      send: () => Promise.reject(new Error('DescribeType unavailable in this test')),
    })),
  };
});
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import {
  markMovedIdentifier,
  movedIdentifierOf,
  recordAfterMovedFailure,
} from '../../../src/provisioning/cloud-control/moved-identifier.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const TYPE = 'AWS::Route53::RecordSet';
const ZONE = 'Z0000000000000000001';
const NAME = 'w.e8701.example.com.';
const SIMPLE = { HostedZoneId: ZONE, Name: NAME, Type: 'A', TTL: '60', ResourceRecords: ['192.0.2.1'] };
const WEIGHTED = { ...SIMPLE, SetIdentifier: 'w1', Weight: 10 };
const OLD_ID = `${NAME}|${ZONE}|A|w1`;
const MOVED_ID = `${NAME}|${ZONE}|A|`;

/** As Cloud Control's `update()` throws one: the raw error marked, wrapped. */
const movedThenFailed = (mark: boolean, movedTo = MOVED_ID): Error => {
  const raw = new Error('Cloud Control reported success but TTL still holds its previous value');
  if (mark) markMovedIdentifier(raw, 'RW', TYPE, movedTo);
  return markNonRetryable(new ProvisioningError('Failed to update resource RW', TYPE, 'RW', OLD_ID, raw));
};

/** go-to-k/cdkd#8704: an SDK record the deploy moves onto Cloud Control (#6976). */
interface SdkMove {
  recordedId: string;
  desired: Record<string, unknown>;
  movedTo: string;
}

async function deploy(mark: boolean, sdkMove?: SdkMove) {
  const segments: Array<Record<string, unknown>> = [];
  const provider = {
    create: vi.fn(),
    update: vi.fn(async () => {
      throw movedThenFailed(mark, sdkMove?.movedTo);
    }),
    delete: vi.fn(),
    getAttribute: vi.fn(),
  };
  const state: StackState = {
    version: 15,
    stackName: 's',
    region: 'us-east-1',
    resources: {
      RW: {
        physicalId: sdkMove?.recordedId ?? OLD_ID,
        resourceType: TYPE,
        provisionedBy: sdkMove === undefined ? 'cc-api' : 'sdk',
        properties: WEIGHTED,
        attributes: {},
        dependencies: [],
      } as ResourceState,
    },
    outputs: {},
    lastModified: 0,
  } as StackState;
  const saves: StackState[] = [];
  const engine = new DeployEngine(
    {
      getState: vi.fn(async () => ({ state, etag: 'e0' })),
      saveState: vi.fn(async (_s: string, _r: string, saved: StackState) => {
        saves.push(JSON.parse(JSON.stringify(saved)) as StackState);
        return 'etag';
      }),
      getStateIfExists: vi.fn(async () => ({ state, etag: 'e0' })),
      loadRollbackJournal: vi.fn().mockResolvedValue(null),
      purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
      rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
      warmConnections: vi.fn().mockResolvedValue(undefined),
      appendRollbackJournalSegment: vi.fn(async (_s: string, _r: string, segment: unknown) => {
        segments.push(JSON.parse(JSON.stringify(segment)) as Record<string, unknown>);
      }),
      popRollbackJournalSegment: vi.fn(),
      deleteRollbackJournal: vi.fn(),
      rewriteRollbackJournalFailedOperations: vi.fn(),
    } as never,
    { acquireLockWithRetry: vi.fn().mockResolvedValue(true), releaseLock: vi.fn() } as never,
    {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([['RW']]),
      getDirectDependencies: vi.fn(() => []),
    } as never,
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'cc-api' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    } as never,
    { dryRun: false, noRollback: true },
    'us-east-1'
  );
  const template = {
    Resources: { RW: { Type: TYPE, Properties: sdkMove?.desired ?? { ...SIMPLE, TTL: '300' } } },
  } as CloudFormationTemplate;
  let thrown: unknown;
  await engine.deploy('s', template).catch((e: unknown) => {
    thrown = e;
  });
  const failedOps = segments.flatMap(
    (s) => (s['failedOperations'] as Array<Record<string, unknown>> | undefined) ?? []
  );
  return { thrown, provider, saved: saves.at(-1), failedOps };
}

describe('a failed update that moved the identifier (go-to-k/cdkd#8701)', () => {
  it('records the moved identifier and the identifier fields it sent', async () => {
    const run = await deploy(true);
    expect(run.thrown).toBeDefined();
    expect(run.provider.update).toHaveBeenCalled();
    const rw = run.saved?.resources['RW'];
    expect(rw?.physicalId).toBe(MOVED_ID);
    expect(rw?.properties).not.toHaveProperty('SetIdentifier');
    // Every other property keeps the previous value (the update failed).
    expect(rw?.properties?.['TTL']).toBe('60');
    expect(run.failedOps.find((op) => op['logicalId'] === 'RW')?.['physicalId']).toBe(MOVED_ID);
  });

  it('an unmarked failure keeps the old identifier', async () => {
    const run = await deploy(false);
    expect(run.saved?.resources['RW']?.physicalId).toBe(OLD_ID);
  });
});

describe('the mark (go-to-k/cdkd#8701)', () => {
  it('is read through the wrapper, for its own logical id and type only', () => {
    const error = movedThenFailed(true);
    expect(movedIdentifierOf(error, 'RW', TYPE)).toBe(MOVED_ID);
    expect(movedIdentifierOf(error, 'Other', TYPE)).toBeUndefined();
    expect(movedIdentifierOf(movedThenFailed(false), 'RW', TYPE)).toBeUndefined();
  });

  it('recordAfterMovedFailure leaves an unmarked failure record as it is', () => {
    const record = { physicalId: OLD_ID, resourceType: TYPE, properties: WEIGHTED } as ResourceState;
    expect(recordAfterMovedFailure(record, movedThenFailed(false), 'RW', SIMPLE)).toBe(record);
  });

  it('recordAfterMovedFailure re-forms an SDK record (reverted through Cloud Control) in its own id form (#8704)', () => {
    const record = {
      physicalId: `${ZONE}|${NAME}|A`,
      resourceType: TYPE,
      provisionedBy: 'sdk',
      properties: WEIGHTED,
    } as ResourceState;
    const after = recordAfterMovedFailure(record, movedThenFailed(true), 'RW', SIMPLE);
    expect(after.physicalId).toBe(`${ZONE}|${NAME}|A`);
    expect(after.provisionedBy).toBe('sdk');
    expect(after.properties).not.toHaveProperty('SetIdentifier');
    expect(after.properties?.['Weight']).toBe(10);
  });

  it('recordAfterMovedFailure keeps an SDK id it cannot place, with the sent identifier fields (#8704)', () => {
    // A CloudFormation-imported record set's scalar id (the record name).
    const record = {
      physicalId: NAME,
      resourceType: TYPE,
      provisionedBy: 'sdk',
      properties: WEIGHTED,
    } as ResourceState;
    const scalarLeft = recordAfterMovedFailure(record, movedThenFailed(true), 'RW', SIMPLE);
    expect(scalarLeft.physicalId).toBe(NAME);
    expect(scalarLeft.properties).not.toHaveProperty('SetIdentifier');
    // One whose name carries `|` parses as a composite it is not (#3890): not placed.
    const piped = 'x|y|z.e8701.example.com.';
    const pipedRecord = {
      ...record,
      physicalId: piped,
      properties: { ...WEIGHTED, Name: piped },
    } as ResourceState;
    expect(
      recordAfterMovedFailure(pipedRecord, movedThenFailed(true), 'RW', { ...SIMPLE, Name: piped })
        .physicalId
    ).toBe(piped);
  });
});

describe('a failed SDK-to-Cloud Control move that moved the identifier (go-to-k/cdkd#8704)', () => {
  const RENAMED = 'w2.e8701.example.com.';
  const sdkMove: SdkMove = {
    recordedId: `${ZONE}|${NAME}|A`,
    desired: { ...WEIGHTED, Name: RENAMED, Type: 'TXT', ResourceRecords: ['"x"'], TTL: '300' },
    movedTo: `${RENAMED}|${ZONE}|TXT|w1`,
  };

  it('keeps provisionedBy sdk and records the SDK id at the moved values', async () => {
    const run = await deploy(true, sdkMove);
    expect(run.thrown).toBeDefined();
    // Addressed by the Cloud Control identifier built from the record (#6976).
    expect((run.provider.update.mock.calls[0] as unknown[] | undefined)?.[1]).toBe(OLD_ID);
    const rw = run.saved?.resources['RW'];
    expect(rw?.provisionedBy).toBe('sdk');
    expect(rw?.physicalId).toBe(`${ZONE}|${RENAMED}|TXT`);
    expect(rw?.properties?.['Name']).toBe(RENAMED);
    expect(rw?.properties?.['Type']).toBe('TXT');
    expect(rw?.properties?.['SetIdentifier']).toBe('w1');
    // Every other property keeps the previous value (the update failed).
    expect(rw?.properties?.['TTL']).toBe('60');
    expect(run.failedOps.find((op) => op['logicalId'] === 'RW')?.['physicalId']).toBe(
      `${ZONE}|${RENAMED}|TXT`
    );
  });

  it('an unmarked failure keeps the SDK record as it was', async () => {
    const run = await deploy(false, sdkMove);
    expect(run.saved?.resources['RW']?.physicalId).toBe(`${ZONE}|${NAME}|A`);
    expect(run.saved?.resources['RW']?.properties?.['Name']).toBe(NAME);
  });
});
