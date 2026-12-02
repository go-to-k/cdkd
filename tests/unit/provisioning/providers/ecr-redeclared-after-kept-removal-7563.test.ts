import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  DescribeRepositoriesCommand,
  PutImageScanningConfigurationCommand,
  PutImageTagMutabilityCommand,
} from '@aws-sdk/client-ecr';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-ecr', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-ecr')>('@aws-sdk/client-ecr');
  return {
    ...actual,
    ECRClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { ECRProvider } from '../../../../src/provisioning/providers/ecr-provider.js';

/**
 * go-to-k/cdkd#7563: a property a template removed is kept live (CloudFormation
 * parity) and the state record then omits the key. A later deploy that declares
 * it again, even at AWS's default, must still send the write: a record without
 * the key says nothing about the live value.
 */
const TYPE = 'AWS::ECR::Repository';

const inputsOf = (
  ctor: typeof PutImageScanningConfigurationCommand | typeof PutImageTagMutabilityCommand
) =>
  mockSend.mock.calls
    .map((c) => c[0] as { input: Record<string, unknown> })
    .filter((c) => c instanceof ctor)
    .map((c) => c.input);

describe('ECR members re-declared after a kept removal (#7563)', () => {
  let provider: ECRProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockImplementation(async (cmd: unknown) =>
      cmd instanceof DescribeRepositoriesCommand
        ? { repositories: [{ repositoryArn: 'arn:r', repositoryUri: 'uri' }] }
        : {}
    );
    provider = new ECRProvider();
  });

  it('sends ScanOnPush false over a record without ImageScanningConfiguration', async () => {
    await provider.update(
      'Repo',
      'r',
      TYPE,
      { RepositoryName: 'r', ImageScanningConfiguration: { ScanOnPush: false } },
      { RepositoryName: 'r' }
    );
    expect(inputsOf(PutImageScanningConfigurationCommand)).toEqual([
      { repositoryName: 'r', imageScanningConfiguration: { scanOnPush: false } },
    ]);
  });

  it('sends MUTABLE over a record without ImageTagMutability', async () => {
    await provider.update(
      'Repo',
      'r',
      TYPE,
      { RepositoryName: 'r', ImageTagMutability: 'MUTABLE' },
      { RepositoryName: 'r' }
    );
    expect(inputsOf(PutImageTagMutabilityCommand)).toEqual([
      { repositoryName: 'r', imageTagMutability: 'MUTABLE' },
    ]);
  });
});
