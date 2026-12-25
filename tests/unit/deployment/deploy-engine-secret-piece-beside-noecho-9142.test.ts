/** What a deploy does with a piece of a secret beside a `NoEcho` parameter in one property. */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => fns };
  return { getLogger: () => fns };
});
const ssmReads = vi.hoisted((): string[] => []);
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    ssm: {
      send: async (command: { input: { Name: string } }) => {
        ssmReads.push(command.input.Name);
        return { Parameter: { Value: 'first-second-third', Type: 'SecureString' } };
      },
    },
  }),
}));
vi.mock('@aws-sdk/client-kms', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  KMSClient: class {
    async send(): Promise<unknown> {
      throw Object.assign(new Error('no key'), { name: 'NotFoundException' });
    }
    destroy(): void {}
  },
}));
vi.mock('../../../src/deployment/noecho-mac-key.js', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  ensureNoEchoMacKeyForDeploy: async () => ({ status: 'failed' as const }),
}));

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { clearRecordedSecretExpressions } from '../../../src/deployment/secret-redaction/mask-only.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';

const piece = (index: number): unknown => ({
  'Fn::Select': [index, { 'Fn::Split': ['-', '{{resolve:ssm-secure:/app/pw}}'] }],
});

const PRODUCER = {
  stackName: 'Producer',
  region: 'us-east-1',
  version: 16,
  lastModified: 0,
  resources: {},
  outputs: { Res: 'arn-1' },
} as unknown as StackState;

function harness() {
  let state: StackState | null = null;
  let live: Record<string, unknown> = {};
  const provider = {
    create: vi.fn(async (_id: string, _type: string, properties: Record<string, unknown>) => {
      live = structuredClone(properties);
      return { physicalId: `r-${provider.create.mock.calls.length}`, attributes: {} };
    }),
    update: vi.fn(
      async (_id: string, physicalId: string, _type: string, properties: Record<string, unknown>) => {
        live = structuredClone(properties);
        return { physicalId, attributes: {} };
      }
    ),
    delete: vi.fn(),
    getAttribute: vi.fn(),
    readCurrentState: vi.fn(async () => structuredClone(live)),
  };
  const producerReads: string[] = [];
  const readsAtPlan: number[] = [];
  const ssmReadsAtPlan: number[] = [];
  const plans: Array<ResourceChange | undefined> = [];
  class RecordingDiff extends DiffCalculator {
    override async calculateDiff(
      ...args: Parameters<DiffCalculator['calculateDiff']>
    ): ReturnType<DiffCalculator['calculateDiff']> {
      const before = producerReads.length;
      const ssmBefore = ssmReads.length;
      const changes = await super.calculateDiff(...args);
      readsAtPlan.push(producerReads.length - before);
      ssmReadsAtPlan.push(ssmReads.length - ssmBefore);
      plans.push(structuredClone(changes.get('R')));
      return changes;
    }
  }
  const deploy = async (type: string, properties: Record<string, unknown>, password: string) => {
    clearRecordedSecretExpressions(); // as a new process
    const engine = new DeployEngine(
      {
        getState: vi.fn(async (name: string) => {
          if (name === 'Producer') {
            producerReads.push('read');
            return { state: PRODUCER, etag: 'p' };
          }
          return state === null ? null : { state: structuredClone(state), etag: 'e' };
        }),
        saveState: vi.fn(async (_n: string, _r: string, next: StackState) => {
          state = structuredClone(next);
          return 'etag';
        }),
        loadRollbackJournal: vi.fn().mockResolvedValue(null),
        purgeRollbackJournalVersions: vi.fn().mockResolvedValue(undefined),
        rollbackJournalReadAbsent: vi.fn().mockReturnValue(false),
        stackInstanceIdForFirstWrite: vi.fn().mockResolvedValue(undefined),
        warmConnections: vi.fn().mockResolvedValue(undefined),
        appendRollbackJournalSegment: vi.fn(),
        popRollbackJournalSegment: vi.fn(),
        deleteRollbackJournal: vi.fn(),
      } as never,
      { acquireLockWithRetry: vi.fn().mockResolvedValue(true), releaseLock: vi.fn(), listRetiringExports: vi.fn().mockResolvedValue(undefined) } as never,
      {
        buildGraph: vi.fn().mockReturnValue({}),
        getExecutionLevels: vi.fn().mockReturnValue([['R']]),
        getDirectDependencies: vi.fn().mockReturnValue([]),
      } as never,
      new RecordingDiff(),
      {
        getProvider: vi.fn().mockReturnValue(provider),
        getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
        getRegisteredTypes: vi.fn().mockReturnValue([]),
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
      } as never,
      { captureObservedState: false },
      'us-east-1'
    );
    await engine.deploy('s', {
      Parameters: { Password: { Type: 'String', NoEcho: true, Default: password } },
      Resources: { R: { Type: type, Properties: properties } },
    } as CloudFormationTemplate);
    return state!;
  };
  return { deploy, provider, plans, readsAtPlan, ssmReadsAtPlan };
}

beforeEach(() => vi.clearAllMocks());

/** Whether a changed `NoEcho` value alone is applied: never by a replacement the read cannot prove. */
const SHAPES: Array<[string, boolean, (index: number) => Record<string, unknown>]> = [
  [
    'AWS::Lambda::Function',
    true,
    (index) => ({ Environment: { Variables: { PW: { Ref: 'Password' }, PIECE: piece(index) } } }),
  ],
  [
    'AWS::ECS::TaskDefinition',
    false,
    (index) => ({
      ContainerDefinitions: [
        {
          Name: 'c',
          Environment: [
            { Name: 'PW', Value: { Ref: 'Password' } },
            { Name: 'PIECE', Value: piece(index) },
          ],
        },
      ],
    }),
  ],
];

describe.each(SHAPES)('%s', (type, appliesNoEchoAlone, properties) => {
  it.each([0, 1])('sends piece %i again only after a change', async (index) => {
    const { deploy, provider, plans } = harness();
    const created = await deploy(type, properties(index), 'password-one');
    expect(JSON.stringify(created)).not.toMatch(/password-one|first|second|third/);

    const again = await deploy(type, properties(index), 'password-one');
    expect(provider.create).toHaveBeenCalledTimes(1);
    expect(provider.update).not.toHaveBeenCalled();
    expect(again.resources['R']!.properties).toEqual(created.resources['R']!.properties);
    // The plan rechecks the NoEcho value only: a row of its own would be a false update.
    for (const row of plans[1]!.propertyChanges ?? []) expect(row.noEchoPromoted).toBe(true);

    const sent = () => provider.create.mock.calls.length + provider.update.mock.calls.length;
    await deploy(type, properties(index), 'password-two');
    const afterNoEcho = appliesNoEchoAlone ? 2 : 1;
    expect(sent()).toBe(afterNoEcho);

    await deploy(type, properties(2), 'password-two');
    expect(sent()).toBe(afterNoEcho + 1);
  });
});

describe('a lookup beside a piece of a secret', () => {
  const READ = { 'Fn::GetStackOutput': { StackName: 'Producer', OutputName: 'Res' } };
  const HIDDEN = { Ref: 'Password' };

  // The numbers are the reads of the same plan with the property resolved whole.
  it.each<[string, Record<string, unknown>, number]>([
    ['before the piece', { A: READ, B: piece(1), C: HIDDEN }, 2],
    ['after the piece', { A: piece(1), B: READ, C: HIDDEN }, 1],
    ['before two nested pieces', { A: READ, B: piece(1), C: piece(2) }, 2],
    ['twice', { A: READ, B: piece(1), C: READ, D: HIDDEN }, 3],
  ])('is read no more often by the plan of an unchanged deploy: %s', async (_, variables, most) => {
    const { deploy, provider, plans, readsAtPlan } = harness();
    const properties = { Environment: { Variables: variables } };
    await deploy('AWS::Lambda::Function', properties, 'password-one');
    await deploy('AWS::Lambda::Function', properties, 'password-one');
    expect(readsAtPlan[1]).toBeLessThanOrEqual(most);
    expect(provider.update).not.toHaveBeenCalled();
    for (const row of plans[1]!.propertyChanges ?? []) expect(row.noEchoPromoted).toBe(true);
  });
});

describe('a piece of an SSM parameter after a piece that does not resolve in a comparison', () => {
  const secure = { 'Fn::Select': [0, { 'Fn::Split': ['-', '{{resolve:ssm:/pw}}'] }] };
  const entry = (Name: string, Value: unknown) => ({ Name, Value });
  const ecs = (...containers: unknown[]) => ({ ContainerDefinitions: containers });
  const lambda = (Variables: unknown) => ({ Environment: { Variables } });

  // The last two columns are what resolving the property whole gives.
  it.each<[string, string, Record<string, unknown>, boolean, number]>([
    ['the next list item', 'AWS::ECS::TaskDefinition', ecs({ Name: 'c', Environment: [entry('A', piece(1)), entry('B', secure)] }), true, 1],
    ['a list item before it', 'AWS::ECS::TaskDefinition', ecs({ Name: 'c', Environment: [entry('A', secure), entry('B', piece(1))] }), true, 1],
    ['the next map member', 'AWS::Lambda::Function', lambda({ A: piece(1), B: secure }), false, 0],
    ['a map member before it', 'AWS::Lambda::Function', lambda({ A: secure, B: piece(1) }), true, 1],
    ['another item of an outer list', 'AWS::ECS::TaskDefinition', ecs({ Name: 'c', Environment: [entry('A', piece(1))] }, { Name: 'd', Environment: [entry('B', secure)] }), true, 1],
    ['the map member after a list', 'AWS::ECS::TaskDefinition', ecs({ Environment: [entry('A', piece(1))], Name: 'c', Secrets: [entry('B', secure)] }), false, 0],
    ['the same map in a list', 'AWS::ECS::TaskDefinition', ecs({ Name: 'c', Environment: [{ Name: piece(1), Value: secure }] }), false, 0],
  ])('%s', async (_, type, properties, unchanged, reads) => {
    const { deploy, provider, plans, ssmReadsAtPlan } = harness();
    await deploy(type, properties, 'password-one');
    await deploy(type, properties, 'password-one');
    expect(ssmReadsAtPlan[1]).toBe(reads);
    expect(plans[1]!.changeType === 'NO_CHANGE').toBe(unchanged);
  });
});
