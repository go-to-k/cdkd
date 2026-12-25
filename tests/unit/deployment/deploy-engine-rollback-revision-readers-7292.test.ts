/**
 * go-to-k/cdkd#7292: a deploy updates a Batch job definition (a new revision)
 * and a parameter reading its `Ref`, then a later resource fails. The
 * automatic rollback reverts the job definition (another new revision) before
 * the parameter, sends the parameter that revision, and saves the stack
 * outputs with it. Driven through `DeployEngine.deploy` with the REAL
 * `DiffCalculator`, `DagBuilder`, resolver and rollback replay.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import { getLogger } from '../../../src/utils/logger.js';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

const renderer = {
  start: vi.fn(),
  stop: vi.fn(),
  addTask: vi.fn(),
  removeTask: vi.fn(),
  updateTaskLabel: vi.fn(),
  printAbove: (write: () => void) => write(),
};
vi.mock('../../../src/utils/live-renderer.js', () => ({ getLiveRenderer: () => renderer }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: {
      send: () =>
        Promise.reject(
          Object.assign(new Error('not authorized to perform: cloudformation:DescribeType'), {
            name: 'AccessDeniedException',
            $metadata: { httpStatusCode: 403 },
          })
        ),
    },
    sts: { send: () => Promise.resolve({ Account: '123456789012' }) },
  }),
}));

vi.mock('p-limit', () => ({ default: () => <T>(fn: () => T) => fn() }));

const STACK = 'jd-rollback-stack';
const REGION = 'us-east-1';
const JD = 'AWS::Batch::JobDefinition';
const PARAM = 'AWS::SSM::Parameter';
const BASE = 'arn:aws:batch:us-east-1:123456789012:job-definition/hunt-jd';

const jdProps = (command: string) => ({
  JobDefinitionName: 'hunt-jd',
  Type: 'container',
  ContainerProperties: { Image: 'img', Command: ['echo', command] },
});

const template = (fail: boolean): CloudFormationTemplate => ({
  Resources: {
    Jd: { Type: JD, Properties: jdProps('v2') },
    Param: {
      Type: PARAM,
      Properties: { Name: '/hunt/jd-arn', Type: 'String', Value: { Ref: 'Jd' } },
    },
    ...(fail && {
      Failing: {
        Type: 'AWS::SQS::Queue',
        Properties: { QueueName: 'failing' },
        DependsOn: ['Param'],
      },
    }),
  },
  Outputs: { JobDefinitionArn: { Value: { Ref: 'Jd' }, Export: { Name: 'JdArn' } } },
});

function priorState(): StackState {
  const paramProps = { Name: '/hunt/jd-arn', Type: 'String', Value: `${BASE}:3` };
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: REGION,
    stackName: STACK,
    resources: {
      Jd: {
        physicalId: 'hunt-jd',
        resourceType: JD,
        properties: jdProps('v1'),
        observedProperties: jdProps('v1'),
        attributes: { JobDefinitionArn: `${BASE}:3` },
        dependencies: [],
      },
      Param: {
        physicalId: '/hunt/jd-arn',
        resourceType: PARAM,
        properties: paramProps,
        observedProperties: paramProps,
        attributes: {},
        dependencies: ['Jd'],
      },
    },
    outputs: { JobDefinitionArn: `${BASE}:3`, JdArn: `${BASE}:3` },
    exportNames: ['JdArn'],
    lastModified: 0,
  };
}

describe('DeployEngine - a rolled-back job definition update moves its readers (#7292)', () => {
  let provider: Record<string, ReturnType<typeof vi.fn>>;
  let stateBackend: {
    getState: ReturnType<typeof vi.fn>;
    saveState: ReturnType<typeof vi.fn>;
    readOwnStateWrite: ReturnType<typeof vi.fn>;
    stackRef: ReturnType<typeof vi.fn>;
  };
  let revision: number;

  beforeEach(() => {
    (getLogger().warn as ReturnType<typeof vi.fn>).mockClear();
    revision = 3;
    provider = {
      create: vi.fn(async (logicalId: string) => {
        throw Object.assign(new Error(`InvalidAttributeValue: ${logicalId}`), { name: 'InvalidAttributeValue' });
      }),
      // Every job definition update registers the next revision.
      update: vi.fn(async (logicalId: string, physicalId: string) =>
        logicalId === 'Jd'
          ? { physicalId, wasReplaced: false, attributes: { JobDefinitionArn: `${BASE}:${++revision}` } }
          : { physicalId, wasReplaced: false }
      ),
      delete: vi.fn(),
      getAttribute: vi.fn(),
      readCurrentState: vi.fn(() => Promise.resolve(undefined)),
    };
    stateBackend = {
      getState: vi.fn(() => Promise.resolve({ state: priorState(), etag: 'etag-old' })),
      saveState: vi.fn(() => Promise.resolve('etag-new')),
      // go-to-k/cdkd#7523: a retried save finds this process's own write.
      readOwnStateWrite: vi.fn(() => Promise.resolve({ kind: 'own', etag: 'etag-own' })),
      stackRef: vi.fn((stack: string, region: string) => `${stack} (${region})`),
    };
  });

  function makeEngine(): DeployEngine {
    return new DeployEngine(
      stateBackend as never,
      {
        acquireLockWithRetry: () => Promise.resolve(true),
        listRetiringExports: async () => undefined,
        releaseLock: () => Promise.resolve(undefined),
      } as never,
      new DagBuilder(),
      new DiffCalculator(),
      {
        getProvider: () => provider,
        getProviderFor: () => ({ provider, provisionedBy: 'sdk' }),
        getRegisteredTypes: () => [],
        validateResourceTypes: () => undefined,
        validateResourceProperties: () => undefined,
      } as never,
      { dryRun: false },
      REGION,
      {
        updateForStack: () => Promise.resolve(undefined),
        prefetch: () => Promise.resolve(undefined),
        lookup: () => Promise.resolve(null),
        loadCount: 1,
        patchEntry: () => Promise.resolve(undefined),
      } as never
    );
  }

  const paramValues = (): unknown[] =>
    provider.update.mock.calls
      .filter((c) => c[0] === 'Param')
      .map((c) => (c[3] as Record<string, unknown>)['Value']);

  it('ends the parameter, the record and the outputs on the revision the rollback registered', async () => {
    await expect(makeEngine().deploy(STACK, template(true))).rejects.toThrow();
    const order = provider.update.mock.calls.map((c) => c[0]);
    // Forward: Jd then Param; rollback: Jd, then Param.
    expect(order).toEqual(['Jd', 'Param', 'Jd', 'Param']);
    expect(paramValues()).toEqual([`${BASE}:4`, `${BASE}:5`]);
    const saved = stateBackend.saveState.mock.calls.at(-1)![2] as StackState;
    expect(saved.resources['Jd']!.attributes?.['JobDefinitionArn']).toBe(`${BASE}:5`);
    expect(saved.resources['Param']!.properties['Value']).toBe(`${BASE}:5`);
    expect(saved.outputs).toEqual({ JobDefinitionArn: `${BASE}:5`, JdArn: `${BASE}:5` });
    const exportLines = (getLogger().warn as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.includes('moved export'));
    expect(exportLines).toEqual([
      `${STACK}: the rollback moved export JdArn to the current physical id, revision or address; stacks importing it keep the previous one until they are redeployed.`,
    ]);
    // The restored drift baseline holds the moved revision too.
    expect(saved.resources['Param']!.observedProperties?.['Value']).toBe(`${BASE}:5`);
  });

  it('moves the outputs on the post-rollback save retried after an ETag mismatch', async () => {
    let failed = false;
    stateBackend.saveState.mockImplementation((_s: string, _r: string, state: StackState) => {
      const rolledBack = state.resources['Jd']?.attributes?.['JobDefinitionArn'] === `${BASE}:5`;
      if (rolledBack && !failed) {
        failed = true;
        return Promise.reject(new Error('PreconditionFailed'));
      }
      return Promise.resolve('etag-new');
    });
    await expect(makeEngine().deploy(STACK, template(true))).rejects.toThrow();
    expect(failed).toBe(true);
    // The retry ran (the rejected attempt is in the calls too).
    expect(stateBackend.readOwnStateWrite).toHaveBeenCalledTimes(1);
    const saved = stateBackend.saveState.mock.calls.at(-1)![2] as StackState;
    expect(saved.resources['Jd']!.attributes?.['JobDefinitionArn']).toBe(`${BASE}:5`);
    expect(saved.outputs).toEqual({ JobDefinitionArn: `${BASE}:5`, JdArn: `${BASE}:5` });
  });
});
