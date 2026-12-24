import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

// go-to-k/cdkd#9104: Security Lake reads a declared KMS key ARN back as the bare key id, so cdkd
// reported a change AWS had applied as not applied, and sent it again on every deploy. Only that
// measured respelling counts as the same key: S3, say, stores whichever spelling it was given.

const { mockCcSend, mockWarn } = vi.hoisted(() => ({ mockCcSend: vi.fn(), mockWarn: vi.fn() }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCcSend, config: { region: () => Promise.resolve('eu-west-1') } },
    cloudFormation: {
      send: vi.fn(async () => ({
        Schema: JSON.stringify({ createOnlyProperties: [], writeOnlyProperties: [], readOnlyProperties: [] }),
      })),
    },
  }),
}));
vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: () =>
    Promise.resolve({ partition: 'aws', region: 'eu-west-1', accountId: '123456789012' }),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const child = { debug: vi.fn(), info: vi.fn(), warn: mockWarn, error: vi.fn(), child: () => child };
  return { getLogger: () => child };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { sentAsRead } from '../../../src/provisioning/cloud-control/kms-key-spelling.js';

const LAKE = 'AWS::SecurityLake::DataLake';
const OWNER = 'arn:aws:securitylake:eu-west-1:123456789012:data-lake/default';
const BUCKET = 'AWS::S3::Bucket';
const NAME = 'EncryptionConfiguration';
const A = '4d70a5ae-0f3a-4d58-9f0c-1a2b3c4d5e6f';
const B = '9b1c2d3e-1111-4222-8333-444455556666';
const MRK = 'mrk-0123456789abcdef0123456789abcdef';
const arn = (id: string, region = 'eu-west-1', account = '123456789012', partition = 'aws') =>
  `arn:${partition}:kms:${region}:${account}:key/${id}`;
const lake = (key: unknown) => ({ [NAME]: { KmsKeyId: key } });
const bucket = (key: unknown) => ({
  BucketEncryption: {
    ServerSideEncryptionConfiguration: [
      { ServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms', KMSMasterKeyID: key } },
    ],
  },
});

describe('a sent key ARN spelled as the id AWS reads back (go-to-k/cdkd#9104)', () => {
  it.each([
    ['the same key', arn(A), A, A],
    ['a multi-Region key of this Region', arn(MRK), MRK, MRK],
    ['another key', arn(B), A, arn(B)],
    ['another Region', arn(A, 'us-east-1'), A, arn(A, 'us-east-1')],
    ['a replica of another Region', arn(MRK, 'us-east-1'), MRK, arn(MRK, 'us-east-1')],
    ['another account', arn(A, 'eu-west-1', '210987654321'), A, arn(A, 'eu-west-1', '210987654321')],
    ['another partition', arn(A, 'eu-west-1', '123456789012', 'aws-cn'), A, arn(A, 'eu-west-1', '123456789012', 'aws-cn')],
    ['two equal ARNs', arn(A), arn(A), arn(A)],
    ['the reverse, never measured', A, arn(A), A],
    ['an alias', 'alias/lake', A, 'alias/lake'],
    ['no declared key', undefined, A, undefined],
    ['no read key', arn(A), undefined, arn(A)],
  ])('%s', (_label, sent, read, expected) => {
    const bag = lake(sent);
    expect(sentAsRead(LAKE, OWNER, bag, lake(read))).toEqual(lake(expected));
    expect(bag).toEqual(lake(sent));
  });

  it('leaves the ARN when the resource names no owner, and any type not measured', () => {
    expect(sentAsRead(LAKE, 'lake', lake(arn(A)), lake(A))).toEqual(lake(arn(A)));
    expect(sentAsRead(LAKE, undefined, lake(arn(A)), lake(A))).toEqual(lake(arn(A)));
    expect(sentAsRead('AWS::Logs::Other', OWNER, lake(arn(A)), lake(A))).toEqual(lake(arn(A)));
    expect(sentAsRead(LAKE, OWNER, lake(arn(A)), undefined)).toEqual(lake(arn(A)));
  });
});

describe('the update and its confirmation (go-to-k/cdkd#9104)', () => {
  beforeEach(() => {
    mockCcSend.mockReset();
    mockWarn.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  function serve(before: Record<string, unknown>, after = before): void {
    let live = before;
    mockCcSend.mockImplementation(async (command: { constructor: { name: string } }) => {
      switch (command.constructor.name) {
        case 'UpdateResourceCommand':
          live = after;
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

  /** A real turn between ticks lets a first, cold module import finish under the fake clock. */
  async function drained<T>(work: Promise<T>): Promise<T> {
    let done = false;
    const end = work.finally(() => (done = true));
    end.catch(() => undefined);
    while (!done) {
      await vi.advanceTimersByTimeAsync(1_000);
      await new Promise((resolve) => setImmediate(resolve));
    }
    return end;
  }

  const patchesSent = () =>
    mockCcSend.mock.calls
      .map(([command]) => command as { constructor: { name: string }; input: { PatchDocument: string } })
      .filter((command) => command.constructor.name === 'UpdateResourceCommand')
      .map((command) => JSON.parse(command.input.PatchDocument) as Array<{ path: string; value?: unknown }>);

  /** Runs an update to its end and answers what it left unsettled. */
  async function update(
    type: string,
    id: string,
    desired: Record<string, unknown>,
    previous: Record<string, unknown>,
    context?: object
  ): Promise<readonly string[]> {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const work = new CloudControlProvider().update('R', id, type, desired, previous, context as never);
    return (await drained(work)).leftUnsettled ?? [];
  }

  it.each([
    ['the id becomes the same key ARN', A, arn(A), A, []],
    ['a multi-Region key', MRK, arn(MRK), MRK, []],
    ['another key, applied', arn(A), arn(B), B, []],
    ['another key, not applied', arn(A), arn(B), A, [NAME]],
    ['another account, not applied', A, arn(A, 'eu-west-1', '210987654321'), A, [NAME]],
    ['another Region, not applied', A, arn(A, 'us-east-1'), A, [NAME]],
  ])('DataLake: %s', async (_label, previous, desired, live, left) => {
    serve(lake(live));
    expect(await update(LAKE, OWNER, lake(desired), lake(previous))).toEqual(left);
    expect(mockWarn).toHaveBeenCalledTimes(left.length);
  });

  it('confirms an unsettled DataLake key, on a deploy and on a rollback', async () => {
    const unsettled = { unsettledProperties: new Set([NAME]) };
    const rollback = {
      ...unsettled,
      replayingState: true,
      restoredReadModelKeys: new Set([NAME]),
      restoredObservedProperties: lake(A),
    };
    for (const context of [unsettled, rollback]) {
      serve(lake(A));
      mockCcSend.mockClear();
      expect(await update(LAKE, OWNER, lake(arn(A)), lake(A), context)).toEqual([]);
      expect(patchesSent()).toHaveLength(1);
      expect(mockWarn).not.toHaveBeenCalled();
    }
  });

  it('confirms a removal a rollback replays, from the snapshot AWS spelled', async () => {
    serve(lake(A));
    const context = {
      unsettledProperties: new Set([NAME]),
      replayingState: true,
      restoredObservedProperties: lake(A),
    };
    expect(await update(LAKE, OWNER, {}, {}, context)).toEqual([]);
  });

  it('sends a DataLake key again that another change cleared', async () => {
    const bag = (days: number, key: string) => ({ ...lake(key), Tags2: days });
    serve(bag(1, A), { Tags2: 3 });
    const context = { observedBeforeUpdate: bag(1, A) };
    await update(LAKE, OWNER, bag(3, arn(A)), bag(1, arn(A)), context);
    expect(patchesSent().at(-1)).toEqual([{ op: 'add', path: `/${NAME}`, value: lake(arn(A))[NAME] }]);
  });

  it.each([
    ['an ARN over the bare id', A, arn(A)],
    ['the bare id over an ARN', arn(A), A],
    ['another account', arn(A), arn(A, 'eu-west-1', '210987654321')],
    ['another Region', arn(A), arn(A, 'us-east-1')],
    ['another partition', arn(A), arn(A, 'eu-west-1', '123456789012', 'aws-cn')],
    ['another key', arn(A), arn(B)],
    ['an alias', A, 'alias/lake'],
  ])('S3 bucket: still reports %s AWS did not apply', async (_label, held, desired) => {
    serve(bucket(held));
    expect(await update(BUCKET, 'bucket', bucket(desired), bucket(held))).toEqual(['BucketEncryption']);
  });
});
