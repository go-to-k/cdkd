import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

const mockCloudControlSend = vi.fn();
const mockCloudControlConfigRegion = vi.fn();
const mockLoggerWarn = vi.fn();
const mockLoggerInfo = vi.fn();
const mockLoggerDebug = vi.fn();

// The package mock is required: RDS enrichment builds its own `new RDSClient({})`, bypassing the
// `aws-clients.js` mock.
const mockRdsSend = vi.fn();

vi.mock('@aws-sdk/client-rds', () => ({
  RDSClient: vi.fn(() => ({ send: mockRdsSend })),
  DescribeDBClustersCommand: vi.fn((input: unknown) => ({ __type: 'DescribeDBClusters', input })),
  DescribeDBInstancesCommand: vi.fn((input: unknown) => ({ __type: 'DescribeDBInstances', input })),
}));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: mockCloudControlConfigRegion },
    },
    cloudFormation: { send: vi.fn() },
    dynamoDB: { send: vi.fn() },
    apiGateway: { send: vi.fn() },
    cloudFront: { send: vi.fn() },
    lambda: { send: vi.fn() },
    eventBridge: { send: vi.fn() },
  }),
}));

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: () =>
    Promise.resolve({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: mockLoggerDebug,
      info: mockLoggerInfo,
      warn: mockLoggerWarn,
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return {
      child: () => child,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
  },
}));

import {
  clearResolvedResourceTimeouts,
  setResolvedResourceTimeouts,
} from '../../../src/provisioning/resource-timeout-registry.js';
import {
  CloudControlProvider,
  CloudControlOperationFailedError,
  CloudControlWaitAbandonedError,
  isTransientPollFailure,
} from '../../../src/provisioning/cloud-control-provider.js';
import {
  hasRedactedCause,
  isMarkedNonRetryable,
  isRetryableTransientError,
} from '../../../src/deployment/retryable-errors.js';
import { isWaitAbandonedError } from '../../../src/provisioning/wait-abandoned.js';
import { VERBOSE_POINTER } from '../../../src/utils/aws-failure-text.js';
import { displaySafe } from '../../../src/utils/display-safe.js';
import { setPasteableAwsProfile } from '../../../src/utils/pasteable-aws-profile.js';

const GRACE_MS = 2 * 60 * 1000;

/**
 * Union of all four already-deleted classifiers; copied as literals on purpose so importing their
 * list cannot move this fence with them.
 */
const ALREADY_DELETED_PHRASES = [
  'does not exist',
  'was not found',
  'not found',
  'No policy found',
  'NoSuchEntity',
  'NotFound',
  'NotFoundException',
  'ResourceNotFoundException',
];

/**
 * `$metadata` is required: the SDK stamps it on socket errors too, and their `name` is `Error`,
 * not the code.
 */
function transportError(message: string, code: string): Error {
  return Object.assign(new Error(message), {
    code,
    $metadata: { attempts: 3, totalRetryDelay: 58 },
  });
}

/**
 * The wire helpers resolve non-`Error` entries as ProgressEvent bodies; this wrapper forces a
 * rejection with a non-`Error`.
 */
class RawRejection {
  constructor(readonly value: unknown) {}
}

function rejectWith(value: unknown): RawRejection {
  return new RawRejection(value);
}

function commandName(call: unknown[]): string {
  return (call[0] as { constructor?: { name?: string } })?.constructor?.name ?? '';
}

function statusTokens(): string[] {
  return mockCloudControlSend.mock.calls
    .filter((c) => commandName(c) === 'GetResourceRequestStatusCommand')
    .map((c) => (c[0] as { input: { RequestToken: string } }).input.RequestToken);
}

function commandNames(): string[] {
  return mockCloudControlSend.mock.calls.map(commandName);
}

describe('CloudControlProvider.waitForOperation transport fence (#3236)', () => {
  afterEach(() => clearResolvedResourceTimeouts());

  let provider: CloudControlProvider;
  let now: number;
  let sleeps: number[];

  beforeEach(() => {
    vi.clearAllMocks();
    mockCloudControlConfigRegion.mockResolvedValue('ap-northeast-1');
    mockRdsSend.mockResolvedValue({ DBInstances: [] });
    provider = new CloudControlProvider();

    now = 1_780_000_000_000;
    sleeps = [];
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.spyOn(
      provider as unknown as { sleep: (ms: number) => Promise<void> },
      'sleep'
    ).mockImplementation((ms: number) => {
      sleeps.push(ms);
      now += ms;
      return Promise.resolve();
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function wireCreate(token: string, statuses: unknown[]): void {
    let poll = 0;
    mockCloudControlSend.mockImplementation((command: unknown) => {
      const name = (command as { constructor: { name: string } }).constructor.name;
      if (name === 'CreateResourceCommand') {
        return Promise.resolve({ ProgressEvent: { RequestToken: token } });
      }
      if (name === 'GetResourceRequestStatusCommand') {
        const next = statuses[Math.min(poll, statuses.length - 1)];
        poll++;
        if (next instanceof RawRejection) return Promise.reject(next.value);
        if (next instanceof Error) return Promise.reject(next);
        return Promise.resolve({ ProgressEvent: next });
      }
      if (name === 'DeleteResourceCommand') {
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-cleanup' } });
      }
      return Promise.resolve({});
    });
  }

  function wireDelete(token: string, statuses: unknown[]): void {
    let poll = 0;
    mockCloudControlSend.mockImplementation((command: unknown) => {
      const name = (command as { constructor: { name: string } }).constructor.name;
      if (name === 'DeleteResourceCommand') {
        return Promise.resolve({ ProgressEvent: { RequestToken: token } });
      }
      if (name === 'GetResourceRequestStatusCommand') {
        const next = statuses[Math.min(poll, statuses.length - 1)];
        poll++;
        if (next instanceof RawRejection) return Promise.reject(next.value);
        if (next instanceof Error) return Promise.reject(next);
        return Promise.resolve({ ProgressEvent: next });
      }
      return Promise.resolve({});
    });
  }

  describe('the poll is retried, on the SAME token', () => {
    it('recovers a CREATE whose status poll died with ECONNREFUSED', async () => {
      wireCreate('tok-rds', [
        transportError('connect ECONNREFUSED 100.72.0.178:443', 'ECONNREFUSED'),
        { OperationStatus: 'SUCCESS', Identifier: 'dash-bench-dev-dbwriter9b286e50' },
      ]);

      const result = await provider.create('Dbwriter9B286E50', 'AWS::RDS::DBInstance', {
        Engine: 'aurora-postgresql',
      });

      expect(result.physicalId).toBe('dash-bench-dev-dbwriter9b286e50');
      expect(statusTokens()).toEqual(['tok-rds', 'tok-rds']);
      expect(commandNames().filter((n) => n === 'CreateResourceCommand')).toHaveLength(1);
      expect(sleeps).toEqual([1000]);
    });

    it('keeps polling the original EFS replication CREATE past 900 seconds (#8385)', async () => {
      const start = now;
      wireCreate('tok-efs', [
        ...Array.from({ length: 100 }, () => ({ OperationStatus: 'IN_PROGRESS' })),
        { OperationStatus: 'SUCCESS', Identifier: 'fs-source' },
      ]);
      const result = await provider.create('Source', 'AWS::EFS::FileSystem', {
        ReplicationConfiguration: { Destinations: [{ FileSystemId: 'fs-destination', Region: 'us-east-1' }] },
      });
      expect(now - start).toBeGreaterThan(900_000);
      expect(result.physicalId).toBe('fs-source');
      expect(new Set(statusTokens())).toEqual(new Set(['tok-efs']));
      expect(commandNames().filter((n) => n === 'CreateResourceCommand')).toHaveLength(1);
    });

    it('recovers a CREATE whose status poll failed with EADDRNOTAVAIL (#4331)', async () => {
      wireCreate('tok-eks', [
        transportError('read EADDRNOTAVAIL', 'EADDRNOTAVAIL'),
        { OperationStatus: 'SUCCESS', Identifier: 'cdkd-eks-cluster' },
      ]);

      const result = await provider.create('Cluster', 'AWS::EKS::Cluster', { Name: 'x' });

      expect(result.physicalId).toBe('cdkd-eks-cluster');
      expect(statusTokens()).toEqual(['tok-eks', 'tok-eks']);
      expect(commandNames().filter((n) => n === 'CreateResourceCommand')).toHaveLength(1);
      expect(sleeps).toEqual([1000]);
    });

    it('recovers a DELETE whose status poll died in transit', async () => {
      wireDelete('tok-del', [
        transportError('socket hang up', 'ECONNRESET'),
        { OperationStatus: 'SUCCESS' },
      ]);

      await expect(
        provider.delete('Queue', 'my-queue', 'AWS::SQS::Queue', {}, { expectedRegion: 'ap-northeast-1' })
      ).resolves.toBeUndefined();

      expect(statusTokens()).toEqual(['tok-del', 'tok-del']);
      expect(commandNames().filter((n) => n === 'DeleteResourceCommand')).toHaveLength(1);
    });

    it.each([
      ['DNS failure of a dropped VPN', transportError('getaddrinfo EAI_AGAIN host', 'EAI_AGAIN')],
      ['no route to host', transportError('connect EHOSTUNREACH 10.0.0.1:443', 'EHOSTUNREACH')],
      [
        'SDK request timeout (name, no code)',
        Object.assign(new Error('Request did not complete before the request timeout'), {
          name: 'TimeoutError',
        }),
      ],
      [
        // Keep `$fault` and the status code: real throttles carry both, and the redaction decision
        // reads them.
        'throttle',
        Object.assign(new Error('Rate exceeded'), {
          name: 'ThrottlingException',
          $fault: 'client',
          $metadata: { httpStatusCode: 400, attempts: 1 },
        }),
      ],
      [
        'transient 5xx',
        Object.assign(new Error('Service Unavailable'), {
          $metadata: { httpStatusCode: 503 },
        }),
      ],
      [
        'a socket error one hop down the cause chain',
        Object.assign(new Error('wrapped'), {
          cause: transportError('connect ECONNREFUSED 10.1.2.3:443', 'ECONNREFUSED'),
        }),
      ],
      [
        'a code that only survived in the message text',
        new Error('connect ECONNREFUSED 100.72.0.170:443'),
      ],
    ])('re-polls after %s', async (_label, thrown) => {
      wireCreate('tok-x', [thrown, { OperationStatus: 'SUCCESS', Identifier: 'made-it' }]);

      await expect(
        provider.create('R', 'AWS::SQS::Queue', {})
      ).resolves.toMatchObject({ physicalId: 'made-it' });
      expect(statusTokens()).toEqual(['tok-x', 'tok-x']);
    });

    it.each([
      [
        'RequestTokenNotFoundException',
        Object.assign(new Error('Request token not found'), {
          name: 'RequestTokenNotFoundException',
        }),
      ],
      [
        'AccessDeniedException',
        Object.assign(new Error('User is not authorized'), { name: 'AccessDeniedException' }),
      ],
      ['a bare Error with nothing transport-shaped', new Error('something went sideways')],
    ])('does NOT re-poll after %s — the fence fails closed', async (_label, thrown) => {
      wireCreate('tok-y', [thrown, { OperationStatus: 'SUCCESS', Identifier: 'never' }]);

      await expect(provider.create('R', 'AWS::SQS::Queue', {})).rejects.toThrow();
      expect(statusTokens()).toEqual(['tok-y']);
    });

    it('...but STILL carries the token out on a non-transient poll failure', async () => {
      wireCreate('tok-denied', [
        Object.assign(new Error('User is not authorized to perform: cloudcontrol:GetResource'), {
          name: 'AccessDeniedException',
        }),
      ]);

      const error = (await provider.create('R', 'AWS::SQS::Queue', {}).then(
        () => undefined,
        (e: unknown) => e
      )) as CloudControlWaitAbandonedError;

      expect(error).toBeInstanceOf(CloudControlWaitAbandonedError);
      expect(error.requestToken).toBe('tok-denied');
      expect(error.message).toContain('--request-token tok-denied');
      expect(error.message).toContain('not retryable');
      expect(statusTokens()).toEqual(['tok-denied']);
      expect(sleeps).toEqual([]);
      expect(isMarkedNonRetryable(error)).toBe(true);
    });

    it('REDUCES an AWS-authored cause to its wire code, so no caller identity is persisted', async () => {
      const denied = Object.assign(
        new Error(
          'User: arn:aws:sts::123456789012:assumed-role/DeployRole/ci-build-4821 is not authorized to perform: cloudcontrol:GetResourceRequestStatus'
        ),
        { name: 'AccessDeniedException', $metadata: { httpStatusCode: 403 } }
      );
      wireCreate('tok-403', [denied]);

      const error = (await provider.create('R', 'AWS::SQS::Queue', {}).then(
        () => undefined,
        (e: unknown) => e
      )) as Error;

      expect(error.message).not.toContain('123456789012');
      expect(error.message).not.toContain('DeployRole');
      expect(error.message).not.toContain('ci-build-4821');
      expect(error.message).not.toContain('is not authorized to perform');
      expect(error.message).toContain('AccessDeniedException');
      expect((error as { cause?: unknown }).cause).toBe(denied);
      const debugged = mockLoggerDebug.mock.calls.map((c) => String(c[0])).join('\n');
      expect(debugged).toContain("the abandoned operation's underlying failure was");
      expect(debugged).toContain('is not authorized to perform');
      expect(debugged).toContain('123456789012');
    });

    it('stamps markRedactedCause ONLY when the chain carries the withheld text', async () => {
      const denied = Object.assign(new Error('User: arn:aws:sts::1:assumed-role/R/S is not authorized to perform: x'), {
        name: 'AccessDeniedException',
        $metadata: { httpStatusCode: 403 },
      });
      wireCreate('tok-mark', [denied]);
      const redacted = (await provider.create('R', 'AWS::SQS::Queue', {}).then(
        () => undefined,
        (e: unknown) => e
      )) as Error;
      expect(hasRedactedCause(redacted)).toBe(true);
      expect(((redacted as { cause?: Error }).cause)?.message).toContain('not authorized to perform');

      vi.clearAllMocks();
      mockCloudControlConfigRegion.mockResolvedValue('ap-northeast-1');
      wireCreate('tok-nomark', [transportError('connect ECONNREFUSED 10.0.0.1:443', 'ECONNREFUSED')]);
      const plain = (await provider.create('R', 'AWS::SQS::Queue', {}).then(
        () => undefined,
        (e: unknown) => e
      )) as Error;
      expect(hasRedactedCause(plain)).toBe(false);
    });

    it('reduces a cause carrying $fault but NO status code', async () => {
      const faulted = Object.assign(
        new Error('User: arn:aws:sts::123456789012:assumed-role/Deployer/sess-9 is not authorized'),
        { name: 'AccessDeniedException', $fault: 'client', $metadata: { attempts: 1 } }
      );
      wireCreate('tok-fault', [faulted]);

      const error = (await provider.create('R', 'AWS::SQS::Queue', {}).then(
        () => undefined,
        (e: unknown) => e
      )) as Error;

      expect(error.message).not.toContain('123456789012');
      expect(error.message).not.toContain('Deployer');
      expect(error.message).toContain('AccessDeniedException');
    });

    it('reduces a CREDENTIAL-resolution failure, which carries neither signal', async () => {
      const credFailure = Object.assign(
        new Error(
          'Command failed: /bin/sh -c \'echo "vault: token hvs.SUPERSECRET rejected" >&2; exit 1\'\nvault: token hvs.SUPERSECRET rejected\n'
        ),
        { name: 'CredentialsProviderError' }
      );
      wireCreate('tok-cred', [credFailure]);

      const error = (await provider.create('R', 'AWS::SQS::Queue', {}).then(
        () => undefined,
        (e: unknown) => e
      )) as Error;

      expect(error.message).not.toContain('hvs.SUPERSECRET');
      expect(error.message).not.toContain('/bin/sh');
      expect(error.message).toContain('CredentialsProviderError');
      const debugged = mockLoggerDebug.mock.calls.map((c) => String(c[0])).join('\n');
      expect(debugged).toContain('/bin/sh');
      expect(debugged).toContain('hvs.SUPERSECRET');
    });

    it('leaves a TRANSPORT cause unreduced — the reporter needs that wording', async () => {
      wireCreate('tok-sock', [
        transportError('connect ECONNREFUSED 100.72.0.178:443', 'ECONNREFUSED'),
      ]);

      const error = (await provider.create('R', 'AWS::SQS::Queue', {}).then(
        () => undefined,
        (e: unknown) => e
      )) as Error;

      expect(error.message).toContain('connect ECONNREFUSED 100.72.0.178:443');
      expect(error.message).not.toContain('Error. Re-run with --verbose');
    });

    it('says nothing about a cause on a PLAIN wall-clock timeout', async () => {
      wireCreate('tok-plain', [{ OperationStatus: 'IN_PROGRESS' }]);

      const error = (await provider.create('R', 'AWS::SQS::Queue', {}).then(
        () => undefined,
        (e: unknown) => e
      )) as Error;

      expect(error.message).toContain('timeout for R after');
      expect(error.message).not.toContain('non-Error value');
      expect(error.message).not.toContain(VERBOSE_POINTER);
      expect((error as { cause?: unknown }).cause).toBeUndefined();
      expect(hasRedactedCause(error)).toBe(false);
    });

    it("does not swallow the loop's OWN throws — a FAILED event still reaches remnant cleanup", async () => {
      wireCreate('tok-f', [
        {
          OperationStatus: 'FAILED',
          StatusMessage: 'stabilization failed',
          Identifier: 'cdkd-remnant',
          TypeName: 'AWS::Synthetics::Canary',
          ErrorCode: 'GeneralServiceException',
        },
      ]);

      const error = await provider
        .create('Canary', 'AWS::Synthetics::Canary', {})
        .then(
          () => undefined,
          (e: unknown) => e
        );

      expect(error).toBeInstanceOf(CloudControlOperationFailedError);
      expect(commandNames()).toContain('DeleteResourceCommand');
    });

    it('fails a FAILED event whose own StatusMessage names a socket error, instead of re-polling it', async () => {
      wireCreate('tok-handler-econn', [
        {
          OperationStatus: 'FAILED',
          StatusMessage: 'Resource handler returned message: "connect ECONNREFUSED 10.0.3.4:5432"',
          TypeName: 'AWS::RDS::DBInstance',
          ErrorCode: 'GeneralServiceException',
        },
      ]);

      const error = await provider
        .create('Db', 'AWS::RDS::DBInstance', {})
        .then(
          () => undefined,
          (e: unknown) => e
        );

      expect(error).toBeInstanceOf(CloudControlOperationFailedError);
      expect(error).not.toBeInstanceOf(CloudControlWaitAbandonedError);
      expect(statusTokens()).toEqual(['tok-handler-econn']);
      expect(sleeps).toEqual([]);
    });

    it('resets the grace on an answered poll, so a FLAKY link is not killed by an accumulated total', async () => {
      // 20 pairs (~370s of backoff) must exceed the 120s grace yet stay inside the 900s budget, or
      // the grace reset is not tested.
      const alternating: unknown[] = [];
      for (let i = 0; i < 20; i++) {
        alternating.push(transportError('connect ECONNRESET', 'ECONNRESET'));
        alternating.push({ OperationStatus: 'IN_PROGRESS' });
      }
      alternating.push({ OperationStatus: 'SUCCESS', Identifier: 'survived' });
      wireCreate('tok-flaky', alternating);

      const result = await provider.create('R', 'AWS::SQS::Queue', {});

      expect(result.physicalId).toBe('survived');
      expect(sleeps.reduce((a, b) => a + b, 0)).toBeGreaterThan(GRACE_MS);
    });

    it('announces each re-poll at DEFAULT verbosity, naming the cause and the next poll', async () => {
      wireCreate('tok-warn', [
        transportError('connect ECONNREFUSED 100.72.0.178:443', 'ECONNREFUSED'),
        { OperationStatus: 'SUCCESS', Identifier: 'made-it' },
      ]);

      await provider.create('R', 'AWS::SQS::Queue', {});

      const warned = mockLoggerWarn.mock.calls.map((c) => String(c[0]));
      expect(warned).toHaveLength(1);
      expect(warned[0]).toContain('could not read the Cloud Control operation status');
      expect(warned[0]).toContain('connect ECONNREFUSED 100.72.0.178:443');
      expect(warned[0]).toContain('re-polling the same request token');
      expect(warned[0]).toContain('may still be running');
    });

    it('renders the grace reason in the wording the troubleshooting page quotes', async () => {
      wireCreate('tok-reason', [transportError('connect ECONNREFUSED 10.0.0.1:443', 'ECONNREFUSED')]);

      const error = (await provider.create('R', 'AWS::SQS::Queue', {}).then(
        () => undefined,
        (e: unknown) => e
      )) as Error;

      expect(error.message).toMatch(/cdkd could not reach Cloud Control API for \d+s/);
    });
  });

  describe('when cdkd gives up, the RequestToken leaves on the error', () => {
    function neverClears(message = 'connect ECONNREFUSED 100.72.0.178:443', code = 'ECONNREFUSED') {
      return transportError(message, code);
    }

    it("the resume command carries the run's explicit --profile (go-to-k/cdkd#3959)", async () => {
      setPasteableAwsProfile('prod');
      try {
        wireCreate('tok-abandon-me', [neverClears()]);
        const error = (await provider.create('R', 'AWS::RDS::DBInstance', {}).then(
          () => undefined,
          (e: unknown) => e
        )) as CloudControlWaitAbandonedError;
        expect(error.message).toContain(
          'aws --profile prod cloudcontrol get-resource-request-status --request-token tok-abandon-me --region ap-northeast-1'
        );
      } finally {
        setPasteableAwsProfile(undefined);
      }
    });

    it('throws CloudControlWaitAbandonedError carrying the token and a resume command', async () => {
      wireCreate('tok-abandon-me', [neverClears()]);

      const error = (await provider
        .create('Dbwriter9B286E50', 'AWS::RDS::DBInstance', {})
        .then(
          () => undefined,
          (e: unknown) => e
        )) as CloudControlWaitAbandonedError;

      expect(error).toBeInstanceOf(CloudControlWaitAbandonedError);
      expect(error.requestToken).toBe('tok-abandon-me');
      expect(error.ccOperation).toBe('CREATE');
      expect(error.message).toContain(
        'aws cloudcontrol get-resource-request-status --request-token tok-abandon-me --region ap-northeast-1'
      );
      const elapsed = sleeps.reduce((a, b) => a + b, 0);
      expect(elapsed).toBeGreaterThanOrEqual(GRACE_MS);
      expect(elapsed).toBeLessThan(GRACE_MS * 2);
    });

    it('is NOT a CloudControlOperationFailedError, so remnant cleanup cannot delete by a half-seen id', async () => {
      wireCreate('tok-seen', [
        { OperationStatus: 'IN_PROGRESS', Identifier: 'db-half-seen' },
        neverClears(),
      ]);

      const error = (await provider
        .create('Db', 'AWS::RDS::DBInstance', {})
        .then(
          () => undefined,
          (e: unknown) => e
        )) as CloudControlWaitAbandonedError;

      expect(error).toBeInstanceOf(CloudControlWaitAbandonedError);
      expect(error).not.toBeInstanceOf(CloudControlOperationFailedError);
      expect(error.lastSeenIdentifier).toBe('db-half-seen');
      expect(error.message).toContain('db-half-seen');
      expect(commandNames()).not.toContain('DeleteResourceCommand');
    });

    it('marks a CREATE abandonment non-retryable, so the outer withRetry cannot duplicate the create', async () => {
      wireCreate('tok-throttled', [
        Object.assign(new Error('Rate exceeded'), {
          name: 'ThrottlingException',
          $fault: 'client',
          $metadata: { httpStatusCode: 400, attempts: 1 },
        }),
      ]);

      const error = (await provider
        .create('R', 'AWS::SQS::Queue', {})
        .then(
          () => undefined,
          (e: unknown) => e
        )) as Error;

      expect(error.message).not.toContain('Rate exceeded');
      expect(error.message).toContain('ThrottlingException');
      expect(isRetryableTransientError(error, error.message)).toBe(false);
      expect(isMarkedNonRetryable(error)).toBe(true);
      const unmarked = Object.assign(new Error(error.message), {
        cause: (error as { cause?: unknown }).cause,
      });
      expect(isRetryableTransientError(unmarked, unmarked.message)).toBe(true);
    });

    it('leaves a DELETE abandonment RETRYABLE — a second DeleteResource is idempotent', async () => {
      wireDelete('tok-del-abandon', [neverClears()]);

      const error = (await provider
        .delete('Queue', 'my-queue', 'AWS::SQS::Queue', {}, { expectedRegion: 'ap-northeast-1' })
        .then(
          () => undefined,
          (e: unknown) => e
        )) as CloudControlWaitAbandonedError;

      expect(error).toBeInstanceOf(CloudControlWaitAbandonedError);
      expect(error.ccOperation).toBe('DELETE');
      expect(isMarkedNonRetryable(error)).toBe(false);
    });

    it.each([
      ['transport', transportError('getaddrinfo ENOTFOUND cloudcontrolapi.ap-northeast-1.amazonaws.com', 'ENOTFOUND')],
      [
        'throttle',
        Object.assign(new Error('Rate exceeded'), {
          name: 'ThrottlingException',
          $fault: 'client',
          $metadata: { httpStatusCode: 400, attempts: 1 },
        }),
      ],
      [
        '5xx',
        Object.assign(new Error('Service Unavailable'), { $metadata: { httpStatusCode: 503 } }),
      ],
    ])(
      'renders a DELETE abandonment with none of the already-deleted phrases (%s cause)',
      async (_label, thrown) => {
        wireDelete('tok-phrases', [thrown]);

        const error = (await provider
          .delete('Queue', 'my-queue', 'AWS::SQS::Queue', {}, { expectedRegion: 'ap-northeast-1' })
          .then(
            () => undefined,
            (e: unknown) => e
          )) as Error;

        expect(error).toBeInstanceOf(CloudControlWaitAbandonedError);
        for (const phrase of ALREADY_DELETED_PHRASES) {
          expect(error.message).not.toContain(phrase);
        }
      }
    );

    it('is not absorbed as "already deleted" even when the LOGICAL ID contains a not-found phrase', async () => {
      wireDelete('tok-named', [neverClears()]);

      const error = await provider
        .delete('PageNotFound', 'my-thing', 'AWS::SQS::Queue', {}, { expectedRegion: 'ap-northeast-1' })
        .then(
          () => undefined,
          (e: unknown) => e
        );

      expect(error).toBeInstanceOf(CloudControlWaitAbandonedError);
      expect((error as CloudControlWaitAbandonedError).requestToken).toBe('tok-named');
    });

    it('reports the remnant through a ProvisioningError even when the cleanup SEND rejects with a non-Error', async () => {
      mockCloudControlSend.mockImplementation((command: unknown) => {
        const name = (command as { constructor: { name: string } }).constructor.name;
        if (name === 'CreateResourceCommand') {
          return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-create' } });
        }
        if (name === 'DeleteResourceCommand') {
          return Promise.reject(Object.assign(Object.create(null) as object, { code: 'ECONNRESET' }));
        }
        if (name === 'GetResourceRequestStatusCommand') {
          return Promise.resolve({
            ProgressEvent: {
              OperationStatus: 'FAILED',
              StatusMessage: 'stabilization failed',
              Identifier: 'cdkd-remnant',
              TypeName: 'AWS::Synthetics::Canary',
              ErrorCode: 'GeneralServiceException',
            },
          });
        }
        return Promise.resolve({});
      });

      const error = (await provider.create('Canary', 'AWS::Synthetics::Canary', {}).then(
        () => undefined,
        (e: unknown) => e
      )) as Error;

      expect(error.message).toContain('stabilization failed');
      expect(error.message).not.toContain('convert object to primitive');
      const warned = mockLoggerWarn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toContain('a retry may fail with AlreadyExists');
      expect(warned).toContain('cdkd-remnant');
    });

    it('sanitizes the FAILED remnant warn arm, the only one of the three whose value arrives raw', async () => {
      const ESC = '\u001b';
      mockCloudControlSend.mockImplementation((command: unknown) => {
        const name = (command as { constructor: { name: string } }).constructor.name;
        if (name === 'CreateResourceCommand') {
          return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-create' } });
        }
        if (name === 'DeleteResourceCommand') {
          return Promise.reject(
            Object.assign(new Error(`access denied ${ESC}[31m for the cleanup`), {
              name: 'AccessDeniedException',
              $fault: 'client',
              $metadata: { httpStatusCode: 403 },
            })
          );
        }
        if (name === 'GetResourceRequestStatusCommand') {
          return Promise.resolve({
            ProgressEvent: {
              OperationStatus: 'FAILED',
              StatusMessage: 'stabilization failed',
              Identifier: 'cdkd-remnant',
              TypeName: 'AWS::Synthetics::Canary',
              ErrorCode: 'GeneralServiceException',
            },
          });
        }
        return Promise.resolve({});
      });

      await expect(provider.create('Canary', 'AWS::Synthetics::Canary', {})).rejects.toThrow();

      const warned = mockLoggerWarn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toContain('a retry may fail with AlreadyExists');
      expect(warned).toContain('for the cleanup');
      expect(warned).not.toContain(ESC);
    });

    it('warns rather than reporting the remnant already gone when the CLEANUP delete is abandoned', async () => {
      let cleanupPoll = 0;
      mockCloudControlSend.mockImplementation((command: unknown) => {
        const name = (command as { constructor: { name: string } }).constructor.name;
        if (name === 'CreateResourceCommand') {
          return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-create' } });
        }
        if (name === 'DeleteResourceCommand') {
          return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-cleanup' } });
        }
        if (name === 'GetResourceRequestStatusCommand') {
          const token = (command as { input: { RequestToken: string } }).input.RequestToken;
          if (token === 'tok-create') {
            return Promise.resolve({
              ProgressEvent: {
                OperationStatus: 'FAILED',
                StatusMessage: 'stabilization failed',
                Identifier: 'cdkd-remnant',
                TypeName: 'AWS::Synthetics::Canary',
                ErrorCode: 'GeneralServiceException',
              },
            });
          }
          cleanupPoll++;
          return Promise.reject(
            // The ESC makes this warn arm's `displaySafe` observable.
            transportError(
              'getaddrinfo ENOTFOUND cloudcontrolapi.\u001b[31m.amazonaws.com',
              'ENOTFOUND'
            )
          );
        }
        return Promise.resolve({});
      });

      await expect(provider.create('Canary', 'AWS::Synthetics::Canary', {})).rejects.toThrow();

      expect(cleanupPoll).toBeGreaterThan(1);

      const warned = mockLoggerWarn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toContain('a retry may fail with AlreadyExists');
      expect(warned).toContain('cdkd-remnant');
      expect(warned).toContain('cloudcontrolapi');
      expect(warned).not.toContain('\u001b');
      const infoed = mockLoggerInfo.mock.calls.map((c) => String(c[0])).join('\n');
      expect(infoed).not.toContain('was already gone');
    });

    it('drives the UPDATE call site, whose consequence clause differs from CREATE and DELETE', async () => {
      let poll = 0;
      mockCloudControlSend.mockImplementation((command: unknown) => {
        const name = (command as { constructor: { name: string } }).constructor.name;
        if (name === 'UpdateResourceCommand') {
          return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-upd' } });
        }
        if (name === 'GetResourceCommand') {
          return Promise.resolve({ ResourceDescription: { Properties: '{"Name":"q"}' } });
        }
        if (name === 'GetResourceRequestStatusCommand') {
          poll++;
          return Promise.reject(neverClears());
        }
        return Promise.resolve({});
      });

      const error = (await provider
        .update(
          'Queue',
          'my-queue',
          'AWS::SQS::Queue',
          { Name: 'q2' },
          { Name: 'q' },
          { expectedRegion: 'ap-northeast-1' }
        )
        .then(
          () => undefined,
          (e: unknown) => e
        )) as CloudControlWaitAbandonedError;

      expect(error).toBeInstanceOf(CloudControlWaitAbandonedError);
      expect(error.ccOperation).toBe('UPDATE');
      expect(isMarkedNonRetryable(error)).toBe(false);
      expect(error.message).toContain('its state record still holds the PREVIOUS properties');
      expect(error.message).not.toContain('cdkd has NO state record');
      expect(poll).toBeGreaterThan(1);
    });

    it.each([
      ['transport', transportError('getaddrinfo ENOTFOUND cloudcontrolapi', 'ENOTFOUND')],
      [
        'throttle',
        Object.assign(new Error('Rate exceeded'), {
          name: 'ThrottlingException',
          $fault: 'client',
          $metadata: { httpStatusCode: 400, attempts: 1 },
        }),
      ],
    ])(
      'keeps the already-deleted phrases out of the IDENTIFIER clause too (%s cause)',
      async (_label, thrown) => {
        wireDelete('tok-clause', [{ OperationStatus: 'IN_PROGRESS', Identifier: 'db-1' }, thrown]);

        const error = (await provider
          .delete('Queue', 'my-queue', 'AWS::SQS::Queue', {}, { expectedRegion: 'ap-northeast-1' })
          .then(
            () => undefined,
            (e: unknown) => e
          )) as Error;

        expect(error).toBeInstanceOf(CloudControlWaitAbandonedError);
        expect(error.message).toContain('db-1');
        for (const phrase of ALREADY_DELETED_PHRASES) {
          expect(error.message).not.toContain(phrase);
        }
      }
    );

    it('puts the identifier clause BEFORE the pasteable command, never after it', async () => {
      wireCreate('tok-order', [
        { OperationStatus: 'IN_PROGRESS', Identifier: 'db-ordered' },
        neverClears(),
      ]);

      const error = (await provider.create('Db', 'AWS::RDS::DBInstance', {}).then(
        () => undefined,
        (e: unknown) => e
      )) as Error;

      const lines = error.message.split('\n');
      const commandLine = lines.find((l) => l.includes('aws cloudcontrol'));
      expect(commandLine).toBeDefined();
      expect(commandLine).not.toContain('db-ordered');
      expect(commandLine?.trimEnd().endsWith('--region ap-northeast-1')).toBe(true);
      expect(error.message).toContain('db-ordered');
    });

    it('drops --region when the resolved region is not clean ASCII', async () => {
      mockCloudControlConfigRegion.mockResolvedValue('us-east-1\nrm -rf x');
      wireCreate('tok-badregion', [neverClears()]);

      const error = (await provider.create('R', 'AWS::SQS::Queue', {}).then(
        () => undefined,
        (e: unknown) => e
      )) as Error;

      expect(error.message).toContain('--request-token tok-badregion');
      expect(error.message).not.toContain('--region');
      expect(error.message).not.toContain('rm -rf x');
    });

    it('suppresses the WHOLE command when the token is not clean ASCII', async () => {
      wireCreate('tok‮bad', [neverClears()]);

      const error = (await provider.create('R', 'AWS::SQS::Queue', {}).then(
        () => undefined,
        (e: unknown) => e
      )) as Error;

      expect(error.message).toContain('cdkd cannot render a safe resume command');
      expect(error.message).not.toContain('aws cloudcontrol get-resource-request-status');
    });

    it('carries the token out of the WALL-CLOCK deadline too, keeping the timeout wording', async () => {
      wireCreate('tok-deadline', [{ OperationStatus: 'IN_PROGRESS', Identifier: 'slow-one' }]);

      const error = (await provider
        .create('Domain', 'AWS::OpenSearchService::Domain', {})
        .then(
          () => undefined,
          (e: unknown) => e
        )) as CloudControlWaitAbandonedError;

      expect(error).toBeInstanceOf(CloudControlWaitAbandonedError);
      expect(error.requestToken).toBe('tok-deadline');
      expect(error.lastSeenIdentifier).toBe('slow-one');
      expect(error.message).toContain('timeout for Domain after');
      expect(error.message).toContain('--request-token tok-deadline');
    });

    it('interpolates the cause on the DEADLINE arm too, when an outage is still open when the budget runs out', async () => {
      // 85 polls leave less than the 120s grace in the 15-min budget, so the outage ends via the
      // deadline arm; the pass window is 82-93.
      setResolvedResourceTimeouts({ globalMs: 15 * 60_000 });
      const statuses: unknown[] = [];
      for (let i = 0; i < 85; i++) statuses.push({ OperationStatus: 'IN_PROGRESS' });
      statuses.push(neverClears('getaddrinfo EAI_AGAIN cloudcontrolapi', 'EAI_AGAIN'));
      wireCreate('tok-deadline-cause', statuses);

      const error = (await provider
        .create('R', 'AWS::SQS::Queue', {})
        .then(
          () => undefined,
          (e: unknown) => e
        )) as CloudControlWaitAbandonedError;

      expect(error).toBeInstanceOf(CloudControlWaitAbandonedError);
      expect(error.message).toContain('timeout for R after');
      expect(error.message).not.toContain('could not reach Cloud Control API for');
      expect(error.message).toContain('getaddrinfo EAI_AGAIN cloudcontrolapi');
      expect(error.cause).toBeInstanceOf(Error);
    });

    it('reports a NON-Error open outage on the deadline arm instead of dropping it', async () => {
      setResolvedResourceTimeouts({ globalMs: 15 * 60_000 });
      const statuses: unknown[] = [];
      for (let i = 0; i < 85; i++) statuses.push({ OperationStatus: 'IN_PROGRESS' });
      statuses.push(rejectWith({ code: 'EAI_AGAIN', message: 'getaddrinfo EAI_AGAIN secret-host' }));
      wireCreate('tok-deadline-raw', statuses);

      const error = (await provider
        .create('R', 'AWS::SQS::Queue', {})
        .then(
          () => undefined,
          (e: unknown) => e
        )) as CloudControlWaitAbandonedError;

      expect(error).toBeInstanceOf(CloudControlWaitAbandonedError);
      expect(error.message).toContain('timeout for R after');
      expect(error.message).toContain('a non-Error value of type object');
      expect(error.message).not.toContain('secret-host');
      expect(error.cause).toBeUndefined();
    });

    it('omits --region rather than failing twice when the region cannot be resolved', async () => {
      mockCloudControlConfigRegion.mockRejectedValue(new Error('Region is missing'));
      wireCreate('tok-no-region', [neverClears()]);

      const error = (await provider
        .create('R', 'AWS::SQS::Queue', {})
        .then(
          () => undefined,
          (e: unknown) => e
        )) as CloudControlWaitAbandonedError;

      expect(error).toBeInstanceOf(CloudControlWaitAbandonedError);
      expect(error.message).toContain('--request-token tok-no-region');
      expect(error.message).not.toContain('--region');
    });
  });
});

describe('the --remove-protection flip takes a SHORT grace and reports the token (#3253 item 1)', () => {
  let provider: CloudControlProvider;
  let now: number;
  let sleeps: number[];

  beforeEach(() => {
    vi.clearAllMocks();
    mockCloudControlConfigRegion.mockResolvedValue('ap-northeast-1');
    provider = new CloudControlProvider();
    now = 1_780_000_000_000;
    sleeps = [];
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.spyOn(
      provider as unknown as { sleep: (ms: number) => Promise<void> },
      'sleep'
    ).mockImplementation((ms: number) => {
      sleeps.push(ms);
      now += ms;
      return Promise.resolve();
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function wireFlipOutage(): void {
    mockCloudControlSend.mockImplementation((command: unknown) => {
      const name = (command as { constructor: { name: string } }).constructor.name;
      if (name === 'UpdateResourceCommand') {
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-flip' } });
      }
      if (name === 'DeleteResourceCommand') {
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-del' } });
      }
      if (name === 'GetResourceRequestStatusCommand') {
        const token = (command as { input: { RequestToken: string } }).input.RequestToken;
        if (token === 'tok-flip') {
          return Promise.reject(transportError('connect ECONNREFUSED 10.1.2.3:443', 'ECONNREFUSED'));
        }
        return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS' } });
      }
      return Promise.resolve({});
    });
  }

  it('gives up on the flip in ~10s, not the 2-minute poll grace, and still deletes', async () => {
    wireFlipOutage();

    await expect(
      provider.delete(
        'Table',
        'my-table',
        'AWS::DSQL::Cluster',
        {},
        { expectedRegion: 'ap-northeast-1', removeProtection: true }
      )
    ).resolves.toBeUndefined();

    // Assert the exact schedule: a loose upper bound also passes a doubled grace.
    expect(sleeps).toEqual([1000, 1500, 2250, 3375, 5063]);
    expect(statusTokens().filter((t) => t === 'tok-flip').length).toBeGreaterThan(1);
  });

  it('swallows a flip failure that cannot be stringified, instead of aborting the delete', async () => {
    // The `UpdateResource` send itself must reject: a poll failure gets wrapped in an `Error` and
    // never reaches the `String()` hazard.
    mockCloudControlSend.mockImplementation((command: unknown) => {
      const name = (command as { constructor: { name: string } }).constructor.name;
      if (name === 'UpdateResourceCommand') {
        return Promise.reject(Object.assign(Object.create(null) as object, { code: 'ECONNRESET' }));
      }
      if (name === 'DeleteResourceCommand') {
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-del' } });
      }
      if (name === 'GetResourceRequestStatusCommand') {
        return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS' } });
      }
      return Promise.resolve({});
    });

    await expect(
      provider.delete(
        'Table',
        'my-table',
        'AWS::DSQL::Cluster',
        {},
        { expectedRegion: 'ap-northeast-1', removeProtection: true }
      )
    ).resolves.toBeUndefined();

    const warned = mockLoggerWarn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('proceeding with delete');
    expect(commandNames()).toContain('DeleteResourceCommand');
  });

  it('renders no dangling clause on the flip warn when the failure has an empty message', async () => {
    mockCloudControlSend.mockImplementation((command: unknown) => {
      const name = (command as { constructor: { name: string } }).constructor.name;
      if (name === 'UpdateResourceCommand') {
        return Promise.reject(
          Object.assign(new Error(), {
            code: 'ECONNRESET',
            $metadata: { attempts: 3, totalRetryDelay: 58 },
          })
        );
      }
      if (name === 'DeleteResourceCommand') {
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-del' } });
      }
      if (name === 'GetResourceRequestStatusCommand') {
        return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS' } });
      }
      return Promise.resolve({});
    });

    await expect(
      provider.delete(
        'Table',
        'my-table',
        'AWS::DSQL::Cluster',
        {},
        { expectedRegion: 'ap-northeast-1', removeProtection: true }
      )
    ).resolves.toBeUndefined();

    const warned = mockLoggerWarn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('proceeding with delete');
    expect(warned).not.toContain('proceeding with delete: ');
  });

  it('reduces an AccessDenied flip failure, which quotes the caller identity back', async () => {
    const denied = Object.assign(
      new Error(
        'User: arn:aws:sts::123456789012:assumed-role/DeployerRole/cdkd-session is not \u001b[31mauthorized to perform: cloudcontrolapi:UpdateResource'
      ),
      { name: 'AccessDeniedException', $fault: 'client', $metadata: { httpStatusCode: 403 } }
    );
    mockCloudControlSend.mockImplementation((command: unknown) => {
      const name = (command as { constructor: { name: string } }).constructor.name;
      if (name === 'UpdateResourceCommand') return Promise.reject(denied);
      if (name === 'DeleteResourceCommand') {
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-del' } });
      }
      if (name === 'GetResourceRequestStatusCommand') {
        return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS' } });
      }
      return Promise.resolve({});
    });

    await expect(
      provider.delete(
        'Table',
        'my-table',
        'AWS::DSQL::Cluster',
        {},
        { expectedRegion: 'ap-northeast-1', removeProtection: true }
      )
    ).resolves.toBeUndefined();

    const warned = mockLoggerWarn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('proceeding with delete');
    expect(warned).toContain('AccessDeniedException');
    expect(warned).not.toContain('123456789012');
    expect(warned).not.toContain('DeployerRole');
    expect(warned).not.toContain('cdkd-session');
    const debugged = mockLoggerDebug.mock.calls.map((c) => String(c[0])).join('\n');
    expect(debugged).toContain('DeployerRole');
    expect(debugged).not.toContain('\u001b');
  });

  it('carries the abandoned flip\'s request token into the swallowed warning', async () => {
    wireFlipOutage();

    await provider.delete(
      'Table',
      'my-table',
      'AWS::DSQL::Cluster',
      {},
      { expectedRegion: 'ap-northeast-1', removeProtection: true }
    );

    const warnLines = mockLoggerWarn.mock.calls.map((c) => String(c[0]));
    expect(warnLines.filter((l) => l.includes('proceeding with delete'))).toHaveLength(1);
    const warned = warnLines.join('\n');
    expect(warned).toContain('proceeding with delete');
    expect(warned).toContain('tok-flip');
    expect(warned).toContain('aws cloudcontrol get-resource-request-status');
  });
});

describe('isTransientPollFailure', () => {
  it.each([
    // List every POLL_TRANSPORT_ERROR_CODES and _NAMES member by hand; the sets are
    // module-private, so nothing derives this list.
    ['ECONNREFUSED by code', transportError('connect ECONNREFUSED 1.2.3.4:443', 'ECONNREFUSED')],
    ['ECONNRESET by code', transportError('socket hang up', 'ECONNRESET')],
    ['ECONNABORTED by code', transportError('aborted', 'ECONNABORTED')],
    ['EPIPE by code', transportError('write EPIPE', 'EPIPE')],
    ['ETIMEDOUT by code', transportError('connect ETIMEDOUT 1.2.3.4:443', 'ETIMEDOUT')],
    ['ENOTFOUND by code', transportError('getaddrinfo ENOTFOUND h', 'ENOTFOUND')],
    ['EAI_AGAIN by code', transportError('getaddrinfo EAI_AGAIN h', 'EAI_AGAIN')],
    ['EHOSTUNREACH by code', transportError('connect EHOSTUNREACH 10.0.0.1:443', 'EHOSTUNREACH')],
    ['ENETUNREACH by code', transportError('connect ENETUNREACH 10.0.0.1:443', 'ENETUNREACH')],
    ['ENETDOWN by code', transportError('connect ENETDOWN 10.0.0.1:443', 'ENETDOWN')],
    ['EPROTO by code', transportError('write EPROTO', 'EPROTO')],
    ['EADDRNOTAVAIL by code', transportError('read EADDRNOTAVAIL', 'EADDRNOTAVAIL')],
    ['TimeoutError by name', Object.assign(new Error('timed out'), { name: 'TimeoutError' })],
    [
      'RequestTimeout by name',
      Object.assign(new Error('request timed out'), { name: 'RequestTimeout' }),
    ],
    [
      'RequestTimeoutException by name',
      Object.assign(new Error('request timed out'), { name: 'RequestTimeoutException' }),
    ],
    [
      'RequestAbortedException by name',
      Object.assign(new Error('aborted'), { name: 'RequestAbortedException' }),
    ],
    ['code only in the message', new Error('connect ECONNREFUSED 100.72.0.170:443')],
    ['EADDRNOTAVAIL only in the message', new Error('read EADDRNOTAVAIL')],
    [
      'one hop down the cause chain',
      Object.assign(new Error('CREATE failed'), {
        cause: transportError('connect EPIPE', 'EPIPE'),
      }),
    ],
    ['throttle by name', Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' })],
    ['429 by status', Object.assign(new Error('x'), { $metadata: { httpStatusCode: 429 } })],
    ['503 by status', Object.assign(new Error('x'), { $metadata: { httpStatusCode: 503 } })],
  ])('accepts %s', (_label, error) => {
    expect(isTransientPollFailure(error)).toBe(true);
  });

  it.each([
    [
      'RequestTokenNotFoundException — the token is genuinely gone',
      Object.assign(new Error('Request token not found'), {
        name: 'RequestTokenNotFoundException',
      }),
    ],
    [
      'AccessDeniedException — a retry only re-derives it',
      Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' }),
    ],
    [
      'ValidationException',
      Object.assign(new Error('bad input'), { name: 'ValidationException' }),
    ],
    ['a 400', Object.assign(new Error('x'), { $metadata: { httpStatusCode: 400 } })],
    ['a plain Error', new Error('something went sideways')],
    ['a service message that merely contains an E-word', new Error('ENCRYPTION is required')],
    ['a socket code outside the set', transportError('bind EADDRINUSE 0.0.0.0:443', 'EADDRINUSE')],
    ['undefined', undefined],
    ['null', null],
  ])('refuses %s', (_label, error) => {
    expect(isTransientPollFailure(error)).toBe(false);
  });

  it('terminates on a cyclic cause chain', () => {
    const a = new Error('a') as Error & { cause?: unknown };
    const b = new Error('b') as Error & { cause?: unknown };
    a.cause = b;
    b.cause = a;
    expect(isTransientPollFailure(a)).toBe(false);
  });
});

describe('parseResourceModel never echoes the model into its warn line (#3290)', () => {
  let provider: CloudControlProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockCloudControlConfigRegion.mockResolvedValue('ap-northeast-1');
    provider = new CloudControlProvider();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('logs the failure CLASS, not JSON.parse\'s input-echoing message', async () => {
    const SECRET = 'hunter2SuperSecretValue';
    mockCloudControlSend.mockImplementation((command: unknown) => {
      const name = (command as { constructor: { name: string } }).constructor.name;
      if (name === 'CreateResourceCommand') {
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-parse' } });
      }
      if (name === 'GetResourceRequestStatusCommand') {
        return Promise.resolve({
          ProgressEvent: {
            OperationStatus: 'SUCCESS',
            Identifier: 'made-it',
            // Malformed on purpose: a well-formed model never enters the catch.
            ResourceModel: `{"pw": ${SECRET}}`,
          },
        });
      }
      return Promise.resolve({});
    });

    await provider.create('R', 'AWS::SQS::Queue', {});

    const warned = mockLoggerWarn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('Failed to parse resource model');
    expect(warned).toContain('Model shape:');
    expect(warned).toContain('SyntaxError');
    expect(warned).not.toContain(SECRET);
    expect(warned).not.toContain('hunter2Sup');
    const debugged = mockLoggerDebug.mock.calls.map((c) => String(c[0])).join('\n');
    expect(debugged).toContain('Resource model parse failure detail');
    expect(debugged).toContain('hunter2Sup');
  });

  it('SANITIZES the parse-failure detail line, whose text is an attacker-influenced readback', async () => {
    // Separate case: a control char in the model shifts V8's echo window and would weaken the
    // `hunter2Sup` needle above.
    mockCloudControlSend.mockImplementation((command: unknown) => {
      const name = (command as { constructor: { name: string } }).constructor.name;
      if (name === 'CreateResourceCommand') {
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-parse-esc' } });
      }
      if (name === 'GetResourceRequestStatusCommand') {
        return Promise.resolve({
          ProgressEvent: {
            OperationStatus: 'SUCCESS',
            Identifier: 'made-it',
            ResourceModel: '{"pw": \u001b[31mbroken}',
          },
        });
      }
      return Promise.resolve({});
    });

    await provider.create('R', 'AWS::SQS::Queue', {}).catch(() => undefined);

    const debugged = mockLoggerDebug.mock.calls.map((c) => String(c[0])).join('\n');
    expect(debugged).toContain('Resource model parse failure detail');
    expect(debugged).toContain('[31m');
    expect(debugged).not.toContain('\u001b');
  });
});

describe('round-8 mutation gaps in the abandonment path (#3236)', () => {
  let provider: CloudControlProvider;
  let now: number;

  beforeEach(() => {
    vi.clearAllMocks();
    mockCloudControlConfigRegion.mockResolvedValue('ap-northeast-1');
    provider = new CloudControlProvider();
    now = 1_780_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.spyOn(
      provider as unknown as { sleep: (ms: number) => Promise<void> },
      'sleep'
    ).mockImplementation((ms: number) => {
      now += ms;
      return Promise.resolve();
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function abandonCreate(thrown: Error | RawRejection): Promise<CloudControlWaitAbandonedError> {
    mockCloudControlSend.mockImplementation((command: unknown) => {
      const name = (command as { constructor: { name: string } }).constructor.name;
      if (name === 'CreateResourceCommand') {
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-gap' } });
      }
      if (name === 'GetResourceRequestStatusCommand') {
        if (thrown instanceof RawRejection) return Promise.reject(thrown.value);
        return Promise.reject(thrown);
      }
      return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-cleanup' } });
    });

    return (await provider.create('R', 'AWS::SQS::Queue', {}).then(
      () => undefined,
      (e: unknown) => e
    )) as CloudControlWaitAbandonedError;
  }

  it('WITHHOLDS a non-Error rejection rather than rendering it, and routes it to debug', async () => {
    const SECRET = 'aws_session_token=FwoGZXIvYXdzSECRETVALUE';
    const duckTyped = { code: 'ECONNRESET', message: `socket hang up ${SECRET}` };

    const error = await abandonCreate(rejectWith(duckTyped));

    expect(error).toBeInstanceOf(CloudControlWaitAbandonedError);
    expect(error.message).not.toContain(SECRET);
    expect(error.message).not.toContain('socket hang up');
    expect(error.message).toContain('a non-Error value of type object');
    const debugged = mockLoggerDebug.mock.calls.map((c) => String(c[0])).join('\n');
    expect(debugged).toContain("the abandoned operation's underlying failure was");
    expect(debugged).toContain('[object Object]');
    expect(debugged).not.toContain(SECRET);
    expect(error.cause).toBeUndefined();
    expect(hasRedactedCause(error)).toBe(false);
  });

  it('does not out-throw the failure it is describing when the thrown value cannot be stringified', async () => {
    const hostile = Object.assign(Object.create(null) as object, { code: 'ECONNRESET' });

    const error = await abandonCreate(rejectWith(hostile));

    expect(error).toBeInstanceOf(CloudControlWaitAbandonedError);
    expect(error.requestToken).toBe('tok-gap');
    expect(error.message).toContain('--request-token tok-gap');
  });

  it('produces the region-check refusal, not a TypeError, when the region probe rejects with a non-Error', async () => {
    mockCloudControlConfigRegion.mockRejectedValue(
      Object.assign(Object.create(null) as object, { code: 'ENOTFOUND' })
    );
    mockCloudControlSend.mockImplementation(() => Promise.resolve({}));

    const error = (await provider
      .delete('Queue', 'my-queue', 'AWS::SQS::Queue', {}, { expectedRegion: 'ap-northeast-1' })
      .then(
        () => undefined,
        (e: unknown) => e
      )) as Error;

    expect(error.message).toContain('ap-northeast-1');
    expect(error.message).not.toContain('convert object to primitive');
    expect(error).not.toBeInstanceOf(TypeError);
    expect(commandNames()).not.toContain('DeleteResourceCommand');
  });

  it('KEEPS a TokenProviderError message, which is the SSO remedy, not a leak', async () => {
    const ssoFailure = Object.assign(
      new Error(
        "Token is expired. To refresh this SSO session run 'aws sso login' with the corresponding profile."
      ),
      { name: 'TokenProviderError' }
    );

    const error = await abandonCreate(ssoFailure);

    expect(error.message).toContain("run 'aws sso login'");
    expect(hasRedactedCause(error)).toBe(false);
  });

  it('KEEPS an InstanceMetadataV1FallbackError message, a CredentialsProviderError SUBCLASS', async () => {
    const imdsFailure = Object.assign(
      new Error(
        'AWS EC2 Metadata v1 fallback has been blocked by AWS SDK configuration in the following: [AWS_EC2_METADATA_V1_DISABLED]'
      ),
      { name: 'InstanceMetadataV1FallbackError' }
    );

    const error = await abandonCreate(imdsFailure);

    expect(error.message).toContain('AWS_EC2_METADATA_V1_DISABLED');
    expect(hasRedactedCause(error)).toBe(false);
  });

  it('stamps no marker and points at nothing when a SERVICE-authored error has an empty message', async () => {
    const emptyService = Object.assign(new Error(), {
      code: 'ECONNRESET',
      $fault: 'client',
      $metadata: { httpStatusCode: 500, attempts: 1 },
    });

    const error = await abandonCreate(emptyService);

    expect(error).toBeInstanceOf(CloudControlWaitAbandonedError);
    expect(error.message).not.toContain(VERBOSE_POINTER);
    expect(error.message).not.toContain(': ).');
    expect(hasRedactedCause(error)).toBe(false);
    expect(error.requestToken).toBe('tok-gap');
  });

  it('sanitizes the DEBUG line too, which carries the raw withheld text', async () => {
    const ESC = '\u001b';
    const hostile = Object.assign(new Error(`denied${ESC}[31m by policy`), {
      $fault: 'client',
      $metadata: { httpStatusCode: 403, attempts: 1 },
    });

    const error = await abandonCreate(hostile);

    const debugged = mockLoggerDebug.mock.calls.map((c) => String(c[0])).join('\n');
    expect(debugged).toContain('by policy');
    expect(error.message).not.toContain('by policy');
    expect(debugged).not.toContain(ESC);
  });

  it('renders no clause when the message is only whitespace, which sanitizing empties', async () => {
    expect(displaySafe('\u0085\u2028 ')).toBe('');
    const blank = Object.assign(new Error('\u0085\u2028 '), {
      code: 'ECONNRESET',
      $metadata: { attempts: 3, totalRetryDelay: 58 },
    });

    const error = await abandonCreate(blank);

    expect(error).toBeInstanceOf(CloudControlWaitAbandonedError);
    expect(error.message).not.toContain(': ).');
    expect(error.message).toContain('could not reach Cloud Control API for');
  });

  it('renders no dangling clause on the RE-POLL WARN when the failure has an empty message', async () => {
    const normalized = Object.assign(new Error(), {
      code: 'ECONNRESET',
      $metadata: { attempts: 3, totalRetryDelay: 58 },
    });

    const error = await abandonCreate(normalized);

    expect(error).toBeInstanceOf(CloudControlWaitAbandonedError);
    const warned = mockLoggerWarn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('could not read the Cloud Control operation status');
    expect(warned).not.toMatch(/\(attempt \d+\): {2}—/);
    expect(warned).not.toContain(':  —');
  });

  it('reduces a credential failure on the RE-POLL WARN too, not only on the abandonment', async () => {
    // A socket code anywhere in the message classifies as transient, so this credential failure
    // reaches the re-poll warn.
    const SECRET = 'hvs.SUPERSECRETVAULTTOKEN';
    const credFailure = Object.assign(
      new Error(
        `Command failed: /bin/sh -c 'aws-vault exec prod'\nvault: ETIMEDOUT talking to server, token ${SECRET} rejected`
      ),
      { name: 'CredentialsProviderError' }
    );

    const error = await abandonCreate(credFailure);

    const warned = mockLoggerWarn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('could not read the Cloud Control operation status');
    expect(warned).not.toContain(SECRET);
    expect(warned).not.toContain('aws-vault');
    expect(warned).toContain('CredentialsProviderError');
    expect(error.message).not.toContain(SECRET);
    const debugged = mockLoggerDebug.mock.calls.map((c) => String(c[0])).join('\n');
    expect(debugged).toContain(SECRET);
  });

  it('renders no dangling colon when the SDK normalized the rejection into an empty-message Error', async () => {
    const normalized = Object.assign(new Error(), {
      code: 'ECONNRESET',
      $metadata: { attempts: 3, totalRetryDelay: 58 },
    });

    const error = await abandonCreate(normalized);

    expect(error.message).not.toContain(': ).');
    expect(error.message).toContain('could not reach Cloud Control API for');
    expect(hasRedactedCause(error)).toBe(false);
  });

  it('bounds the poll cause-chain walk at POLL_CAUSE_CHAIN_DEPTH', () => {
    // The walk inspects depths 0..DEPTH-1: four wrappers put the code at the last inspected depth,
    // five put it one past.
    const atBound = [0, 1, 2, 3].reduce<Error>(
      (inner, i) => Object.assign(new Error(`wrapper ${i}`), { cause: inner }),
      Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:443'), { code: 'ECONNREFUSED' })
    );
    const pastBound = Object.assign(new Error('wrapper 4'), { cause: atBound });

    expect(isTransientPollFailure(atBound)).toBe(true);
    expect(isTransientPollFailure(pastBound)).toBe(false);

    // The bound must equal MAX_CAUSE_CHAIN_DEPTH in `retryable-errors/marks.ts`; a 503 is used
    // because both walks can see it.
    const wrap = (n: number, inner: Error): Error =>
      Array.from({ length: n }).reduce<Error>(
        (acc, _, i) => Object.assign(new Error(`wrapper ${i}`), { cause: acc }),
        inner
      );
    const serverError = Object.assign(new Error('Service Unavailable'), {
      $metadata: { httpStatusCode: 503 },
    });

    const at = wrap(4, serverError);
    const past = wrap(5, serverError);
    expect(isTransientPollFailure(at)).toBe(true);
    expect(isRetryableTransientError(at, at.message)).toBe(true);
    expect(isTransientPollFailure(past)).toBe(false);
    expect(isRetryableTransientError(past, past.message)).toBe(false);
  });

  it('sanitizes the interpolated cause text and the re-poll warn', async () => {
    const ESC = '\u001b';
    const RLO = '\u202e';
    const hostile = Object.assign(new Error(`socket ${ESC}[31mhang${RLO} up`), {
      code: 'ECONNRESET',
      $metadata: { attempts: 3, totalRetryDelay: 58 },
    });

    const error = await abandonCreate(hostile);

    expect(error.message).not.toContain(ESC);
    expect(error.message).not.toContain(RLO);
    expect(error.message).toContain('socket');
    const warned = mockLoggerWarn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toContain('could not read the Cloud Control operation status');
    expect(warned).not.toContain(ESC);
    expect(warned).not.toContain(RLO);
  });

  it('sanitizes the REDUCED cause text too, which the transport case cannot reach', async () => {
    const ESC = '\u001b';
    const RLO = '\u202e';
    const hostile = Object.assign(new Error('denied for arn:aws:sts::123456789012:role/Deployer'), {
      name: `Access${ESC}[31mDenied${RLO}Exception`,
      $fault: 'client',
      $metadata: { httpStatusCode: 403, attempts: 1 },
    });

    const error = await abandonCreate(hostile);

    expect(error.message).toContain('Denied');
    expect(error.message).not.toContain('123456789012');
    expect(error.message).not.toContain(ESC);
    expect(error.message).not.toContain(RLO);
  });

  it('strips a bidi MARK from the identifier clause, which the denylist alone keeps', async () => {
    // U+200E is a bidi mark the denylist keeps; only `asciiOnly` removes it.
    const MARK = '\u200e';
    let polls = 0;
    mockCloudControlSend.mockImplementation((command: unknown) => {
      const name = (command as { constructor: { name: string } }).constructor.name;
      if (name === 'CreateResourceCommand') {
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-ident' } });
      }
      if (name === 'GetResourceRequestStatusCommand') {
        polls++;
        if (polls === 1) {
          return Promise.resolve({
            ProgressEvent: { OperationStatus: 'IN_PROGRESS', Identifier: `my${MARK}table` },
          });
        }
        return Promise.reject(transportError('connect ECONNREFUSED 10.0.0.1:443', 'ECONNREFUSED'));
      }
      return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-cleanup' } });
    });

    const error = (await provider.create('R', 'AWS::SQS::Queue', {}).then(
      () => undefined,
      (e: unknown) => e
    )) as CloudControlWaitAbandonedError;

    expect(error).toBeInstanceOf(CloudControlWaitAbandonedError);
    expect(error.message).toContain('The last status cdkd read named the resource');
    // `asciiOnly` replaces a non-ASCII code point with a space rather than deleting it.
    expect(error.message).toContain('my table');
    expect(error.message).not.toContain(MARK);
    expect(error.lastSeenIdentifier).toContain(MARK);
  });

  it('keeps a production-shaped RequestTokenNotFoundException out of the already-deleted path by the MARKER, not by wording', async () => {
    const tokenGone = Object.assign(new Error('Request token tok-phrases was not found'), {
      name: 'RequestTokenNotFoundException',
      $fault: 'client',
      $metadata: { httpStatusCode: 404, attempts: 1 },
    });
    mockCloudControlSend.mockImplementation((command: unknown) => {
      const name = (command as { constructor: { name: string } }).constructor.name;
      if (name === 'DeleteResourceCommand') {
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-phrases' } });
      }
      if (name === 'GetResourceRequestStatusCommand') return Promise.reject(tokenGone);
      return Promise.resolve({});
    });

    const error = (await provider
      .delete('Queue', 'my-queue', 'AWS::SQS::Queue', {}, { expectedRegion: 'ap-northeast-1' })
      .then(
        () => undefined,
        (e: unknown) => e
      )) as CloudControlWaitAbandonedError;

    expect(error).toBeInstanceOf(CloudControlWaitAbandonedError);
    expect(error.message).not.toContain('was not found');
    // The wire name itself contains a matched phrase; only the marker protects the state row.
    expect(error.message).toContain('RequestTokenNotFoundException');
    expect(ALREADY_DELETED_PHRASES.some((p) => error.message.includes(p))).toBe(true);
    expect(isWaitAbandonedError(error)).toBe(true);
    expect(isMarkedNonRetryable(error)).toBe(false);
  });
});
