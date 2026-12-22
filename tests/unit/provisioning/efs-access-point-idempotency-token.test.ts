import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { AccessPointAlreadyExists } from '@aws-sdk/client-efs';

const { mockSend, warnSpy, debugSpy } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  warnSpy: vi.fn(),
  debugSpy: vi.fn(),
}));

vi.mock('@aws-sdk/client-efs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-efs')>();
  return {
    ...actual,
    EFSClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: debugSpy,
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: debugSpy,
      info: vi.fn(),
      warn: warnSpy,
      error: vi.fn(),
    }),
  };
});

import { EFSProvider } from '../../../src/provisioning/providers/efs-provider.js';
import { resetIdempotencyTokensForTests } from '../../../src/provisioning/providers/idempotency-token.js';
import { withRetry } from '../../../src/deployment/retry.js';
import { setPasteableAwsProfile } from '../../../src/utils/pasteable-aws-profile.js';
import {
  isMarkedNonRetryable,
  isNameCollisionError,
} from '../../../src/deployment/retryable-errors.js';
import {
  InterruptedWaitError,
  isInterruptedWaitError,
} from '../../../src/provisioning/interrupt-watch.js';

/**
 * Needs the smithy marker fields, or it is classed cdkd-authored and redaction assertions pass
 * vacuously.
 */
const awsAuthored = (name: string, message: string, statusCode = 400): Error =>
  Object.assign(new Error(message), {
    name,
    $fault: statusCode >= 500 ? 'server' : 'client',
    $metadata: { httpStatusCode: statusCode, requestId: 'req-0123456789' },
  });

const transient500 = (): Error =>
  Object.assign(new Error('We encountered an internal error. Please try again.'), {
    name: 'InternalError',
    $metadata: { httpStatusCode: 500 },
  });

interface FakeAccessPoint {
  AccessPointId: string;
  AccessPointArn: string;
  FileSystemId: string;
  ClientToken: string | undefined;
  /** EFS sends `null` when unset, but the SDK drops null members, so this is absent. */
  PosixUser?: Record<string, unknown>;
  RootDirectory: Record<string, unknown>;
}

/**
 * EFS reads an omitted root back as `{ Path: '/' }`; a root with no Path is assumed to as well
 * (unmeasured).
 */
const reportedRootDirectory = (requested: unknown): Record<string, unknown> => {
  const root = (requested ?? {}) as { Path?: string; CreationInfo?: unknown };
  return {
    Path: root.Path ?? '/',
    ...(root.CreationInfo !== undefined ? { CreationInfo: root.CreationInfo } : {}),
  };
};

/** `created` counts resources, not calls: a retry is allowed to repeat the call. */
class FakeEfs {
  readonly created: FakeAccessPoint[] = [];
  readonly clientTokens: (string | undefined)[] = [];
  readonly createInputs: Record<string, unknown>[] = [];
  readonly createTimes: number[] = [];
  describeCalls = 0;
  private readonly byToken = new Map<string, FakeAccessPoint>();
  private nextId = 1;

  /**
   * Real EFS has only been seen to refuse a reused token; the replay arm is unobserved. The flag
   * picks the arm.
   */
  replayWindowClosed = false;
  loseNextResponse = false;
  describeError: Error | undefined;
  describeTransientFailures = 0;
  describeThrottleFailures = 0;
  describeTokenOverride: string | undefined;
  describeFileSystemOverride: string | undefined;
  describePosixUserOverride: Record<string, unknown> | null | undefined;
  describeRootDirectoryOverride: Record<string, unknown> | undefined;
  describeWithoutIds = false;
  describeWithoutArn = false;
  describeLifeCycleOverride: string | undefined;
  describeReturnsEmpty = false;
  omitAccessPointIdOnConflict = false;
  /**
   * No `$fault` / `$metadata`: the only shape that reaches the `name ===` fallback instead of
   * `instanceof`.
   */
  conflictAsBareShape = false;

  private conflict(existing: FakeAccessPoint): never {
    if (this.conflictAsBareShape) {
      throw Object.assign(new Error('Access point already exists with creation token'), {
        name: 'AccessPointAlreadyExists',
        AccessPointId: this.omitAccessPointIdOnConflict ? undefined : existing.AccessPointId,
      });
    }
    throw new AccessPointAlreadyExists({
      $metadata: { httpStatusCode: 409 },
      message: `Access point already exists with creation token ${String(existing.ClientToken)}`,
      ErrorCode: 'AccessPointAlreadyExists',
      AccessPointId: this.omitAccessPointIdOnConflict ? undefined : existing.AccessPointId,
    });
  }

  private createAccessPoint(input: Record<string, unknown>): FakeAccessPoint {
    const token = input['ClientToken'] as string | undefined;
    this.clientTokens.push(token);
    this.createInputs.push(input);
    this.createTimes.push(Date.now());

    if (token !== undefined) {
      const existing = this.byToken.get(token);
      if (existing !== undefined) {
        if (this.replayWindowClosed) {
          this.conflict(existing);
        }
        return existing;
      }
    }

    const id = `fsap-${String(this.nextId++).padStart(3, '0')}`;
    const accessPoint: FakeAccessPoint = {
      AccessPointId: id,
      AccessPointArn: `arn:aws:elasticfilesystem:us-east-1:111122223333:access-point/${id}`,
      FileSystemId: input['FileSystemId'] as string,
      ClientToken: token,
      ...(input['PosixUser'] !== undefined
        ? { PosixUser: input['PosixUser'] as Record<string, unknown> }
        : {}),
      RootDirectory: reportedRootDirectory(input['RootDirectory']),
    };
    this.created.push(accessPoint);
    if (token !== undefined) {
      this.byToken.set(token, accessPoint);
    }
    if (this.loseNextResponse) {
      this.loseNextResponse = false;
      throw transient500();
    }
    return accessPoint;
  }

  send = (command: { constructor: { name: string }; input: Record<string, unknown> }): unknown => {
    switch (command.constructor.name) {
      case 'CreateAccessPointCommand':
        return Promise.resolve(this.createAccessPoint(command.input));
      case 'DescribeAccessPointsCommand': {
        this.describeCalls++;
        if (this.describeTransientFailures > 0) {
          this.describeTransientFailures--;
          return Promise.reject(transient500());
        }
        if (this.describeThrottleFailures > 0) {
          this.describeThrottleFailures--;
          return Promise.reject(
            Object.assign(new Error('Rate exceeded'), {
              name: 'ThrottlingException',
              $fault: 'client',
              $metadata: { httpStatusCode: 400 },
            })
          );
        }
        if (this.describeError) {
          return Promise.reject(this.describeError);
        }
        const wanted = command.input['AccessPointId'] as string | undefined;
        const found = this.describeReturnsEmpty
          ? undefined
          : this.created.find((ap) => ap.AccessPointId === wanted);
        return Promise.resolve({
          AccessPoints: found
            ? [
                {
                  ...found,
                  ...(this.describeTokenOverride !== undefined
                    ? { ClientToken: this.describeTokenOverride }
                    : {}),
                  ...(this.describeFileSystemOverride !== undefined
                    ? { FileSystemId: this.describeFileSystemOverride }
                    : {}),
                  ...(this.describePosixUserOverride !== undefined
                    ? { PosixUser: this.describePosixUserOverride }
                    : {}),
                  ...(this.describeRootDirectoryOverride !== undefined
                    ? { RootDirectory: this.describeRootDirectoryOverride }
                    : {}),
                  ...(this.describeWithoutIds
                    ? { AccessPointId: undefined, AccessPointArn: undefined }
                    : {}),
                  ...(this.describeWithoutArn ? { AccessPointArn: undefined } : {}),
                  ...(this.describeLifeCycleOverride !== undefined
                    ? { LifeCycleState: this.describeLifeCycleOverride }
                    : {}),
                },
              ]
            : [],
        });
      }
      default:
        return Promise.resolve({});
    }
  };
}

/** The sleep advances the clock so a Date.now()-derived token cannot match by coincidence. */
const advancingSleep = (ms: number): Promise<void> => {
  vi.setSystemTime(Date.now() + Math.max(ms, 1000));
  return Promise.resolve();
};

const ACCESS_POINT_PROPS = {
  FileSystemId: 'fs-0123456789abcdef0',
  PosixUser: { Uid: 1000, Gid: 1000, SecondaryGids: [2000] },
  RootDirectory: {
    Path: '/data',
    CreationInfo: { OwnerUid: 1000, OwnerGid: 1000, Permissions: '755' },
  },
  AccessPointTags: [{ Key: 'Name', Value: 'cdkd-ap' }],
};

describe('EFSProvider CreateAccessPoint idempotency token (issue #2080)', () => {
  let provider: EFSProvider;
  let aws: FakeEfs;

  beforeEach(() => {
    // NO_WAIT skips the settle wait, so DescribeAccessPoints counts are the adoption read-back's
    // alone.
    vi.stubEnv('CDKD_NO_WAIT', 'true');
    vi.useFakeTimers({ toFake: ['Date'] });
    resetIdempotencyTokensForTests();
    aws = new FakeEfs();
    mockSend.mockReset();
    mockSend.mockImplementation(aws.send);
    warnSpy.mockReset();
    debugSpy.mockReset();
    provider = new EFSProvider();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  const createAccessPoint = (
    logicalId = 'AccessPoint',
    props: Record<string, unknown> = ACCESS_POINT_PROPS
  ): Promise<{ physicalId: string }> =>
    withRetry(
      () => provider.create(logicalId, 'AWS::EFS::AccessPoint', { ...props }),
      logicalId,
      { sleep: advancingSleep }
    );

  it('sends a non-empty ClientToken on an ordinary create', async () => {
    await createAccessPoint();

    expect(aws.clientTokens).toHaveLength(1);
    expect(aws.clientTokens[0]).toBeDefined();
    expect(aws.clientTokens[0]).not.toBe('');
    // 64 ASCII characters is the documented ClientToken ceiling.
    expect((aws.clientTokens[0] as string).length).toBeLessThanOrEqual(64);
  });

  it('still sends the whole access-point payload beside the token', async () => {
    await createAccessPoint();

    expect(aws.createInputs).toHaveLength(1);
    const sent = aws.createInputs[0]!;
    expect(sent['FileSystemId']).toBe('fs-0123456789abcdef0');
    expect(sent['PosixUser']).toEqual({ Uid: 1000, Gid: 1000, SecondaryGids: [2000] });
    expect(sent['RootDirectory']).toEqual({
      Path: '/data',
      CreationInfo: { OwnerUid: 1000, OwnerGid: 1000, Permissions: '755' },
    });
    expect(sent['Tags']).toEqual([{ Key: 'Name', Value: 'cdkd-ap' }]);
  });

  it('sends neither PosixUser nor RootDirectory when the template omits both (issue #2442)', async () => {
    await provider.create('AccessPoint', 'AWS::EFS::AccessPoint', {
      FileSystemId: 'fs-0123456789abcdef0',
    });

    expect(aws.createInputs).toHaveLength(1);
    const sent = aws.createInputs[0]!;
    expect(sent['FileSystemId']).toBe('fs-0123456789abcdef0');
    expect(sent['PosixUser']).toBeUndefined();
    expect(sent['RootDirectory']).toBeUndefined();
  });

  it('sends a RootDirectory without CreationInfo when the template gives only a Path (issue #2442)', async () => {
    await provider.create('AccessPoint', 'AWS::EFS::AccessPoint', {
      FileSystemId: 'fs-0123456789abcdef0',
      RootDirectory: { Path: '/data' },
    });

    expect(aws.createInputs).toHaveLength(1);
    const sent = aws.createInputs[0]!;
    expect(sent['RootDirectory']).toEqual({ Path: '/data', CreationInfo: undefined });
    expect(sent['PosixUser']).toBeUndefined();
  });

  it('a retried create whose 500 hid a successful CreateAccessPoint produces exactly ONE access point', async () => {
    aws.loseNextResponse = true;

    const result = await createAccessPoint();

    expect(aws.clientTokens).toHaveLength(2);
    expect(aws.created.map((ap) => ap.AccessPointId)).toEqual(['fsap-001']);
    expect(result.physicalId).toBe('fsap-001');
  });

  it('sends the SAME ClientToken on both attempts', async () => {
    aws.loseNextResponse = true;

    await createAccessPoint();

    const [first, second] = aws.clientTokens;
    expect(first).toBeDefined();
    expect(first).not.toBe('');
    expect(second).toBe(first);

    expect(aws.createTimes).toHaveLength(2);
    expect(aws.createTimes[1]!).toBeGreaterThan(aws.createTimes[0]!);
  });

  it('mints a FRESH token for a re-create after a successful one, so a replaced access point is not re-adopted', async () => {
    await createAccessPoint();
    await createAccessPoint();

    expect(aws.clientTokens[1]).not.toBe(aws.clientTokens[0]);
    expect(aws.created.map((ap) => ap.AccessPointId)).toEqual(['fsap-001', 'fsap-002']);
  });

  it('gives two access points on ONE file system distinct tokens', async () => {
    await createAccessPoint('AccessPointA');
    await createAccessPoint('AccessPointB');

    expect(aws.clientTokens[1]).not.toBe(aws.clientTokens[0]);
    expect(aws.created).toHaveLength(2);
  });

  describe('past the replay window, where the token conflicts instead of replaying', () => {
    beforeEach(() => {
      aws.replayWindowClosed = true;
    });

    it('ADOPTS the access point the lost response described instead of failing the deploy', async () => {
      aws.loseNextResponse = true;

      const result = await createAccessPoint();

      expect(aws.clientTokens).toHaveLength(2);
      expect(aws.created.map((ap) => ap.AccessPointId)).toEqual(['fsap-001']);
      expect(result.physicalId).toBe('fsap-001');
      expect(warnSpy.mock.calls.flat().join('\n')).toContain('adopting the access point fsap-001');
    });

    it('returns the adopted access point ARN, not a fabricated one', async () => {
      aws.loseNextResponse = true;

      const result = (await createAccessPoint()) as unknown as {
        attributes: Record<string, unknown>;
      };

      expect(result.attributes['Arn']).toBe(
        'arn:aws:elasticfilesystem:us-east-1:111122223333:access-point/fsap-001'
      );
      expect(result.attributes['AccessPointId']).toBe('fsap-001');
    });

    it.each([
      [
        'the read-back reports a different ClientToken',
        () => {
          aws.describeTokenOverride = 'somebody-elses-token';
        },
        /carries a different ClientToken/,
      ],
      [
        'the read-back reports a different FileSystemId',
        () => {
          aws.describeFileSystemOverride = 'fs-somebody-else';
        },
        /belongs to a different file system/,
      ],
      [
        'the read-back has no id',
        () => {
          aws.describeWithoutIds = true;
        },
        /without an id/,
      ],
      [
        'the read-back has an id but no ARN',
        () => {
          aws.describeWithoutArn = true;
        },
        /without an ARN/,
      ],
      [
        'the read-back reports the access point as deleting',
        () => {
          aws.describeLifeCycleOverride = 'deleting';
        },
        /is deleting rather than usable/,
      ],
      [
        'the read-back reports the access point as deleted',
        () => {
          aws.describeLifeCycleOverride = 'deleted';
        },
        /is deleted rather than usable/,
      ],
      [
        'the read-back reports the access point in error',
        () => {
          aws.describeLifeCycleOverride = 'error';
        },
        /is error rather than usable/,
      ],
      [
        'the read-back comes back empty',
        () => {
          aws.describeReturnsEmpty = true;
        },
        /could not be read back/,
      ],
      [
        'the read-back itself fails',
        () => {
          aws.describeError = awsAuthored(
            'AccessDeniedException',
            'User is not authorized to perform: elasticfilesystem:DescribeAccessPoints'
          );
        },
        /reading access point fsap-001 back failed/,
      ],
    ])('DECLINES to adopt when %s, and says why', async (_label, arrange, reason) => {
      aws.loseNextResponse = true;
      arrange();

      // One call for both assertions: a second call would find loseNextResponse already spent.
      const message = await createAccessPoint().then(
        () => '<resolved, expected a rejection>',
        (e: unknown) => (e instanceof Error ? e.message : String(e))
      );

      expect(message).toMatch(/idempotency token cdkd sent is already bound/);
      expect(message).toMatch(reason);
      // startsWith, not toMatch: a double-wrapped message also contains this text.
      expect(message.startsWith('EFS refused CreateAccessPoint')).toBe(true);
      expect(aws.created).toHaveLength(1);
      if (aws.describeError !== undefined) {
        expect(aws.describeCalls).toBe(1);
      }
      expect(warnSpy.mock.calls.flat().join('\n')).toContain('declined to adopt it');
    });

    describe('PosixUser and RootDirectory confirmation (issue #3894)', () => {
      const declineMessage = (props?: Record<string, unknown>): Promise<string> =>
        createAccessPoint('AccessPoint', props).then(
          () => '<resolved, expected a rejection>',
          (e: unknown) => (e instanceof Error ? e.message : String(e))
        );

      it('ADOPTS a default-root access point: EFS reads an omitted root back as `/` and an omitted user as absent', async () => {
        aws.loseNextResponse = true;

        const result = await createAccessPoint('AccessPoint', {
          FileSystemId: 'fs-0123456789abcdef0',
        });

        expect(result.physicalId).toBe('fsap-001');
        expect(aws.created).toHaveLength(1);
        expect('PosixUser' in aws.created[0]!).toBe(false);
        expect(aws.created[0]!.RootDirectory).toEqual({ Path: '/' });
      });

      it('ADOPTS when the description carries the wire form `PosixUser: null`', async () => {
        aws.loseNextResponse = true;
        aws.describePosixUserOverride = null;

        const result = await createAccessPoint('AccessPoint', {
          FileSystemId: 'fs-0123456789abcdef0',
        });

        expect(result.physicalId).toBe('fsap-001');
      });

      it('ADOPTS with CDK-shaped STRING ids, which the request coerces before comparing', async () => {
        // CDK types these ids as strings while EFS reads back numbers.
        aws.loseNextResponse = true;
        aws.describePosixUserOverride = { Uid: 1000, Gid: 1000, SecondaryGids: [2000] };
        aws.describeRootDirectoryOverride = {
          Path: '/data',
          CreationInfo: { OwnerUid: 1000, OwnerGid: 1000, Permissions: '755' },
        };

        const result = await createAccessPoint('AccessPoint', {
          FileSystemId: 'fs-0123456789abcdef0',
          PosixUser: { Uid: '1000', Gid: '1000', SecondaryGids: ['2000'] },
          RootDirectory: {
            Path: '/data',
            CreationInfo: { OwnerUid: '1000', OwnerGid: '1000', Permissions: '755' },
          },
        });

        expect(result.physicalId).toBe('fsap-001');
      });

      it('ADOPTS when the template gives a root with no Path (EFS reads it back as `/`)', async () => {
        aws.loseNextResponse = true;
        const creationInfo = { OwnerUid: 1000, OwnerGid: 1000, Permissions: '755' };

        const result = await createAccessPoint('AccessPoint', {
          FileSystemId: 'fs-0123456789abcdef0',
          RootDirectory: { CreationInfo: creationInfo },
        });

        expect(result.physicalId).toBe('fsap-001');
        expect(aws.created[0]!.RootDirectory).toEqual({ Path: '/', CreationInfo: creationInfo });
      });

      it('ADOPTS when EFS reports the same SecondaryGids in another order and the same mode spelled `0755`', async () => {
        aws.loseNextResponse = true;
        aws.describePosixUserOverride = { Uid: 1000, Gid: 1000, SecondaryGids: [3000, 2000] };
        aws.describeRootDirectoryOverride = {
          Path: '/data',
          CreationInfo: { OwnerUid: 1000, OwnerGid: 1000, Permissions: '0755' },
        };

        const result = await createAccessPoint('AccessPoint', {
          ...ACCESS_POINT_PROPS,
          PosixUser: { Uid: 1000, Gid: 1000, SecondaryGids: [2000, 3000] },
        });

        expect(result.physicalId).toBe('fsap-001');
      });

      it('ADOPTS when the request omits SecondaryGids and EFS reports an empty list', async () => {
        aws.loseNextResponse = true;
        aws.describePosixUserOverride = { Uid: 1000, Gid: 1000, SecondaryGids: [] };

        const result = await createAccessPoint('AccessPoint', {
          ...ACCESS_POINT_PROPS,
          PosixUser: { Uid: 1000, Gid: 1000 },
        });

        expect(result.physicalId).toBe('fsap-001');
      });

      it.each([
        ['a different Uid', { Uid: 1001, Gid: 1000, SecondaryGids: [2000] }],
        ['a different Gid', { Uid: 1000, Gid: 1001, SecondaryGids: [2000] }],
        ['different SecondaryGids', { Uid: 1000, Gid: 1000, SecondaryGids: [2001] }],
        ['an extra SecondaryGid', { Uid: 1000, Gid: 1000, SecondaryGids: [2000, 2001] }],
        ['no SecondaryGids', { Uid: 1000, Gid: 1000 }],
        ['no POSIX user at all', null],
      ])('DECLINES when the access point carries %s', async (_label, reported) => {
        aws.loseNextResponse = true;
        aws.describePosixUserOverride = reported;

        const message = await declineMessage();

        expect(message.startsWith('EFS refused CreateAccessPoint')).toBe(true);
        expect(message).toMatch(/access point fsap-001 has a different PosixUser/);
        expect(aws.created).toHaveLength(1);
        expect(warnSpy.mock.calls.flat().join('\n')).toContain('declined to adopt it');
      });

      it('DECLINES when the request sets no POSIX user but the access point carries one', async () => {
        aws.loseNextResponse = true;
        aws.describePosixUserOverride = { Uid: 0, Gid: 0 };

        const message = await declineMessage({ FileSystemId: 'fs-0123456789abcdef0' });

        expect(message).toMatch(/access point fsap-001 has a different PosixUser/);
      });

      it.each([
        [
          'a different Path',
          { Path: '/other', CreationInfo: { OwnerUid: 1000, OwnerGid: 1000, Permissions: '755' } },
        ],
        [
          'the default `/` Path',
          { Path: '/', CreationInfo: { OwnerUid: 1000, OwnerGid: 1000, Permissions: '755' } },
        ],
        [
          'a different OwnerUid',
          { Path: '/data', CreationInfo: { OwnerUid: 1001, OwnerGid: 1000, Permissions: '755' } },
        ],
        [
          'a different OwnerGid',
          { Path: '/data', CreationInfo: { OwnerUid: 1000, OwnerGid: 1001, Permissions: '755' } },
        ],
        [
          'different Permissions',
          { Path: '/data', CreationInfo: { OwnerUid: 1000, OwnerGid: 1000, Permissions: '750' } },
        ],
        ['no CreationInfo', { Path: '/data' }],
      ])('DECLINES when the access point carries %s', async (_label, reported) => {
        aws.loseNextResponse = true;
        aws.describeRootDirectoryOverride = reported;

        const message = await declineMessage();

        expect(message.startsWith('EFS refused CreateAccessPoint')).toBe(true);
        expect(message).toMatch(/access point fsap-001 has a different RootDirectory/);
        expect(aws.created).toHaveLength(1);
      });

      it.each([
        ['a non-default Path', { Path: '/data' }],
        [
          'CreationInfo',
          { Path: '/', CreationInfo: { OwnerUid: 0, OwnerGid: 0, Permissions: '755' } },
        ],
      ])(
        'DECLINES when the request sets no root but the access point carries %s',
        async (_label, reported) => {
          aws.loseNextResponse = true;
          aws.describeRootDirectoryOverride = reported;

          const message = await declineMessage({ FileSystemId: 'fs-0123456789abcdef0' });

          expect(message).toMatch(/access point fsap-001 has a different RootDirectory/);
        }
      );

      it.each([
        [undefined, 'find it with: aws efs describe-access-points --query'],
        ['prod', 'find it with: aws --profile prod efs describe-access-points --query'],
      ])(
        "the find-it command carries the run's explicit profile (%s, go-to-k/cdkd#3959)",
        async (profile, expected) => {
          setPasteableAwsProfile(profile);
          try {
            aws.loseNextResponse = true;
            aws.describeRootDirectoryOverride = { Path: '/other' };
            const message = await declineMessage();
            expect(message).toContain(expected);
          } finally {
            setPasteableAwsProfile(undefined);
          }
        }
      );

      it('names the mismatched FIELD, never either value', async () => {
        aws.loseNextResponse = true;
        aws.describeRootDirectoryOverride = { Path: '/somebody-elses-path' };

        const message = await declineMessage();

        expect(message).toMatch(/has a different RootDirectory/);
        expect(message).not.toContain('/somebody-elses-path');
        expect(message).not.toContain('/data');
        const warned = warnSpy.mock.calls.flat().join('\n');
        expect(warned).toContain('has a different RootDirectory');
        expect(warned).not.toContain('/somebody-elses-path');
      });
    });

    it("keeps a TRANSPORT read-back failure's wording, and withholds a credential one (issue #3297)", async () => {
      aws.loseNextResponse = true;
      aws.describeError = Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:443'), {
        code: 'ECONNREFUSED',
        $metadata: { attempts: 3, totalRetryDelay: 58 },
      });

      const transportMessage = await createAccessPoint().then(
        () => '<resolved, expected a rejection>',
        (e: unknown) => (e instanceof Error ? e.message : String(e))
      );

      expect(transportMessage).toContain('connect ECONNREFUSED 10.0.0.1:443');
      expect(transportMessage).not.toContain('--verbose');
    });

    it('WITHHOLDS a credential read-back failure, which used to reach a default-level warn (issue #3297)', async () => {
      aws.loseNextResponse = true;
      aws.describeError = Object.assign(
        new Error("Command failed: /bin/sh -c 'vault read aws'\nvault: token hvs.SECRET rejected"),
        { name: 'CredentialsProviderError' }
      );

      const message = await createAccessPoint().then(
        () => '<resolved, expected a rejection>',
        (e: unknown) => (e instanceof Error ? e.message : String(e))
      );

      expect(message).toContain('CredentialsProviderError');
      expect(message).not.toContain('hvs.SECRET');
      expect(message).not.toContain('/bin/sh');
      const warned = warnSpy.mock.calls.flat().join('\n');
      expect(warned).not.toContain('hvs.SECRET');
      expect(debugSpy.mock.calls.flat().join('\n')).toContain('hvs.SECRET');
    });

    it('WITHHOLDS the AWS failure text from the thrown message, routing it to debug', async () => {
      aws.loseNextResponse = true;
      aws.describeError = awsAuthored(
        'AccessDeniedException',
        'User: arn:aws:sts::111122223333:assumed-role/DeployRole/session is not authorized to perform: elasticfilesystem:DescribeAccessPoints'
      );

      const message = await createAccessPoint().then(
        () => '<resolved, expected a rejection>',
        (e: unknown) => (e instanceof Error ? e.message : String(e))
      );

      // The thrown message is persisted, so it must omit AWS's account and role text; `not
      // authorized to perform` would also trigger IAM-propagation retries.
      expect(message).not.toContain('111122223333');
      expect(message).not.toContain('assumed-role/DeployRole');
      expect(message).not.toContain('not authorized to perform');
      expect(message).toContain('AccessDeniedException');
      expect(debugSpy.mock.calls.flat().join('\n')).toContain('not authorized to perform');
    });

    it.each(['available', 'creating', 'updating'])(
      'ADOPTS an access point reported as %s -- the deny-list must not over-reach',
      async (state) => {
        aws.loseNextResponse = true;
        aws.describeLifeCycleOverride = state;

        const result = await createAccessPoint();

        expect(result.physicalId).toBe('fsap-001');
        expect(aws.created).toHaveLength(1);
      }
    );

    it('does NOT release the token when it DECLINES, so a retry cannot duplicate', async () => {
      aws.loseNextResponse = true;
      aws.describeTokenOverride = 'somebody-elses-token';
      await createAccessPoint().catch(() => undefined);
      const declinedToken = aws.clientTokens.at(-1);

      aws.describeTokenOverride = undefined;
      await createAccessPoint().catch(() => undefined);

      expect(aws.clientTokens.at(-1)).toBe(declinedToken);
    });

    it('adopts via the `name ===` fallback when the conflict is not SDK-shaped', async () => {
      aws.loseNextResponse = true;
      aws.conflictAsBareShape = true;

      const result = await createAccessPoint();

      expect(result.physicalId).toBe('fsap-001');
      expect(aws.created).toHaveLength(1);
    });

    it('lets an INTERRUPT escape the read-back instead of re-labelling it a decline', async () => {
      aws.loseNextResponse = true;
      aws.describeError = new InterruptedWaitError('EFS AccessPoint (adoption read-back)');

      const error = (await createAccessPoint().catch((e: unknown) => e)) as Error;

      expect(isInterruptedWaitError(error)).toBe(true);
      expect(error.message).not.toMatch(/idempotency token cdkd sent is already bound/);
    });

    it('marks the decline NON-RETRYABLE rather than relying on its wording', async () => {
      aws.loseNextResponse = true;
      aws.describeTokenOverride = 'somebody-elses-token';

      const error = await createAccessPoint().catch((e: unknown) => e);

      expect(isMarkedNonRetryable(error)).toBe(true);
    });

    it('RETRIES a THROTTLED confirmation read -- it strands the same orphan a 5xx would', async () => {
      aws.loseNextResponse = true;
      aws.describeThrottleFailures = 1;

      const result = await createAccessPoint();

      expect(result.physicalId).toBe('fsap-001');
      expect(aws.describeCalls).toBe(2);
      expect(aws.created).toHaveLength(1);
    });

    it('RETRIES a transient 5xx on the confirmation read rather than declining', async () => {
      aws.loseNextResponse = true;
      aws.describeTransientFailures = 1;

      const result = await createAccessPoint();

      expect(result.physicalId).toBe('fsap-001');
      expect(aws.describeCalls).toBe(2);
      expect(aws.clientTokens).toHaveLength(2);
      expect(aws.created).toHaveLength(1);
    });

    it('releases the token after ADOPTING, so a later create does not reuse it', async () => {
      aws.loseNextResponse = true;
      await createAccessPoint();
      const adoptedToken = aws.clientTokens[0];

      aws.replayWindowClosed = false;
      aws.loseNextResponse = false;
      await createAccessPoint();

      expect(aws.clientTokens.at(-1)).not.toBe(adoptedToken);
      expect(aws.created).toHaveLength(2);
    });

    it('DECLINES, without attempting a read-back, when the conflict names no AccessPointId', async () => {
      aws.loseNextResponse = true;
      aws.omitAccessPointIdOnConflict = true;

      await expect(createAccessPoint()).rejects.toThrow(/named no AccessPointId to read back/);
      // describeCalls 0 is the discriminator: a later clause would reject with the same message.
      expect(aws.describeCalls).toBe(0);
      expect(aws.created).toHaveLength(1);
    });

    it('keeps the AWS conflict as `cause` while making the message not read as a NAME collision', async () => {
      aws.loseNextResponse = true;
      aws.describeTokenOverride = 'somebody-elses-token';

      interface Chained extends Error {
        cause?: Chained;
      }
      const error = (await createAccessPoint().catch((e: unknown) => e)) as Chained;

      expect(isNameCollisionError(error.message)).toBe(false);
      expect(isNameCollisionError('Access point already exists with creation token x')).toBe(true);
      const chain = [error.message, error.cause?.message, error.cause?.cause?.message].join(' | ');
      expect(chain).toContain('already exists with creation token');
    });
  });
});
