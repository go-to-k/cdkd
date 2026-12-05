import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { NoSuchDistribution } from '@aws-sdk/client-cloudfront';
import {
  setResolvedResourceTimeouts,
  clearResolvedResourceTimeouts,
} from '../../../src/provisioning/resource-timeout-registry.js';

// Mock AWS clients before importing the provider
const mockSend = vi.fn();

// Hoisted childLogger so individual tests can assert against it (warn
// behavior is load-bearing for the silent-drop-closure this PR ships —
// the test must verify the warn fires, not just that no exception
// propagates). `vi.hoisted` runs before `vi.mock`, which itself runs
// before the SUT import — so the same object instance the provider
// constructor sees via `getLogger().child()` is the one the test asserts on.
const { childLogger } = vi.hoisted(() => ({
  childLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  },
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFront: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    child: () => childLogger,
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import { CloudFrontDistributionProvider } from '../../../src/provisioning/providers/cloudfront-distribution-provider.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import {
  FORGED_CTRL,
  FORGED_QUOTE,
  expectWithheld,
} from './pasteable-aws-command-assert.js';
import {
  PASTE_PAYLOADS,
  expectNoCommandBesideDisplay,
  spansThatRun,
  withPasteDir,
} from '../utils/paste-harness.js';
import type { ResourceNotFound } from '../../../src/types/resource.js';

/** Narrow a `readCurrentState` result to its property bag; fails on `RESOURCE_NOT_FOUND`. */
function bagOf(
  r: Record<string, unknown> | ResourceNotFound | undefined
): Record<string, unknown> | undefined {
  expect(r).not.toBe(RESOURCE_NOT_FOUND);
  return r as Record<string, unknown> | undefined;
}

describe('CloudFrontDistributionProvider', () => {
  let provider: CloudFrontDistributionProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    // Default wait mode: no --full-wait, no wait-flag-declaring command.
    delete process.env['CDKD_FULL_WAIT'];
    delete process.env['CDKD_WAIT_FLAGS_AVAILABLE'];
    provider = new CloudFrontDistributionProvider();
  });

  describe('create', () => {
    it('should create distribution and return Id as physicalId with DomainName attribute (no Deployed wait by default, #1282)', async () => {
      // CreateDistributionCommand
      mockSend.mockResolvedValueOnce({
        Distribution: {
          Id: 'EDFDVBD6EXAMPLE',
          DomainName: 'd111111abcdef8.cloudfront.net',
        },
      });

      const result = await provider.create(
        'MyDistribution',
        'AWS::CloudFront::Distribution',
        {
          DistributionConfig: {
            DefaultCacheBehavior: {
              TargetOriginId: 'myS3Origin',
              ViewerProtocolPolicy: 'redirect-to-https',
            },
            Enabled: true,
          },
        }
      );

      expect(result.physicalId).toBe('EDFDVBD6EXAMPLE');
      expect(result.attributes).toEqual({
        Id: 'EDFDVBD6EXAMPLE',
        DistributionId: 'EDFDVBD6EXAMPLE',
        DomainName: 'd111111abcdef8.cloudfront.net',
      });
      // Fire-and-forget default: CreateDistribution only, no GetDistribution poll.
      expect(mockSend).toHaveBeenCalledTimes(1);

      const createCall = mockSend.mock.calls[0][0];
      expect(createCall.constructor.name).toBe('CreateDistributionCommand');
      expect(createCall.input.DistributionConfig.CallerReference).toBeDefined();
      expect(createCall.input.DistributionConfig.Enabled).toBe(true);
    });

    it('should convert DistributionConfig with Origins Items to SDK Quantity format', async () => {
      // CreateDistributionCommand
      mockSend.mockResolvedValueOnce({
        Distribution: {
          Id: 'EDFDVBD6EXAMPLE',
          DomainName: 'd111111abcdef8.cloudfront.net',
        },
      });

      await provider.create('MyDistribution', 'AWS::CloudFront::Distribution', {
        DistributionConfig: {
          Origins: [
            {
              Id: 'myS3Origin',
              DomainName: 'mybucket.s3.amazonaws.com',
            },
          ],
          DefaultCacheBehavior: {
            TargetOriginId: 'myS3Origin',
            ViewerProtocolPolicy: 'redirect-to-https',
          },
          Enabled: true,
        },
      });

      const createCall = mockSend.mock.calls[0][0];
      const origins = createCall.input.DistributionConfig.Origins;
      expect(origins).toEqual({
        Quantity: 1,
        Items: [
          {
            Id: 'myS3Origin',
            DomainName: 'mybucket.s3.amazonaws.com',
          },
        ],
      });
    });

    it('should throw ProvisioningError on failure', async () => {
      mockSend.mockRejectedValueOnce(new Error('Access Denied'));

      await expect(
        provider.create('MyDistribution', 'AWS::CloudFront::Distribution', {
          DistributionConfig: {
            Enabled: true,
          },
        })
      ).rejects.toThrow('Failed to create CloudFront Distribution MyDistribution');
    });
  });

  // Issue #1282: the default completion definition is fire-and-forget (return
  // once CreateDistribution / UpdateDistribution is accepted); --full-wait
  // (CDKD_FULL_WAIT=true) opts into the CloudFormation-parity Deployed wait.
  describe('wait semantics (#1282)', () => {
    afterEach(() => {
      // Some tests install a PERSISTENT mockResolvedValue (every poll returns
      // InProgress); clearAllMocks does not remove implementations, so reset
      // here to keep them from leaking into later tests.
      mockSend.mockReset();
      clearResolvedResourceTimeouts();
      // The file-level beforeEach also deletes these; the afterEach copy keeps
      // this describe self-contained if per-file isolation is ever disabled.
      delete process.env['CDKD_FULL_WAIT'];
      delete process.env['CDKD_WAIT_FLAGS_AVAILABLE'];
    });

    const createInput = {
      DistributionConfig: {
        DefaultCacheBehavior: {
          TargetOriginId: 'myS3Origin',
          ViewerProtocolPolicy: 'redirect-to-https',
        },
        Enabled: true,
      },
    };

    it('default create logs the accepted INFO line with the manual wait command (no --full-wait hint when the command does not declare the flag)', async () => {
      mockSend.mockResolvedValueOnce({
        Distribution: { Id: 'EDFDVBD6EXAMPLE', DomainName: 'd1.cloudfront.net' },
      });

      await provider.create('MyDistribution', 'AWS::CloudFront::Distribution', createInput);

      expect(mockSend).toHaveBeenCalledTimes(1);
      const info = childLogger.info.mock.calls.map((c) => String(c[0])).join('\n');
      expect(info).toContain('not waiting for Deployed');
      expect(info).toContain(
        'aws cloudfront wait distribution-deployed --id EDFDVBD6EXAMPLE'
      );
      // `cdkd drift --revert` reaches provider.update without declaring
      // --full-wait (issue #1291 pattern): no hint for a flag that does not
      // exist on the invoking command.
      expect(info).not.toContain('--full-wait');
    });

    it('default create mentions --full-wait when the invoking command declares the wait flags', async () => {
      process.env['CDKD_WAIT_FLAGS_AVAILABLE'] = 'true';
      mockSend.mockResolvedValueOnce({
        Distribution: { Id: 'EDFDVBD6EXAMPLE', DomainName: 'd1.cloudfront.net' },
      });

      await provider.create('MyDistribution', 'AWS::CloudFront::Distribution', createInput);

      const info = childLogger.info.mock.calls.map((c) => String(c[0])).join('\n');
      expect(info).toContain('pass --full-wait to wait');
    });

    it('CDKD_FULL_WAIT=true waits for Deployed on create', async () => {
      process.env['CDKD_FULL_WAIT'] = 'true';
      mockSend.mockResolvedValueOnce({
        Distribution: { Id: 'EDFDVBD6EXAMPLE', DomainName: 'd1.cloudfront.net' },
      });
      // 1st poll: still propagating; 2nd poll: Deployed.
      mockSend.mockResolvedValueOnce({
        Distribution: {
          Id: 'EDFDVBD6EXAMPLE',
          Status: 'InProgress',
          DistributionConfig: { Enabled: true },
        },
      });
      mockSend.mockResolvedValueOnce({
        Distribution: {
          Id: 'EDFDVBD6EXAMPLE',
          Status: 'Deployed',
          DistributionConfig: { Enabled: true },
        },
      });

      vi.useFakeTimers();
      try {
        const createPromise = provider.create(
          'MyDistribution',
          'AWS::CloudFront::Distribution',
          createInput
        );
        await vi.advanceTimersByTimeAsync(10_000);
        const result = await createPromise;
        expect(result.physicalId).toBe('EDFDVBD6EXAMPLE');
      } finally {
        vi.useRealTimers();
      }

      expect(mockSend).toHaveBeenCalledTimes(3);
      expect(mockSend.mock.calls[1][0].constructor.name).toBe('GetDistributionCommand');
      expect(mockSend.mock.calls[2][0].constructor.name).toBe('GetDistributionCommand');
    });

    it('CDKD_FULL_WAIT=true waits for Deployed after UpdateDistribution too (update never waited before #1282)', async () => {
      process.env['CDKD_FULL_WAIT'] = 'true';
      // GetDistributionConfig + UpdateDistribution + GetDistribution (attrs)
      mockSend.mockResolvedValueOnce({
        ETag: 'E1',
        DistributionConfig: { CallerReference: 'orig', Enabled: true },
      });
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({
        Distribution: { Id: 'EDFDVBD6EXAMPLE', DomainName: 'd1.cloudfront.net' },
      });
      // Poll: Deployed on the first read (no sleep needed).
      mockSend.mockResolvedValueOnce({
        Distribution: {
          Id: 'EDFDVBD6EXAMPLE',
          Status: 'Deployed',
          DistributionConfig: { Enabled: true },
        },
      });

      await provider.update(
        'MyDistribution',
        'EDFDVBD6EXAMPLE',
        'AWS::CloudFront::Distribution',
        { DistributionConfig: { Enabled: true } },
        { DistributionConfig: { Enabled: true } }
      );

      expect(mockSend).toHaveBeenCalledTimes(4);
      expect(mockSend.mock.calls[3][0].constructor.name).toBe('GetDistributionCommand');
    });

    it('warns and SUCCEEDS when the --full-wait budget expires (unlike the ECS fail-and-cleanup: CloudFront has no failure state)', async () => {
      process.env['CDKD_FULL_WAIT'] = 'true';
      mockSend.mockResolvedValueOnce({
        Distribution: { Id: 'EDFDVBD6EXAMPLE', DomainName: 'd1.cloudfront.net' },
      });
      // Every poll: still propagating, forever.
      mockSend.mockResolvedValue({
        Distribution: {
          Id: 'EDFDVBD6EXAMPLE',
          Status: 'InProgress',
          DistributionConfig: { Enabled: true },
        },
      });

      vi.useFakeTimers();
      try {
        const createPromise = provider.create(
          'MyDistribution',
          'AWS::CloudFront::Distribution',
          createInput
        );
        // Exhaust the 20-minute default budget.
        await vi.advanceTimersByTimeAsync(21 * 60 * 1000);
        const result = await createPromise;
        expect(result.physicalId).toBe('EDFDVBD6EXAMPLE');
      } finally {
        vi.useRealTimers();
      }

      const warn = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warn).toContain('did not reach Deployed');
      expect(warn).toContain('aws cloudfront wait distribution-deployed --id EDFDVBD6EXAMPLE');
      expect(warn).toContain('--resource-timeout AWS::CloudFront::Distribution');
    });

    // Issue #3136: the distribution id is AWS-minted (off the create
    // response) and still routed through `pasteableAwsCommand` at both wait
    // hints — withheld when it cannot be printed exactly or holds a character that changes it once
    // unquoted (go-to-k/cdkd#3950).
    it('the default-path wait hint withholds a forged distribution id', async () => {
      mockSend.mockResolvedValueOnce({ Distribution: { Id: `E1${FORGED_QUOTE}`, DomainName: 'd' } });
      await provider.create('MyDistribution', 'AWS::CloudFront::Distribution', createInput);
      expectWithheld(
        childLogger.info.mock.calls.map((c) => String(c[0])).join('\n'),
        'aws cloudfront wait'
      );

      childLogger.info.mockClear();
      mockSend.mockResolvedValueOnce({ Distribution: { Id: `E1${FORGED_CTRL}`, DomainName: 'd' } });
      await provider.create('MyDistribution', 'AWS::CloudFront::Distribution', createInput);
      expectWithheld(
        childLogger.info.mock.calls.map((c) => String(c[0])).join('\n'),
        'aws cloudfront wait'
      );
    });

    it('the --full-wait timeout hint withholds a distribution id carrying a shell-active character', async () => {
      process.env['CDKD_FULL_WAIT'] = 'true';
      const id = `E1${FORGED_QUOTE}`;
      mockSend.mockResolvedValueOnce({ Distribution: { Id: id, DomainName: 'd' } });
      mockSend.mockResolvedValue({
        Distribution: { Id: id, Status: 'InProgress', DistributionConfig: { Enabled: true } },
      });
      vi.useFakeTimers();
      try {
        const createPromise = provider.create(
          'MyDistribution',
          'AWS::CloudFront::Distribution',
          createInput
        );
        await vi.advanceTimersByTimeAsync(21 * 60 * 1000);
        await createPromise;
      } finally {
        vi.useRealTimers();
      }
      const warn = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warn).toContain('did not reach Deployed');
      expectWithheld(warn, 'aws cloudfront wait');
    });

    it('the --full-wait timeout hint withholds a distribution id carrying a control byte', async () => {
      process.env['CDKD_FULL_WAIT'] = 'true';
      const id = `E1${FORGED_CTRL}`;
      mockSend.mockResolvedValueOnce({ Distribution: { Id: id, DomainName: 'd' } });
      mockSend.mockResolvedValue({
        Distribution: { Id: id, Status: 'InProgress', DistributionConfig: { Enabled: true } },
      });
      vi.useFakeTimers();
      try {
        const createPromise = provider.create(
          'MyDistribution',
          'AWS::CloudFront::Distribution',
          createInput
        );
        await vi.advanceTimersByTimeAsync(21 * 60 * 1000);
        await createPromise;
      } finally {
        vi.useRealTimers();
      }
      const warn = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warn).toContain('did not reach Deployed');
      expectWithheld(warn, 'aws cloudfront wait');
    });

    it('a transient GetDistribution failure mid-wait does NOT fail the operation (polling continues)', async () => {
      process.env['CDKD_FULL_WAIT'] = 'true';
      mockSend.mockResolvedValueOnce({
        Distribution: { Id: 'EDFDVBD6EXAMPLE', DomainName: 'd1.cloudfront.net' },
      });
      // 1st poll: throttled. An escaped throw here would fail create() even
      // though CreateDistribution succeeded — and the engine's outer retry
      // would then create a DUPLICATE distribution with a fresh
      // CallerReference. The waiter must swallow it and keep polling.
      mockSend.mockRejectedValueOnce(new Error('Rate exceeded'));
      // 2nd poll: Deployed.
      mockSend.mockResolvedValueOnce({
        Distribution: {
          Id: 'EDFDVBD6EXAMPLE',
          Status: 'Deployed',
          DistributionConfig: { Enabled: true },
        },
      });

      vi.useFakeTimers();
      try {
        const createPromise = provider.create(
          'MyDistribution',
          'AWS::CloudFront::Distribution',
          createInput
        );
        await vi.advanceTimersByTimeAsync(10_000);
        const result = await createPromise;
        expect(result.physicalId).toBe('EDFDVBD6EXAMPLE');
      } finally {
        vi.useRealTimers();
      }

      expect(mockSend).toHaveBeenCalledTimes(3);
      expect(childLogger.warn).not.toHaveBeenCalled();
    });

    it('a NoSuchDistribution mid-wait still escapes (terminal answer, not a transient)', async () => {
      process.env['CDKD_FULL_WAIT'] = 'true';
      mockSend.mockResolvedValueOnce({
        Distribution: { Id: 'EDFDVBD6EXAMPLE', DomainName: 'd1.cloudfront.net' },
      });
      mockSend.mockRejectedValueOnce(
        new NoSuchDistribution({ $metadata: {}, message: 'gone' })
      );

      await expect(
        provider.create('MyDistribution', 'AWS::CloudFront::Distribution', createInput)
      ).rejects.toThrow(/Failed to create CloudFront Distribution/);
    });

    it('SIGINT during the full-wait suppresses the timeout warn and resolves', async () => {
      process.env['CDKD_FULL_WAIT'] = 'true';
      mockSend.mockResolvedValueOnce({
        Distribution: { Id: 'EDFDVBD6EXAMPLE', DomainName: 'd1.cloudfront.net' },
      });
      mockSend.mockResolvedValue({
        Distribution: {
          Id: 'EDFDVBD6EXAMPLE',
          Status: 'InProgress',
          DistributionConfig: { Enabled: true },
        },
      });

      vi.useFakeTimers();
      try {
        const createPromise = provider.create(
          'MyDistribution',
          'AWS::CloudFront::Distribution',
          createInput
        );
        // Let the first poll land, then interrupt during the backoff sleep.
        await vi.advanceTimersByTimeAsync(1_000);
        process.emit('SIGINT');
        await vi.advanceTimersByTimeAsync(2_000);
        const result = await createPromise;
        expect(result.physicalId).toBe('EDFDVBD6EXAMPLE');
      } finally {
        vi.useRealTimers();
      }

      // Interruption is a shutdown, not a timeout: no misleading budget warn.
      expect(childLogger.warn).not.toHaveBeenCalled();
    });

    it('SIGINT landing inside the FINAL sleep (past the deadline) still suppresses the timeout warn (after-loop race)', async () => {
      // Exercises the after-loop `interrupted` check specifically: the poll
      // cadence is 0, 5, 12.5, 22.5s, then every 10s, so the last sleep of a
      // 20-min budget spans t=1192.5s to t=1202.5s and STRADDLES the 1200s
      // deadline. A SIGINT emitted at t=1201s lands after the deadline has
      // already passed, so the loop exits via the deadline check rather than
      // the loop-top interrupted check — without the after-loop guard this
      // logged the misleading "did not reach Deployed within the wait budget"
      // warn on shutdown.
      process.env['CDKD_FULL_WAIT'] = 'true';
      mockSend.mockResolvedValueOnce({
        Distribution: { Id: 'EDFDVBD6EXAMPLE', DomainName: 'd1.cloudfront.net' },
      });
      mockSend.mockResolvedValue({
        Distribution: {
          Id: 'EDFDVBD6EXAMPLE',
          Status: 'InProgress',
          DistributionConfig: { Enabled: true },
        },
      });

      vi.useFakeTimers();
      try {
        const createPromise = provider.create(
          'MyDistribution',
          'AWS::CloudFront::Distribution',
          createInput
        );
        await vi.advanceTimersByTimeAsync(1201 * 1000);
        process.emit('SIGINT');
        await vi.advanceTimersByTimeAsync(5 * 1000);
        const result = await createPromise;
        expect(result.physicalId).toBe('EDFDVBD6EXAMPLE');
      } finally {
        vi.useRealTimers();
      }

      expect(childLogger.warn).not.toHaveBeenCalled();
    });

    it('a per-type --resource-timeout BELOW 20min cannot lower the budget (Math.max floor)', async () => {
      process.env['CDKD_FULL_WAIT'] = 'true';
      setResolvedResourceTimeouts({
        perTypeMs: { 'AWS::CloudFront::Distribution': 10 * 60 * 1000 },
      });
      mockSend.mockResolvedValueOnce({
        Distribution: { Id: 'EDFDVBD6EXAMPLE', DomainName: 'd1.cloudfront.net' },
      });
      mockSend.mockResolvedValue({
        Distribution: {
          Id: 'EDFDVBD6EXAMPLE',
          Status: 'InProgress',
          DistributionConfig: { Enabled: true },
        },
      });

      vi.useFakeTimers();
      try {
        const createPromise = provider.create(
          'MyDistribution',
          'AWS::CloudFront::Distribution',
          createInput
        );
        // Past the 10min flag value: the 20min floor must still be polling.
        await vi.advanceTimersByTimeAsync(11 * 60 * 1000);
        expect(childLogger.warn).not.toHaveBeenCalled();
        // Past the floor: warn fires and create resolves.
        await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
        await createPromise;
      } finally {
        vi.useRealTimers();
      }

      const warn = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warn).toContain('did not reach Deployed');
    });

    it('delete warns (and still attempts the delete) when the disable wait exhausts its budget', async () => {
      // GetDistributionConfig (initial, Enabled=true)
      mockSend.mockResolvedValueOnce({
        ETag: 'E1',
        DistributionConfig: { CallerReference: 'orig', Enabled: true },
      });
      // UpdateDistribution (disable)
      mockSend.mockResolvedValueOnce({ ETag: 'E2' });
      // Every poll: stuck InProgress. The final GetDistributionConfig re-fetch
      // and DeleteDistribution use the same persistent mock shape — the
      // provider only reads ETag off it, which is absent, but delete() treats
      // that as a missing-ETag error path... so queue explicit shapes instead
      // via mockImplementation keyed on command name.
      mockSend.mockImplementation((cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name === 'GetDistributionCommand') {
          return Promise.resolve({
            Distribution: {
              Id: 'EDFDVBD6EXAMPLE',
              Status: 'InProgress',
              DistributionConfig: { Enabled: false },
            },
          });
        }
        if (cmd.constructor.name === 'GetDistributionConfigCommand') {
          return Promise.resolve({
            ETag: 'E3',
            DistributionConfig: { CallerReference: 'orig', Enabled: false },
          });
        }
        return Promise.resolve({});
      });

      vi.useFakeTimers();
      try {
        const deletePromise = provider.delete(
          'MyDistribution',
          'EDFDVBD6EXAMPLE',
          'AWS::CloudFront::Distribution'
        );
        await vi.advanceTimersByTimeAsync(21 * 60 * 1000);
        await deletePromise;
      } finally {
        vi.useRealTimers();
      }

      const warn = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warn).toContain('disable did not settle');
      // The delete was still attempted after the warn.
      const deleteCalls = mockSend.mock.calls.filter(
        (c) => c[0].constructor.name === 'DeleteDistributionCommand'
      );
      expect(deleteCalls.length).toBe(1);
    });

    it('an explicit --resource-timeout lifts the full-wait budget beyond the 20min default (#1280)', async () => {
      process.env['CDKD_FULL_WAIT'] = 'true';
      setResolvedResourceTimeouts({
        perTypeMs: { 'AWS::CloudFront::Distribution': 30 * 60 * 1000 },
      });
      mockSend.mockResolvedValueOnce({
        Distribution: { Id: 'EDFDVBD6EXAMPLE', DomainName: 'd1.cloudfront.net' },
      });
      mockSend.mockResolvedValue({
        Distribution: {
          Id: 'EDFDVBD6EXAMPLE',
          Status: 'InProgress',
          DistributionConfig: { Enabled: true },
        },
      });

      vi.useFakeTimers();
      try {
        const createPromise = provider.create(
          'MyDistribution',
          'AWS::CloudFront::Distribution',
          createInput
        );
        // Past the 20min compile-time default: the lifted 30min budget must
        // still be polling, so no timeout warn yet.
        await vi.advanceTimersByTimeAsync(21 * 60 * 1000);
        expect(childLogger.warn).not.toHaveBeenCalled();
        // Past the lifted budget: warn fires and create resolves.
        await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
        await createPromise;
      } finally {
        vi.useRealTimers();
      }

      const warn = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warn).toContain('did not reach Deployed');
    });

    it('names no payload logical id or id beside --resource-timeout / --full-wait, and quotes the duration hole (go-to-k/cdkd#4295)', async () => {
      // Each line names a pasteable flag. Pre-fix they printed the logical id
      // and the distribution / physical id raw, and a bare `<duration>`.
      const fullWaitWarn = async (logicalId: string, id: string): Promise<string> => {
        process.env['CDKD_FULL_WAIT'] = 'true';
        childLogger.warn.mockClear();
        mockSend.mockReset();
        mockSend.mockResolvedValueOnce({ Distribution: { Id: id, DomainName: 'd' } });
        mockSend.mockResolvedValue({
          Distribution: { Id: id, Status: 'InProgress', DistributionConfig: { Enabled: true } },
        });
        vi.useFakeTimers();
        try {
          const p = provider.create(logicalId, 'AWS::CloudFront::Distribution', createInput);
          await vi.advanceTimersByTimeAsync(21 * 60 * 1000);
          await p;
        } finally {
          vi.useRealTimers();
          delete process.env['CDKD_FULL_WAIT'];
        }
        const warn = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warn).toContain(
          "Raise the budget with --resource-timeout AWS::CloudFront::Distribution='<duration>'."
        );
        return warn;
      };
      const acceptedInfo = async (logicalId: string): Promise<string> => {
        process.env['CDKD_WAIT_FLAGS_AVAILABLE'] = 'true';
        childLogger.info.mockClear();
        mockSend.mockReset();
        mockSend.mockResolvedValueOnce({ Distribution: { Id: 'E1', DomainName: 'd' } });
        try {
          await provider.create(logicalId, 'AWS::CloudFront::Distribution', createInput);
        } finally {
          delete process.env['CDKD_WAIT_FLAGS_AVAILABLE'];
        }
        return childLogger.info.mock.calls.map((c) => String(c[0])).join('\n');
      };
      const deleteWarn = async (physicalId: string, enabled: boolean): Promise<string> => {
        childLogger.warn.mockClear();
        mockSend.mockReset();
        mockSend.mockImplementation((cmd: { constructor: { name: string } }) => {
          if (cmd.constructor.name === 'GetDistributionCommand') {
            return Promise.resolve({
              Distribution: { Id: physicalId, Status: 'InProgress', DistributionConfig: { Enabled: false } },
            });
          }
          if (cmd.constructor.name === 'GetDistributionConfigCommand') {
            return Promise.resolve({ ETag: 'E', DistributionConfig: { CallerReference: 'o', Enabled: enabled } });
          }
          return Promise.resolve({ ETag: 'E2' });
        });
        vi.useFakeTimers();
        try {
          const p = provider.delete('MyDistribution', physicalId, 'AWS::CloudFront::Distribution');
          await vi.advanceTimersByTimeAsync(21 * 60 * 1000);
          await p.catch(() => undefined);
        } finally {
          vi.useRealTimers();
        }
        const warn = childLogger.warn.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warn).toContain(
          "raise the budget with --resource-timeout AWS::CloudFront::Distribution='<duration>'."
        );
        return warn;
      };
      for (const { value } of PASTE_PAYLOADS) {
        const messages = [
          await fullWaitWarn(value, 'E1'),
          await fullWaitWarn('MyDistribution', `E1${value}`),
          await acceptedInfo(value),
          await deleteWarn(value, true),
          await deleteWarn(value, false),
        ];
        expect(messages[0], value).toContain(
          'CloudFront Distribution a logical id that is not a plain identifier (E1) did not reach Deployed'
        );
        expect(messages[1], value).toContain(
          'CloudFront Distribution MyDistribution (not shown: it is not a plain identifier) did not'
        );
        expect(messages[2], value).toContain(
          'CloudFront Distribution a logical id that is not a plain identifier accepted'
        );
        expect(messages[3], value).toContain('Distribution (not shown: it is not a plain identifier) disable');
        expect(messages[4], value).toContain('Distribution (not shown: it is not a plain identifier) is disabled');
        withPasteDir((dir) => {
          for (const message of messages) {
            expectNoCommandBesideDisplay(message, value);
            expect(spansThatRun(message, dir), `${value}: ${message}`).toEqual([]);
          }
        });
      }
    }, 240_000);
  });

  describe('update', () => {
    it('should get current config (ETag), then update with IfMatch', async () => {
      // GetDistributionConfigCommand
      mockSend.mockResolvedValueOnce({
        ETag: 'E2QWRUHAPOMQZL',
        DistributionConfig: {
          CallerReference: 'original-caller-ref',
          Enabled: true,
          DefaultCacheBehavior: {
            TargetOriginId: 'myS3Origin',
            ViewerProtocolPolicy: 'allow-all',
          },
        },
      });
      // UpdateDistributionCommand
      mockSend.mockResolvedValueOnce({});
      // GetDistributionCommand (for updated attributes)
      mockSend.mockResolvedValueOnce({
        Distribution: {
          Id: 'EDFDVBD6EXAMPLE',
          DomainName: 'd111111abcdef8.cloudfront.net',
        },
      });

      const result = await provider.update(
        'MyDistribution',
        'EDFDVBD6EXAMPLE',
        'AWS::CloudFront::Distribution',
        {
          DistributionConfig: {
            DefaultCacheBehavior: {
              TargetOriginId: 'myS3Origin',
              ViewerProtocolPolicy: 'redirect-to-https',
            },
            Enabled: true,
          },
        },
        {
          DistributionConfig: {
            DefaultCacheBehavior: {
              TargetOriginId: 'myS3Origin',
              ViewerProtocolPolicy: 'allow-all',
            },
            Enabled: true,
          },
        }
      );

      expect(result.physicalId).toBe('EDFDVBD6EXAMPLE');
      expect(result.wasReplaced).toBe(false);
      expect(result.attributes).toEqual({
        Id: 'EDFDVBD6EXAMPLE',
        DistributionId: 'EDFDVBD6EXAMPLE',
        DomainName: 'd111111abcdef8.cloudfront.net',
      });
      expect(mockSend).toHaveBeenCalledTimes(3);

      // Verify GetDistributionConfigCommand
      const getConfigCall = mockSend.mock.calls[0][0];
      expect(getConfigCall.constructor.name).toBe('GetDistributionConfigCommand');
      expect(getConfigCall.input.Id).toBe('EDFDVBD6EXAMPLE');

      // Verify UpdateDistributionCommand with IfMatch
      const updateCall = mockSend.mock.calls[1][0];
      expect(updateCall.constructor.name).toBe('UpdateDistributionCommand');
      expect(updateCall.input.Id).toBe('EDFDVBD6EXAMPLE');
      expect(updateCall.input.IfMatch).toBe('E2QWRUHAPOMQZL');
      // CallerReference should be preserved from the current config
      expect(updateCall.input.DistributionConfig.CallerReference).toBe('original-caller-ref');
    });

    describe('PreconditionFailed retry (#7211)', () => {
      const desired = {
        DistributionConfig: {
          Comment: 'template comment',
          DefaultCacheBehavior: { TargetOriginId: 'o1', ViewerProtocolPolicy: 'allow-all' },
          Enabled: true,
        },
      };
      const liveConfig = (comment: string, priceClass: string) => ({
        CallerReference: 'caller-ref',
        Comment: comment,
        PriceClass: priceClass,
        Enabled: true,
        DefaultCacheBehavior: { TargetOriginId: 'o1', ViewerProtocolPolicy: 'allow-all' },
      });
      const preconditionFailed = () =>
        Object.assign(new Error('The request failed because it didn’t meet the preconditions'), {
          name: 'PreconditionFailed',
          $fault: 'client',
          $metadata: { httpStatusCode: 412 },
        });
      const names = () => mockSend.mock.calls.map((c) => c[0].constructor.name as string);

      it('re-reads the config and resends with the fresh ETag, merged over the fresh config', async () => {
        mockSend
          .mockResolvedValueOnce({ ETag: 'ETAG-1', DistributionConfig: liveConfig('drifted', 'PriceClass_All') })
          .mockRejectedValueOnce(preconditionFailed())
          // A concurrent revert changed the distribution between the read and the write.
          .mockResolvedValueOnce({ ETag: 'ETAG-2', DistributionConfig: liveConfig('drifted', 'PriceClass_100') })
          .mockResolvedValueOnce({})
          .mockResolvedValueOnce({ Distribution: { Id: 'E1', DomainName: 'd1.cloudfront.net' } });

        const result = await provider.update(
          'Dist',
          'E1',
          'AWS::CloudFront::Distribution',
          desired,
          desired
        );

        expect(result.physicalId).toBe('E1');
        expect(names()).toEqual([
          'GetDistributionConfigCommand',
          'UpdateDistributionCommand',
          'GetDistributionConfigCommand',
          'UpdateDistributionCommand',
          'GetDistributionCommand',
        ]);
        expect(mockSend.mock.calls[1][0].input.IfMatch).toBe('ETAG-1');
        const retry = mockSend.mock.calls[3][0].input;
        expect(retry.IfMatch).toBe('ETAG-2');
        // The template still wins for what it declares; the member it omits comes
        // from the FRESH read, not the stale first one.
        expect(retry.DistributionConfig.Comment).toBe('template comment');
        expect(retry.DistributionConfig.PriceClass).toBe('PriceClass_100');
        expect(childLogger.debug).toHaveBeenCalledWith(
          expect.stringContaining('PreconditionFailed')
        );
      });

      it('surfaces PreconditionFailed after 3 attempts', async () => {
        for (let i = 1; i <= 3; i++) {
          mockSend
            .mockResolvedValueOnce({ ETag: `ETAG-${i}`, DistributionConfig: liveConfig('x', 'PriceClass_All') })
            .mockRejectedValueOnce(preconditionFailed());
        }

        await expect(
          provider.update('Dist', 'E1', 'AWS::CloudFront::Distribution', desired, desired)
        ).rejects.toThrow(/Failed to update CloudFront Distribution Dist: PreconditionFailed/);
        expect(names()).toEqual([
          'GetDistributionConfigCommand',
          'UpdateDistributionCommand',
          'GetDistributionConfigCommand',
          'UpdateDistributionCommand',
          'GetDistributionConfigCommand',
          'UpdateDistributionCommand',
        ]);
        expect(mockSend.mock.calls.map((c) => c[0].input.IfMatch).filter(Boolean)).toEqual([
          'ETAG-1',
          'ETAG-2',
          'ETAG-3',
        ]);
      });

      it('does not retry any other UpdateDistribution failure', async () => {
        mockSend
          .mockResolvedValueOnce({ ETag: 'ETAG-1', DistributionConfig: liveConfig('x', 'PriceClass_All') })
          .mockRejectedValueOnce(
            Object.assign(new Error('bad'), { name: 'InvalidArgument', $fault: 'client', $metadata: {} })
          );

        await expect(
          provider.update('Dist', 'E1', 'AWS::CloudFront::Distribution', desired, desired)
        ).rejects.toThrow(/InvalidArgument/);
        expect(names()).toEqual(['GetDistributionConfigCommand', 'UpdateDistributionCommand']);
      });
    });
  });

  describe('CFn -> SDK acronym casing + GeoRestriction shape (#1370)', () => {
    it('create renames ViewerCertificate members and IPV6Enabled to the SDK spelling', async () => {
      mockSend.mockResolvedValueOnce({
        Distribution: { Id: 'EDFDVBD6EXAMPLE', DomainName: 'd111111abcdef8.cloudfront.net' },
      });

      await provider.create('MyDistribution', 'AWS::CloudFront::Distribution', {
        DistributionConfig: {
          Enabled: true,
          IPV6Enabled: true,
          ViewerCertificate: {
            AcmCertificateArn: 'arn:aws:acm:us-east-1:123456789012:certificate/abc',
            IamCertificateId: 'ASCACKCEVSQ6C2EXAMPLE',
            MinimumProtocolVersion: 'TLSv1.2_2021',
            SslSupportMethod: 'sni-only',
          },
        },
      });

      const sent = mockSend.mock.calls[0][0].input.DistributionConfig;
      expect(sent.IsIPV6Enabled).toBe(true);
      expect(sent.IPV6Enabled).toBeUndefined();
      expect(sent.ViewerCertificate).toEqual({
        ACMCertificateArn: 'arn:aws:acm:us-east-1:123456789012:certificate/abc',
        IAMCertificateId: 'ASCACKCEVSQ6C2EXAMPLE',
        MinimumProtocolVersion: 'TLSv1.2_2021',
        SSLSupportMethod: 'sni-only',
      });
    });

    it('renames an EXPLICIT false IPV6Enabled too (undefined-guard, not truthiness)', async () => {
      mockSend.mockResolvedValueOnce({
        Distribution: { Id: 'EDFDVBD6EXAMPLE', DomainName: 'd111111abcdef8.cloudfront.net' },
      });

      await provider.create('MyDistribution', 'AWS::CloudFront::Distribution', {
        DistributionConfig: { Enabled: true, IPV6Enabled: false },
      });

      const sent = mockSend.mock.calls[0][0].input.DistributionConfig;
      expect(sent.IsIPV6Enabled).toBe(false);
      expect(sent.IPV6Enabled).toBeUndefined();
    });

    it('create converts GeoRestriction Locations to the {RestrictionType, Quantity, Items} SDK shape', async () => {
      mockSend.mockResolvedValueOnce({
        Distribution: { Id: 'EDFDVBD6EXAMPLE', DomainName: 'd111111abcdef8.cloudfront.net' },
      });

      await provider.create('MyDistribution', 'AWS::CloudFront::Distribution', {
        DistributionConfig: {
          Enabled: true,
          Restrictions: {
            GeoRestriction: { RestrictionType: 'whitelist', Locations: ['JP', 'US'] },
          },
        },
      });

      const sent = mockSend.mock.calls[0][0].input.DistributionConfig;
      expect(sent.Restrictions.GeoRestriction).toEqual({
        RestrictionType: 'whitelist',
        Quantity: 2,
        Items: ['JP', 'US'],
      });
    });

    it('readCurrentState inverts the casing + GeoRestriction shape back to the CFn spelling', async () => {
      // GetDistributionConfigCommand (SDK-shape response)
      mockSend.mockResolvedValueOnce({
        DistributionConfig: {
          CallerReference: 'ref',
          Enabled: true,
          IsIPV6Enabled: true,
          ViewerCertificate: {
            ACMCertificateArn: 'arn:aws:acm:us-east-1:123456789012:certificate/abc',
            MinimumProtocolVersion: 'TLSv1.2_2021',
            SSLSupportMethod: 'sni-only',
          },
          Restrictions: {
            GeoRestriction: { RestrictionType: 'whitelist', Quantity: 2, Items: ['JP', 'US'] },
          },
        },
      });
      // GetDistributionCommand (tag read)
      mockSend.mockResolvedValueOnce({ Distribution: { ARN: 'arn:aws:cloudfront::1:distribution/E1' } });
      // ListTagsForResourceCommand
      mockSend.mockResolvedValueOnce({ Tags: { Items: [] } });

      const state = bagOf(await provider.readCurrentState(
        'EDFDVBD6EXAMPLE',
        'MyDistribution',
        'AWS::CloudFront::Distribution'
      ));

      const config = state!['DistributionConfig'] as Record<string, unknown>;
      expect(config['IPV6Enabled']).toBe(true);
      expect(config['IsIPV6Enabled']).toBeUndefined();
      expect(config['ViewerCertificate']).toEqual({
        AcmCertificateArn: 'arn:aws:acm:us-east-1:123456789012:certificate/abc',
        MinimumProtocolVersion: 'TLSv1.2_2021',
        SslSupportMethod: 'sni-only',
      });
      expect(config['Restrictions']).toEqual({
        GeoRestriction: { RestrictionType: 'whitelist', Locations: ['JP', 'US'] },
      });
    });

    it('inverts the API-common GeoRestriction none-case ({RestrictionType, Quantity: 0}, no Items) with no Locations key', async () => {
      mockSend.mockResolvedValueOnce({
        DistributionConfig: {
          CallerReference: 'ref',
          Enabled: true,
          IsIPV6Enabled: false,
          Restrictions: { GeoRestriction: { RestrictionType: 'none', Quantity: 0 } },
        },
      });
      mockSend.mockResolvedValueOnce({ Distribution: { ARN: 'arn:aws:cloudfront::1:distribution/E1' } });
      mockSend.mockResolvedValueOnce({ Tags: { Items: [] } });

      const state = bagOf(await provider.readCurrentState(
        'EDFDVBD6EXAMPLE',
        'MyDistribution',
        'AWS::CloudFront::Distribution'
      ));

      const config = state!['DistributionConfig'] as Record<string, unknown>;
      expect(config['Restrictions']).toEqual({ GeoRestriction: { RestrictionType: 'none' } });
      // An explicit false survives the inverse rename (undefined-guard, not truthiness)
      expect(config['IPV6Enabled']).toBe(false);
      expect(config['IsIPV6Enabled']).toBeUndefined();
    });
  });

  describe('update read-modify-write merge (#1371)', () => {
    /** Standard 3-call mock chain: GetDistributionConfig -> Update -> GetDistribution. */
    function mockUpdateChain(currentConfig: Record<string, unknown>) {
      mockSend.mockResolvedValueOnce({ ETag: 'ETAG1', DistributionConfig: currentConfig });
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({
        Distribution: { Id: 'EDFDVBD6EXAMPLE', DomainName: 'd111111abcdef8.cloudfront.net' },
      });
    }

    it('preserves live members the template never carried (WebACLId no longer "missing")', async () => {
      mockUpdateChain({
        CallerReference: 'ref',
        Enabled: true,
        WebACLId: 'arn:aws:wafv2:us-east-1:123456789012:global/webacl/x/1',
        HttpVersion: 'http2',
        Staging: false,
        DefaultCacheBehavior: { TargetOriginId: 'o', ViewerProtocolPolicy: 'allow-all' },
      });

      await provider.update(
        'MyDistribution',
        'EDFDVBD6EXAMPLE',
        'AWS::CloudFront::Distribution',
        {
          DistributionConfig: {
            Enabled: true,
            DefaultCacheBehavior: { TargetOriginId: 'o', ViewerProtocolPolicy: 'redirect-to-https' },
          },
        },
        {
          DistributionConfig: {
            Enabled: true,
            DefaultCacheBehavior: { TargetOriginId: 'o', ViewerProtocolPolicy: 'allow-all' },
          },
        }
      );

      const sent = mockSend.mock.calls[1][0].input.DistributionConfig;
      // Template is the authority for members it carries
      expect(sent.DefaultCacheBehavior.ViewerProtocolPolicy).toBe('redirect-to-https');
      // Never-templated members are filled from the live config
      expect(sent.WebACLId).toBe('arn:aws:wafv2:us-east-1:123456789012:global/webacl/x/1');
      expect(sent.HttpVersion).toBe('http2');
      expect(sent.Staging).toBe(false);
      expect(sent.CallerReference).toBe('ref');
    });

    it('resets a member REMOVED from the template to its CloudFormation default', async () => {
      mockUpdateChain({
        CallerReference: 'ref',
        Enabled: true,
        WebACLId: 'arn:aws:wafv2:us-east-1:123456789012:global/webacl/x/1',
        Aliases: { Quantity: 1, Items: ['cdn.example.com'] },
      });

      await provider.update(
        'MyDistribution',
        'EDFDVBD6EXAMPLE',
        'AWS::CloudFront::Distribution',
        { DistributionConfig: { Enabled: true } },
        {
          DistributionConfig: {
            Enabled: true,
            WebACLId: 'arn:aws:wafv2:us-east-1:123456789012:global/webacl/x/1',
            Aliases: ['cdn.example.com'],
          },
        }
      );

      const sent = mockSend.mock.calls[1][0].input.DistributionConfig;
      expect(sent.WebACLId).toBe('');
      expect(sent.Aliases).toEqual({ Quantity: 0, Items: [] });
    });

    it('resets a removed ViewerCertificate to the CloudFrontDefaultCertificate default, isolated per call (structuredClone)', async () => {
      const previous = {
        DistributionConfig: {
          Enabled: true,
          ViewerCertificate: {
            AcmCertificateArn: 'arn:aws:acm:us-east-1:123456789012:certificate/abc',
            SslSupportMethod: 'sni-only',
          },
        },
      };
      const next = { DistributionConfig: { Enabled: true } };

      mockUpdateChain({ CallerReference: 'ref', Enabled: true });
      await provider.update(
        'MyDistribution',
        'EDFDVBD6EXAMPLE',
        'AWS::CloudFront::Distribution',
        next,
        previous
      );
      const sent1 = mockSend.mock.calls[1][0].input.DistributionConfig;
      expect(sent1.ViewerCertificate).toEqual({
        CloudFrontDefaultCertificate: true,
        MinimumProtocolVersion: 'TLSv1',
      });

      // Mutating the first payload's reset object must not leak into the
      // next update's reset (REMOVAL_RESET_DEFAULTS entries are cloned).
      sent1.ViewerCertificate.CloudFrontDefaultCertificate = false;
      mockUpdateChain({ CallerReference: 'ref', Enabled: true });
      await provider.update(
        'MyDistribution',
        'EDFDVBD6EXAMPLE',
        'AWS::CloudFront::Distribution',
        next,
        previous
      );
      const sent2 = mockSend.mock.calls[4][0].input.DistributionConfig;
      expect(sent2.ViewerCertificate).toEqual({
        CloudFrontDefaultCertificate: true,
        MinimumProtocolVersion: 'TLSv1',
      });
    });

    it('no previous DistributionConfig at all (post-import state): live members preserved, nothing reset', async () => {
      mockUpdateChain({
        CallerReference: 'ref',
        Enabled: true,
        WebACLId: 'arn:aws:wafv2:us-east-1:123456789012:global/webacl/x/1',
        Aliases: { Quantity: 1, Items: ['cdn.example.com'] },
      });

      await provider.update(
        'MyDistribution',
        'EDFDVBD6EXAMPLE',
        'AWS::CloudFront::Distribution',
        { DistributionConfig: { Enabled: true } },
        {}
      );

      const sent = mockSend.mock.calls[1][0].input.DistributionConfig;
      expect(sent.WebACLId).toBe('arn:aws:wafv2:us-east-1:123456789012:global/webacl/x/1');
      expect(sent.Aliases).toEqual({ Quantity: 1, Items: ['cdn.example.com'] });
      expect(childLogger.warn).not.toHaveBeenCalled();
    });

    it('keeps the live value and WARNS for a removed member with no known CFn default', async () => {
      mockUpdateChain({
        CallerReference: 'ref',
        Enabled: true,
        AnycastIpListId: 'aip-123',
      });

      await provider.update(
        'MyDistribution',
        'EDFDVBD6EXAMPLE',
        'AWS::CloudFront::Distribution',
        { DistributionConfig: { Enabled: true } },
        { DistributionConfig: { Enabled: true, AnycastIpListId: 'aip-123' } }
      );

      const sent = mockSend.mock.calls[1][0].input.DistributionConfig;
      expect(sent.AnycastIpListId).toBe('aip-123');
      expect(childLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining("'AnycastIpListId' was removed from the template")
      );
    });

    it('applies the #1370 casing renames on the update path too (template ViewerCertificate wins over live)', async () => {
      mockUpdateChain({
        CallerReference: 'ref',
        Enabled: true,
        ViewerCertificate: { CloudFrontDefaultCertificate: true },
        IsIPV6Enabled: false,
      });

      await provider.update(
        'MyDistribution',
        'EDFDVBD6EXAMPLE',
        'AWS::CloudFront::Distribution',
        {
          DistributionConfig: {
            Enabled: true,
            IPV6Enabled: true,
            ViewerCertificate: {
              AcmCertificateArn: 'arn:aws:acm:us-east-1:123456789012:certificate/abc',
              SslSupportMethod: 'sni-only',
            },
          },
        },
        { DistributionConfig: { Enabled: true } }
      );

      const sent = mockSend.mock.calls[1][0].input.DistributionConfig;
      expect(sent.ViewerCertificate).toEqual({
        ACMCertificateArn: 'arn:aws:acm:us-east-1:123456789012:certificate/abc',
        SSLSupportMethod: 'sni-only',
      });
      expect(sent.IsIPV6Enabled).toBe(true);
      expect(sent.IPV6Enabled).toBeUndefined();
    });

    it('completes the required-on-update sub-fields of template-authoritative Origins / DefaultCacheBehavior (live-probed set)', async () => {
      mockUpdateChain({ CallerReference: 'ref', Enabled: true });

      await provider.update(
        'MyDistribution',
        'EDFDVBD6EXAMPLE',
        'AWS::CloudFront::Distribution',
        {
          DistributionConfig: {
            Enabled: true,
            DefaultCacheBehavior: {
              CachePolicyId: '658327ea-f89d-4fab-a63d-7e88639e58f6',
              TargetOriginId: 'origin1',
              ViewerProtocolPolicy: 'redirect-to-https',
            },
            Origins: [
              { Id: 'origin1', DomainName: 'bucket.s3.us-east-1.amazonaws.com', S3OriginConfig: { OriginAccessIdentity: '' } },
              {
                Id: 'origin2',
                DomainName: 'fallback.example.com',
                // CFn spelling `OriginCustomHeaders` (bare array) — the SDK
                // member is `CustomHeaders` with a Quantity wrapper (issue
                // #1373: before the rename this never reached AWS, and the
                // update fill below actively wiped it with { Quantity: 0 }).
                OriginCustomHeaders: [{ HeaderName: 'X-From', HeaderValue: 'cdn' }],
                CustomOriginConfig: {
                  OriginProtocolPolicy: 'https-only',
                  OriginSSLProtocols: ['TLSv1.2'],
                },
              },
            ],
          },
        },
        { DistributionConfig: { Enabled: true } }
      );

      const sent = mockSend.mock.calls[1][0].input.DistributionConfig;
      const [o1, o2] = sent.Origins.Items;
      // Required-on-update origin fields filled with the CFn defaults
      expect(o1.OriginPath).toBe('');
      expect(o1.CustomHeaders).toEqual({ Quantity: 0, Items: [] });
      // Template-carried OriginCustomHeaders renamed + wrapped, NOT wiped by
      // the absent-only required-field fill.
      expect(o2.CustomHeaders).toEqual({
        Quantity: 1,
        Items: [{ HeaderName: 'X-From', HeaderValue: 'cdn' }],
      });
      expect(o2.OriginCustomHeaders).toBeUndefined();
      // CustomOriginConfig timeouts filled + CFn OriginSSLProtocols renamed/wrapped
      expect(o2.CustomOriginConfig.OriginReadTimeout).toBe(30);
      expect(o2.CustomOriginConfig.OriginKeepaliveTimeout).toBe(5);
      expect(o2.CustomOriginConfig.OriginSslProtocols).toEqual({ Quantity: 1, Items: ['TLSv1.2'] });
      expect(o2.CustomOriginConfig.OriginSSLProtocols).toBeUndefined();
      // Required-on-update cache-behavior fields filled
      const dcb = sent.DefaultCacheBehavior;
      expect(dcb.SmoothStreaming).toBe(false);
      expect(dcb.FieldLevelEncryptionId).toBe('');
      expect(dcb.LambdaFunctionAssociations).toEqual({ Quantity: 0, Items: [] });
      expect(dcb.FunctionAssociations).toEqual({ Quantity: 0, Items: [] });
      expect(dcb.TrustedSigners).toEqual({ Enabled: false, Quantity: 0 });
      expect(dcb.TrustedKeyGroups).toEqual({ Enabled: false, Quantity: 0 });
      expect(dcb.AllowedMethods).toEqual({
        Quantity: 2,
        Items: ['GET', 'HEAD'],
        CachedMethods: { Quantity: 2, Items: ['GET', 'HEAD'] },
      });
      // Template-set values always win over the fill
      expect(dcb.CachePolicyId).toBe('658327ea-f89d-4fab-a63d-7e88639e58f6');
    });

    it('nests sibling CachedMethods into AllowedMethods (SDK shape) instead of silently dropping it', async () => {
      mockUpdateChain({ CallerReference: 'ref', Enabled: true });

      await provider.update(
        'MyDistribution',
        'EDFDVBD6EXAMPLE',
        'AWS::CloudFront::Distribution',
        {
          DistributionConfig: {
            Enabled: true,
            DefaultCacheBehavior: {
              TargetOriginId: 'o',
              ViewerProtocolPolicy: 'allow-all',
              AllowedMethods: ['GET', 'HEAD', 'OPTIONS'],
              CachedMethods: ['GET', 'HEAD'],
            },
          },
        },
        { DistributionConfig: { Enabled: true } }
      );

      const dcb = mockSend.mock.calls[1][0].input.DistributionConfig.DefaultCacheBehavior;
      expect(dcb.CachedMethods).toBeUndefined();
      expect(dcb.AllowedMethods).toEqual({
        Quantity: 3,
        Items: ['GET', 'HEAD', 'OPTIONS'],
        CachedMethods: { Quantity: 2, Items: ['GET', 'HEAD'] },
      });
    });

    it('CachedMethods with NO AllowedMethods sibling gets the default GET/HEAD wrapper synthesized (not dropped, not overridden)', async () => {
      mockUpdateChain({ CallerReference: 'ref', Enabled: true });

      await provider.update(
        'MyDistribution',
        'EDFDVBD6EXAMPLE',
        'AWS::CloudFront::Distribution',
        {
          DistributionConfig: {
            Enabled: true,
            DefaultCacheBehavior: {
              TargetOriginId: 'o',
              ViewerProtocolPolicy: 'allow-all',
              CachedMethods: ['GET', 'HEAD'],
            },
          },
        },
        { DistributionConfig: { Enabled: true } }
      );

      const dcb = mockSend.mock.calls[1][0].input.DistributionConfig.DefaultCacheBehavior;
      expect(dcb.CachedMethods).toBeUndefined();
      expect(dcb.AllowedMethods).toEqual({
        Quantity: 2,
        Items: ['GET', 'HEAD'],
        CachedMethods: { Quantity: 2, Items: ['GET', 'HEAD'] },
      });
    });

    it('does not mutate the caller-owned previousProperties (state object) during the merge', async () => {
      mockUpdateChain({ CallerReference: 'ref', Enabled: true });

      const previousProperties = {
        DistributionConfig: {
          Enabled: true,
          Logging: { Bucket: 'logs.s3.amazonaws.com' },
          IPV6Enabled: true,
        },
      };
      const previousSnapshot = structuredClone(previousProperties);

      await provider.update(
        'MyDistribution',
        'EDFDVBD6EXAMPLE',
        'AWS::CloudFront::Distribution',
        {
          DistributionConfig: {
            Enabled: true,
            Logging: { Bucket: 'logs.s3.amazonaws.com' },
            IPV6Enabled: true,
          },
        },
        previousProperties
      );

      expect(previousProperties).toEqual(previousSnapshot);
    });

    // go-to-k/cdkd#3515 (mergeUpdateConfig removal loop): `key in templateSdk`
    // answered TRUE for a removed top-level member named after an
    // Object.prototype member (`constructor`) through the prototype chain, so
    // the removal was skipped SILENTLY — neither reset nor the "no known
    // CloudFormation default" warning. It must take the warn arm (by own-key
    // membership) and the update must still go out.
    it('warns for a removed top-level member named after an Object.prototype member', async () => {
      mockSend.mockImplementation((cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name === 'GetDistributionConfigCommand') {
          return Promise.resolve({
            ETag: 'ETAG1',
            DistributionConfig: { CallerReference: 'ref', Enabled: true },
          });
        }
        if (cmd.constructor.name === 'GetDistributionCommand') {
          return Promise.resolve({
            Distribution: { Id: 'EDFDVBD6EXAMPLE', DomainName: 'd111111abcdef8.cloudfront.net' },
          });
        }
        return Promise.resolve({});
      });

      let sentCommandNames: string[] = [];
      try {
        await provider.update(
          'MyDistribution',
          'EDFDVBD6EXAMPLE',
          'AWS::CloudFront::Distribution',
          { DistributionConfig: { Enabled: true } },
          { DistributionConfig: { Enabled: true, constructor: 'x' } }
        );
      } finally {
        sentCommandNames = mockSend.mock.calls.map(
          (c) => (c[0] as { constructor: { name: string } }).constructor.name
        );
        // Keep the routed implementation from leaking into later tests
        // (the file-level beforeEach only clears calls).
        mockSend.mockReset();
      }

      const warnings = childLogger.warn.mock.calls.map((c) => String(c[0]));
      expect(
        warnings.filter(
          (w) =>
            w.includes("'constructor' was removed from the template") &&
            w.includes('no known CloudFormation default')
        )
      ).toHaveLength(1);
      expect(sentCommandNames.filter((n) => n === 'UpdateDistributionCommand')).toHaveLength(1);
    });

    // UpdateDistribution refuses a custom origin without OriginSslProtocols and
    // a cache behavior without Compress ("The parameter OriginSslProtocols is
    // required", "The parameter Compress flag is required"; measured us-east-1,
    // 2026-11-18), which an L1 template may omit (go-to-k/cdkd#6490).
    describe('OriginSslProtocols and Compress, required on update (#6490)', () => {
      const customOrigin = (extra: Record<string, unknown> = {}) => ({
        Id: 'web',
        DomainName: 'example.com',
        CustomOriginConfig: { OriginProtocolPolicy: 'https-only', ...extra },
      });
      const template = (origin: Record<string, unknown>, behavior: Record<string, unknown> = {}) => ({
        DistributionConfig: {
          Enabled: false,
          Origins: [origin],
          DefaultCacheBehavior: {
            TargetOriginId: origin['Id'],
            ViewerProtocolPolicy: 'redirect-to-https',
            CachePolicyId: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad',
            ...behavior,
          },
        },
      });
      const liveWith = (id: string, protocols: string[]) => ({
        CallerReference: 'ref',
        Enabled: false,
        Origins: {
          Quantity: 1,
          Items: [
            {
              Id: id,
              DomainName: 'example.com',
              CustomOriginConfig: {
                HTTPPort: 80,
                HTTPSPort: 443,
                OriginProtocolPolicy: 'https-only',
                OriginSslProtocols: { Quantity: protocols.length, Items: protocols },
              },
            },
          ],
        },
      });
      const send = async (
        live: Record<string, unknown>,
        next: Record<string, unknown>,
        prev: Record<string, unknown> = next
      ) => {
        mockUpdateChain(live);
        await provider.update('Dist', 'EDFDVBD6EXAMPLE', 'AWS::CloudFront::Distribution', next, prev);
        return mockSend.mock.calls[1][0].input.DistributionConfig;
      };

      it("keeps an existing origin's LIVE OriginSslProtocols, never CloudFormation's SSLv3 default", async () => {
        const sent = await send(liveWith('web', ['TLSv1.2']), template(customOrigin()));
        expect(sent.Origins.Items[0].CustomOriginConfig.OriginSslProtocols).toEqual({
          Quantity: 1,
          Items: ['TLSv1.2'],
        });
      });

      it('keeps the live value when the template REMOVES OriginSSLProtocols', async () => {
        const sent = await send(
          liveWith('web', ['TLSv1.1', 'TLSv1.2']),
          template(customOrigin()),
          template(customOrigin({ OriginSSLProtocols: ['TLSv1.1', 'TLSv1.2'] }))
        );
        expect(sent.Origins.Items[0].CustomOriginConfig.OriginSslProtocols).toEqual({
          Quantity: 2,
          Items: ['TLSv1.1', 'TLSv1.2'],
        });
        const warned = childLogger.warn.mock.calls.map((c) => String(c[0]));
        expect(
          warned.filter((w) => w.includes("OriginSSLProtocols was removed from origin 'web'"))
        ).toHaveLength(1);
        expect(warned.filter((w) => w.includes('the rollback restores'))).toHaveLength(0);
      });

      // go-to-k/cdkd#6519: the replay restores the pre-deploy template (no
      // OriginSSLProtocols) over the failed deploy's record, which declared
      // `[TLSv1]` and applied it; the restored record's observed snapshot holds
      // the pre-deploy `[TLSv1.2]`.
      const observedWith = (originValue: unknown) => ({
        DistributionConfig: { Enabled: false, Origins: [originValue] },
      });
      const PRE_DEPLOY = observedWith({
        Id: 'web',
        DomainName: 'example.com',
        CustomOriginConfig: { OriginProtocolPolicy: 'https-only', OriginSSLProtocols: ['TLSv1.2'] },
      });
      const REPLAY_WARNING =
        "the rollback restores a template without OriginSSLProtocols on origin 'web', so the value the failed deploy applied stays; revert it by declaring OriginSSLProtocols.";
      const replay = async (context: Record<string, unknown>) => {
        mockUpdateChain(liveWith('web', ['TLSv1']));
        await provider.update(
          'Dist',
          'EDFDVBD6EXAMPLE',
          'AWS::CloudFront::Distribution',
          template(customOrigin()),
          template(customOrigin({ OriginSSLProtocols: ['TLSv1'] })),
          context
        );
        const sent = mockSend.mock.calls[1][0].input.DistributionConfig;
        const warned = childLogger.warn.mock.calls.map((c) => String(c[0]));
        return {
          protocols: sent.Origins.Items[0].CustomOriginConfig.OriginSslProtocols,
          replayWarnings: warned.filter((w) => w.includes(REPLAY_WARNING)).length,
          removedWarnings: warned.filter((w) => w.includes('was removed from origin')).length,
        };
      };

      it("on a rollback replay, restores the RESTORED record's observed value for the origin", async () => {
        const out = await replay({ replayingState: true, restoredObservedProperties: PRE_DEPLOY });
        expect(out).toEqual({
          protocols: { Quantity: 1, Items: ['TLSv1.2'] },
          replayWarnings: 0,
          removedWarnings: 0,
        });
      });

      it('on a rollback replay with no snapshot, keeps the live value and says the failed deploy applied it', async () => {
        const out = await replay({ replayingState: true });
        expect(out).toEqual({
          protocols: { Quantity: 1, Items: ['TLSv1'] },
          replayWarnings: 1,
          removedWarnings: 0,
        });
      });

      const customWith = (value: unknown) => ({
        Id: 'web',
        DomainName: 'example.com',
        CustomOriginConfig: { OriginProtocolPolicy: 'https-only', OriginSSLProtocols: value },
      });
      it.each([
        ['a whole-leaf mask', observedWith(customWith('***'))],
        ['a masked item', observedWith(customWith(['***']))],
        ['a dynamic-reference expression', observedWith(customWith(['{{resolve:ssm:/p}}']))],
        ['an unknown protocol name', observedWith(customWith(['TLSv1.3']))],
        ['an empty list', observedWith(customWith([]))],
        ['a duplicated name', observedWith(customWith(['TLSv1.2', 'TLSv1.2']))],
        ['the SDK Quantity/Items shape', observedWith(customWith({ Quantity: 1, Items: ['TLSv1.2'] }))],
        ['no OriginSSLProtocols on the origin', observedWith(customWith(undefined))],
        ['no origin of that Id', observedWith({ ...customWith(['TLSv1.2']), Id: 'other' })],
        ['two origins of that Id', {
          DistributionConfig: { Origins: [customWith(['TLSv1.2']), customWith(['TLSv1.1'])] },
        }],
        ['an S3 origin of that Id', observedWith({ Id: 'web', S3OriginConfig: {} })],
        ['Origins that are not a list', { DistributionConfig: { Origins: { Items: [] } } }],
        ['no DistributionConfig', { Tags: [] }],
        ['a non-object DistributionConfig', { DistributionConfig: '***' }],
      ])('on a rollback replay whose snapshot holds %s, falls back to the live value and warns', async (_label, observed) => {
        const out = await replay({ replayingState: true, restoredObservedProperties: observed });
        expect(out).toEqual({
          protocols: { Quantity: 1, Items: ['TLSv1'] },
          replayWarnings: 1,
          removedWarnings: 0,
        });
      });

      it('ignores restoredObservedProperties on an update that is not a replay', async () => {
        const out = await replay({ restoredObservedProperties: PRE_DEPLOY });
        expect(out).toEqual({
          protocols: { Quantity: 1, Items: ['TLSv1'] },
          replayWarnings: 0,
          removedWarnings: 1,
        });
      });

      it('on a rollback replay, takes no snapshot value for an origin the failed deploy never declared', async () => {
        // The failed deploy left this origin's TLS alone, so the live value IS
        // the pre-deploy one, out-of-band changes since the snapshot included.
        mockUpdateChain(liveWith('web', ['TLSv1.1']));
        await provider.update(
          'Dist',
          'EDFDVBD6EXAMPLE',
          'AWS::CloudFront::Distribution',
          template(customOrigin()),
          template(customOrigin()),
          { replayingState: true, restoredObservedProperties: PRE_DEPLOY }
        );
        const sent = mockSend.mock.calls[1][0].input.DistributionConfig;
        expect(sent.Origins.Items[0].CustomOriginConfig.OriginSslProtocols).toEqual({
          Quantity: 1,
          Items: ['TLSv1.1'],
        });
      });

      it('on a rollback replay, restores the snapshot value for an origin the failed deploy REMOVED', async () => {
        // The failed deploy dropped origin `web`; the restored template brings
        // it back without OriginSSLProtocols, and no live origin has that Id.
        mockUpdateChain(liveWith('other', ['TLSv1']));
        await provider.update(
          'Dist',
          'EDFDVBD6EXAMPLE',
          'AWS::CloudFront::Distribution',
          template(customOrigin()),
          template({ ...customOrigin(), Id: 'other' }),
          { replayingState: true, restoredObservedProperties: PRE_DEPLOY }
        );
        const sent = mockSend.mock.calls[1][0].input.DistributionConfig;
        expect(sent.Origins.Items[0].CustomOriginConfig.OriginSslProtocols).toEqual({
          Quantity: 1,
          Items: ['TLSv1.2'],
        });
      });

      it('on a rollback replay, restores the snapshot value for an origin the failed deploy turned into an S3 origin', async () => {
        mockUpdateChain({
          CallerReference: 'ref',
          Enabled: false,
          Origins: {
            Quantity: 1,
            Items: [{ Id: 'web', DomainName: 'b.s3.amazonaws.com', S3OriginConfig: { OriginAccessIdentity: '' } }],
          },
        });
        await provider.update(
          'Dist',
          'EDFDVBD6EXAMPLE',
          'AWS::CloudFront::Distribution',
          template(customOrigin()),
          template({ Id: 'web', DomainName: 'b.s3.amazonaws.com', S3OriginConfig: { OriginAccessIdentity: '' } }),
          { replayingState: true, restoredObservedProperties: PRE_DEPLOY }
        );
        const sent = mockSend.mock.calls[1][0].input.DistributionConfig;
        expect(sent.Origins.Items[0].CustomOriginConfig.OriginSslProtocols).toEqual({
          Quantity: 1,
          Items: ['TLSv1.2'],
        });
      });

      it.each([
        ['a masked value', observedWith(customWith(['***']))],
        ['no origin of that Id', observedWith({ ...customWith(['TLSv1.2']), Id: 'other' })],
      ])('on a rollback replay of a REMOVED origin whose snapshot holds %s, sends the create default', async (_label, observed) => {
        mockUpdateChain(liveWith('other', ['TLSv1']));
        await provider.update(
          'Dist',
          'EDFDVBD6EXAMPLE',
          'AWS::CloudFront::Distribution',
          template(customOrigin()),
          template({ ...customOrigin(), Id: 'other' }),
          { replayingState: true, restoredObservedProperties: observed }
        );
        const sent = mockSend.mock.calls[1][0].input.DistributionConfig;
        expect(sent.Origins.Items[0].CustomOriginConfig.OriginSslProtocols).toEqual({
          Quantity: 3,
          Items: ['TLSv1', 'TLSv1.1', 'TLSv1.2'],
        });
      });

      it('outside a replay, an origin new to the live config still gets the create default', async () => {
        mockUpdateChain(liveWith('other', ['TLSv1']));
        await provider.update(
          'Dist',
          'EDFDVBD6EXAMPLE',
          'AWS::CloudFront::Distribution',
          template(customOrigin()),
          template({ ...customOrigin(), Id: 'other' }),
          { restoredObservedProperties: PRE_DEPLOY }
        );
        const sent = mockSend.mock.calls[1][0].input.DistributionConfig;
        expect(sent.Origins.Items[0].CustomOriginConfig.OriginSslProtocols).toEqual({
          Quantity: 3,
          Items: ['TLSv1', 'TLSv1.1', 'TLSv1.2'],
        });
      });

      it('a templated OriginSSLProtocols still wins on a replay with a snapshot', async () => {
        mockUpdateChain(liveWith('web', ['TLSv1']));
        await provider.update(
          'Dist',
          'EDFDVBD6EXAMPLE',
          'AWS::CloudFront::Distribution',
          template(customOrigin({ OriginSSLProtocols: ['TLSv1.1'] })),
          template(customOrigin({ OriginSSLProtocols: ['TLSv1'] })),
          { replayingState: true, restoredObservedProperties: PRE_DEPLOY }
        );
        const sent = mockSend.mock.calls[1][0].input.DistributionConfig;
        expect(sent.Origins.Items[0].CustomOriginConfig.OriginSslProtocols).toEqual({
          Quantity: 1,
          Items: ['TLSv1.1'],
        });
      });

      it('does not warn when the previous template never declared OriginSSLProtocols', async () => {
        await send(liveWith('web', ['TLSv1.2']), template(customOrigin()));
        const warned = childLogger.warn.mock.calls.map((c) => String(c[0]));
        expect(warned.filter((w) => w.includes('OriginSSLProtocols was removed'))).toHaveLength(0);
      });

      it('gives the create default when the live origin of that Id is an S3 origin', async () => {
        const sent = await send(
          {
            CallerReference: 'ref',
            Enabled: false,
            Origins: {
              Quantity: 1,
              Items: [{ Id: 'web', DomainName: 'b.s3.amazonaws.com', S3OriginConfig: { OriginAccessIdentity: '' } }],
            },
          },
          template(customOrigin())
        );
        expect(sent.Origins.Items[0].CustomOriginConfig.OriginSslProtocols).toEqual({
          Quantity: 3,
          Items: ['TLSv1', 'TLSv1.1', 'TLSv1.2'],
        });
      });

      it('gives the create default when the live Origins carry no item list', async () => {
        const sent = await send(
          { CallerReference: 'ref', Enabled: false, Origins: {} },
          template(customOrigin())
        );
        expect(sent.Origins.Items[0].CustomOriginConfig.OriginSslProtocols).toEqual({
          Quantity: 3,
          Items: ['TLSv1', 'TLSv1.1', 'TLSv1.2'],
        });
      });

      it("gives a NEW custom origin CloudFront's create default", async () => {
        // The live origin has another Id: nothing to keep for `web`.
        const sent = await send(liveWith('old', ['SSLv3', 'TLSv1']), template(customOrigin()));
        expect(sent.Origins.Items[0].CustomOriginConfig.OriginSslProtocols).toEqual({
          Quantity: 3,
          Items: ['TLSv1', 'TLSv1.1', 'TLSv1.2'],
        });
      });

      it('sends a templated OriginSSLProtocols as declared, over the live value', async () => {
        const sent = await send(
          liveWith('web', ['SSLv3', 'TLSv1']),
          template(customOrigin({ OriginSSLProtocols: ['TLSv1.2'] }))
        );
        expect(sent.Origins.Items[0].CustomOriginConfig.OriginSslProtocols).toEqual({
          Quantity: 1,
          Items: ['TLSv1.2'],
        });
      });

      it('leaves an S3 origin without OriginSslProtocols', async () => {
        const sent = await send(
          liveWith('web', ['TLSv1.2']),
          template({ Id: 's3', DomainName: 'b.s3.amazonaws.com', S3OriginConfig: { OriginAccessIdentity: '' } })
        );
        expect(sent.Origins.Items[0].CustomOriginConfig).toBeUndefined();
      });

      it('sends Compress false for a behavior that omits it, on the default and each ordered behavior', async () => {
        mockUpdateChain(liveWith('web', ['TLSv1.2']));
        const next = template(customOrigin());
        (next.DistributionConfig as Record<string, unknown>)['CacheBehaviors'] = [
          {
            PathPattern: '/api/*',
            TargetOriginId: 'web',
            ViewerProtocolPolicy: 'https-only',
            CachePolicyId: '4135ea2d-6df8-44a3-9df3-4b5a84be39ad',
          },
        ];
        await provider.update('Dist', 'EDFDVBD6EXAMPLE', 'AWS::CloudFront::Distribution', next, next);
        const sent = mockSend.mock.calls[1][0].input.DistributionConfig;
        expect(sent.DefaultCacheBehavior.Compress).toBe(false);
        expect(sent.CacheBehaviors.Items[0].Compress).toBe(false);
      });

      it('sends a declared Compress as declared', async () => {
        const sent = await send(liveWith('web', ['TLSv1.2']), template(customOrigin(), { Compress: true }));
        expect(sent.DefaultCacheBehavior.Compress).toBe(true);
      });
    });
  });

  // CloudFront refuses a TrustedKeyGroups / TrustedSigners wrapper without
  // `Enabled` as MalformedXML ("Value null at '...trustedKeyGroups.enabled'"),
  // and treats `Enabled: true` with an empty list as enabled (issue #5393).
  describe('TrustedKeyGroups / TrustedSigners carry Enabled (#5393)', () => {
    const createDcb = async (
      dcbExtra: Record<string, unknown>,
      cacheBehaviorExtra?: Record<string, unknown>
    ): Promise<{ dcb: Record<string, unknown>; cb?: Record<string, unknown> }> => {
      mockSend.mockResolvedValueOnce({
        Distribution: { Id: 'EDFDVBD6EXAMPLE', DomainName: 'd1.cloudfront.net' },
      });
      await provider.create('MyDistribution', 'AWS::CloudFront::Distribution', {
        DistributionConfig: {
          Enabled: true,
          DefaultCacheBehavior: {
            TargetOriginId: 'o',
            ViewerProtocolPolicy: 'redirect-to-https',
            ...dcbExtra,
          },
          ...(cacheBehaviorExtra
            ? {
                CacheBehaviors: [
                  {
                    PathPattern: '/private/*',
                    TargetOriginId: 'o',
                    ViewerProtocolPolicy: 'redirect-to-https',
                    ...cacheBehaviorExtra,
                  },
                ],
              }
            : {}),
        },
      });
      const config = mockSend.mock.calls[0][0].input.DistributionConfig;
      return { dcb: config.DefaultCacheBehavior, cb: config.CacheBehaviors?.Items?.[0] };
    };

    it('a declared TrustedKeyGroups list is sent with Enabled: true', async () => {
      const { dcb } = await createDcb({ TrustedKeyGroups: ['kg-1', 'kg-2'] });
      expect(dcb['TrustedKeyGroups']).toEqual({
        Enabled: true,
        Quantity: 2,
        Items: ['kg-1', 'kg-2'],
      });
      // An undeclared sibling is not invented on create.
      expect(dcb['TrustedSigners']).toBeUndefined();
    });

    it('a declared TrustedSigners list is sent with Enabled: true', async () => {
      const { dcb } = await createDcb({ TrustedSigners: ['self'] });
      expect(dcb['TrustedSigners']).toEqual({ Enabled: true, Quantity: 1, Items: ['self'] });
    });

    it('an empty declared list is sent disabled, not Enabled: true', async () => {
      const { dcb } = await createDcb({ TrustedKeyGroups: [], TrustedSigners: [] });
      expect(dcb['TrustedKeyGroups']).toEqual({ Enabled: false, Quantity: 0, Items: [] });
      expect(dcb['TrustedSigners']).toEqual({ Enabled: false, Quantity: 0, Items: [] });
    });

    it('CacheBehaviors[*] get the same Enabled derivation', async () => {
      const { cb } = await createDcb({}, { TrustedKeyGroups: ['kg-1'] });
      expect(cb?.['TrustedKeyGroups']).toEqual({ Enabled: true, Quantity: 1, Items: ['kg-1'] });
    });

    it('an Enabled carried in by a non-CFn object shape is overridden by the list (never lifts a restriction)', async () => {
      const { dcb } = await createDcb({
        TrustedKeyGroups: { Enabled: false, Quantity: 1, Items: ['kg-1'] },
        TrustedSigners: { Enabled: true, Quantity: 0, Items: [] },
      });
      expect(dcb['TrustedKeyGroups']).toEqual({ Enabled: true, Quantity: 1, Items: ['kg-1'] });
      expect(dcb['TrustedSigners']).toEqual({ Enabled: false, Quantity: 0, Items: [] });
    });

    it('Enabled follows the listed entries, not a Quantity an object shape carried in', async () => {
      const { dcb } = await createDcb({
        TrustedKeyGroups: { Quantity: 0, Items: ['kg-1'] },
      });
      // Quantity is re-derived from the entries too, so the wrapper is consistent.
      expect(dcb['TrustedKeyGroups']).toEqual({ Enabled: true, Quantity: 1, Items: ['kg-1'] });
    });

    it('update after the template REMOVES a declared list sends the disabled default', async () => {
      mockSend.mockResolvedValueOnce({
        ETag: 'ETAG1',
        DistributionConfig: {
          CallerReference: 'ref',
          Enabled: true,
          DefaultCacheBehavior: {
            TargetOriginId: 'o',
            ViewerProtocolPolicy: 'allow-all',
            TrustedKeyGroups: { Enabled: true, Quantity: 1, Items: ['kg-1'] },
          },
        },
      });
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({
        Distribution: { Id: 'EDFDVBD6EXAMPLE', DomainName: 'd1.cloudfront.net' },
      });

      await provider.update(
        'MyDistribution',
        'EDFDVBD6EXAMPLE',
        'AWS::CloudFront::Distribution',
        {
          DistributionConfig: {
            Enabled: true,
            DefaultCacheBehavior: { TargetOriginId: 'o', ViewerProtocolPolicy: 'allow-all' },
          },
        },
        {
          DistributionConfig: {
            Enabled: true,
            DefaultCacheBehavior: {
              TargetOriginId: 'o',
              ViewerProtocolPolicy: 'allow-all',
              TrustedKeyGroups: ['kg-1'],
            },
          },
        }
      );

      const dcb = mockSend.mock.calls[1][0].input.DistributionConfig.DefaultCacheBehavior;
      expect(dcb.TrustedKeyGroups).toEqual({ Enabled: false, Quantity: 0 });
    });

    describe('readCurrentState', () => {
      const readDcb = async (
        trusted: Record<string, unknown>
      ): Promise<Record<string, unknown>> => {
        mockSend.mockResolvedValueOnce({
          ETag: 'E1',
          DistributionConfig: {
            CallerReference: 'ref',
            Enabled: true,
            DefaultCacheBehavior: {
              TargetOriginId: 'o',
              ViewerProtocolPolicy: 'allow-all',
              ...trusted,
            },
          },
        });
        mockSend.mockResolvedValueOnce({
          Distribution: { ARN: 'arn:aws:cloudfront::111122223333:distribution/EDFDVBD6EXAMPLE' },
        });
        mockSend.mockResolvedValueOnce({ Tags: { Items: [] } });
        const result = bagOf(
          await provider.readCurrentState(
            'EDFDVBD6EXAMPLE',
            'MyDistribution',
            'AWS::CloudFront::Distribution'
          )
        );
        return (result!['DistributionConfig'] as Record<string, unknown>)[
          'DefaultCacheBehavior'
        ] as Record<string, unknown>;
      };

      it('an enabled, non-empty list reads back as the bare CFn list', async () => {
        const dcb = await readDcb({
          TrustedKeyGroups: { Enabled: true, Quantity: 1, Items: ['kg-1'] },
        });
        expect(dcb['TrustedKeyGroups']).toEqual(['kg-1']);
      });

      it('a listed restriction switched off out of band keeps its wrapper, so drift sees it', async () => {
        const dcb = await readDcb({
          TrustedKeyGroups: { Enabled: false, Quantity: 1, Items: ['kg-1'] },
          TrustedSigners: { Enabled: false, Quantity: 1, Items: ['self'] },
        });
        expect(dcb['TrustedKeyGroups']).toEqual({ Enabled: false, Quantity: 1, Items: ['kg-1'] });
        expect(dcb['TrustedSigners']).toEqual({ Enabled: false, Quantity: 1, Items: ['self'] });
      });
    });

    it('update sends Enabled: true for a declared list (absent stays the disabled default)', async () => {
      // GetDistributionConfig -> UpdateDistribution -> GetDistribution
      mockSend.mockResolvedValueOnce({
        ETag: 'ETAG1',
        DistributionConfig: { CallerReference: 'ref', Enabled: true },
      });
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({
        Distribution: { Id: 'EDFDVBD6EXAMPLE', DomainName: 'd1.cloudfront.net' },
      });

      await provider.update(
        'MyDistribution',
        'EDFDVBD6EXAMPLE',
        'AWS::CloudFront::Distribution',
        {
          DistributionConfig: {
            Enabled: true,
            DefaultCacheBehavior: {
              TargetOriginId: 'o',
              ViewerProtocolPolicy: 'allow-all',
              TrustedKeyGroups: ['kg-1'],
            },
          },
        },
        { DistributionConfig: { Enabled: true } }
      );

      const dcb = mockSend.mock.calls[1][0].input.DistributionConfig.DefaultCacheBehavior;
      expect(dcb.TrustedKeyGroups).toEqual({ Enabled: true, Quantity: 1, Items: ['kg-1'] });
      expect(dcb.TrustedSigners).toEqual({ Enabled: false, Quantity: 0 });
    });
  });

  describe('delete', () => {
    it('should disable first if enabled, then delete with IfMatch', async () => {
      // GetDistributionConfigCommand (initial)
      mockSend.mockResolvedValueOnce({
        ETag: 'E2QWRUHAPOMQZL',
        DistributionConfig: {
          CallerReference: 'original-caller-ref',
          Enabled: true,
        },
      });
      // UpdateDistributionCommand (disable)
      mockSend.mockResolvedValueOnce({
        ETag: 'E3NEWETAG',
      });
      // GetDistributionCommand (wait for stable: Status=Deployed AND Enabled=false)
      mockSend.mockResolvedValueOnce({
        Distribution: {
          Id: 'EDFDVBD6EXAMPLE',
          Status: 'Deployed',
          DistributionConfig: { Enabled: false },
        },
      });
      // GetDistributionConfigCommand (re-fetch ETag after waiting)
      mockSend.mockResolvedValueOnce({
        ETag: 'E4FINALETAG',
        DistributionConfig: {
          CallerReference: 'original-caller-ref',
          Enabled: false,
        },
      });
      // DeleteDistributionCommand
      mockSend.mockResolvedValueOnce({});

      await provider.delete(
        'MyDistribution',
        'EDFDVBD6EXAMPLE',
        'AWS::CloudFront::Distribution'
      );

      expect(mockSend).toHaveBeenCalledTimes(5);

      // Verify initial GetDistributionConfigCommand
      const getConfigCall = mockSend.mock.calls[0][0];
      expect(getConfigCall.constructor.name).toBe('GetDistributionConfigCommand');
      expect(getConfigCall.input.Id).toBe('EDFDVBD6EXAMPLE');

      // Verify UpdateDistributionCommand (disable)
      const updateCall = mockSend.mock.calls[1][0];
      expect(updateCall.constructor.name).toBe('UpdateDistributionCommand');
      expect(updateCall.input.Id).toBe('EDFDVBD6EXAMPLE');
      expect(updateCall.input.IfMatch).toBe('E2QWRUHAPOMQZL');
      expect(updateCall.input.DistributionConfig.Enabled).toBe(false);

      // Verify DeleteDistributionCommand with final ETag
      const deleteCall = mockSend.mock.calls[4][0];
      expect(deleteCall.constructor.name).toBe('DeleteDistributionCommand');
      expect(deleteCall.input.Id).toBe('EDFDVBD6EXAMPLE');
      expect(deleteCall.input.IfMatch).toBe('E4FINALETAG');
    });

    it('should keep waiting when GetDistribution still reports Enabled=true after disable (eventual consistency)', async () => {
      // Speed up the test: cap the wait loop with a fake timer for the sleeps.
      // We don't actually need timers here because each polling round only sleeps
      // when the stable condition is not met; we satisfy it on the second poll.
      vi.useFakeTimers();

      try {
        // GetDistributionConfigCommand (initial)
        mockSend.mockResolvedValueOnce({
          ETag: 'E2QWRUHAPOMQZL',
          DistributionConfig: {
            CallerReference: 'original-caller-ref',
            Enabled: true,
          },
        });
        // UpdateDistributionCommand (disable)
        mockSend.mockResolvedValueOnce({
          ETag: 'E3NEWETAG',
        });
        // GetDistributionCommand (1st poll: stale read - still Enabled=true)
        mockSend.mockResolvedValueOnce({
          Distribution: {
            Id: 'EDFDVBD6EXAMPLE',
            Status: 'Deployed',
            DistributionConfig: { Enabled: true },
          },
        });
        // GetDistributionCommand (2nd poll: still propagating, InProgress)
        mockSend.mockResolvedValueOnce({
          Distribution: {
            Id: 'EDFDVBD6EXAMPLE',
            Status: 'InProgress',
            DistributionConfig: { Enabled: false },
          },
        });
        // GetDistributionCommand (3rd poll: stable Disabled+Deployed)
        mockSend.mockResolvedValueOnce({
          Distribution: {
            Id: 'EDFDVBD6EXAMPLE',
            Status: 'Deployed',
            DistributionConfig: { Enabled: false },
          },
        });
        // GetDistributionConfigCommand (re-fetch ETag after waiting)
        mockSend.mockResolvedValueOnce({
          ETag: 'E4FINALETAG',
          DistributionConfig: {
            CallerReference: 'original-caller-ref',
            Enabled: false,
          },
        });
        // DeleteDistributionCommand
        mockSend.mockResolvedValueOnce({});

        const deletePromise = provider.delete(
          'MyDistribution',
          'EDFDVBD6EXAMPLE',
          'AWS::CloudFront::Distribution'
        );

        // Advance fake timers far enough to flush all the sleep loops
        // (5s + 7.5s + 11.25s = ~24s of polling backoff).
        await vi.advanceTimersByTimeAsync(60_000);
        await deletePromise;

        // The wait loop must NOT exit early on the first stale Deployed read.
        // We expect: GetConfig + Update + 3xGet + GetConfig + Delete = 7 calls.
        expect(mockSend).toHaveBeenCalledTimes(7);

        const deleteCall = mockSend.mock.calls[6][0];
        expect(deleteCall.constructor.name).toBe('DeleteDistributionCommand');
        expect(deleteCall.input.IfMatch).toBe('E4FINALETAG');
      } finally {
        vi.useRealTimers();
      }
    });

    it('waits for propagation when the distribution is ALREADY disabled but still InProgress (#1316)', async () => {
      // A prior interrupted destroy (or an out-of-band console disable) flips
      // the config to Enabled=false immediately while Status stays InProgress
      // for minutes. Pre-#1316 the delete path skipped the wait entirely in
      // that state and DeleteDistribution failed with "has not been disabled"
      // on every retry until propagation completed.
      vi.useFakeTimers();
      try {
        // GetDistributionConfigCommand (initial): already disabled
        mockSend.mockResolvedValueOnce({
          ETag: 'E1',
          DistributionConfig: { CallerReference: 'orig', Enabled: false },
        });
        // Poll 1: disable still propagating
        mockSend.mockResolvedValueOnce({
          Distribution: {
            Id: 'EDFDVBD6EXAMPLE',
            Status: 'InProgress',
            DistributionConfig: { Enabled: false },
          },
        });
        // Poll 2: settled
        mockSend.mockResolvedValueOnce({
          Distribution: {
            Id: 'EDFDVBD6EXAMPLE',
            Status: 'Deployed',
            DistributionConfig: { Enabled: false },
          },
        });
        // GetDistributionConfigCommand (ETag re-fetch after the wait)
        mockSend.mockResolvedValueOnce({
          ETag: 'E2',
          DistributionConfig: { CallerReference: 'orig', Enabled: false },
        });
        // DeleteDistributionCommand
        mockSend.mockResolvedValueOnce({});

        const deletePromise = provider.delete(
          'MyDistribution',
          'EDFDVBD6EXAMPLE',
          'AWS::CloudFront::Distribution'
        );
        await vi.advanceTimersByTimeAsync(10_000);
        await deletePromise;
      } finally {
        vi.useRealTimers();
      }

      expect(mockSend).toHaveBeenCalledTimes(5);
      // No disable UpdateDistribution was issued (it is already disabled).
      const commandNames = mockSend.mock.calls.map((c) => c[0].constructor.name);
      expect(commandNames).not.toContain('UpdateDistributionCommand');
      const deleteCall = mockSend.mock.calls[4][0];
      expect(deleteCall.constructor.name).toBe('DeleteDistributionCommand');
      // The ETag re-fetched AFTER the propagation settled is the one used.
      expect(deleteCall.input.IfMatch).toBe('E2');
    });

    it('already-disabled and already-Deployed deletes after a single confirming poll', async () => {
      mockSend.mockResolvedValueOnce({
        ETag: 'E1',
        DistributionConfig: { CallerReference: 'orig', Enabled: false },
      });
      mockSend.mockResolvedValueOnce({
        Distribution: {
          Id: 'EDFDVBD6EXAMPLE',
          Status: 'Deployed',
          DistributionConfig: { Enabled: false },
        },
      });
      mockSend.mockResolvedValueOnce({
        ETag: 'E1',
        DistributionConfig: { CallerReference: 'orig', Enabled: false },
      });
      mockSend.mockResolvedValueOnce({});

      await provider.delete(
        'MyDistribution',
        'EDFDVBD6EXAMPLE',
        'AWS::CloudFront::Distribution'
      );

      // GetConfig + 1 poll + GetConfig refetch + Delete = 4 sends: the settled
      // common case pays exactly one confirming read, no sleep.
      expect(mockSend).toHaveBeenCalledTimes(4);
      expect(mockSend.mock.calls[3][0].constructor.name).toBe('DeleteDistributionCommand');
    });

    it('should handle NoSuchDistribution gracefully', async () => {
      // GetDistributionConfigCommand throws NoSuchDistribution
      mockSend.mockRejectedValueOnce(
        new NoSuchDistribution({
          $metadata: {},
          message: 'The specified distribution does not exist.',
        })
      );

      await provider.delete(
        'MyDistribution',
        'EDFDVBD6EXAMPLE',
        'AWS::CloudFront::Distribution'
      );

      expect(mockSend).toHaveBeenCalledTimes(1);
    });
  });

  describe('Tags backfill (#609)', () => {
    it('create with Tags routes through CreateDistributionWithTagsCommand', async () => {
      // CreateDistributionWithTagsCommand
      mockSend.mockResolvedValueOnce({
        Distribution: {
          Id: 'EDFDVBD6EXAMPLE',
          DomainName: 'd111111abcdef8.cloudfront.net',
        },
      });

      await provider.create('MyDistribution', 'AWS::CloudFront::Distribution', {
        DistributionConfig: {
          DefaultCacheBehavior: {
            TargetOriginId: 'myS3Origin',
            ViewerProtocolPolicy: 'redirect-to-https',
          },
          Enabled: true,
        },
        Tags: [
          { Key: 'Owner', Value: 'team-x' },
          { Key: 'Env', Value: 'prod' },
        ],
      });

      const createCall = mockSend.mock.calls[0][0];
      expect(createCall.constructor.name).toBe('CreateDistributionWithTagsCommand');
      expect(createCall.input.DistributionConfigWithTags.Tags.Items).toEqual([
        { Key: 'Owner', Value: 'team-x' },
        { Key: 'Env', Value: 'prod' },
      ]);
      expect(
        createCall.input.DistributionConfigWithTags.DistributionConfig.CallerReference
      ).toBeDefined();
    });

    it('create without Tags routes through plain CreateDistributionCommand', async () => {
      mockSend.mockResolvedValueOnce({
        Distribution: { Id: 'EDFDVBD6EXAMPLE', DomainName: 'd1.cloudfront.net' },
      });

      await provider.create('MyDistribution', 'AWS::CloudFront::Distribution', {
        DistributionConfig: {
          DefaultCacheBehavior: {
            TargetOriginId: 'myS3Origin',
            ViewerProtocolPolicy: 'redirect-to-https',
          },
          Enabled: true,
        },
      });

      const createCall = mockSend.mock.calls[0][0];
      expect(createCall.constructor.name).toBe('CreateDistributionCommand');
    });

    it('create with empty Tags array routes through plain CreateDistributionCommand', async () => {
      // An empty `Tags: []` from CFn is semantically identical to "no tags";
      // routing through the tags-enabled command class would still hit the
      // same control plane for no benefit, so we collapse to the simpler call.
      mockSend.mockResolvedValueOnce({
        Distribution: { Id: 'EDFDVBD6EXAMPLE', DomainName: 'd1.cloudfront.net' },
      });

      await provider.create('MyDistribution', 'AWS::CloudFront::Distribution', {
        DistributionConfig: {
          DefaultCacheBehavior: {
            TargetOriginId: 'myS3Origin',
            ViewerProtocolPolicy: 'redirect-to-https',
          },
          Enabled: true,
        },
        Tags: [],
      });

      expect(mockSend.mock.calls[0][0].constructor.name).toBe('CreateDistributionCommand');
    });

    it('update adds new tags via TagResource', async () => {
      const arn = 'arn:aws:cloudfront::123456789012:distribution/EDFDVBD6EXAMPLE';
      mockSend.mockResolvedValueOnce({
        ETag: 'E1',
        DistributionConfig: { CallerReference: 'orig', Enabled: true },
      }); // GetDistributionConfig
      mockSend.mockResolvedValueOnce({}); // UpdateDistribution
      mockSend.mockResolvedValueOnce({
        Distribution: { Id: 'EDFDVBD6EXAMPLE', DomainName: 'd1.cloudfront.net', ARN: arn },
      }); // GetDistribution
      mockSend.mockResolvedValueOnce({}); // TagResource

      await provider.update(
        'MyDistribution',
        'EDFDVBD6EXAMPLE',
        'AWS::CloudFront::Distribution',
        {
          DistributionConfig: { Enabled: true },
          Tags: [{ Key: 'NewKey', Value: 'NewVal' }],
        },
        {
          DistributionConfig: { Enabled: true },
        }
      );

      expect(mockSend).toHaveBeenCalledTimes(4);
      const tagCall = mockSend.mock.calls[3][0];
      expect(tagCall.constructor.name).toBe('TagResourceCommand');
      expect(tagCall.input.Resource).toBe(arn);
      expect(tagCall.input.Tags.Items).toEqual([{ Key: 'NewKey', Value: 'NewVal' }]);
    });

    it('update removes dropped tags via UntagResource', async () => {
      const arn = 'arn:aws:cloudfront::123456789012:distribution/EDFDVBD6EXAMPLE';
      mockSend.mockResolvedValueOnce({
        ETag: 'E1',
        DistributionConfig: { CallerReference: 'orig', Enabled: true },
      });
      mockSend.mockResolvedValueOnce({}); // UpdateDistribution
      mockSend.mockResolvedValueOnce({
        Distribution: { Id: 'EDFDVBD6EXAMPLE', DomainName: 'd1.cloudfront.net', ARN: arn },
      });
      mockSend.mockResolvedValueOnce({}); // UntagResource

      await provider.update(
        'MyDistribution',
        'EDFDVBD6EXAMPLE',
        'AWS::CloudFront::Distribution',
        {
          DistributionConfig: { Enabled: true },
          Tags: [],
        },
        {
          DistributionConfig: { Enabled: true },
          Tags: [{ Key: 'Stale', Value: 'v' }],
        }
      );

      expect(mockSend).toHaveBeenCalledTimes(4);
      const untagCall = mockSend.mock.calls[3][0];
      expect(untagCall.constructor.name).toBe('UntagResourceCommand');
      expect(untagCall.input.Resource).toBe(arn);
      expect(untagCall.input.TagKeys.Items).toEqual(['Stale']);
    });

    it('update value-change on same key issues only TagResource (no Untag)', async () => {
      const arn = 'arn:aws:cloudfront::123456789012:distribution/EDFDVBD6EXAMPLE';
      mockSend.mockResolvedValueOnce({
        ETag: 'E1',
        DistributionConfig: { CallerReference: 'orig', Enabled: true },
      });
      mockSend.mockResolvedValueOnce({}); // UpdateDistribution
      mockSend.mockResolvedValueOnce({
        Distribution: { Id: 'EDFDVBD6EXAMPLE', DomainName: 'd1.cloudfront.net', ARN: arn },
      });
      mockSend.mockResolvedValueOnce({}); // TagResource

      await provider.update(
        'MyDistribution',
        'EDFDVBD6EXAMPLE',
        'AWS::CloudFront::Distribution',
        {
          DistributionConfig: { Enabled: true },
          Tags: [{ Key: 'Env', Value: 'prod' }],
        },
        {
          DistributionConfig: { Enabled: true },
          Tags: [{ Key: 'Env', Value: 'dev' }],
        }
      );

      expect(mockSend).toHaveBeenCalledTimes(4);
      expect(mockSend.mock.calls[3][0].constructor.name).toBe('TagResourceCommand');
      expect(mockSend.mock.calls[3][0].input.Tags.Items).toEqual([
        { Key: 'Env', Value: 'prod' },
      ]);
    });

    it('update with unchanged tags issues neither Tag nor Untag', async () => {
      const arn = 'arn:aws:cloudfront::123456789012:distribution/EDFDVBD6EXAMPLE';
      mockSend.mockResolvedValueOnce({
        ETag: 'E1',
        DistributionConfig: { CallerReference: 'orig', Enabled: true },
      });
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({
        Distribution: { Id: 'EDFDVBD6EXAMPLE', DomainName: 'd1.cloudfront.net', ARN: arn },
      });

      await provider.update(
        'MyDistribution',
        'EDFDVBD6EXAMPLE',
        'AWS::CloudFront::Distribution',
        {
          DistributionConfig: { Enabled: true },
          Tags: [{ Key: 'Env', Value: 'prod' }],
        },
        {
          DistributionConfig: { Enabled: true },
          Tags: [{ Key: 'Env', Value: 'prod' }],
        }
      );

      // GetConfig + Update + GetDistribution = 3 (no Tag/Untag)
      expect(mockSend).toHaveBeenCalledTimes(3);
    });

    it('update with tag diff but missing ARN THROWS (issue #740 — refuses to silently drop the tag update)', async () => {
      // Defensive guard against a hypothetical SDK regression where
      // GetDistribution stops returning ARN. Pre-#740 this was a warn-
      // and-skip (silent tag drop); now we throw so state is not written
      // and the next deploy retries — surfaces the SDK regression to the
      // operator instead of silently accruing AWS-side tag drift.
      mockSend.mockResolvedValueOnce({
        ETag: 'E1',
        DistributionConfig: { CallerReference: 'orig', Enabled: true },
      });
      mockSend.mockResolvedValueOnce({}); // UpdateDistribution
      mockSend.mockResolvedValueOnce({
        Distribution: { Id: 'EDFDVBD6EXAMPLE', DomainName: 'd1.cloudfront.net' /* no ARN */ },
      });

      await expect(
        provider.update(
          'MyDistribution',
          'EDFDVBD6EXAMPLE',
          'AWS::CloudFront::Distribution',
          {
            DistributionConfig: { Enabled: true },
            Tags: [{ Key: 'NewKey', Value: 'NewVal' }],
          },
          {
            DistributionConfig: { Enabled: true },
          }
        )
      ).rejects.toThrow(/GetDistribution returned no ARN/);

      // GetConfig + Update + GetDistribution = 3 sends fired before throw.
      // No Tag/Untag attempted (we throw before reaching the AWS tag call).
      expect(mockSend).toHaveBeenCalledTimes(3);
    });

    it('update with NO tag diff and no ARN does NOT warn (no-op skip is silent)', async () => {
      // computeTagDiff short-circuits before touching ARN, so a no-op
      // update never logs the "skipping tag diff" warn — that warn is
      // reserved for the load-bearing case of a missing-ARN + non-empty
      // delta (where the silent drop would actually lose user intent).
      mockSend.mockResolvedValueOnce({
        ETag: 'E1',
        DistributionConfig: { CallerReference: 'orig', Enabled: true },
      });
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({
        Distribution: { Id: 'EDFDVBD6EXAMPLE', DomainName: 'd1.cloudfront.net' /* no ARN */ },
      });

      await provider.update(
        'MyDistribution',
        'EDFDVBD6EXAMPLE',
        'AWS::CloudFront::Distribution',
        { DistributionConfig: { Enabled: true } },
        { DistributionConfig: { Enabled: true } }
      );

      expect(mockSend).toHaveBeenCalledTimes(3);
      // Guards against an "always warn" refactor: a true no-op must stay
      // quiet, otherwise routine deploys spam the log with false alarms.
      expect(childLogger.warn).not.toHaveBeenCalled();
    });

    it('update tag-side failure THROWS (issue #740 — was warn-swallow, now propagates as ProvisioningError)', async () => {
      // Pre-#740: warn-and-continue let the deploy engine record the new
      // properties.Tags into state as if applied. AWS-side tags then
      // stayed stale FOREVER (next deploy sees no diff → no retry).
      //
      // Post-#740: throw a ProvisioningError so state is NOT written.
      // The next deploy compares the still-old state Tags vs new template
      // Tags → tag-diff re-fires. UpdateDistribution will re-issue against
      // the now-current config but AWS accepts that as a no-op idempotently.
      //
      // The trade-off (extra UpdateDistribution noise on retry) is much
      // cheaper than silent tag drift.
      const arn = 'arn:aws:cloudfront::123456789012:distribution/EDFDVBD6EXAMPLE';
      mockSend.mockResolvedValueOnce({
        ETag: 'E1',
        DistributionConfig: { CallerReference: 'orig', Enabled: true },
      });
      mockSend.mockResolvedValueOnce({}); // UpdateDistribution
      mockSend.mockResolvedValueOnce({
        Distribution: { Id: 'EDFDVBD6EXAMPLE', DomainName: 'd1.cloudfront.net', ARN: arn },
      });
      mockSend.mockRejectedValueOnce(new Error('AccessDeniedException: tag policy denies')); // TagResource

      await expect(
        provider.update(
          'MyDistribution',
          'EDFDVBD6EXAMPLE',
          'AWS::CloudFront::Distribution',
          {
            DistributionConfig: { Enabled: true },
            Tags: [{ Key: 'NewKey', Value: 'NewVal' }],
          },
          { DistributionConfig: { Enabled: true } }
        )
      ).rejects.toThrow(/tag diff failed.*AccessDeniedException/s);

      // GetConfig + Update + GetDistribution + TagResource = 4 sends attempted.
      expect(mockSend).toHaveBeenCalledTimes(4);
    });

    it('update mixed adds + removes issues Untag then Tag in that order', async () => {
      const arn = 'arn:aws:cloudfront::123456789012:distribution/EDFDVBD6EXAMPLE';
      mockSend.mockResolvedValueOnce({
        ETag: 'E1',
        DistributionConfig: { CallerReference: 'orig', Enabled: true },
      });
      mockSend.mockResolvedValueOnce({});
      mockSend.mockResolvedValueOnce({
        Distribution: { Id: 'EDFDVBD6EXAMPLE', DomainName: 'd1.cloudfront.net', ARN: arn },
      });
      mockSend.mockResolvedValueOnce({}); // UntagResource
      mockSend.mockResolvedValueOnce({}); // TagResource

      await provider.update(
        'MyDistribution',
        'EDFDVBD6EXAMPLE',
        'AWS::CloudFront::Distribution',
        {
          DistributionConfig: { Enabled: true },
          Tags: [{ Key: 'Env', Value: 'prod' }],
        },
        {
          DistributionConfig: { Enabled: true },
          Tags: [{ Key: 'Owner', Value: 'team-x' }],
        }
      );

      expect(mockSend).toHaveBeenCalledTimes(5);
      expect(mockSend.mock.calls[3][0].constructor.name).toBe('UntagResourceCommand');
      expect(mockSend.mock.calls[3][0].input.TagKeys.Items).toEqual(['Owner']);
      expect(mockSend.mock.calls[4][0].constructor.name).toBe('TagResourceCommand');
      expect(mockSend.mock.calls[4][0].input.Tags.Items).toEqual([{ Key: 'Env', Value: 'prod' }]);
    });
  });

  describe('readCurrentState', () => {
    it('returns undefined for a non-CloudFront resource type', async () => {
      const result = bagOf(await provider.readCurrentState(
        'EDFDVBD6EXAMPLE',
        'MyDistribution',
        'AWS::S3::Bucket'
      ));
      expect(result).toBeUndefined();
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('returns RESOURCE_NOT_FOUND when the distribution no longer exists', async () => {
      mockSend.mockRejectedValueOnce(
        new NoSuchDistribution({ message: 'gone', $metadata: {} })
      );
      const result = await provider.readCurrentState(
        'EDFDVBD6EXAMPLE',
        'MyDistribution',
        'AWS::CloudFront::Distribution'
      );
      expect(result).toBe(RESOURCE_NOT_FOUND);
    });

    it('rethrows a non-not-found error instead of reporting the distribution gone', async () => {
      mockSend.mockRejectedValueOnce(
        Object.assign(new Error('User is not authorized'), { name: 'AccessDenied' })
      );
      await expect(
        provider.readCurrentState('EDFDVBD6EXAMPLE', 'MyDistribution', 'AWS::CloudFront::Distribution')
      ).rejects.toThrow('not authorized');
    });

    it('inverts convertToSdkFormat: drops Quantity wrappers + CallerReference, surfaces tags', async () => {
      // GetDistributionConfigCommand — AWS-shape DistributionConfig with
      // the { Quantity, Items } wrappers cdkd's create path injects.
      mockSend.mockResolvedValueOnce({
        ETag: 'E2QWRUHAPOMQZL',
        DistributionConfig: {
          CallerReference: '1700000000000-MyDistribution-abc123',
          Comment: 'integ',
          Enabled: true,
          DefaultRootObject: 'index.html',
          Aliases: { Quantity: 1, Items: ['cdn.example.com'] },
          Origins: {
            Quantity: 1,
            Items: [
              {
                Id: 'myS3Origin',
                DomainName: 'bucket.s3.amazonaws.com',
                CustomHeaders: {
                  Quantity: 1,
                  Items: [{ HeaderName: 'X-From', HeaderValue: 'cdn' }],
                },
                CustomOriginConfig: {
                  HTTPPort: 80,
                  HTTPSPort: 443,
                  OriginSslProtocols: { Quantity: 1, Items: ['TLSv1.2'] },
                },
              },
            ],
          },
          DefaultCacheBehavior: {
            TargetOriginId: 'myS3Origin',
            ViewerProtocolPolicy: 'redirect-to-https',
            AllowedMethods: {
              Quantity: 2,
              Items: ['GET', 'HEAD'],
              CachedMethods: { Quantity: 2, Items: ['GET', 'HEAD'] },
            },
          },
          CacheBehaviors: {
            Quantity: 1,
            Items: [
              {
                PathPattern: '/api/*',
                TargetOriginId: 'myS3Origin',
                ViewerProtocolPolicy: 'https-only',
                ForwardedValues: {
                  QueryString: true,
                  Headers: { Quantity: 1, Items: ['Authorization'] },
                },
              },
            ],
          },
        },
      });
      // GetDistributionCommand (ARN for tag lookup)
      mockSend.mockResolvedValueOnce({
        Distribution: { ARN: 'arn:aws:cloudfront::111122223333:distribution/EDFDVBD6EXAMPLE' },
      });
      // ListTagsForResourceCommand — includes an aws:cdk:* tag that must
      // be filtered out (CDK auto-injects it; comparing it fires false drift).
      mockSend.mockResolvedValueOnce({
        Tags: {
          Items: [
            { Key: 'Env', Value: 'prod' },
            { Key: 'aws:cdk:path', Value: 'Stack/Distribution/Resource' },
          ],
        },
      });

      const result = bagOf(await provider.readCurrentState(
        'EDFDVBD6EXAMPLE',
        'MyDistribution',
        'AWS::CloudFront::Distribution'
      ));

      expect(result).toBeDefined();
      const cfg = result!['DistributionConfig'] as Record<string, unknown>;

      // CallerReference dropped.
      expect(cfg['CallerReference']).toBeUndefined();
      // Top-level Quantity + Items → bare arrays.
      expect(cfg['Aliases']).toEqual(['cdn.example.com']);
      expect(Array.isArray(cfg['Origins'])).toBe(true);
      expect(Array.isArray(cfg['CacheBehaviors'])).toBe(true);

      // Nested origin fields unwrapped. The inverse ALSO restores the CFn
      // spelling (OriginCustomHeaders — the SDK member is CustomHeaders) so
      // the drift comparator sees the template's key (issue #1373).
      const origin = (cfg['Origins'] as Record<string, unknown>[])[0]!;
      expect(origin['OriginCustomHeaders']).toEqual([
        { HeaderName: 'X-From', HeaderValue: 'cdn' },
      ]);
      expect(origin['CustomHeaders']).toBeUndefined();
      const customOrigin = origin['CustomOriginConfig'] as Record<string, unknown>;
      // Inverse restores the CFn spelling (OriginSSLProtocols) so the drift
      // comparator sees the template's key (issue #1370 casing class).
      expect(customOrigin['OriginSSLProtocols']).toEqual(['TLSv1.2']);
      expect(customOrigin['OriginSslProtocols']).toBeUndefined();

      // DefaultCacheBehavior: AllowedMethods unwraps to a bare array, and the
      // AWS-nested CachedMethods is hoisted to a sibling bare array (matching
      // the CFn shape CDK synthesizes).
      const dcb = cfg['DefaultCacheBehavior'] as Record<string, unknown>;
      expect(dcb['AllowedMethods']).toEqual(['GET', 'HEAD']);
      expect(dcb['CachedMethods']).toEqual(['GET', 'HEAD']);

      // CacheBehaviors[].ForwardedValues.Headers unwrapped.
      const cb = (cfg['CacheBehaviors'] as Record<string, unknown>[])[0]!;
      const fv = cb['ForwardedValues'] as Record<string, unknown>;
      expect(fv['Headers']).toEqual(['Authorization']);

      // Tags surfaced, aws:cdk:* filtered out.
      expect(result!['Tags']).toEqual([{ Key: 'Env', Value: 'prod' }]);
    });

    it('unwraps the deeper cache-behavior {Quantity,Items} fields (LambdaFunctionAssociations + 3-level ForwardedValues.Cookies.WhitelistedNames + QueryStringCacheKeys)', async () => {
      // These fields are in CACHE_BEHAVIOR_QUANTITY_FIELDS but not covered by
      // the main round-trip above; the 3-level Cookies.WhitelistedNames path
      // exercises unwrapQuantityAtPath's multi-level recursion specifically.
      mockSend.mockResolvedValueOnce({
        DistributionConfig: {
          CallerReference: 'ref',
          Enabled: true,
          Comment: '',
          DefaultCacheBehavior: {
            TargetOriginId: 'o',
            ViewerProtocolPolicy: 'https-only',
            LambdaFunctionAssociations: {
              Quantity: 1,
              Items: [{ EventType: 'origin-request', LambdaFunctionARN: 'arn:aws:lambda:...' }],
            },
            FunctionAssociations: { Quantity: 0, Items: [] },
            ForwardedValues: {
              QueryString: true,
              QueryStringCacheKeys: { Quantity: 1, Items: ['lang'] },
              Cookies: {
                Forward: 'whitelist',
                WhitelistedNames: { Quantity: 2, Items: ['sid', 'theme'] },
              },
            },
          },
        },
      });
      mockSend.mockResolvedValueOnce({
        Distribution: { ARN: 'arn:aws:cloudfront::111122223333:distribution/EDFDVBD6EXAMPLE' },
      });
      mockSend.mockResolvedValueOnce({ Tags: { Items: [] } });

      const result = bagOf(await provider.readCurrentState(
        'EDFDVBD6EXAMPLE',
        'MyDistribution',
        'AWS::CloudFront::Distribution'
      ));

      const dcb = (result!['DistributionConfig'] as Record<string, unknown>)[
        'DefaultCacheBehavior'
      ] as Record<string, unknown>;
      expect(dcb['LambdaFunctionAssociations']).toEqual([
        { EventType: 'origin-request', LambdaFunctionARN: 'arn:aws:lambda:...' },
      ]);
      expect(dcb['FunctionAssociations']).toEqual([]);
      const fv = dcb['ForwardedValues'] as Record<string, unknown>;
      expect(fv['QueryStringCacheKeys']).toEqual(['lang']);
      // The 3-level nested path: ForwardedValues.Cookies.WhitelistedNames.
      const cookies = fv['Cookies'] as Record<string, unknown>;
      expect(cookies['WhitelistedNames']).toEqual(['sid', 'theme']);
      expect(cookies['Forward']).toBe('whitelist');
    });

    it('returns DistributionConfig without Tags key when no user tags exist', async () => {
      mockSend.mockResolvedValueOnce({
        DistributionConfig: { CallerReference: 'ref', Enabled: true, Comment: '' },
      });
      mockSend.mockResolvedValueOnce({
        Distribution: { ARN: 'arn:aws:cloudfront::111122223333:distribution/EDFDVBD6EXAMPLE' },
      });
      mockSend.mockResolvedValueOnce({ Tags: { Items: [] } });

      const result = bagOf(await provider.readCurrentState(
        'EDFDVBD6EXAMPLE',
        'MyDistribution',
        'AWS::CloudFront::Distribution'
      ));
      expect(result).toBeDefined();
      expect(result!['Tags']).toBeUndefined();
      expect(result!['DistributionConfig']).toEqual({ Enabled: true, Comment: '' });
    });

    it('passes OriginGroups through UNCHANGED — it is {Quantity,Items} in both CFn and the SDK (#873)', async () => {
      // The CFn DistributionConfig.OriginGroups property (+ its inner Members /
      // FailoverCriteria.StatusCodes) is ITSELF a { Quantity, Items } object, so
      // it must NOT be unwrapped like Origins/CacheBehaviors/Aliases — the
      // template and the AWS read-back are identical and compare equal.
      const originGroups = {
        Quantity: 1,
        Items: [
          {
            Id: 'group1',
            FailoverCriteria: { StatusCodes: { Quantity: 4, Items: [500, 502, 503, 504] } },
            Members: {
              Quantity: 2,
              Items: [{ OriginId: 'origin1' }, { OriginId: 'origin2' }],
            },
          },
        ],
      };
      mockSend.mockResolvedValueOnce({
        DistributionConfig: { CallerReference: 'ref', Enabled: true, Comment: '', OriginGroups: originGroups },
      });
      mockSend.mockResolvedValueOnce({
        Distribution: { ARN: 'arn:aws:cloudfront::111122223333:distribution/EDFDVBD6EXAMPLE' },
      });
      mockSend.mockResolvedValueOnce({ Tags: { Items: [] } });

      const result = bagOf(await provider.readCurrentState(
        'EDFDVBD6EXAMPLE',
        'MyDistribution',
        'AWS::CloudFront::Distribution'
      ));

      // OriginGroups is byte-equal to the input { Quantity, Items } shape — not
      // unwrapped to a bare array (which is what caused the #873 phantom drift).
      expect((result!['DistributionConfig'] as Record<string, unknown>)['OriginGroups']).toEqual(
        originGroups
      );
    });

    it('still returns DistributionConfig when the tag read finds the distribution gone', async () => {
      mockSend.mockResolvedValueOnce({
        DistributionConfig: { CallerReference: 'ref', Enabled: true },
      });
      // GetDistributionCommand answers NoSuchDistribution: the tags are omitted.
      mockSend.mockRejectedValueOnce(new NoSuchDistribution({ $metadata: {}, message: 'gone' }));

      const result = bagOf(await provider.readCurrentState(
        'EDFDVBD6EXAMPLE',
        'MyDistribution',
        'AWS::CloudFront::Distribution'
      ));
      expect(result).toBeDefined();
      expect(result!['DistributionConfig']).toEqual({ Enabled: true });
      expect(result!['Tags']).toBeUndefined();
    });

    it('rejects the read when the tag read fails for another reason', async () => {
      // go-to-k/cdkd#6759: only NoSuchDistribution / NoSuchResource omit the tags.
      mockSend.mockResolvedValueOnce({
        DistributionConfig: { CallerReference: 'ref', Enabled: true },
      });
      mockSend.mockRejectedValueOnce(new Error('throttled'));

      await expect(
        provider.readCurrentState('EDFDVBD6EXAMPLE', 'MyDistribution', 'AWS::CloudFront::Distribution')
      ).rejects.toThrow('throttled');
    });

    it('readCurrentState output is byte-stable across two reads (no phantom drift)', async () => {
      const awsConfig = {
        CallerReference: '1700000000000-MyDistribution-abc123',
        Comment: 'integ',
        Enabled: true,
        Origins: {
          Quantity: 1,
          Items: [{ Id: 'o1', DomainName: 'b.s3.amazonaws.com' }],
        },
        DefaultCacheBehavior: {
          TargetOriginId: 'o1',
          ViewerProtocolPolicy: 'redirect-to-https',
        },
      };
      const read = async () => {
        mockSend.mockResolvedValueOnce({ DistributionConfig: { ...awsConfig } });
        mockSend.mockResolvedValueOnce({
          Distribution: { ARN: 'arn:aws:cloudfront::111122223333:distribution/EDFDVBD6EXAMPLE' },
        });
        mockSend.mockResolvedValueOnce({ Tags: { Items: [{ Key: 'Env', Value: 'prod' }] } });
        return bagOf(await provider.readCurrentState(
          'EDFDVBD6EXAMPLE',
          'MyDistribution',
          'AWS::CloudFront::Distribution'
        ));
      };
      const first = await read();
      const second = await read();
      expect(JSON.stringify(first)).toEqual(JSON.stringify(second));
    });
  });

  describe('getDriftUnknownPaths', () => {
    it('excludes only CallerReference for CloudFront::Distribution (OriginGroups #873 and Logging.Bucket #6854 are drift-checked)', () => {
      expect(provider.getDriftUnknownPaths('AWS::CloudFront::Distribution')).toEqual([
        'DistributionConfig.CallerReference',
      ]);
    });

    it('declares GeoRestriction.Locations as an unordered set (CloudFront does not preserve submission order)', () => {
      expect(provider.getDriftUnorderedPaths('AWS::CloudFront::Distribution')).toContain(
        'DistributionConfig.Restrictions.GeoRestriction.Locations[]'
      );
      expect(provider.getDriftUnorderedPaths('AWS::S3::Bucket')).toEqual([]);
    });

    it('returns an empty list for unrelated resource types', () => {
      expect(provider.getDriftUnknownPaths('AWS::S3::Bucket')).toEqual([]);
    });
  });

  // Auto-mode import resolves a distribution only from an explicit `--resource`
  // override. The `aws:cdk:path` tag walk that used to run here is gone (issue
  // #1134): AWS rejects `aws:`-prefixed tag writes, so that tag never exists on
  // a real resource and the walk could not match.
  describe('import', () => {
    beforeEach(() => {
      // Drop once-queued responses leaked by earlier tests: clearAllMocks()
      // clears calls but NOT unconsumed mockResolvedValueOnce entries.
      mockSend.mockReset();
    });

    const importInput = (overrides: Record<string, unknown> = {}) => ({
      logicalId: 'MyDistribution',
      resourceType: 'AWS::CloudFront::Distribution',
      stackName: 'MyStack',
      region: 'us-east-1',
      properties: {},
      ...overrides,
    });

    it('verifies an explicit id override via GetDistribution', async () => {
      mockSend.mockResolvedValueOnce({ Distribution: { Id: 'E2BBBBBBBBBBBB' } });
      const result = await provider.import(
        importInput({ knownPhysicalId: 'E2BBBBBBBBBBBB' })
      );
      expect(result).toEqual({ physicalId: 'E2BBBBBBBBBBBB', attributes: {} });
      const call = mockSend.mock.calls[0][0];
      expect(call.constructor.name).toBe('GetDistributionCommand');
    });

    it('returns null when an id override does not exist on AWS', async () => {
      mockSend.mockRejectedValueOnce(
        new NoSuchDistribution({ $metadata: {}, message: 'gone' })
      );
      const result = await provider.import(
        importInput({ knownPhysicalId: 'E2BBBBBBBBBBBB' })
      );
      expect(result).toBeNull();
    });

    it('returns null without any AWS call when no override is supplied (no aws:cdk:path tag walk)', async () => {
      // The aws:cdk:path tag walk is gone (issue #1134): AWS rejects
      // aws:-prefixed tag writes, so the tag never exists on a real resource.
      // With no explicit override the provider resolves nothing and returns
      // null immediately — the import flow relies on --resource / CFn lookup.
      const result = await provider.import(importInput());
      expect(result).toBeNull();
      expect(mockSend).not.toHaveBeenCalled();
    });
  });
});
