import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

// go-to-k/cdkd#7409: `cdkd local`'s one state load judges a nested row no
// deploy since #7409 judged (no `secretNamedAttributes` list) from the child's
// state, and names an output carrying a child credential in the row's
// in-memory list, which the container guard refuses.

// Hoisted mocks so vi.mock factories can reference them safely.
// (See feedback_vi_mock_hoisting.md.)
const mocks = vi.hoisted(() => ({
  resolveStateBucketWithDefaultMock: vi.fn(),
  verifyBucketExistsMock: vi.fn(),
  listStacksMock: vi.fn(),
  getStateMock: vi.fn(),
  // Records every `new S3StateBackend(...)` argument list.
  backendCtorMock: vi.fn(),
  /**
   * Records every `new AwsClients(...)` config (issue #1836 round 3).
   *
   * This — NOT the `S3StateBackend` constructor's third argument — is where
   * `--region` actually decides an ENDPOINT: `S3StateBackend` reads only
   * `profile` / `credentials` out of that bag (`src/state/s3-state-backend/client.ts`),
   * while the client the backend is handed comes from `new AwsClients({ region
   * })`. Asserting only the backend's bag left the fix unfenced — reverting the
   * `AwsClients` line alone kept the whole suite green.
   */
  awsClientsCtorMock: vi.fn(),
}));

vi.mock('../../../src/cli/config-loader.js', () => ({
  resolveStateBucketWithDefault: mocks.resolveStateBucketWithDefaultMock,
}));

vi.mock('../../../src/state/s3-state-backend.js', () => ({
  S3StateBackend: vi.fn((...args: unknown[]) => {
    mocks.backendCtorMock(...args);
    return {
      verifyBucketExists: mocks.verifyBucketExistsMock,
      listStacks: mocks.listStacksMock,
      getState: mocks.getStateMock,
    };
  }),
}));

/**
 * The REAL `AwsClients` is kept (the lifecycle suite below asserts
 * `setAwsClients` / `resetAwsClients` behavior against a genuine instance, and
 * its constructor only stores the config — no clients are built until a getter
 * runs), wrapped in a subclass that records the config on the way through. A
 * wholesale module mock would make the lifecycle assertions vacuous.
 */
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/utils/aws-clients.js')>();
  return {
    ...actual,
    AwsClients: class RecordingAwsClients extends actual.AwsClients {
      constructor(config: ConstructorParameters<typeof actual.AwsClients>[0] = {}) {
        mocks.awsClientsCtorMock(config);
        super(config);
      }
    },
  };
});

import { loadStateForStack } from '../../../src/cli/commands/local-state-loader.js';
import { resetAwsClients } from '../../../src/utils/aws-clients.js';
import { getLogger } from '../../../src/utils/logger.js';

const warnSpy = vi.spyOn(getLogger(), 'warn');
const CHILD_KEY = 'test-only-nested-child-secret-key-7409cccc';

const row = (secretNamedAttributes?: string[]) => ({
  physicalId: 'arn:cdkd-local:us-west-2:123456789012:nested-stack/MyStack/Child',
  resourceType: 'AWS::CloudFormation::Stack',
  properties: {},
  attributes: { 'Outputs.Key': CHILD_KEY, 'Outputs.Plain': 'plain-output' },
  ...(secretNamedAttributes !== undefined && { secretNamedAttributes }),
  dependencies: [],
});
const child = {
  stackName: 'MyStack~Child',
  resources: {
    K: {
      physicalId: 'child-key-id',
      resourceType: 'AWS::IAM::AccessKey',
      properties: {},
      attributes: { SecretAccessKey: CHILD_KEY },
      dependencies: [],
    },
  },
};

describe('loadStateForStack judges an unjudged nested row (go-to-k/cdkd#7409)', () => {
  beforeEach(() => {
    resetAwsClients();
    mocks.resolveStateBucketWithDefaultMock.mockResolvedValue('test-bucket');
    mocks.verifyBucketExistsMock.mockResolvedValue(undefined);
    mocks.listStacksMock.mockResolvedValue([{ stackName: 'MyStack', region: 'us-east-1' }]);
    mocks.getStateMock.mockReset();
    warnSpy.mockReset();
    warnSpy.mockImplementation(() => {});
  });
  afterEach(() => {
    resetAwsClients();
  });

  const serve = (parentRow: ReturnType<typeof row>, childState: unknown) =>
    mocks.getStateMock.mockImplementation(async (name: string) => {
      if (name === 'MyStack') {
        return { state: { stackName: 'MyStack', resources: { Child: parentRow } }, etag: 'e' };
      }
      if (childState instanceof Error) throw childState;
      return childState === undefined ? null : { state: childState, etag: 'e' };
    });
  const load = () => loadStateForStack('MyStack', 'us-east-1', { statePrefix: 'cdkd', region: 'us-east-1' });

  it('names the credential-carrying output of a row an older cdkd wrote, reading the child in its own region', async () => {
    serve(row(), child);
    const result = await load();
    expect(result?.state.resources['Child']?.secretNamedAttributes).toEqual(['Outputs.Key']);
    expect(mocks.getStateMock).toHaveBeenCalledWith('MyStack~Child', 'us-west-2', { readOnly: true });
  });

  it('reads no child for a row a deploy since #7409 judged (empty list)', async () => {
    serve(row([]), child);
    const result = await load();
    expect(result?.state.resources['Child']?.secretNamedAttributes).toEqual([]);
    expect(mocks.getStateMock).toHaveBeenCalledTimes(1);
  });

  it('warns and judges nothing when the child cannot be read', async () => {
    serve(row(), new Error('AccessDenied'));
    const result = await load();
    expect(result?.state.resources['Child']?.secretNamedAttributes).toBeUndefined();
    expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/could not read nested child/);
  });

  it('judges nothing and warns nothing when the child has no state record', async () => {
    serve(row(), undefined);
    const result = await load();
    expect(result?.state.resources['Child']?.secretNamedAttributes).toBeUndefined();
    expect(warnSpy.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/nested child/);
  });
});
