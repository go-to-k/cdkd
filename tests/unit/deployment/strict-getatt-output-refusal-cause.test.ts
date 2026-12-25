import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import {
  isMarkedNonRetryable,
  isRetryableTransientError,
} from '../../../src/deployment/retryable-errors.js';
import { hasRedactedCause, markNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { IntrinsicResolutionRefusalError } from '../../../src/utils/error-handler.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

/**
 * `deploy()` issues real `cloudformation:DescribeType` calls unless this is mocked; an unlisted
 * type returns `{}` (success).
 */
const CREATE_ONLY_SCHEMAS: Record<string, string[]> = {
  'AWS::SSM::Parameter': ['/properties/Name'],
};

const mockCloudFormationSend = vi.fn((command: { input?: { TypeName?: string } }) => {
  const typeName = command?.input?.TypeName ?? '';
  const createOnlyProperties = CREATE_ONLY_SCHEMAS[typeName];
  return Promise.resolve(
    createOnlyProperties ? { Schema: JSON.stringify({ createOnlyProperties }) } : {}
  );
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: { send: mockCloudFormationSend },
  }),
}));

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

// The logical id embeds the retryable `DependencyViolation` on purpose; the message comes from the
// real resolver so it cannot drift.
const REFUSAL_LOGICAL_ID = 'MyDependencyViolationHandler';

async function realSplitRefusalMessage(): Promise<string> {
  const { IntrinsicFunctionResolver: RealResolver } = await vi.importActual<
    typeof import('../../../src/deployment/intrinsic-function-resolver.js')
  >('../../../src/deployment/intrinsic-function-resolver.js');
  const resolver = new RealResolver();
  try {
    await resolver.resolve(
      { 'Fn::Split': [',', { 'Fn::GetAtt': [REFUSAL_LOGICAL_ID, 'NameServers'] }] },
      {
        resources: {
          [REFUSAL_LOGICAL_ID]: {
            physicalId: 'Z123456789',
            resourceType: 'AWS::Route53::HostedZone',
            properties: {},
            attributes: { NameServers: ['ns-1', 'ns-2', 'ns-3', 'ns-4'] },
            dependencies: [],
          },
        },
        template: {} as CloudFormationTemplate,
      }
    );
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected the real resolveSplit to refuse the list-valued Fn::GetAtt');
}

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  IntrinsicFunctionResolver: vi.fn(() => ({
    getPhysicalIdFallbackCount: vi.fn().mockReturnValue(0),
    resetPhysicalIdFallbackCount: vi.fn(),
    resolve: vi.fn().mockImplementation(async (value: unknown) => {
      if (value === '__aws_denial__' || value === '__transport__') {
        const { awsSdkError } = await import('../_aws-sdk-error.js');
        throw value === '__aws_denial__'
          ? awsSdkError(
              'User: arn:aws:sts::123456789012:assumed-role/Deployer/s is denied ec2:DescribeVpcs',
              'UnauthorizedOperation'
            )
          : new Error('connect ECONNREFUSED 127.0.0.1:443');
      }
      if (value === '__refusal__') {
        throw markNonRetryable(
          new IntrinsicResolutionRefusalError(await realSplitRefusalMessage())
        );
      }
      return value;
    }),
    resolveParameters: vi.fn().mockResolvedValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
  })),
}));

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));

vi.mock('p-limit', () => ({
  default: vi.fn(() => <T>(fn: () => T) => fn()),
}));

describe('--strict-getatt output re-wrap preserves the non-retryable marker (#1874 review)', () => {
  const stackName = 'strict-getatt-refusal-stack';

  let mockStateBackend: Record<string, ReturnType<typeof vi.fn>>;
  let mockLockManager: Record<string, ReturnType<typeof vi.fn>>;
  let mockDagBuilder: Record<string, ReturnType<typeof vi.fn>>;
  let mockDiffCalculator: Record<string, ReturnType<typeof vi.fn>>;
  let mockProviderRegistry: Record<string, ReturnType<typeof vi.fn>>;

  const makeState = (): StackState => ({
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: 'us-east-1',
    stackName,
    resources: {
      ParamA: {
        physicalId: 'phys-param-a',
        resourceType: 'AWS::SSM::Parameter',
        properties: { Value: 'x' },
        observedProperties: { Value: 'x' },
        attributes: {},
        dependencies: [],
      },
    },
    outputs: {},
    lastModified: 0,
  });

  const template: CloudFormationTemplate = {
    Resources: { ParamA: { Type: 'AWS::SSM::Parameter', Properties: { Value: 'x' } } },
    Outputs: { Refused: { Value: '__refusal__' } },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockLockManager = {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      listRetiringExports: vi.fn().mockResolvedValue(undefined),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    };
    mockDagBuilder = {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([]),
      getDirectDependencies: vi.fn().mockReturnValue([]),
    };
    mockDiffCalculator = {
      calculateDiff: vi.fn().mockResolvedValue(
        new Map<string, ResourceChange>([
          [
            'ParamA',
            { logicalId: 'ParamA', changeType: 'NO_CHANGE', resourceType: 'AWS::SSM::Parameter' },
          ],
        ])
      ),
      hasChanges: vi.fn().mockReturnValue(false),
      filterByType: vi
        .fn()
        .mockImplementation((changes: Map<string, ResourceChange>, type: string) =>
          Array.from(changes.values()).filter((c) => c.changeType === type)
        ),
    };
    mockProviderRegistry = {
      getProvider: vi.fn(),
      getProviderFor: vi.fn(),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
    };
    mockStateBackend = {
      getState: vi.fn().mockResolvedValue({ state: makeState(), etag: 'etag-old' }),
      saveState: vi.fn().mockResolvedValue('etag-new'),
    };
  });

  const deployAndCatch = async (tpl: CloudFormationTemplate = template): Promise<Error> => {
    const engine = new DeployEngine(
      mockStateBackend as never,
      mockLockManager as never,
      mockDagBuilder as never,
      mockDiffCalculator as never,
      mockProviderRegistry as never,
      { dryRun: false, strictGetAtt: true },
      'us-east-1'
    );
    try {
      await engine.deploy(stackName, tpl);
    } catch (error) {
      return error as Error;
    }
    throw new Error('expected the strict-getatt output failure to reject');
  };

  it('names an AWS-authored read failure by its class, its text in debug and on the cause', async () => {
    const { getLogger } = await import('../../../src/utils/logger.js');
    const error = await deployAndCatch({
      ...template,
      Outputs: { Denied: { Value: '__aws_denial__' } },
    });

    expect(error.message).toContain(
      "drop the flag to skip the output instead): UnauthorizedOperation. Re-run with --verbose for AWS's own message."
    );
    expect(error.message).not.toContain('123456789012');
    expect(hasRedactedCause(error)).toBe(true);
    expect(((error as Error & { cause?: Error }).cause as Error).message).toContain('Deployer');
    const debugLine = vi
      .mocked(getLogger().debug)
      .mock.calls.map(([m]) => String(m))
      .find((m) => m.includes('Deployer'));
    expect(debugLine).toContain('Failed to resolve output Denied');
  });

  it('keeps a transport read failure text, unstamped', async () => {
    const error = await deployAndCatch({
      ...template,
      Outputs: { Down: { Value: '__transport__' } },
    });

    expect(error.message).toContain('instead): connect ECONNREFUSED 127.0.0.1:443');
    expect(hasRedactedCause(error)).toBe(false);
  });

  it('re-wraps the refusal but keeps it non-retryable via the cause chain', async () => {
    const error = await deployAndCatch();

    expect(error.message).toContain('Failed to resolve output Refused');
    expect(error.message).toContain('--strict-getatt');
    expect(error).not.toBeInstanceOf(IntrinsicResolutionRefusalError);
    expect(error.message).toContain('is ALREADY a list');

    expect(isMarkedNonRetryable(error)).toBe(true);
    expect((error as Error & { cause?: unknown }).cause).toBeInstanceOf(
      IntrinsicResolutionRefusalError
    );
  });

  it('is classified non-retryable even though its message carries a retryable pattern', async () => {
    const error = await deployAndCatch();

    expect(error.message).toContain('DependencyViolation');
    expect(isRetryableTransientError(error, error.message)).toBe(false);
  });
});
