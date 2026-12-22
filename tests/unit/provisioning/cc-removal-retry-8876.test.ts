/**
 * go-to-k/cdkd#8876, through `CloudControlProvider.update`: a removal retried after a failed update,
 * and one whose read model cannot be read.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { showsRemovedHolder } from '../../../src/provisioning/cc-nested-create-only-patch.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';

const { cc, cfn } = vi.hoisted(() => ({ cc: vi.fn(), cfn: vi.fn() }));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: cc, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: cfn },
  }),
}));

type Bag = Record<string, unknown>;
type Command = { constructor: { name: string }; input: Bag };
let live: Bag;
let afterUpdate: Bag;
let readable: boolean;
let sent: unknown[];
let provider: CloudControlProvider;

function schema(properties: string[], createOnly: string[]): void {
  cfn.mockResolvedValue({
    Schema: JSON.stringify({
      properties: Object.fromEntries(properties.map((name) => [name, {}])),
      createOnlyProperties: createOnly.map((path) => `/properties/${path}`),
      readOnlyProperties: [],
      primaryIdentifier: ['/properties/Id'],
    }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  clearCreateOnlyPropertiesCache();
  clearReadOnlyPropertiesCache();
  clearWriteOnlyPropertiesCache();
  sent = [];
  readable = true;
  vi.useFakeTimers({ toFake: ['Date'] });
  provider = new CloudControlProvider();
  provider.sleep = (ms) => {
    vi.setSystemTime(Date.now() + ms);
    return Promise.resolve();
  };
  cc.mockImplementation((command: Command) => {
    const ProgressEvent = { RequestToken: 't', OperationStatus: 'SUCCESS', Identifier: 'id' };
    if (command.constructor.name === 'UpdateResourceCommand') {
      sent.push(JSON.parse(command.input['PatchDocument'] as string));
      live = afterUpdate;
      return Promise.resolve({ ProgressEvent });
    }
    if (command.constructor.name === 'GetResourceRequestStatusCommand')
      return Promise.resolve({ ProgressEvent });
    if (!readable) return Promise.reject(new Error('AccessDenied on GetResource'));
    return Promise.resolve({
      ResourceDescription: { Identifier: 'id', Properties: JSON.stringify(live) },
    });
  });
});
afterEach(() => vi.useRealTimers());

describe('removing EncryptionInfo again after a failed update (#8876)', () => {
  const TYPE = 'AWS::MSK::Cluster';
  const info = (ClientBroker: string) => ({
    EncryptionAtRest: { DataVolumeKMSKeyId: 'key' },
    EncryptionInTransit: { ClientBroker, InCluster: true },
  });
  const recorded = { EncryptionInTransit: { ClientBroker: 'TLS_PLAINTEXT' } };

  beforeEach(() => {
    schema(
      ['Id', 'ClusterName', 'EncryptionInfo'],
      [
        'ClusterName',
        'EncryptionInfo/EncryptionAtRest',
        'EncryptionInfo/EncryptionInTransit/InCluster',
      ]
    );
    live = { ClusterName: 'c', EncryptionInfo: info('TLS_PLAINTEXT') };
    afterUpdate = { ClusterName: 'c', EncryptionInfo: info('TLS') };
  });

  const retry = (recordedInfo: Bag) =>
    provider.update('R', 'id', TYPE, { ClusterName: 'c' }, live, {
      // The engine puts what AWS holds on the previous side of an unsettled property.
      unsettledProperties: new Set(['EncryptionInfo']),
      unsettledRecordedValues: { EncryptionInfo: recordedInfo },
    });

  it('still sends back what AWS filled in, and takes the reset for the removal', async () => {
    const result = await retry(recorded);
    expect(sent).toEqual([
      [
        {
          op: 'replace',
          path: '/EncryptionInfo',
          value: {
            EncryptionAtRest: { DataVolumeKMSKeyId: 'key' },
            EncryptionInTransit: { InCluster: true },
          },
        },
      ],
    ]);
    expect(result.leftUnsettled).toBeUndefined();
  });

  it('withdraws an addition that failed after AWS took it, which no record holds', async () => {
    await provider.update('R', 'id', TYPE, { ClusterName: 'c' }, live, {
      unsettledProperties: new Set(['EncryptionInfo']),
    });
    expect((sent[0] as Array<{ op: string }>)[0]!.op).toBe('replace');
  });

  it('leaves the removal plain when the template declared a create-only member', async () => {
    await retry({ EncryptionInTransit: { InCluster: true } });
    expect((sent[0] as unknown[])[0]).toEqual({ op: 'remove', path: '/EncryptionInfo' });
  });

  it('takes only create-only members and the measured default for a finished removal', () => {
    expect(showsRemovedHolder(TYPE, 'EncryptionInfo', info('TLS'))).toBe(true);
    expect(showsRemovedHolder(TYPE, 'EncryptionInfo', info('TLS_PLAINTEXT'))).toBe(false);
    expect(showsRemovedHolder(TYPE, 'EncryptionInfo', { ...info('TLS'), Other: 1 })).toBe(false);
    expect(showsRemovedHolder(TYPE, 'LoggingInfo', { BrokerLogs: {} })).toBe(false);
  });
});

describe('removing PhoneConfig when the read model cannot be read (#8876)', () => {
  const TYPE = 'AWS::Connect::User';
  beforeEach(() => {
    schema(['Id', 'Username', 'PhoneConfig', 'Tags'], []);
    readable = false;
    live = afterUpdate = { Username: 'u' };
  });

  it('sends nothing, because AWS would report success and keep the old values', async () => {
    const phone = { PhoneConfig: { PhoneType: 'SOFT_PHONE', AutoAccept: true } };
    const update = provider.update('R', 'id', TYPE, { Username: 'u' }, { Username: 'u', ...phone });
    await expect(update).rejects.toThrow('leave out AfterContactWorkConfigs');
    expect(sent).toEqual([]);
  });

  it('sends a PhoneConfig beside every copy the template declares', async () => {
    const copies = {
      AfterContactWorkConfigs: [],
      AutoAcceptConfigs: [],
      PersistentConnectionConfigs: [],
      PhoneNumberConfigs: [],
    };
    const phone = { PhoneConfig: { PhoneType: 'SOFT_PHONE' } };
    await provider.update('R', 'id', TYPE, { ...copies, ...phone }, copies);
    expect(sent).toHaveLength(1);
  });

  it('sends new content of an SSM document, whose stale name AWS refuses by itself', async () => {
    const document = 'AWS::SSM::Document';
    schema(['Id', 'Content', 'VersionName'], []);
    await provider.update('R', 'id', document, { Content: { a: 2 } }, { Content: { a: 1 } });
    expect(sent).toHaveLength(1);
  });

  it('sends an update of another property', async () => {
    await provider.update('R', 'id', TYPE, { Username: 'v' }, { Username: 'u' });
    expect(sent).toHaveLength(1);
  });
});
