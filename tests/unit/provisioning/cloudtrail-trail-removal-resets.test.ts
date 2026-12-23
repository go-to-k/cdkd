import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { UpdateTrailCommand } from '@aws-sdk/client-cloudtrail';

const mockSend = vi.fn();
// Must be hoisted: the logger factory builds its child logger eagerly, so an outer `const` hits
// the TDZ.
const { warnSpy } = vi.hoisted(() => ({ warnSpy: vi.fn() }));

vi.mock('@aws-sdk/client-cloudtrail', async () => {
  const actual = await vi.importActual('@aws-sdk/client-cloudtrail');
  return {
    ...actual,
    CloudTrailClient: vi.fn(() => ({
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: warnSpy,
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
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

import { CloudTrailProvider } from '../../../src/provisioning/providers/cloudtrail-provider.js';

const TRAIL_ARN = 'arn:aws:cloudtrail:us-east-1:0:trail/my-trail';
const TYPE = 'AWS::CloudTrail::Trail';
const BASE = { S3BucketName: 'my-bucket' };

/**
 * The length check keeps the `toBeUndefined()` retention pins from passing when no `UpdateTrail`
 * is sent.
 */
function updateTrailInput(): Record<string, unknown> {
  const calls = mockSend.mock.calls.filter((c) => c[0] instanceof UpdateTrailCommand);
  expect(calls).toHaveLength(1);
  return calls[0]![0].input as Record<string, unknown>;
}

describe('CloudTrailProvider removal resets (issue #1160)', () => {
  let provider: CloudTrailProvider;

  beforeEach(() => {
    // clearAllMocks, not resetAllMocks: reset wipes the mocked client constructor's
    // implementation.
    vi.clearAllMocks();
    mockSend.mockResolvedValue({});
    provider = new CloudTrailProvider();
  });

  describe('S3KeyPrefix', () => {
    it('removed: resets to the empty string', async () => {
      await provider.update('T', TRAIL_ARN, TYPE, BASE, { ...BASE, S3KeyPrefix: 'logs' });
      expect(updateTrailInput()['S3KeyPrefix']).toBe('');
    });

    it('never-present: sends undefined (no reset)', async () => {
      await provider.update('T', TRAIL_ARN, TYPE, BASE, BASE);
      expect(updateTrailInput()['S3KeyPrefix']).toBeUndefined();
    });

    it('kept: a desired value passes through', async () => {
      await provider.update('T', TRAIL_ARN, TYPE, { ...BASE, S3KeyPrefix: 'new' }, {
        ...BASE,
        S3KeyPrefix: 'logs',
      });
      expect(updateTrailInput()['S3KeyPrefix']).toBe('new');
    });

    it("a previous-side '' placeholder is NOT a removal (readCurrentState always-emits it)", async () => {
      await provider.update('T', TRAIL_ARN, TYPE, BASE, { ...BASE, S3KeyPrefix: '' });
      expect(updateTrailInput()['S3KeyPrefix']).toBeUndefined();
    });
  });

  describe('SnsTopicName', () => {
    it('removed: resets to the empty string', async () => {
      await provider.update('T', TRAIL_ARN, TYPE, BASE, { ...BASE, SnsTopicName: 'my-topic' });
      expect(updateTrailInput()['SnsTopicName']).toBe('');
    });

    it('never-present: sends undefined (no reset)', async () => {
      await provider.update('T', TRAIL_ARN, TYPE, BASE, BASE);
      expect(updateTrailInput()['SnsTopicName']).toBeUndefined();
    });

    it('kept: a desired value passes through', async () => {
      await provider.update('T', TRAIL_ARN, TYPE, { ...BASE, SnsTopicName: 'other' }, {
        ...BASE,
        SnsTopicName: 'my-topic',
      });
      expect(updateTrailInput()['SnsTopicName']).toBe('other');
    });

    it("a previous-side '' placeholder is NOT a removal", async () => {
      await provider.update('T', TRAIL_ARN, TYPE, BASE, { ...BASE, SnsTopicName: '' });
      expect(updateTrailInput()['SnsTopicName']).toBeUndefined();
    });

    it("a DESIRED-side '' against a configured topic clears it", async () => {
      await provider.update('T', TRAIL_ARN, TYPE, { ...BASE, SnsTopicName: '' }, {
        ...BASE,
        SnsTopicName: 'my-topic',
      });
      expect(updateTrailInput()['SnsTopicName']).toBe('');
    });
  });

  // CFn spells it `KMSKeyId` and the SDK `KmsKeyId`, so the input bags and the asserted key differ
  // on purpose.
  describe('KMSKeyId', () => {
    const KEY = 'arn:aws:kms:us-east-1:0:key/abc';

    it('removed: resets to the empty string', async () => {
      await provider.update('T', TRAIL_ARN, TYPE, BASE, { ...BASE, KMSKeyId: KEY });
      expect(updateTrailInput()['KmsKeyId']).toBe('');
    });

    it('never-present: sends undefined (no reset)', async () => {
      await provider.update('T', TRAIL_ARN, TYPE, BASE, BASE);
      expect(updateTrailInput()['KmsKeyId']).toBeUndefined();
    });

    it('kept: a desired value passes through', async () => {
      const other = 'arn:aws:kms:us-east-1:0:key/def';
      await provider.update('T', TRAIL_ARN, TYPE, { ...BASE, KMSKeyId: other }, {
        ...BASE,
        KMSKeyId: KEY,
      });
      expect(updateTrailInput()['KmsKeyId']).toBe(other);
    });

    it("a previous-side '' placeholder is NOT a removal", async () => {
      await provider.update('T', TRAIL_ARN, TYPE, BASE, { ...BASE, KMSKeyId: '' });
      expect(updateTrailInput()['KmsKeyId']).toBeUndefined();
    });

    it("a DESIRED-side '' against a configured key clears it", async () => {
      await provider.update('T', TRAIL_ARN, TYPE, { ...BASE, KMSKeyId: '' }, {
        ...BASE,
        KMSKeyId: KEY,
      });
      expect(updateTrailInput()['KmsKeyId']).toBe('');
    });
  });

  describe('IsMultiRegionTrail', () => {
    it('removed: resets to false', async () => {
      await provider.update('T', TRAIL_ARN, TYPE, BASE, { ...BASE, IsMultiRegionTrail: true });
      expect(updateTrailInput()['IsMultiRegionTrail']).toBe(false);
    });

    it('never-present: sends undefined (no reset)', async () => {
      await provider.update('T', TRAIL_ARN, TYPE, BASE, BASE);
      expect(updateTrailInput()['IsMultiRegionTrail']).toBeUndefined();
    });

    it('kept: a desired value passes through', async () => {
      await provider.update('T', TRAIL_ARN, TYPE, { ...BASE, IsMultiRegionTrail: true }, {
        ...BASE,
        IsMultiRegionTrail: true,
      });
      expect(updateTrailInput()['IsMultiRegionTrail']).toBe(true);
    });

    it('an explicit desired FALSE is forwarded, not swallowed as falsy', async () => {
      await provider.update('T', TRAIL_ARN, TYPE, { ...BASE, IsMultiRegionTrail: false }, BASE);
      expect(updateTrailInput()['IsMultiRegionTrail']).toBe(false);
    });
  });

  describe('EnableLogFileValidation', () => {
    it('removed: resets to false', async () => {
      await provider.update('T', TRAIL_ARN, TYPE, BASE, { ...BASE, EnableLogFileValidation: true });
      expect(updateTrailInput()['EnableLogFileValidation']).toBe(false);
    });

    it('never-present: sends undefined (no reset)', async () => {
      await provider.update('T', TRAIL_ARN, TYPE, BASE, BASE);
      expect(updateTrailInput()['EnableLogFileValidation']).toBeUndefined();
    });

    it('kept: a desired value passes through', async () => {
      await provider.update('T', TRAIL_ARN, TYPE, { ...BASE, EnableLogFileValidation: true }, {
        ...BASE,
        EnableLogFileValidation: false,
      });
      expect(updateTrailInput()['EnableLogFileValidation']).toBe(true);
    });
  });

  describe('IncludeGlobalServiceEvents', () => {
    it('removed on a single-region trail: resets to false', async () => {
      // `IsMultiRegionTrail: false` must be declared; when it is unknown the reset is skipped.
      await provider.update('T', TRAIL_ARN, TYPE, BASE, {
        ...BASE,
        IsMultiRegionTrail: false,
        IncludeGlobalServiceEvents: true,
      });
      expect(updateTrailInput()['IncludeGlobalServiceEvents']).toBe(false);
    });

    it('never-present: sends undefined (no reset)', async () => {
      await provider.update('T', TRAIL_ARN, TYPE, BASE, BASE);
      expect(updateTrailInput()['IncludeGlobalServiceEvents']).toBeUndefined();
    });

    it('kept: a desired value passes through', async () => {
      await provider.update('T', TRAIL_ARN, TYPE, { ...BASE, IncludeGlobalServiceEvents: true }, {
        ...BASE,
        IncludeGlobalServiceEvents: false,
      });
      expect(updateTrailInput()['IncludeGlobalServiceEvents']).toBe(true);
    });

    it('the reset is SKIPPED while the trail stays multi-region', async () => {
      // AWS rejects a multi-region trail that excludes global service events.
      const desired = { ...BASE, IsMultiRegionTrail: true };
      const previous = { ...BASE, IsMultiRegionTrail: true, IncludeGlobalServiceEvents: true };

      await provider.update('T', TRAIL_ARN, TYPE, desired, previous);

      expect(updateTrailInput()['IsMultiRegionTrail']).toBe(true);
      expect(updateTrailInput()['IncludeGlobalServiceEvents']).toBe(true);
    });

    it('the reset is SKIPPED when the live trail cannot be read (multi-region absent on both sides)', async () => {
      await provider.update('T', TRAIL_ARN, TYPE, BASE, {
        ...BASE,
        IncludeGlobalServiceEvents: true,
      });
      expect(updateTrailInput()['IsMultiRegionTrail']).toBeUndefined();
      expect(updateTrailInput()['IncludeGlobalServiceEvents']).toBeUndefined();
    });

    it('the reset APPLIES when multi-region is itself being reset away', async () => {
      const previous = {
        ...BASE,
        IsMultiRegionTrail: true,
        IncludeGlobalServiceEvents: true,
      };

      await provider.update('T', TRAIL_ARN, TYPE, BASE, previous);

      expect(updateTrailInput()['IsMultiRegionTrail']).toBe(false);
      expect(updateTrailInput()['IncludeGlobalServiceEvents']).toBe(false);
    });
  });

  it("the always-emitted '' pair round-trips as a semantic no-op on an unwired trail", async () => {
    await provider.update('T', TRAIL_ARN, TYPE, { ...BASE, CloudWatchLogsLogGroupArn: '', CloudWatchLogsRoleArn: '' }, {
      ...BASE,
      CloudWatchLogsLogGroupArn: '',
      CloudWatchLogsRoleArn: '',
    });

    expect(updateTrailInput()['CloudWatchLogsLogGroupArn']).toBe('');
    expect(updateTrailInput()['CloudWatchLogsRoleArn']).toBe('');
  });

  it("an explicit '' pair against a CONFIGURED previous CLEARS it (the --revert path)", async () => {
    await provider.update('T', TRAIL_ARN, TYPE, { ...BASE, CloudWatchLogsLogGroupArn: '', CloudWatchLogsRoleArn: '' }, {
      ...BASE,
      CloudWatchLogsLogGroupArn: 'arn:aws:logs:us-east-1:0:log-group:/g:*',
      CloudWatchLogsRoleArn: 'arn:aws:iam::0:role/r',
    });

    expect(updateTrailInput()['CloudWatchLogsLogGroupArn']).toBe('');
    expect(updateTrailInput()['CloudWatchLogsRoleArn']).toBe('');
  });

  it.each([
    ['null', null],
    ['an unresolved intrinsic', { 'Fn::If': ['C', 'a', 'b'] }],
    ['a number', 5],
  ])(
    'leaves the live wiring alone on %s instead of reading it as a clear',
    async (_label, value) => {
      await provider.update('T', TRAIL_ARN, TYPE, {
        ...BASE,
        CloudWatchLogsLogGroupArn: value,
        CloudWatchLogsRoleArn: value,
      }, {
        ...BASE,
        CloudWatchLogsLogGroupArn: 'arn:aws:logs:us-east-1:0:log-group:/g:*',
        CloudWatchLogsRoleArn: 'arn:aws:iam::0:role/r',
      });

      expect(updateTrailInput()['CloudWatchLogsLogGroupArn']).toBeUndefined();
      expect(updateTrailInput()['CloudWatchLogsRoleArn']).toBeUndefined();
    }
  );

  it('refuses a HALF-populated pair rather than sending the shape AWS rejects', async () => {
    await provider.update('T', TRAIL_ARN, TYPE, {
      ...BASE,
      CloudWatchLogsLogGroupArn: 'arn:aws:logs:us-east-1:0:log-group:/g:*',
      CloudWatchLogsRoleArn: '',
    }, { ...BASE });

    expect(updateTrailInput()['CloudWatchLogsLogGroupArn']).toBeUndefined();
    expect(updateTrailInput()['CloudWatchLogsRoleArn']).toBeUndefined();
  });

  it('sends the pair TOGETHER when only one half changes', async () => {
    await provider.update('T', TRAIL_ARN, TYPE, {
      ...BASE,
      CloudWatchLogsLogGroupArn: 'arn:aws:logs:us-east-1:0:log-group:/new:*',
      CloudWatchLogsRoleArn: 'arn:aws:iam::0:role/r',
    }, {
      ...BASE,
      CloudWatchLogsLogGroupArn: 'arn:aws:logs:us-east-1:0:log-group:/old:*',
      CloudWatchLogsRoleArn: 'arn:aws:iam::0:role/r',
    });

    expect(updateTrailInput()['CloudWatchLogsLogGroupArn']).toBe(
      'arn:aws:logs:us-east-1:0:log-group:/new:*'
    );
    expect(updateTrailInput()['CloudWatchLogsRoleArn']).toBe('arn:aws:iam::0:role/r');
  });

  it('parity: CloudWatchLogs pair is RETAINED on removal (CFn keeps it — live A/B)', async () => {
    const previous = {
      ...BASE,
      CloudWatchLogsLogGroupArn: 'arn:aws:logs:us-east-1:0:log-group:/t:*',
      CloudWatchLogsRoleArn: 'arn:aws:iam::0:role/ct',
    };

    await provider.update('T', TRAIL_ARN, TYPE, BASE, previous);

    expect(updateTrailInput()['CloudWatchLogsLogGroupArn']).toBeUndefined();
    expect(updateTrailInput()['CloudWatchLogsRoleArn']).toBeUndefined();
  });

  it('unmeasured: IsOrganizationTrail is NOT reset (issue #1533)', async () => {
    const previous = { ...BASE, IsOrganizationTrail: true };

    await provider.update('T', TRAIL_ARN, TYPE, BASE, previous);

    expect(updateTrailInput()['IsOrganizationTrail']).toBeUndefined();
  });

  it('a full removal sends every reset in ONE UpdateTrail call', async () => {
    const previous = {
      ...BASE,
      S3KeyPrefix: 'logs',
      SnsTopicName: 'my-topic',
      KMSKeyId: 'arn:aws:kms:us-east-1:0:key/abc',
      IsMultiRegionTrail: true,
      EnableLogFileValidation: true,
      IncludeGlobalServiceEvents: true,
    };

    await provider.update('T', TRAIL_ARN, TYPE, BASE, previous);

    const updates = mockSend.mock.calls.filter((c) => c[0] instanceof UpdateTrailCommand);
    expect(updates).toHaveLength(1);
    expect(updateTrailInput()).toMatchObject({
      Name: TRAIL_ARN,
      S3KeyPrefix: '',
      SnsTopicName: '',
      KmsKeyId: '',
      IsMultiRegionTrail: false,
      EnableLogFileValidation: false,
      IncludeGlobalServiceEvents: false,
    });
  });

  describe('EventSelectors (issue #1549)', () => {
    const CUSTOM = [{ ReadWriteType: 'WriteOnly', IncludeManagementEvents: true }];
    const DEFAULT = [{ ReadWriteType: 'All', IncludeManagementEvents: true }];

    const putEventSelectorsInputs = (): Array<Record<string, unknown>> =>
      mockSend.mock.calls
        .filter((c) => c[0].constructor.name === 'PutEventSelectorsCommand')
        .map((c) => c[0].input as Record<string, unknown>);

    it('removed: RESETS to the AWS default selector', async () => {
      await provider.update('T', TRAIL_ARN, TYPE, BASE, { ...BASE, EventSelectors: CUSTOM });

      expect(putEventSelectorsInputs()).toEqual([
        { TrailName: TRAIL_ARN, EventSelectors: DEFAULT },
      ]);
    });

    it('removed: never sends the EMPTY array (AWS rejects 0 selectors)', async () => {
      await provider.update('T', TRAIL_ARN, TYPE, BASE, { ...BASE, EventSelectors: CUSTOM });

      expect(putEventSelectorsInputs()).toHaveLength(1);
      expect(putEventSelectorsInputs()[0]?.['EventSelectors']).not.toEqual([]);
    });

    it('emptied to []: takes the same reset path as a removal', async () => {
      await provider.update('T', TRAIL_ARN, TYPE, { ...BASE, EventSelectors: [] }, {
        ...BASE,
        EventSelectors: CUSTOM,
      });

      expect(putEventSelectorsInputs()).toEqual([
        { TrailName: TRAIL_ARN, EventSelectors: DEFAULT },
      ]);
    });

    it('never-present: issues NO PutEventSelectors call', async () => {
      await provider.update('T', TRAIL_ARN, TYPE, BASE, BASE);
      expect(putEventSelectorsInputs()).toEqual([]);
    });

    it('unchanged: issues NO PutEventSelectors call', async () => {
      await provider.update('T', TRAIL_ARN, TYPE, { ...BASE, EventSelectors: CUSTOM }, {
        ...BASE,
        EventSelectors: CUSTOM,
      });
      expect(putEventSelectorsInputs()).toEqual([]);
    });

    it('kept: a desired value passes through verbatim', async () => {
      await provider.update('T', TRAIL_ARN, TYPE, { ...BASE, EventSelectors: CUSTOM }, BASE);

      expect(putEventSelectorsInputs()).toEqual([{ TrailName: TRAIL_ARN, EventSelectors: CUSTOM }]);
    });

    it.each([
      ['an object (unresolved Fn::If)', { 'Fn::If': ['C', [], []] }],
      ['a string', 'WriteOnly'],
      ['a number', 5],
    ])(
      'leaves the live selectors alone on %s instead of resetting to the default',
      async (_label, value) => {
        await expect(
          provider.update('T', TRAIL_ARN, TYPE, { ...BASE, EventSelectors: value }, {
            ...BASE,
            EventSelectors: CUSTOM,
          })
        ).resolves.toBeDefined();

        expect(putEventSelectorsInputs()).toEqual([]);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('AWS::CloudTrail::Trail EventSelectors must be an array')
        );
      }
    );

    it('treats an explicit null as ABSENT (a genuine removal), not as malformed', async () => {
      await provider.update('T', TRAIL_ARN, TYPE, { ...BASE, EventSelectors: null }, {
        ...BASE,
        EventSelectors: CUSTOM,
      });

      expect(putEventSelectorsInputs()).toEqual([
        { TrailName: TRAIL_ARN, EventSelectors: DEFAULT },
      ]);
    });

    it('tolerates the AdvancedEventSelectors rejection on the RESET path only', async () => {
      // Use AWS's wording "advanced event selectors" (spaced, lowercase), not the SDK type name,
      // or a dead matcher passes.
      mockSend.mockImplementation((cmd) =>
        cmd.constructor.name === 'PutEventSelectorsCommand'
          ? Promise.reject(
              Object.assign(
                new Error(
                  'This trail uses advanced event selectors, which are managed ' +
                    'through a separate API'
                ),
                { name: 'InvalidEventSelectorsException' }
              )
            )
          : Promise.resolve({})
      );

      await expect(
        provider.update('T', TRAIL_ARN, TYPE, BASE, { ...BASE, EventSelectors: CUSTOM })
      ).resolves.toBeDefined();

      expect(putEventSelectorsInputs()).toHaveLength(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('skipping the EventSelectors reset')
      );
    });

    it('still FAILS when the reset is rejected for an UNRELATED reason', async () => {
      mockSend.mockImplementation((cmd) =>
        cmd.constructor.name === 'PutEventSelectorsCommand'
          ? Promise.reject(new Error('ThrottlingException: Rate exceeded'))
          : Promise.resolve({})
      );

      await expect(
        provider.update('T', TRAIL_ARN, TYPE, BASE, { ...BASE, EventSelectors: CUSTOM })
      ).rejects.toThrow(/Rate exceeded/);
    });

    it('still FAILS when an explicit desired value is rejected the same way', async () => {
      mockSend.mockImplementation((cmd) =>
        cmd.constructor.name === 'PutEventSelectorsCommand'
          ? Promise.reject(
              new Error(
                'InvalidEventSelectorsException: This trail uses AdvancedEventSelectors'
              )
            )
          : Promise.resolve({})
      );

      await expect(
        provider.update('T', TRAIL_ARN, TYPE, { ...BASE, EventSelectors: CUSTOM }, BASE)
      ).rejects.toThrow(/AdvancedEventSelectors/);
    });
  });

  describe('IsLogging', () => {
    const loggingCommands = (): string[] =>
      mockSend.mock.calls
        .map((c) => c[0].constructor.name)
        .filter((n) => n === 'StartLoggingCommand' || n === 'StopLoggingCommand');

    it('removed against a previous FALSE: issues NEITHER Start nor Stop', async () => {
      await provider.update('T', TRAIL_ARN, TYPE, BASE, { ...BASE, IsLogging: false });
      expect(loggingCommands()).toEqual([]);
    });

    it('removed against a previous TRUE: issues NEITHER Start nor Stop', async () => {
      await provider.update('T', TRAIL_ARN, TYPE, BASE, { ...BASE, IsLogging: true });
      expect(loggingCommands()).toEqual([]);
    });

    it('an explicit desired TRUE against a previous FALSE still starts logging', async () => {
      await provider.update('T', TRAIL_ARN, TYPE, { ...BASE, IsLogging: true }, {
        ...BASE,
        IsLogging: false,
      });
      expect(loggingCommands()).toEqual(['StartLoggingCommand']);
    });

    it('an explicit desired FALSE against a previous TRUE still stops logging', async () => {
      await provider.update('T', TRAIL_ARN, TYPE, { ...BASE, IsLogging: false }, {
        ...BASE,
        IsLogging: true,
      });
      expect(loggingCommands()).toEqual(['StopLoggingCommand']);
    });
  });
});
