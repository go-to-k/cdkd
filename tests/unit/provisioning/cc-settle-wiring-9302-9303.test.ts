import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

const { mockCcSend, mockCfnSend, mockWarn } = vi.hoisted(() => ({
  mockCcSend: vi.fn(),
  mockCfnSend: vi.fn(),
  mockWarn: vi.fn(),
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCcSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: mockCfnSend },
  }),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const child = { debug: vi.fn(), info: vi.fn(), warn: mockWarn, error: vi.fn(), child: () => child };
  return { getLogger: () => child };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import type { UpdateContext } from '../../../src/types/resource.js';

type Bag = Record<string, unknown>;

/** Cloud Control over a service that keeps `live` whatever is sent. */
function serve(live: Bag): void {
  mockCcSend.mockImplementation(async (command: { constructor: { name: string } }) => {
    switch (command.constructor.name) {
      case 'UpdateResourceCommand':
        return { ProgressEvent: { RequestToken: 'tok', OperationStatus: 'IN_PROGRESS' } };
      case 'GetResourceRequestStatusCommand':
        return { ProgressEvent: { OperationStatus: 'SUCCESS' } };
      case 'GetResourceCommand':
        return { ResourceDescription: { Properties: JSON.stringify(live) } };
      default:
        return {};
    }
  });
}

async function update(type: string, desired: Bag, previous: Bag, context: UpdateContext) {
  const pending = new CloudControlProvider().update('R', 'id', type, desired, previous, context);
  pending.catch(() => {});
  for (let i = 0; i < 400; i++) await vi.advanceTimersByTimeAsync(1_000);
  return pending;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  mockCfnSend.mockResolvedValue({ Schema: JSON.stringify({ properties: {} }) });
});
afterEach(() => vi.useRealTimers());

describe('CloudControlProvider.update settles what it can account for', () => {
  const FLINK = 'AWS::KinesisAnalyticsV2::Application';
  const app = (text: string): Bag => ({ ApplicationName: 'id', ApplicationDescription: text });

  it('#9302: a changed description is announced and not left unsettled', async () => {
    serve(app('one'));
    const result = await update(FLINK, app('two'), app('one'), {});
    expect(result.leftUnsettled ?? []).toEqual([]);
    expect(mockWarn.mock.calls.filter(([m]) => /cannot change ApplicationDescription/.test(m))).toHaveLength(1);
  });

  it('#9302: a description an older version left unsettled is vouched for', async () => {
    serve(app('one'));
    const result = await update(FLINK, app('two'), app('one'), {
      unsettledProperties: new Set(['ApplicationDescription']),
    });
    expect(result.confirmedLists).toContain('ApplicationDescription');
  });

  const EMR = 'AWS::EMRServerless::Application';
  const capacity = (count: number, disk?: string): Bag => ({
    Name: 'a',
    InitialCapacity: [
      {
        Key: 'Driver',
        Value: {
          WorkerCount: count,
          WorkerConfiguration: { Cpu: '2 vCPU', Memory: '4 GB', ...(disk && { Disk: disk }) },
        },
      },
    ],
  });

  it.each([
    ['a rollback that knows what was sent', true, ['InitialCapacity']],
    ['a deploy, which does not', false, undefined],
  ])('#9303: a filled list member, in %s', async (_who, known, expected) => {
    serve(capacity(1, '20 GB'));
    const names = new Set(['InitialCapacity']);
    const result = await update(EMR, capacity(1), capacity(2, '20 GB'), {
      unsettledProperties: names,
      unsettledRecordedValues: { InitialCapacity: capacity(2)['InitialCapacity'] },
      ...(known && { attemptsKnown: names }),
    });
    expect(result.confirmedLists).toEqual(expected);
  });
});
