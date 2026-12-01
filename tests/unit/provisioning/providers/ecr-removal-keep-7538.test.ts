import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  DescribeRepositoriesCommand,
  PutImageScanningConfigurationCommand,
  PutImageTagMutabilityCommand,
} from '@aws-sdk/client-ecr';

/**
 * go-to-k/cdkd#7538: removing `ImageScanningConfiguration` or
 * `ImageTagMutability` from a template keeps the live value, as CloudFormation
 * does (real CloudFormation A/B: ScanOnPush true and IMMUTABLE stayed). Its
 * update handler calls PutImageTagMutability only when ImageTagMutability is
 * declared, so removing the mode with its exclusion filters keeps both. Only a
 * rollback revert sends anything for an absent side: what AWS reported after
 * the restored record's deploy, or nothing and a warning with no usable reading.
 */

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

const { warnSpy } = vi.hoisted(() => ({ warnSpy: vi.fn() }));

vi.mock('../../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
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
      warn: warnSpy,
      error: vi.fn(),
    }),
  };
});

import { ECRProvider } from '../../../../src/provisioning/providers/ecr-provider.js';
import type { UpdateContext } from '../../../../src/types/resource.js';

const TYPE = 'AWS::ECR::Repository';
const FILTERS = [
  { ImageTagMutabilityExclusionFilterType: 'WILDCARD', ImageTagMutabilityExclusionFilterValue: 'dev-*' },
];

const inputsOf = (ctor: typeof PutImageScanningConfigurationCommand | typeof PutImageTagMutabilityCommand) =>
  mockSend.mock.calls
    .map((c) => c[0] as { input: Record<string, unknown> })
    .filter((c) => c instanceof ctor)
    .map((c) => c.input);

describe('ECR ImageScanningConfiguration / ImageTagMutability removal (go-to-k/cdkd#7538)', () => {
  let provider: ECRProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockImplementation(async (cmd: unknown) => {
      if (cmd instanceof DescribeRepositoriesCommand) {
        return { repositories: [{ repositoryArn: 'arn:r', repositoryUri: 'uri' }] };
      }
      return {};
    });
    provider = new ECRProvider();
  });

  describe('template removal sends nothing (CloudFormation keeps the live value)', () => {
    it('removing ImageScanningConfiguration sends no PutImageScanningConfiguration', async () => {
      await provider.update('Repo', 'r', TYPE, { RepositoryName: 'r' }, {
        RepositoryName: 'r',
        ImageScanningConfiguration: { ScanOnPush: true },
      });
      expect(inputsOf(PutImageScanningConfigurationCommand)).toEqual([]);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('removing ImageTagMutability sends no PutImageTagMutability', async () => {
      await provider.update('Repo', 'r', TYPE, { RepositoryName: 'r' }, {
        RepositoryName: 'r',
        ImageTagMutability: 'IMMUTABLE',
      });
      expect(inputsOf(PutImageTagMutabilityCommand)).toEqual([]);
    });

    it('removing an exclusion mode together with its filters keeps both (no call, no invented mode)', async () => {
      await provider.update('Repo', 'r', TYPE, { RepositoryName: 'r' }, {
        RepositoryName: 'r',
        ImageTagMutability: 'IMMUTABLE_WITH_EXCLUSION',
        ImageTagMutabilityExclusionFilters: FILTERS,
      });
      expect(inputsOf(PutImageTagMutabilityCommand)).toEqual([]);
    });

    it('a companion change in the same update still reaches AWS', async () => {
      await provider.update(
        'Repo',
        'r',
        TYPE,
        { RepositoryName: 'r', ImageTagMutability: 'MUTABLE' },
        { RepositoryName: 'r', ImageTagMutability: 'IMMUTABLE', ImageScanningConfiguration: { ScanOnPush: true } }
      );
      expect(inputsOf(PutImageTagMutabilityCommand)).toEqual([
        { repositoryName: 'r', imageTagMutability: 'MUTABLE' },
      ]);
      expect(inputsOf(PutImageScanningConfigurationCommand)).toEqual([]);
    });

    it('a declared change still sends (ScanOnPush false, the exclusion mode with its filters)', async () => {
      await provider.update(
        'Repo',
        'r',
        TYPE,
        {
          RepositoryName: 'r',
          ImageScanningConfiguration: { ScanOnPush: false },
          ImageTagMutability: 'IMMUTABLE_WITH_EXCLUSION',
          ImageTagMutabilityExclusionFilters: FILTERS,
        },
        { RepositoryName: 'r', ImageScanningConfiguration: { ScanOnPush: true }, ImageTagMutability: 'IMMUTABLE' }
      );
      expect(inputsOf(PutImageScanningConfigurationCommand)).toEqual([
        { repositoryName: 'r', imageScanningConfiguration: { scanOnPush: false } },
      ]);
      expect(inputsOf(PutImageTagMutabilityCommand)).toEqual([
        {
          repositoryName: 'r',
          imageTagMutability: 'IMMUTABLE_WITH_EXCLUSION',
          imageTagMutabilityExclusionFilters: [{ filterType: 'WILDCARD', filter: 'dev-*' }],
        },
      ]);
    });
  });

  describe('rollback revert (replayingState) restores from the observed snapshot', () => {
    /** The failed deploy's record declared both; the restored record declares neither. */
    const FAILED = {
      RepositoryName: 'r',
      ImageScanningConfiguration: { ScanOnPush: false },
      ImageTagMutability: 'MUTABLE',
    };
    const RESTORED = { RepositoryName: 'r' };
    const replay = (observed: Record<string, unknown> | undefined): UpdateContext => ({
      replayingState: true,
      ...(observed !== undefined && { restoredObservedProperties: observed }),
    });

    it('puts back the observed scan-on-push and mode', async () => {
      await provider.update(
        'Repo',
        'r',
        TYPE,
        RESTORED,
        FAILED,
        replay({ ImageScanningConfiguration: { ScanOnPush: true }, ImageTagMutability: 'IMMUTABLE' })
      );
      expect(inputsOf(PutImageScanningConfigurationCommand)).toEqual([
        { repositoryName: 'r', imageScanningConfiguration: { scanOnPush: true } },
      ]);
      expect(inputsOf(PutImageTagMutabilityCommand)).toEqual([
        { repositoryName: 'r', imageTagMutability: 'IMMUTABLE' },
      ]);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('puts back an observed exclusion mode with its observed filters', async () => {
      await provider.update(
        'Repo',
        'r',
        TYPE,
        RESTORED,
        FAILED,
        replay({
          ImageScanningConfiguration: { ScanOnPush: false },
          ImageTagMutability: 'IMMUTABLE_WITH_EXCLUSION',
          ImageTagMutabilityExclusionFilters: FILTERS,
        })
      );
      expect(inputsOf(PutImageTagMutabilityCommand)).toEqual([
        {
          repositoryName: 'r',
          imageTagMutability: 'IMMUTABLE_WITH_EXCLUSION',
          imageTagMutabilityExclusionFilters: [{ filterType: 'WILDCARD', filter: 'dev-*' }],
        },
      ]);
    });

    it('with no snapshot keeps both live values and warns once for each', async () => {
      await provider.update('Repo', 'r', TYPE, RESTORED, FAILED, replay(undefined));
      expect(inputsOf(PutImageScanningConfigurationCommand)).toEqual([]);
      expect(inputsOf(PutImageTagMutabilityCommand)).toEqual([]);
      const messages = warnSpy.mock.calls.map((c) => String(c[0]));
      expect(messages.filter((m) => m.includes('ImageScanningConfiguration'))).toHaveLength(1);
      expect(messages.filter((m) => m.includes('ImageTagMutability'))).toHaveLength(1);
    });

    it('an observed exclusion mode without usable filters is unusable: no call, a warning', async () => {
      await provider.update(
        'Repo',
        'r',
        TYPE,
        RESTORED,
        FAILED,
        replay({
          ImageScanningConfiguration: { ScanOnPush: 'yes' },
          ImageTagMutability: 'IMMUTABLE_WITH_EXCLUSION',
        })
      );
      expect(inputsOf(PutImageScanningConfigurationCommand)).toEqual([]);
      expect(inputsOf(PutImageTagMutabilityCommand)).toEqual([]);
      expect(warnSpy).toHaveBeenCalledTimes(2);
    });

    it('a redacted snapshot value is never sent back', async () => {
      await provider.update(
        'Repo',
        'r',
        TYPE,
        RESTORED,
        FAILED,
        replay({
          ImageScanningConfiguration: { ScanOnPush: true },
          ImageTagMutability: 'MUTABLE_WITH_EXCLUSION',
          ImageTagMutabilityExclusionFilters: [
            {
              ImageTagMutabilityExclusionFilterType: 'WILDCARD',
              ImageTagMutabilityExclusionFilterValue: '{{resolve:ssm:/x}}',
            },
          ],
        })
      );
      expect(inputsOf(PutImageTagMutabilityCommand)).toEqual([]);
      expect(inputsOf(PutImageScanningConfigurationCommand)).toEqual([
        { repositoryName: 'r', imageScanningConfiguration: { scanOnPush: true } },
      ]);
    });

    it('a failed record that declared neither sends nothing and does not warn', async () => {
      await provider.update('Repo', 'r', TYPE, RESTORED, { RepositoryName: 'r' }, replay(undefined));
      expect(inputsOf(PutImageScanningConfigurationCommand)).toEqual([]);
      expect(inputsOf(PutImageTagMutabilityCommand)).toEqual([]);
      expect(warnSpy).not.toHaveBeenCalled();
    });
  });
});
