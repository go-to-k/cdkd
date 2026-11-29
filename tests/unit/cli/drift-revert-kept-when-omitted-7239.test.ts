/**
 * go-to-k/cdkd#7239: `cdkd drift --revert` leaves out a write-only key the
 * type's handler keeps when a patch omits it, by the rule a deploy's update
 * follows (`getWriteOnlyKeysKeptWhenOmitted`, #6709 / #6822). The revert's
 * previous side is the readback, which holds no write-only key, so the update
 * itself cannot see such a key as unchanged. A Fargate Batch compute
 * environment refused every revert carrying `ReplaceComputeEnvironment`
 * ("can't be updated for Fargate compute environment", measured us-east-1).
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockCloudControlSend = vi.hoisted(() => vi.fn());
const mockCloudFormationSend = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCloudControlSend, config: { region: () => 'us-east-1' } },
    cloudFormation: { send: mockCloudFormationSend },
  }),
}));

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: () =>
    Promise.resolve({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  clearWriteOnlyPropertiesCache,
  getSettledWriteOnlyPropertyPaths,
  getWriteOnlyKeysKeptWhenOmittedOnRevert,
  tryGetTopLevelWriteOnlyProperties,
} from '../../../src/provisioning/write-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import {
  revertWriteOnlyResendNames,
  withDeclaredWriteOnlyValues,
} from '../../../src/cli/commands/drift/revert-write-only.js';
import type { PropertyDrift } from '../../../src/analyzer/drift-calculator.js';

type PatchOp = { op: string; path: string; value?: unknown };

/** The registry schema's lists for the two types (DescribeType, us-east-1). */
const SCHEMAS: Record<string, { writeOnlyProperties: string[]; createOnlyProperties: string[] }> =
  {
    'AWS::Batch::ComputeEnvironment': {
      writeOnlyProperties: [
        '/properties/ComputeResources/UpdateToLatestImageVersion',
        '/properties/ReplaceComputeEnvironment',
        '/properties/UpdatePolicy',
      ],
      createOnlyProperties: [
        '/properties/ComputeResources/SpotIamFleetRole',
        '/properties/ComputeEnvironmentName',
        '/properties/Tags',
        '/properties/Type',
      ],
    },
    'AWS::Lambda::Function': {
      writeOnlyProperties: [
        '/properties/Code',
        '/properties/Code/ImageUri',
        '/properties/Code/S3Bucket',
        '/properties/Code/S3Key',
        '/properties/Code/S3ObjectVersion',
        '/properties/Code/ZipFile',
      ],
      createOnlyProperties: ['/properties/FunctionName'],
    },
  };

function sentPatch(): PatchOp[] {
  const call = mockCloudControlSend.mock.calls.find(
    (c) => c[0]?.constructor?.name === 'UpdateResourceCommand'
  );
  expect(call).toBeDefined();
  return JSON.parse((call![0] as { input: { PatchDocument: string } }).input.PatchDocument);
}

/** What `runRevert` does for one drifted Cloud Control routed record. */
async function revert(
  type: string,
  declared: Record<string, unknown>,
  readback: Record<string, unknown>,
  changes: PropertyDrift[]
): Promise<{ names: string[]; patch: PatchOp[] }> {
  const names = revertWriteOnlyResendNames(
    type,
    declared,
    await tryGetTopLevelWriteOnlyProperties(type),
    { awsProperties: readback, changes }
  );
  // `buildRevertNewProperties` on an observed baseline: the readback with
  // each drifted top-level key taken whole from the baseline.
  const send: Record<string, unknown> = { ...readback };
  for (const change of changes) {
    const key = change.path.split('.', 1)[0]!;
    send[key] = declared[key];
  }
  const bag = withDeclaredWriteOnlyValues(
    send,
    declared,
    names,
    getSettledWriteOnlyPropertyPaths(type)
  ).properties;
  await new CloudControlProvider().update('R', 'phys-1', type, bag, readback, {
    desiredFromAwsReadback: true,
  });
  return { names, patch: sentPatch() };
}

beforeEach(() => {
  vi.clearAllMocks();
  clearWriteOnlyPropertiesCache();
  clearCreateOnlyPropertiesCache();
  clearReadOnlyPropertiesCache();
  mockCloudFormationSend.mockImplementation((cmd: { input: { TypeName: string } }) =>
    Promise.resolve({ Schema: JSON.stringify(SCHEMAS[cmd.input.TypeName] ?? {}) })
  );
  mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
    const name = cmd.constructor.name;
    if (name === 'UpdateResourceCommand') {
      return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
    }
    if (name === 'GetResourceRequestStatusCommand') {
      return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'phys-1' } });
    }
    return Promise.resolve({});
  });
});

const BATCH = 'AWS::Batch::ComputeEnvironment';

/** A CDK-default `batch.FargateComputeEnvironment`, as the record holds it. */
function batchTemplate(type: string): Record<string, unknown> {
  return {
    ComputeResources: {
      MaxvCpus: 4,
      SecurityGroupIds: ['sg-1'],
      Subnets: ['subnet-1', 'subnet-2'],
      Type: type,
    },
    ReplaceComputeEnvironment: false,
    State: 'ENABLED',
    Type: 'managed',
    UpdatePolicy: {},
  };
}

/** The Cloud Control read model after `maxvCpus` was set to 6 out of band. */
function batchReadback(type: string): Record<string, unknown> {
  return {
    Type: 'MANAGED',
    ServiceRole: 'arn:aws:iam::123456789012:role/aws-service-role/batch.amazonaws.com/X',
    ComputeEnvironmentName: 'ce-1',
    ComputeResources: {
      Subnets: ['subnet-1', 'subnet-2'],
      Type: type,
      MaxvCpus: 6,
      CapacityTags: {},
      InstanceTypes: [],
      Ec2Configuration: [],
      SecurityGroupIds: ['sg-1'],
    },
    State: 'ENABLED',
    ComputeEnvironmentArn: 'arn:aws:batch:us-east-1:123456789012:compute-environment/ce-1',
  };
}

const MAXV_DRIFT: PropertyDrift[] = [
  { path: 'ComputeResources.MaxvCpus', stateValue: 4, awsValue: 6 },
];

describe('drift --revert of a write-only key the handler keeps when omitted (go-to-k/cdkd#7239)', () => {
  it.each(['FARGATE', 'FARGATE_SPOT'])(
    'a %s Batch compute environment sends neither ReplaceComputeEnvironment nor UpdatePolicy',
    async (type) => {
      const { names, patch } = await revert(
        BATCH,
        batchTemplate(type),
        batchReadback(type),
        MAXV_DRIFT
      );
      expect(names).toEqual(['ComputeResources']);
      expect(patch.map((op) => op.path)).toEqual(['/ComputeResources']);
      expect(patch[0]).toMatchObject({
        op: 'add',
        value: expect.objectContaining({ MaxvCpus: 4, Type: type }),
      });
    }
  );

  it('an EC2 Batch compute environment still sends both beside its ComputeResources, as a deploy does (go-to-k/cdkd#6822)', async () => {
    const { names, patch } = await revert(
      BATCH,
      batchTemplate('EC2'),
      batchReadback('EC2'),
      MAXV_DRIFT
    );
    expect(names).toEqual(['ComputeResources', 'ReplaceComputeEnvironment', 'UpdatePolicy']);
    const paths = patch.map((op) => op.path);
    expect(paths).toContain('/ReplaceComputeEnvironment');
    expect(paths).toContain('/UpdatePolicy');
  });

  const LAMBDA = 'AWS::Lambda::Function';
  const lambdaTemplate = {
    Code: { ZipFile: 'exports.handler = async () => 1;' },
    Handler: 'index.handler',
    Runtime: 'nodejs20.x',
    Timeout: 3,
    Architectures: ['x86_64'],
  };
  const lambdaReadback = {
    Handler: 'index.handler',
    Runtime: 'nodejs20.x',
    Timeout: 9,
    Architectures: ['x86_64'],
  };

  it("a Lambda function's revert of another property leaves Code out, as a deploy does (go-to-k/cdkd#6709)", async () => {
    const { names, patch } = await revert(LAMBDA, lambdaTemplate, lambdaReadback, [
      { path: 'Timeout', stateValue: 3, awsValue: 9 },
    ]);
    expect(names).toEqual([]);
    expect(patch).toEqual([{ op: 'replace', path: '/Timeout', value: 3 }]);
  });

  it("a Lambda function's Architectures revert still sends Code, which travels with it", async () => {
    const { names, patch } = await revert(
      LAMBDA,
      lambdaTemplate,
      { ...lambdaReadback, Timeout: 3, Architectures: ['arm64'] },
      [{ path: 'Architectures', stateValue: ['x86_64'], awsValue: ['arm64'] }]
    );
    expect(names).toEqual(['Code']);
    expect(patch).toContainEqual({ op: 'add', path: '/Code', value: lambdaTemplate.Code });
  });

  it('a drifted kept key itself is re-sent: a revert writing it is the update', () => {
    const code = new Set(['Code']);
    expect(
      getWriteOnlyKeysKeptWhenOmittedOnRevert(LAMBDA, lambdaTemplate, lambdaReadback, new Set(), code)
    ).toEqual(code);
    expect(
      getWriteOnlyKeysKeptWhenOmittedOnRevert(LAMBDA, lambdaTemplate, lambdaReadback, code, code)
    ).toEqual(new Set());
  });
});
