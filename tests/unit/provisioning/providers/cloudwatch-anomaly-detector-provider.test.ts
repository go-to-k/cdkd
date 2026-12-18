import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  PutAnomalyDetectorCommand,
  DeleteAnomalyDetectorCommand,
  DescribeAnomalyDetectorsCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-cloudwatch';

const mockSend = vi.fn();
const mockSts = vi.fn();

vi.mock('../../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudWatch: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
    sts: { send: mockSts },
  }),
}));

vi.mock('../../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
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

import { CloudWatchAnomalyDetectorProvider } from '../../../../src/provisioning/providers/cloudwatch-anomaly-detector-provider.js';

const TYPE = 'AWS::CloudWatch::AnomalyDetector';
/** The AWS-assigned id shape `PutAnomalyDetector` answers (measured, #8604). */
const AWS_ID = '9C90AC0926DCC4E8BB682BDDBDC45DDC-Sum-60-None';

function putInput() {
  const call = mockSend.mock.calls.find((c) => c[0] instanceof PutAnomalyDetectorCommand);
  expect(call).toBeDefined();
  return call![0].input as Record<string, unknown>;
}

describe('CloudWatchAnomalyDetectorProvider', () => {
  let provider: CloudWatchAnomalyDetectorProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = new CloudWatchAnomalyDetectorProvider();
  });

  describe('create', () => {
    it('maps the top-level single-metric tuple and derives a readable physical id', async () => {
      mockSend.mockResolvedValueOnce({ AnomalyDetectorId: AWS_ID });

      const result = await provider.create('Detector', TYPE, {
        Namespace: 'AWS/SQS',
        MetricName: 'NumberOfMessagesSent',
        Stat: 'Sum',
        Dimensions: [{ Name: 'QueueName', Value: 'my-queue' }],
      });

      const input = putInput();
      expect(input['Namespace']).toBe('AWS/SQS');
      expect(input['MetricName']).toBe('NumberOfMessagesSent');
      expect(input['Stat']).toBe('Sum');
      expect(input['Dimensions']).toEqual([{ Name: 'QueueName', Value: 'my-queue' }]);

      expect(result.physicalId).toBe('AWS/SQS:NumberOfMessagesSent:Sum:QueueName=my-queue');
      // go-to-k/cdkd#8604: the AWS id the Put answered, as CloudFormation's Ref / GetAtt.
      expect(result.attributes).toEqual({ AnomalyDetectorId: AWS_ID, Id: AWS_ID });
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    // go-to-k/cdkd#8604: no descriptor copy stands in for an id AWS did not answer;
    // a reference heals the record instead.
    it('records no id attribute when the Put answers none', async () => {
      mockSend.mockResolvedValueOnce({});
      const result = await provider.create('Detector', TYPE, {
        Namespace: 'NS',
        MetricName: 'M',
        Stat: 'Sum',
      });
      expect(result.attributes).toEqual({});
    });

    it('sorts dimensions in the physical id so template order does not matter', async () => {
      mockSend.mockResolvedValue({});

      const a = await provider.create('D1', TYPE, {
        Namespace: 'NS',
        MetricName: 'M',
        Stat: 'Sum',
        Dimensions: [
          { Name: 'b', Value: '2' },
          { Name: 'a', Value: '1' },
        ],
      });
      const b = await provider.create('D2', TYPE, {
        Namespace: 'NS',
        MetricName: 'M',
        Stat: 'Sum',
        Dimensions: [
          { Name: 'a', Value: '1' },
          { Name: 'b', Value: '2' },
        ],
      });

      expect(a.physicalId).toBe(b.physicalId);
      expect(a.physicalId).toBe('NS:M:Sum:a=1,b=2');
    });

    it('passes SingleMetricAnomalyDetector / MetricCharacteristics through and converts Configuration range times to Date', async () => {
      mockSend.mockResolvedValueOnce({});

      await provider.create('Detector', TYPE, {
        SingleMetricAnomalyDetector: {
          Namespace: 'AWS/Lambda',
          MetricName: 'Errors',
          Stat: 'Sum',
        },
        MetricCharacteristics: { PeriodicSpikes: true },
        Configuration: {
          MetricTimeZone: 'UTC',
          ExcludedTimeRanges: [
            { StartTime: '2026-01-01T00:00:00Z', EndTime: '2026-01-02T00:00:00Z' },
          ],
        },
      });

      const input = putInput();
      expect(input['SingleMetricAnomalyDetector']).toEqual({
        Namespace: 'AWS/Lambda',
        MetricName: 'Errors',
        Stat: 'Sum',
      });
      expect(input['MetricCharacteristics']).toEqual({ PeriodicSpikes: true });
      const config = input['Configuration'] as {
        MetricTimezone: string;
        MetricTimeZone?: string;
        ExcludedTimeRanges: Array<{ StartTime: Date; EndTime: Date }>;
      };
      // CFn `MetricTimeZone` (capital Z) MUST be re-keyed to the SDK's
      // `MetricTimezone` (lowercase z) — passing the CFn key through is a
      // client-side silent drop (the SDK serializer ignores unknown keys).
      expect(config.MetricTimezone).toBe('UTC');
      expect(config.MetricTimeZone).toBeUndefined();
      expect(config.ExcludedTimeRanges[0].StartTime).toBeInstanceOf(Date);
      expect(config.ExcludedTimeRanges[0].StartTime.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    });

    it('derives the physical id from the SingleMetricAnomalyDetector descriptor (not only the top-level tuple)', async () => {
      mockSend.mockResolvedValue({});

      const result = await provider.create('Detector', TYPE, {
        SingleMetricAnomalyDetector: {
          Namespace: 'AWS/Lambda',
          MetricName: 'Errors',
          Stat: 'Sum',
        },
      });
      // If the single-metric precedence regressed to top-level-only reads,
      // every single-metric detector would collide on `math:<hash of {}>`.
      expect(result.physicalId).toBe('AWS/Lambda:Errors:Sum');

      const crossAccount = await provider.create('Detector2', TYPE, {
        SingleMetricAnomalyDetector: {
          AccountId: '111122223333',
          Namespace: 'AWS/Lambda',
          MetricName: 'Errors',
          Stat: 'Sum',
        },
      });
      // Cross-account detectors must not collide with same-account ones.
      expect(crossAccount.physicalId).toBe('111122223333:AWS/Lambda:Errors:Sum');
    });

    it('accepts Date instances in ExcludedTimeRanges and rejects unparsable time values', async () => {
      mockSend.mockResolvedValueOnce({});
      await provider.create('Detector', TYPE, {
        Namespace: 'NS',
        MetricName: 'M',
        Stat: 'Sum',
        Configuration: {
          ExcludedTimeRanges: [
            { StartTime: new Date('2026-02-01T00:00:00Z'), EndTime: new Date('2026-02-02T00:00:00Z') },
          ],
        },
      });
      const config = putInput()['Configuration'] as {
        ExcludedTimeRanges: Array<{ StartTime: Date }>;
      };
      expect(config.ExcludedTimeRanges[0].StartTime.toISOString()).toBe('2026-02-01T00:00:00.000Z');

      mockSend.mockClear();
      await expect(
        provider.create('Detector', TYPE, {
          Namespace: 'NS',
          MetricName: 'M',
          Stat: 'Sum',
          Configuration: { ExcludedTimeRanges: [{ StartTime: 'garbage', EndTime: 'garbage' }] },
        })
      ).rejects.toThrow('unparsable time value');
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('reads an offset-less ExcludedTimeRanges time as UTC under a non-UTC TZ, as CFn does (#5311)', async () => {
      // CFn documents `yyyy-MM-dd'T'HH:mm:ss` (no offset) and stores
      // 2026-01-01T00:00:00Z for `2026-01-01T00:00:00` (measured, with and
      // without `MetricTimeZone`). `new Date()` would read it in the HOST's zone.
      const original = process.env.TZ;
      try {
        process.env.TZ = 'Asia/Tokyo';
        mockSend.mockResolvedValueOnce({});
        await provider.create('Detector', TYPE, {
          Namespace: 'NS',
          MetricName: 'M',
          Stat: 'Sum',
          Configuration: {
            MetricTimeZone: 'Asia/Tokyo',
            ExcludedTimeRanges: [
              { StartTime: '2026-01-01T00:00:00', EndTime: '2026-01-02T00:00:00' },
              // An explicit offset and an epoch number still mean what they say.
              { StartTime: '2026-03-01T09:00:00+09:00', EndTime: Date.UTC(2026, 2, 2) },
            ],
          },
        });
        const ranges = (
          putInput()['Configuration'] as {
            ExcludedTimeRanges: Array<{ StartTime: Date; EndTime: Date }>;
          }
        ).ExcludedTimeRanges;
        expect(ranges.map((r) => [r.StartTime.toISOString(), r.EndTime.toISOString()])).toEqual([
          ['2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z'],
          ['2026-03-01T00:00:00.000Z', '2026-03-02T00:00:00.000Z'],
        ]);
      } finally {
        if (original === undefined) delete process.env.TZ;
        else process.env.TZ = original;
      }
    });

    it('derives a stable hash id for metric-math detectors', async () => {
      mockSend.mockResolvedValue({});

      const queries = [
        { Id: 'm1', Expression: 'ANOMALY_DETECTION_BAND(m2, 2)', ReturnData: true },
      ];
      const a = await provider.create('D1', TYPE, {
        MetricMathAnomalyDetector: { MetricDataQueries: queries },
      });
      const b = await provider.create('D2', TYPE, {
        MetricMathAnomalyDetector: { MetricDataQueries: queries },
      });

      expect(a.physicalId).toMatch(/^math:[0-9a-f]{16}$/);
      expect(a.physicalId).toBe(b.physicalId);

      const other = await provider.create('D3', TYPE, {
        MetricMathAnomalyDetector: {
          MetricDataQueries: [{ Id: 'm1', Expression: 'ANOMALY_DETECTION_BAND(m2, 5)', ReturnData: true }],
        },
      });
      expect(other.physicalId).not.toBe(a.physicalId);
    });

    it('rejects a template with no metric descriptor before calling AWS', async () => {
      await expect(provider.create('Detector', TYPE, { Configuration: {} })).rejects.toThrow(
        'needs a metric descriptor'
      );
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('wraps AWS errors in ProvisioningError', async () => {
      mockSend.mockRejectedValueOnce(new Error('boom'));
      await expect(
        provider.create('Detector', TYPE, { Namespace: 'NS', MetricName: 'M', Stat: 'Sum' })
      ).rejects.toThrow('Failed to create CloudWatch anomaly detector');
    });
  });

  describe('update (Configuration is the only in-place mutable property)', () => {
    it('re-puts the detector with the new Configuration and keeps the physical id', async () => {
      mockSend.mockResolvedValueOnce({ AnomalyDetectorId: AWS_ID });

      const result = await provider.update(
        'Detector',
        'AWS/SQS:NumberOfMessagesSent:Sum',
        TYPE,
        {
          Namespace: 'AWS/SQS',
          MetricName: 'NumberOfMessagesSent',
          Stat: 'Sum',
          Configuration: { MetricTimeZone: 'UTC' },
        },
        { Namespace: 'AWS/SQS', MetricName: 'NumberOfMessagesSent', Stat: 'Sum' }
      );

      expect(putInput()['Configuration']).toEqual({ MetricTimezone: 'UTC' });
      expect(result.wasReplaced).toBe(false);
      expect(result.physicalId).toBe('AWS/SQS:NumberOfMessagesSent:Sum');
      expect(result.attributes).toEqual({ AnomalyDetectorId: AWS_ID, Id: AWS_ID });
    });

    // #8601: the Put replaces the whole Configuration (measured), so a removed
    // member is reset by omitting it.
    it('sends AdaptationSpeed / OutlierFilteringStrength, and omits a removed one', async () => {
      const tuple = { Namespace: 'AWS/SQS', MetricName: 'NumberOfMessagesSent', Stat: 'Sum' };
      mockSend.mockResolvedValueOnce({});
      await provider.update(
        'Detector',
        'AWS/SQS:NumberOfMessagesSent:Sum',
        TYPE,
        { ...tuple, Configuration: { AdaptationSpeed: 'FAST', OutlierFilteringStrength: 'STRICT' } },
        tuple
      );
      expect(putInput()['Configuration']).toEqual({
        AdaptationSpeed: 'FAST',
        OutlierFilteringStrength: 'STRICT',
      });
      mockSend.mockClear();
      mockSend.mockResolvedValueOnce({});
      await provider.update(
        'Detector',
        'AWS/SQS:NumberOfMessagesSent:Sum',
        TYPE,
        { ...tuple, Configuration: { AdaptationSpeed: 'FAST' } },
        { ...tuple, Configuration: { AdaptationSpeed: 'FAST', OutlierFilteringStrength: 'STRICT' } }
      );
      expect(putInput()['Configuration']).toEqual({ AdaptationSpeed: 'FAST' });
    });

    // #8601: CloudFormation resets the tuning when Configuration is removed
    // entirely (measured), as a Put with no Configuration does.
    it('sends no Configuration when the template removes it', async () => {
      const tuple = { Namespace: 'AWS/SQS', MetricName: 'NumberOfMessagesSent', Stat: 'Sum' };
      mockSend.mockResolvedValueOnce({});
      await provider.update(
        'Detector',
        'AWS/SQS:NumberOfMessagesSent:Sum',
        TYPE,
        tuple,
        { ...tuple, Configuration: { AdaptationSpeed: 'FAST' } }
      );
      expect(putInput()).toEqual({
        Namespace: 'AWS/SQS',
        MetricName: 'NumberOfMessagesSent',
        Stat: 'Sum',
      });
    });

    it('wraps AWS errors in ProvisioningError', async () => {
      mockSend.mockRejectedValueOnce(new Error('boom'));
      await expect(
        provider.update('Detector', 'pid', TYPE, { Namespace: 'NS', MetricName: 'M' }, {})
      ).rejects.toThrow('Failed to update CloudWatch anomaly detector');
    });
  });

  describe('delete', () => {
    const PROPS = {
      Namespace: 'AWS/SQS',
      MetricName: 'NumberOfMessagesSent',
      Stat: 'Sum',
      Configuration: { MetricTimeZone: 'UTC' },
    };

    it('addresses the model by descriptor and omits the mutable Configuration', async () => {
      mockSend.mockResolvedValueOnce({});

      await provider.delete('Detector', 'AWS/SQS:NumberOfMessagesSent:Sum', TYPE, PROPS);

      const call = mockSend.mock.calls.find((c) => c[0] instanceof DeleteAnomalyDetectorCommand);
      expect(call).toBeDefined();
      const input = call![0].input as Record<string, unknown>;
      expect(input['Namespace']).toBe('AWS/SQS');
      expect(input['MetricName']).toBe('NumberOfMessagesSent');
      expect(input['Stat']).toBe('Sum');
      expect(input['Configuration']).toBeUndefined();
    });

    it('treats ResourceNotFoundException as idempotent success', async () => {
      mockSend.mockRejectedValueOnce(
        new ResourceNotFoundException({ message: 'not found', $metadata: {} })
      );

      await expect(
        provider.delete('Detector', 'pid', TYPE, PROPS, { expectedRegion: 'us-east-1' })
      ).resolves.toBeUndefined();
    });

    it('refuses NotFound-as-success when the client region does not match the state region', async () => {
      mockSend.mockRejectedValueOnce(
        new ResourceNotFoundException({ message: 'not found', $metadata: {} })
      );

      await expect(
        provider.delete('Detector', 'pid', TYPE, PROPS, { expectedRegion: 'eu-west-1' })
      ).rejects.toThrow(/region/i);
    });

    it('passes the SingleMetricAnomalyDetector descriptor arm through to DeleteAnomalyDetector', async () => {
      mockSend.mockResolvedValueOnce({});

      await provider.delete('Detector', 'pid', TYPE, {
        SingleMetricAnomalyDetector: { Namespace: 'AWS/Lambda', MetricName: 'Errors', Stat: 'Sum' },
        Configuration: { MetricTimeZone: 'UTC' },
      });

      const call = mockSend.mock.calls.find((c) => c[0] instanceof DeleteAnomalyDetectorCommand);
      const input = call![0].input as Record<string, unknown>;
      expect(input['SingleMetricAnomalyDetector']).toEqual({
        Namespace: 'AWS/Lambda',
        MetricName: 'Errors',
        Stat: 'Sum',
      });
      expect(input['Configuration']).toBeUndefined();
    });

    it('passes the MetricMathAnomalyDetector descriptor arm through to DeleteAnomalyDetector', async () => {
      mockSend.mockResolvedValueOnce({});

      const math = { MetricDataQueries: [{ Id: 'm1', Expression: 'ANOMALY_DETECTION_BAND(m2, 2)' }] };
      await provider.delete('Detector', 'math:abc', TYPE, { MetricMathAnomalyDetector: math });

      const call = mockSend.mock.calls.find((c) => c[0] instanceof DeleteAnomalyDetectorCommand);
      expect((call![0].input as Record<string, unknown>)['MetricMathAnomalyDetector']).toEqual(math);
    });

    it('fails with state-orphan guidance when the state record has no properties', async () => {
      // No context: a deploy-side delete, so this record only (go-to-k/cdkd#4602).
      await expect(provider.delete('Detector', 'pid', TYPE)).rejects.toThrow(
        "drop the record with cdkd state orphan '<stack>' --stack-region '<region>' --resource Detector, which drops only this record"
      );
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('wraps other AWS errors in ProvisioningError', async () => {
      mockSend.mockRejectedValueOnce(new Error('boom'));
      await expect(provider.delete('Detector', 'pid', TYPE, PROPS)).rejects.toThrow(
        'Failed to delete CloudWatch anomaly detector'
      );
    });
  });

  describe('getAttribute', () => {
    // go-to-k/cdkd#8604: both names answer the AWS id, read live by matching
    // the listed detectors' descriptors against the physical id.
    it.each(['Id', 'AnomalyDetectorId'])('resolves %s to the AWS id of the matching detector', async (name) => {
      mockSend
        .mockResolvedValueOnce({
          AnomalyDetectors: [
            { AnomalyDetectorId: 'other', SingleMetricAnomalyDetector: { Namespace: 'NS', MetricName: 'M', Stat: 'Average' } },
          ],
          NextToken: 't',
        })
        .mockResolvedValueOnce({
          AnomalyDetectors: [
            {
              AnomalyDetectorId: AWS_ID,
              SingleMetricAnomalyDetector: {
                Namespace: 'NS',
                MetricName: 'M',
                Stat: 'Sum',
                Dimensions: [
                  { Name: 'b', Value: '2' },
                  { Name: 'a', Value: '1' },
                ],
              },
            },
          ],
        });
      await expect(provider.getAttribute('NS:M:Sum:a=1,b=2', TYPE, name, 'Detector')).resolves.toBe(
        AWS_ID
      );
      expect(mockSend).toHaveBeenCalledTimes(2);
      expect(mockSend.mock.calls[1]![0]).toBeInstanceOf(DescribeAnomalyDetectorsCommand);
      expect(mockSend.mock.calls[1]![0].input).toEqual({
        AnomalyDetectorTypes: ['SINGLE_METRIC'],
        NextToken: 't',
      });
    });

    it('matches an own-account record that reads back with no AccountId, only for the caller', async () => {
      const listing = {
        AnomalyDetectors: [
          { AnomalyDetectorId: AWS_ID, Namespace: 'NS', MetricName: 'M', Stat: 'TM(10%:90%)' },
        ],
      };
      mockSend.mockResolvedValueOnce(listing);
      mockSts.mockResolvedValueOnce({ Account: '123456789012' });
      await expect(
        provider.getAttribute('123456789012:NS:M:TM(10%:90%)', TYPE, 'AnomalyDetectorId', 'D')
      ).resolves.toBe(AWS_ID);
      // Another account's id: the unaccounted detector is the caller's, not that one.
      mockSend.mockResolvedValueOnce(listing);
      mockSts.mockResolvedValueOnce({ Account: '123456789012' });
      await expect(
        provider.getAttribute('999999999999:NS:M:TM(10%:90%)', TYPE, 'Id', 'D')
      ).resolves.toBeUndefined();
    });

    // S1: a monitoring account lists a cross-account detector on the same
    // metric; it must never answer for the record's own.
    it('prefers an exact match on a later page over an own-account fallback on an earlier one', async () => {
      mockSend
        .mockResolvedValueOnce({
          AnomalyDetectors: [
            {
              AnomalyDetectorId: 'CROSS',
              SingleMetricAnomalyDetector: { AccountId: '222222222222', Namespace: 'NS', MetricName: 'M', Stat: 'Sum' },
            },
          ],
          NextToken: 't',
        })
        .mockResolvedValueOnce({
          AnomalyDetectors: [
            { AnomalyDetectorId: AWS_ID, SingleMetricAnomalyDetector: { Namespace: 'NS', MetricName: 'M', Stat: 'Sum' } },
          ],
        });
      await expect(provider.getAttribute('NS:M:Sum', TYPE, 'Id', 'D')).resolves.toBe(AWS_ID);
      expect(mockSts).not.toHaveBeenCalled();
    });

    it('a record without AccountId matches a detector listed with the caller account, never another', async () => {
      const listing = {
        AnomalyDetectors: [
          {
            AnomalyDetectorId: 'CROSS',
            SingleMetricAnomalyDetector: { AccountId: '222222222222', Namespace: 'NS', MetricName: 'M', Stat: 'Sum' },
          },
          {
            AnomalyDetectorId: AWS_ID,
            SingleMetricAnomalyDetector: { AccountId: '123456789012', Namespace: 'NS', MetricName: 'M', Stat: 'Sum' },
          },
        ],
      };
      mockSend.mockResolvedValueOnce(listing);
      mockSts.mockResolvedValueOnce({ Account: '123456789012' });
      await expect(provider.getAttribute('NS:M:Sum', TYPE, 'Id', 'D')).resolves.toBe(AWS_ID);
      mockSend.mockResolvedValueOnce({ AnomalyDetectors: [listing.AnomalyDetectors[0]] });
      mockSts.mockResolvedValueOnce({ Account: '123456789012' });
      await expect(provider.getAttribute('NS:M:Sum', TYPE, 'Id', 'D')).resolves.toBeUndefined();
    });

    it('answers undefined for a detector not listed, and for a metric-math id without a call', async () => {
      mockSend.mockResolvedValueOnce({ AnomalyDetectors: [] });
      await expect(provider.getAttribute('NS:M:Sum', TYPE, 'Id', 'D')).resolves.toBeUndefined();
      mockSend.mockClear();
      await expect(
        provider.getAttribute('math:0123456789abcdef', TYPE, 'Id', 'D')
      ).resolves.toBeUndefined();
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('rejects unknown attributes', async () => {
      await expect(provider.getAttribute('the-id', TYPE, 'Arn', 'Detector')).rejects.toThrow(
        'Unknown attribute Arn'
      );
      // The LOGICAL id in the logical-id slot (go-to-k/cdkd#4222).
      await expect(provider.getAttribute('the-id', TYPE, 'Arn', 'Detector')).rejects.toMatchObject({
        logicalId: 'Detector',
        physicalId: 'the-id',
      });
    });
  });

  describe('import (explicit-override only)', () => {
    // go-to-k/cdkd#8604: also the stale-attribute heal of a pre-#8604 record.
    it('records the AWS id read by the declared descriptor', async () => {
      mockSend.mockResolvedValueOnce({
        AnomalyDetectors: [
          { AnomalyDetectorId: AWS_ID, SingleMetricAnomalyDetector: { Namespace: 'NS', MetricName: 'M', Stat: 'Sum' } },
        ],
      });
      const result = await provider.import({
        logicalId: 'Detector',
        resourceType: TYPE,
        properties: { Namespace: 'NS', MetricName: 'M', Stat: 'Sum' },
        stackName: 'Stack',
        region: 'us-east-1',
        knownPhysicalId: 'NS:M:Sum',
      });
      expect(result).toEqual({
        physicalId: 'NS:M:Sum',
        attributes: { AnomalyDetectorId: AWS_ID, Id: AWS_ID },
      });
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('is not found when no detector has the descriptor', async () => {
      mockSend.mockResolvedValueOnce({ AnomalyDetectors: [] });
      const result = await provider.import({
        logicalId: 'Detector',
        resourceType: TYPE,
        properties: { Namespace: 'NS', MetricName: 'M', Stat: 'Sum' },
        stackName: 'Stack',
        region: 'us-east-1',
        knownPhysicalId: 'NS:M:Sum',
      });
      expect(result).toBeNull();
    });

    // M1: `cdkd import` resolves only the Refs its overrides name.
    it('adopts with no id, and no call, when the descriptor still holds an intrinsic', async () => {
      const result = await provider.import({
        logicalId: 'Detector',
        resourceType: TYPE,
        properties: {
          Namespace: 'AWS/ApplicationELB',
          MetricName: 'RequestCount',
          Stat: 'Sum',
          Dimensions: [{ Name: 'LoadBalancer', Value: { 'Fn::GetAtt': ['Alb', 'LoadBalancerFullName'] } }],
        },
        stackName: 'Stack',
        region: 'us-east-1',
        knownPhysicalId: 'AWS/ApplicationELB:RequestCount:Sum',
      });
      expect(result).toEqual({ physicalId: 'AWS/ApplicationELB:RequestCount:Sum', attributes: {} });
      expect(mockSend).not.toHaveBeenCalled();
    });

    it("records CloudFormation's physical id as the AWS id under --migrate-from-cloudformation, with no call", async () => {
      const result = await provider.import({
        logicalId: 'Detector',
        resourceType: TYPE,
        properties: { Namespace: 'NS', MetricName: 'M', Stat: 'Sum' },
        stackName: 'Stack',
        region: 'us-east-1',
        knownPhysicalId: AWS_ID,
        knownPhysicalIdFromCloudFormation: true,
      });
      expect(result).toEqual({ physicalId: AWS_ID, attributes: { AnomalyDetectorId: AWS_ID, Id: AWS_ID } });
      expect(mockSend).not.toHaveBeenCalled();
    });

    // S2: the heal's id is recorded and served; a monitoring account's
    // cross-account detector on the same metric is another detector.
    it('a record declaring no account never takes a cross-account detector', async () => {
      const cross = {
        AnomalyDetectorId: 'CROSS',
        SingleMetricAnomalyDetector: { AccountId: '222222222222', Namespace: 'NS', MetricName: 'M', Stat: 'Sum' },
      };
      mockSend.mockResolvedValueOnce({ AnomalyDetectors: [cross] });
      mockSts.mockResolvedValueOnce({ Account: '123456789012' });
      const input = {
        logicalId: 'Detector',
        resourceType: TYPE,
        properties: { Namespace: 'NS', MetricName: 'M', Stat: 'Sum' },
        stackName: 'Stack',
        region: 'us-east-1',
        knownPhysicalId: 'NS:M:Sum',
      };
      await expect(provider.import(input)).resolves.toBeNull();
      // Listed with the caller's own account: it is the record's.
      mockSend.mockResolvedValueOnce({
        AnomalyDetectors: [
          cross,
          { ...cross, AnomalyDetectorId: AWS_ID, SingleMetricAnomalyDetector: { ...cross.SingleMetricAnomalyDetector, AccountId: '123456789012' } },
        ],
      });
      mockSts.mockResolvedValueOnce({ Account: '123456789012' });
      await expect(provider.import(input)).resolves.toEqual({
        physicalId: 'NS:M:Sum',
        attributes: { AnomalyDetectorId: AWS_ID, Id: AWS_ID },
      });
      // Listed with no account: taken without asking STS.
      mockSts.mockClear();
      mockSend.mockResolvedValueOnce({
        AnomalyDetectors: [
          cross,
          { AnomalyDetectorId: AWS_ID, SingleMetricAnomalyDetector: { Namespace: 'NS', MetricName: 'M', Stat: 'Sum' } },
        ],
      });
      await expect(provider.import(input)).resolves.toMatchObject({ attributes: { Id: AWS_ID } });
      expect(mockSts).not.toHaveBeenCalled();
    });

    it('records no id, with no AWS call, when no descriptor can address the read', async () => {
      const result = await provider.import({
        logicalId: 'Detector',
        resourceType: TYPE,
        properties: {},
        stackName: 'Stack',
        region: 'us-east-1',
        knownPhysicalId: 'NS:M:Sum',
      });
      expect(result).toEqual({ physicalId: 'NS:M:Sum', attributes: {} });
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('returns null when knownPhysicalId is not supplied (no auto lookup)', async () => {
      const result = await provider.import({
        logicalId: 'Detector',
        resourceType: TYPE,
        properties: {},
        stackName: 'Stack',
        region: 'us-east-1',
      });
      expect(result).toBeNull();
      expect(mockSend).not.toHaveBeenCalled();
    });
  });
});
