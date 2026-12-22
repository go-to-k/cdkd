import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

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

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';

const TABLE_TYPE = 'AWS::S3Tables::Table';
const TABLE_COMPOSITE = 'arn:aws:s3tables:us-east-1:123456789012:bucket/b|ns|eeee';

const STACK = 'resolver-context-bag-scope-stack';

function makeState(): StackState {
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName: STACK,
    region: 'us-east-1',
    resources: {
      Tbl: {
        physicalId: TABLE_COMPOSITE,
        resourceType: TABLE_TYPE,
        properties: { TableName: SECRET_MASK },
        attributes: { TableARN: SECRET_MASK },
        dependencies: [],
      },
      Ok: {
        physicalId: 'ok-physical-id',
        resourceType: 'AWS::SSM::Parameter',
        properties: { Name: '/app/token', Type: 'String', Value: SECRET_MASK },
        attributes: {},
        dependencies: [],
      },
    },
    outputs: {},
    lastModified: 0,
  };
}

const TEMPLATE: CloudFormationTemplate = {
  Resources: {
    Tbl: { Type: TABLE_TYPE, Properties: { TableName: 'x' } },
    Ok: {
      Type: 'AWS::SSM::Parameter',
      Properties: { Name: '/app/token', Type: 'String', Value: { Ref: 'Tbl' } },
    },
  },
};

interface Deps {
  calculateDiff: ReturnType<typeof vi.fn>;
  executionLevels?: string[][];
  update?: ReturnType<typeof vi.fn>;
}

function makeEngine(deps: Deps): DeployEngine {
  const provider = {
    create: vi.fn(),
    update: deps.update ?? vi.fn(),
    delete: vi.fn(),
    getAttribute: vi.fn(),
  };
  const engineDeps = [
    {
      getState: vi.fn().mockResolvedValue({ state: makeState(), etag: 'etag-1' }),
      saveState: vi.fn().mockResolvedValue('etag-2'),
    },
    {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    },
    {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue(deps.executionLevels ?? []),
      getDirectDependencies: vi.fn().mockReturnValue([]),
    },
    {
      calculateDiff: deps.calculateDiff,
      hasChanges: vi.fn().mockReturnValue((deps.executionLevels ?? []).length > 0),
      filterByType: vi.fn().mockReturnValue([]),
    },
    {
      getProvider: vi.fn(() => provider),
      getProviderFor: vi.fn(() => ({ provider, provisionedBy: 'sdk' })),
      getRegisteredTypes: vi.fn().mockReturnValue([TABLE_TYPE, 'AWS::SSM::Parameter']),
      validateResourceTypes: vi.fn().mockReturnValue({ unsupported: [], custom: [] }),
      validateResourceProperties: vi.fn().mockReturnValue([]),
    },
  ];
  return new DeployEngine(
    ...(engineDeps as unknown as [never, never, never, never, never]),
    { dryRun: false },
    'us-east-1'
  );
}

describe('the masked-read bag is scoped to contexts that READ it (#2847)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('the DIFF resolution serves the MASK, so an untouched #2274 stack still reports NO_CHANGE', async () => {
    let diffResolved: unknown;
    const calculateDiff = vi.fn(
      async (
        _state: unknown,
        _template: unknown,
        resolve: (value: unknown) => Promise<unknown>
      ) => {
        diffResolved = await resolve({ Ref: 'Tbl' });
        return [];
      }
    );

    await makeEngine({ calculateDiff }).deploy(STACK, TEMPLATE);

    expect(calculateDiff).toHaveBeenCalled();
    expect(diffResolved).toBe(SECRET_MASK);
    expect(diffResolved).not.toBe(TABLE_COMPOSITE);
  });

  it('a PROVISIONING resolution still REFUSES, so the guard is scoped rather than removed', async () => {
    const update = vi.fn();
    const calculateDiff = vi.fn().mockResolvedValue(
      new Map([
        [
          'Ok',
          {
            logicalId: 'Ok',
            changeType: 'UPDATE',
            resourceType: 'AWS::SSM::Parameter',
            desiredProperties: { Name: '/app/token', Type: 'String', Value: { Ref: 'Tbl' } },
            currentProperties: { Name: '/app/token', Type: 'String', Value: SECRET_MASK },
          },
        ],
      ])
    );

    const failure = await makeEngine({ calculateDiff, executionLevels: [['Ok']], update })
      .deploy(STACK, TEMPLATE)
      .then(
        () => undefined,
        (error: unknown) => error as Error & { cause?: Error }
      );

    expect(failure).toBeInstanceOf(Error);
    expect(String(failure?.cause?.message)).toContain('Ref Tbl (state key TableARN)');
    expect(update).not.toHaveBeenCalled();
  });
});
