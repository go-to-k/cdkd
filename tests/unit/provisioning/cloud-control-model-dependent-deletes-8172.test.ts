/**
 * go-to-k/cdkd#8172 -- a Cloud Control-routed type whose DELETE handler needs
 * the previous resource model (which `DeleteResource` never sends) is deleted
 * with the calls CloudFormation's delete makes, measured against CloudTrail:
 *
 * - `AWS::CloudFormation::HookTypeConfig`: one `SetTypeConfiguration` keeping
 *   the configuration with the hook switched off (`HookInvocationStatus:
 *   DISABLED`, or a legacy `TargetStacks: NONE`). A bare `DeleteResource`
 *   failed `Cannot invoke "String.length()" ... is null`.
 * - `AWS::IAM::VirtualMFADevice` with recorded `Users`: `DeactivateMFADevice`
 *   per user, then `DeleteVirtualMFADevice`. A bare `DeleteResource` failed
 *   `MFA VirtualDevice in use. Must deactivate first (409)`.
 *
 * Every case asserts the ROUTE (which client got which call) as well as the
 * outcome. The table-wide block walks every `MODEL_DEPENDENT_DELETES` row
 * through `CloudControlProvider.delete`, so a new row is driven through the
 * real delete path without a hand-written case.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockCloudControlSend = vi.fn();
const mockCfnSend = vi.fn();
const mockIamSend = vi.fn();
const clientConfigs: Array<{ service: string; config: Record<string, unknown> }> = [];
let ccRegion = 'us-east-1';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: () => Promise.resolve(ccRegion) },
    },
  }),
}));

vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  CloudFormationClient: class {
    constructor(config: Record<string, unknown>) {
      clientConfigs.push({ service: 'cloudformation', config });
    }
    send = mockCfnSend;
    destroy = vi.fn();
  },
  BatchDescribeTypeConfigurationsCommand: class BatchDescribeTypeConfigurationsCommand {
    constructor(readonly input: unknown) {}
  },
  SetTypeConfigurationCommand: class SetTypeConfigurationCommand {
    constructor(readonly input: unknown) {}
  },
}));

vi.mock('@aws-sdk/client-iam', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  IAMClient: class {
    constructor(config: Record<string, unknown>) {
      clientConfigs.push({ service: 'iam', config });
    }
    send = mockIamSend;
    destroy = vi.fn();
  },
  DeactivateMFADeviceCommand: class DeactivateMFADeviceCommand {
    constructor(readonly input: unknown) {}
  },
  DeleteVirtualMFADeviceCommand: class DeleteVirtualMFADeviceCommand {
    constructor(readonly input: unknown) {}
  },
  ListVirtualMFADevicesCommand: class ListVirtualMFADevicesCommand {
    constructor(readonly input: unknown) {}
  },
}));

const mockFraudSend = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-frauddetector', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  FraudDetectorClient: class FraudDetectorClient {
    constructor(config: Record<string, unknown>) {
      clientConfigs.push({ service: 'frauddetector', config });
    }
    send = mockFraudSend;
    destroy = vi.fn();
  },
}));

vi.mock('../../../src/deployment/intrinsic-function-resolver.js', () => ({
  getAccountInfo: () =>
    Promise.resolve({ partition: 'aws', region: 'us-east-1', accountId: '123456789012' }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => {
    const child = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(() => child),
    };
    return { child: () => child, debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  },
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  MODEL_DEPENDENT_DELETES,
  directDeleteFor,
  disabledHookConfiguration,
  hookTypeArnOf,
} from '../../../src/provisioning/cloud-control/model-dependent-deletes.js';
import { FakeFraudDetector } from './fraud-detector-fake.js';
import { WRITE_ONLY_DELETE_PARAMETERS } from '../../../src/provisioning/cloud-control/write-only-delete-parameters.js';

const HOOK = 'AWS::CloudFormation::HookTypeConfig';
const MFA = 'AWS::IAM::VirtualMFADevice';
const EVENT_TYPE = 'AWS::FraudDetector::EventType';
const fraudArn = (rest: string) => `arn:aws:frauddetector:us-east-1:123456789012:${rest}`;
const CFG_ARN =
  'arn:aws:cloudformation:us-east-1:123456789012:type-configuration/hook/My-Org-Hook/default';
const TYPE_ARN = 'arn:aws:cloudformation:us-east-1:123456789012:type/hook/My-Org-Hook';
const SERIAL = 'arn:aws:iam::123456789012:mfa/my-device';

const callsOf = (send: ReturnType<typeof vi.fn>, cmdName: string) =>
  send.mock.calls.filter((c) => c[0]?.constructor?.name === cmdName);
const sentNames = (send: ReturnType<typeof vi.fn>) =>
  send.mock.calls.map((c) => c[0]?.constructor?.name as string);

function awsError(name: string, message: string): Error {
  const e = new Error(message);
  e.name = name;
  return e;
}

const liveConfig = (hookConfiguration: Record<string, unknown>) =>
  JSON.stringify({ CloudFormationConfiguration: { HookConfiguration: hookConfiguration } });

describe('CloudControlProvider.delete: types whose delete handler needs the model (#8172)', () => {
  let provider: CloudControlProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    clientConfigs.length = 0;
    ccRegion = 'us-east-1';
    mockCfnSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'BatchDescribeTypeConfigurationsCommand') {
        return Promise.resolve({
          Errors: [],
          TypeConfigurations: [
            {
              Arn: CFG_ARN,
              Alias: 'default',
              Configuration: liveConfig({
                HookInvocationStatus: 'ENABLED',
                TargetOperations: ['RESOURCE'],
                FailureMode: 'WARN',
              }),
            },
          ],
        });
      }
      return Promise.resolve({});
    });
    mockIamSend.mockResolvedValue({});
    mockCloudControlSend.mockImplementation((cmd: { constructor: { name: string } }) => {
      const name = cmd.constructor.name;
      if (name === 'DeleteResourceCommand') {
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok-1' } });
      }
      if (name === 'GetResourceRequestStatusCommand') {
        return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS' } });
      }
      return Promise.resolve({});
    });
    provider = new CloudControlProvider();
    (provider as unknown as { sleep: (ms: number) => Promise<void> }).sleep = vi.fn(() =>
      Promise.resolve()
    );
  });

  describe('AWS::CloudFormation::HookTypeConfig', () => {
    it('switches the hook off with SetTypeConfiguration on the type ARN, never DeleteResource', async () => {
      const result = await provider.delete(
        'Cfg',
        CFG_ARN,
        HOOK,
        { TypeArn: TYPE_ARN, Configuration: '{}' },
        { expectedRegion: 'us-east-1' }
      );

      expect(result).toBeUndefined();
      expect(sentNames(mockCfnSend)).toEqual([
        'BatchDescribeTypeConfigurationsCommand',
        'SetTypeConfigurationCommand',
      ]);
      expect(callsOf(mockCfnSend, 'BatchDescribeTypeConfigurationsCommand')[0]![0].input).toEqual({
        TypeConfigurationIdentifiers: [{ TypeConfigurationArn: CFG_ARN }],
      });
      const set = callsOf(mockCfnSend, 'SetTypeConfigurationCommand')[0]![0].input;
      expect(set.TypeArn).toBe(TYPE_ARN);
      expect(set.ConfigurationAlias).toBe('default');
      // The live configuration, every other member kept, the hook disabled.
      expect(JSON.parse(set.Configuration)).toEqual({
        CloudFormationConfiguration: {
          HookConfiguration: {
            HookInvocationStatus: 'DISABLED',
            TargetOperations: ['RESOURCE'],
            FailureMode: 'WARN',
          },
        },
      });
      expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(0);
    });

    it('a record without TypeArn (declared by TypeName) takes the same route', async () => {
      await provider.delete('Cfg', CFG_ARN, HOOK, { TypeName: 'My::Org::Hook' }, undefined);
      expect(callsOf(mockCfnSend, 'SetTypeConfigurationCommand')[0]![0].input.TypeArn).toBe(
        TYPE_ARN
      );
      expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(0);
    });

    it('pins the CloudFormation client to the Cloud Control client region', async () => {
      ccRegion = 'eu-west-1';
      await provider.delete('Cfg', CFG_ARN, HOOK, {}, { expectedRegion: 'eu-west-1' });
      expect(clientConfigs).toEqual([
        expect.objectContaining({
          service: 'cloudformation',
          config: expect.objectContaining({ region: 'eu-west-1' }),
        }),
      ]);
    });

    it('answers a configuration whose type is deactivated (read 404) as gone, sending no Set', async () => {
      mockCfnSend.mockResolvedValueOnce({
        Errors: [{ ErrorCode: '404', ErrorMessage: 'TypeConfiguration not found' }],
        TypeConfigurations: [],
      });
      await expect(provider.delete('Cfg', CFG_ARN, HOOK, {}, undefined)).resolves.toBeUndefined();
      expect(callsOf(mockCfnSend, 'SetTypeConfigurationCommand')).toHaveLength(0);
      expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(0);
    });

    const liveRead = {
      TypeConfigurations: [
        { Arn: CFG_ARN, Alias: 'default', Configuration: liveConfig({ TargetStacks: 'ALL' }) },
      ],
    };
    const typeNotFoundThenReread = (reread: unknown) => {
      let reads = 0;
      mockCfnSend.mockImplementation((cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name === 'SetTypeConfigurationCommand') {
          return Promise.reject(awsError('TypeNotFoundException', "The type 'X' cannot be found."));
        }
        reads++;
        return Promise.resolve(reads === 1 ? liveRead : reread);
      });
    };

    it('answers a TypeNotFoundException on the Set as gone when a re-read answers 404 (deactivated between the calls)', async () => {
      typeNotFoundThenReread({ Errors: [{ ErrorCode: '404' }], TypeConfigurations: [] });
      await expect(provider.delete('Cfg', CFG_ARN, HOOK, {}, undefined)).resolves.toBeUndefined();
      expect(sentNames(mockCfnSend)).toEqual([
        'BatchDescribeTypeConfigurationsCommand',
        'SetTypeConfigurationCommand',
        'BatchDescribeTypeConfigurationsCommand',
      ]);
    });

    it.each([
      ['the configuration still there (a wrong type ARN)', liveRead],
      ['an empty answer', { Errors: [], TypeConfigurations: [] }],
      ['another error code', { Errors: [{ ErrorCode: 'Throttling' }], TypeConfigurations: [] }],
    ])('fails a TypeNotFoundException on the Set when the re-read shows %s', async (_l, reread) => {
      typeNotFoundThenReread(reread);
      await expect(provider.delete('Cfg', CFG_ARN, HOOK, {}, undefined)).rejects.toThrow(/cannot be found/);
      expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(0);
    });

    it.each([
      ['neither a configuration nor an error', { Errors: [], TypeConfigurations: [] }],
      [
        'the identifier left unprocessed',
        {
          Errors: [],
          TypeConfigurations: [],
          UnprocessedTypeConfigurations: [{ TypeConfigurationArn: CFG_ARN }],
        },
      ],
      ['an empty response', {}],
    ])('fails, never reads as gone, on a read returning %s', async (_l, response) => {
      mockCfnSend.mockResolvedValueOnce(response);
      await expect(provider.delete('Cfg', CFG_ARN, HOOK, {}, undefined)).rejects.toThrow(
        /returned no configuration/
      );
      expect(callsOf(mockCfnSend, 'SetTypeConfigurationCommand')).toHaveLength(0);
      expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(0);
    });

    it('fails on a read error other than not-found, sending no Set', async () => {
      mockCfnSend.mockResolvedValueOnce({
        Errors: [{ ErrorCode: 'AccessDenied', ErrorMessage: 'nope' }],
        TypeConfigurations: [],
      });
      await expect(provider.delete('Cfg', CFG_ARN, HOOK, {}, undefined)).rejects.toThrow(
        /AccessDenied/
      );
      expect(callsOf(mockCfnSend, 'SetTypeConfigurationCommand')).toHaveLength(0);
    });

    it('propagates any other Set error', async () => {
      mockCfnSend.mockImplementation((cmd: { constructor: { name: string } }) =>
        cmd.constructor.name === 'SetTypeConfigurationCommand'
          ? Promise.reject(awsError('ValidationError', 'bad config'))
          : Promise.resolve({
              TypeConfigurations: [
                { Arn: CFG_ARN, Alias: 'default', Configuration: liveConfig({ TargetStacks: 'ALL' }) },
              ],
            })
      );
      await expect(provider.delete('Cfg', CFG_ARN, HOOK, {}, undefined)).rejects.toThrow(
        /bad config/
      );
    });
  });

  describe('AWS::IAM::VirtualMFADevice', () => {
    it('deactivates the device for each recorded user, then deletes it, never DeleteResource', async () => {
      const result = await provider.delete(
        'Mfa',
        SERIAL,
        MFA,
        { VirtualMfaDeviceName: 'my-device', Users: ['alice', 'bob'] },
        { expectedRegion: 'us-east-1' }
      );
      expect(result).toBeUndefined();
      expect(sentNames(mockIamSend)).toEqual([
        'DeactivateMFADeviceCommand',
        'DeactivateMFADeviceCommand',
        'DeleteVirtualMFADeviceCommand',
      ]);
      expect(mockIamSend.mock.calls.map((c) => c[0].input)).toEqual([
        { UserName: 'alice', SerialNumber: SERIAL },
        { UserName: 'bob', SerialNumber: SERIAL },
        { SerialNumber: SERIAL },
      ]);
      expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(0);
    });

    it('skips a deactivation IAM answers NoSuchEntity (user gone / not assigned) and still deletes', async () => {
      mockIamSend.mockImplementation((cmd: { constructor: { name: string } }) =>
        cmd.constructor.name === 'DeactivateMFADeviceCommand'
          ? Promise.reject(awsError('NoSuchEntityException', 'MFA Device invalid for user.'))
          : Promise.resolve({})
      );
      await expect(
        provider.delete('Mfa', SERIAL, MFA, { Users: ['alice'] }, undefined)
      ).resolves.toBeUndefined();
      expect(callsOf(mockIamSend, 'DeleteVirtualMFADeviceCommand')).toHaveLength(1);
    });

    it('answers a device already gone as success', async () => {
      mockIamSend.mockRejectedValue(
        awsError('NoSuchEntityException', 'MFA Device with serial number x does not exist.')
      );
      await expect(
        provider.delete('Mfa', SERIAL, MFA, { Users: ['alice'] }, undefined)
      ).resolves.toBeUndefined();
    });

    it('propagates the in-use refusal when another user holds the device (as CloudFormation fails)', async () => {
      mockIamSend.mockImplementation((cmd: { constructor: { name: string } }) =>
        cmd.constructor.name === 'DeleteVirtualMFADeviceCommand'
          ? Promise.reject(
              awsError('DeleteConflictException', 'MFA VirtualDevice in use. Must deactivate first.')
            )
          : Promise.resolve({})
      );
      await expect(
        provider.delete('Mfa', SERIAL, MFA, { Users: ['alice'] }, undefined)
      ).rejects.toThrow(/in use/);
    });

    it('pins the IAM client to the Cloud Control client region', async () => {
      ccRegion = 'ap-northeast-1';
      await provider.delete('Mfa', SERIAL, MFA, { Users: ['alice'] }, undefined);
      expect(clientConfigs).toEqual([
        expect.objectContaining({
          service: 'iam',
          config: expect.objectContaining({ region: 'ap-northeast-1' }),
        }),
      ]);
    });

    it('a delete with no record (ledger-only create) deactivates the live holder, read across pages', async () => {
      mockIamSend.mockImplementation((cmd: { constructor: { name: string }; input: { Marker?: string } }) => {
        if (cmd.constructor.name !== 'ListVirtualMFADevicesCommand') return Promise.resolve({});
        return Promise.resolve(
          cmd.input.Marker === undefined
            ? {
                VirtualMFADevices: [{ SerialNumber: 'arn:aws:iam::123456789012:mfa/other', User: { UserName: 'zed' } }],
                IsTruncated: true,
                Marker: 'm1',
              }
            : { VirtualMFADevices: [{ SerialNumber: SERIAL, User: { UserName: 'carol' } }] }
        );
      });
      await provider.delete('Mfa', SERIAL, MFA, undefined, undefined);
      expect(sentNames(mockIamSend)).toEqual([
        'ListVirtualMFADevicesCommand',
        'ListVirtualMFADevicesCommand',
        'DeactivateMFADeviceCommand',
        'DeleteVirtualMFADeviceCommand',
      ]);
      expect(callsOf(mockIamSend, 'ListVirtualMFADevicesCommand')[0]![0].input).toEqual({
        AssignmentStatus: 'Assigned',
      });
      expect(callsOf(mockIamSend, 'DeactivateMFADeviceCommand')[0]![0].input).toEqual({
        UserName: 'carol',
        SerialNumber: SERIAL,
      });
      expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(0);
    });

    it.each(['AccessDenied', 'AccessDeniedException'])(
      'a delete with no record whose holder read is refused (%s) falls back to the Cloud Control delete',
      async (name) => {
        mockIamSend.mockImplementation((cmd: { constructor: { name: string } }) =>
          cmd.constructor.name === 'ListVirtualMFADevicesCommand'
            ? Promise.reject(awsError(name, 'not authorized to perform iam:ListVirtualMFADevices'))
            : Promise.resolve({})
        );
        await expect(provider.delete('Mfa', SERIAL, MFA, undefined, undefined)).resolves.toBeUndefined();
        expect(sentNames(mockIamSend)).toEqual(['ListVirtualMFADevicesCommand']);
        expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(1);
      }
    );

    it('a delete with no record whose holder read fails otherwise fails, sending no delete', async () => {
      mockIamSend.mockImplementation((cmd: { constructor: { name: string } }) =>
        cmd.constructor.name === 'ListVirtualMFADevicesCommand'
          ? Promise.reject(awsError('ServiceFailure', 'boom'))
          : Promise.resolve({})
      );
      await expect(provider.delete('Mfa', SERIAL, MFA, undefined, undefined)).rejects.toThrow(/boom/);
      expect(callsOf(mockIamSend, 'DeleteVirtualMFADeviceCommand')).toHaveLength(0);
      expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(0);
    });

    it('a delete with no record and an unassigned device deletes it without a deactivation', async () => {
      mockIamSend.mockImplementation((cmd: { constructor: { name: string } }) =>
        Promise.resolve(cmd.constructor.name === 'ListVirtualMFADevicesCommand' ? { VirtualMFADevices: [] } : {})
      );
      await provider.delete('Mfa', SERIAL, MFA, undefined, undefined);
      expect(sentNames(mockIamSend)).toEqual([
        'ListVirtualMFADevicesCommand',
        'DeleteVirtualMFADeviceCommand',
      ]);
    });

    it.each([
      ['no Users', {}],
      ['empty Users', { Users: [] }],
      ['non-string Users', { Users: [{ Ref: 'U' }] }],
    ])('a record with %s keeps the Cloud Control delete and makes no IAM call', async (_l, props) => {
      await provider.delete('Mfa', SERIAL, MFA, props, undefined);
      expect(mockIamSend).not.toHaveBeenCalled();
      expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(1);
    });
  });

  describe('AWS::FraudDetector::EventType (#9003)', () => {
    const ID = fraudArn('event-type/ev');
    const record = {
      Name: 'ev',
      EventVariables: [
        { Name: 'mine', Inline: true },
        { Arn: fraudArn('variable/theirs'), Inline: false },
      ],
      EntityTypes: [{ Arn: fraudArn('entity-type/theirs') }],
      Labels: [
        { Name: 'mine', Inline: 'true' },
        { Arn: fraudArn('label/theirs') },
      ],
    };
    let fake: FakeFraudDetector;
    const left = () => [...fake.entities.keys()].sort();
    const run = (warn = vi.fn()) =>
      MODEL_DEPENDENT_DELETES.get(EVENT_TYPE)!.run({
        region: 'us-east-1',
        physicalId: ID,
        properties: record,
        logger: { debug: vi.fn(), warn },
        mask: (text) => (text === 'mine' ? '***' : text),
      });
    const fail = (command: string, name: string) => {
      fake.before = (sent) => {
        if (sent === command) throw awsError(name, 'no');
      };
    };

    beforeEach(() => {
      fake = new FakeFraudDetector();
      mockFraudSend.mockReset();
      mockFraudSend.mockImplementation(async (c) => fake.send(c.constructor.name, c.input));
      fake.send('PutEntityTypeCommand', { name: 'theirs' });
      for (const name of ['theirs', 'mine']) {
        fake.send('CreateVariableCommand', { name });
        fake.send('PutLabelCommand', { name });
      }
      fake.send('PutEventTypeCommand', {
        name: 'ev',
        eventVariables: ['mine', 'theirs'],
        labels: ['mine', 'theirs'],
        entityTypes: ['theirs'],
      });
    });

    it('deletes the event type and its inline entities, never one it only references', async () => {
      await provider.delete('Res', ID, EVENT_TYPE, record, undefined);
      expect(left()).toEqual(['entity-type/theirs', 'label/theirs', 'variable/theirs']);
      expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand')).toHaveLength(0);
    });

    it('deletes an inline entity type, in the Region of the record', async () => {
      const own = { ...record, EntityTypes: [{ Name: 'theirs', Inline: true }] };
      fake.entities.get('entity-type/theirs')!['createdTime'] =
        fake.entities.get('variable/mine')!['createdTime'];
      await provider.delete('Res', ID, EVENT_TYPE, own, undefined);
      expect(left()).not.toContain('entity-type/theirs');
      expect(clientConfigs.map(({ config }) => config['region'])).toEqual(['us-east-1']);
    });

    it('leaves an inline entity another event type uses, and masks a short name in its warning', async () => {
      fake.send('PutEventTypeCommand', { name: 'other', eventVariables: ['mine'] });
      const warn = vi.fn();
      await run(warn);
      expect(left()).toContain('variable/mine');
      expect(warn.mock.calls.join()).toContain('left 1 entity(s) with a secret name');
    });

    it('leaves an inline entity that existed before the event type, and names it', async () => {
      const made = Date.parse(String(fake.entities.get('event-type/ev')!['createdTime']));
      for (const key of ['label/mine', 'variable/mine']) {
        fake.entities.get(key)!['createdTime'] = new Date(made - 60_000).toISOString();
      }
      const warn = vi.fn();
      await run(warn);
      expect(left()).toContain('label/mine');
      expect(left()).toContain('variable/mine');
      expect(warn.mock.calls.join()).toContain('left 2 entity(s) with a secret name');
    });

    it('leaves an event type made again before it is tried again, with its entities', async () => {
      fail('DeleteEventTypeCommand', 'AccessDeniedException');
      await expect(run()).rejects.toThrow();
      fake.before = () => {};
      fake.entities.get('event-type/ev')!['createdTime'] = '2027-01-01T00:00:00.000Z';
      const before = left();
      const warn = vi.fn();
      await run(warn);
      expect(left()).toEqual(before);
      expect(warn.mock.calls.join()).toContain('event-type/ev');
    });

    it.each([
      ['deletes a variable the last update made', '2027-01-01T00:00:01.000Z', false],
      ['leaves a variable no update shows to be its own', '2027-01-01T00:00:09.000Z', true],
    ])('%s, and leaves a label it may have taken over', async (_name, updated, stays) => {
      for (const key of ['label/mine', 'variable/mine']) {
        fake.entities.get(key)!['createdTime'] = '2027-01-01T00:00:00.000Z';
      }
      fake.entities.get('event-type/ev')!['lastUpdatedTime'] = updated;
      const warn = vi.fn();
      await run(warn);
      expect(left()).toContain('label/mine');
      expect(left().includes('variable/mine')).toBe(stays);
      expect(warn.mock.calls.join()).toContain(`left ${stays ? 2 : 1} entity(s) with a secret name`);
      expect(warn.mock.calls.join().includes('AWS refuses a create of this event type')).toBe(stays);
    });

    it('counts back from each entity of the create to the one before it, 3 s at most', async () => {
      const made = Date.parse(String(fake.entities.get('event-type/ev')!['createdTime']));
      const at = (key: string, before: number) =>
        (fake.entities.get(key)!['createdTime'] = new Date(made - before).toISOString());
      at('label/mine', 2_500);
      at('variable/mine', 5_000);
      await run();
      expect(left()).toEqual(['entity-type/theirs', 'label/theirs', 'variable/theirs']);
    });

    it('leaves those made 4 s before the event type', async () => {
      const made = Date.parse(String(fake.entities.get('event-type/ev')!['createdTime']));
      for (const key of ['label/mine', 'variable/mine']) {
        fake.entities.get(key)!['createdTime'] = new Date(made - 4_000).toISOString();
      }
      await run();
      expect(left()).toContain('label/mine');
      expect(left()).toContain('variable/mine');
    });

    it('deletes what is left when it is tried again', async () => {
      fail('DeleteVariableCommand', 'AccessDeniedException');
      await expect(run()).rejects.toThrow();
      expect(left()).toContain('variable/mine');
      fake.before = () => {};
      await run();
      expect(left()).toEqual(['entity-type/theirs', 'label/theirs', 'variable/theirs']);
    });

    it('leaves a label made again before it is tried again', async () => {
      fail('DeleteVariableCommand', 'AccessDeniedException');
      await expect(run()).rejects.toThrow();
      expect(left()).not.toContain('label/mine');
      fake.before = () => {};
      fake.send('PutLabelCommand', { name: 'mine' });
      const warn = vi.fn();
      await run(warn);
      expect(left()).toContain('label/mine');
      expect(left()).not.toContain('variable/mine');
      expect(warn.mock.calls.join()).toContain('left 1 entity(s) with a secret name');
    });

    it('leaves what a run before this one left, and names it', async () => {
      fake.entities.delete('event-type/ev');
      const warn = vi.fn();
      await run(warn);
      expect(left()).toContain('label/mine');
      expect(left()).toContain('variable/mine');
      expect(warn.mock.calls.join()).toContain('left 2 entity(s) with a secret name');
    });

    it('deletes no entity while a detector still uses the event type', async () => {
      fake.send('PutDetectorCommand', { detectorId: 'd', eventTypeName: 'ev' });
      const before = left();
      await expect(provider.delete('Res', ID, EVENT_TYPE, record, undefined)).rejects.toThrow();
      expect(left()).toEqual(before);
      // The next test uses the same ARN.
      fake.detectors.clear();
      await run();
    });
  });

  describe('every MODEL_DEPENDENT_DELETES row (table-wide)', () => {
    const recordFor: Record<string, Record<string, unknown>> = {
      [HOOK]: { TypeArn: TYPE_ARN },
      [MFA]: { Users: ['alice'] },
      [EVENT_TYPE]: { Name: 'ev' },
      'AWS::CloudFormation::StackSet': {
        StackInstancesGroup: [{ DeploymentTargets: { Accounts: ['1'] }, Regions: ['us-east-1'] }],
      },
    };
    const idFor: Record<string, string> = {
      [HOOK]: CFG_ARN,
      [MFA]: SERIAL,
      [EVENT_TYPE]: fraudArn('event-type/ev'),
      'AWS::CloudFormation::StackSet': 'set:1',
    };

    it('every row has a record that applies here (a new row adds its own)', () => {
      for (const type of MODEL_DEPENDENT_DELETES.keys()) {
        expect(recordFor[type], type).toBeDefined();
        expect(directDeleteFor(type, recordFor[type]), type).toBe(MODEL_DEPENDENT_DELETES.get(type));
      }
    });

    it.each([...MODEL_DEPENDENT_DELETES.keys()])(
      '%s is deleted without DeleteResource through CloudControlProvider.delete',
      async (type) => {
        await provider.delete('Res', idFor[type]!, type, recordFor[type], undefined);
        expect(callsOf(mockCloudControlSend, 'DeleteResourceCommand'), type).toHaveLength(0);
        expect(
          [mockCfnSend, mockIamSend, mockFraudSend].flatMap((m) => m.mock.calls)
        ).not.toHaveLength(0);
      }
    );

    it('no row shadows a write-only delete parameter type (those are decided first)', () => {
      const forwardedTypes = new Set(WRITE_ONLY_DELETE_PARAMETERS.map((r) => r.type));
      for (const type of MODEL_DEPENDENT_DELETES.keys()) {
        expect(forwardedTypes.has(type), type).toBe(false);
      }
    });

    it('a type outside both tables gets no direct delete', () => {
      expect(directDeleteFor('AWS::SQS::Queue', { Users: ['x'] })).toBeUndefined();
    });
  });
});

describe('hook configuration helpers (#8172)', () => {
  it('derives the type ARN as the registry handler does', () => {
    expect(hookTypeArnOf(CFG_ARN)).toBe(TYPE_ARN);
    expect(
      hookTypeArnOf('arn:aws-cn:cloudformation:cn-north-1:1:type-configuration/hook/A-B-C/alias2')
    ).toBe('arn:aws-cn:cloudformation:cn-north-1:1:type/hook/A-B-C');
  });

  it.each(['not-an-arn', 'arn:aws:cloudformation:us-east-1:1:stack/x/y'])(
    'refuses %s, which names no hook type configuration',
    (arn) => {
      expect(() => hookTypeArnOf(arn)).toThrow(/not a hook type configuration ARN/);
    }
  );

  it.each([
    [
      'HookInvocationStatus ENABLED -> DISABLED',
      { HookInvocationStatus: 'ENABLED', FailureMode: 'FAIL' },
      { HookInvocationStatus: 'DISABLED', FailureMode: 'FAIL' },
    ],
    [
      'HookInvocationStatus DISABLED stays DISABLED',
      { HookInvocationStatus: 'DISABLED' },
      { HookInvocationStatus: 'DISABLED' },
    ],
    [
      'legacy TargetStacks ALL -> NONE, no HookInvocationStatus added',
      { TargetStacks: 'ALL', StackFilters: { FilteringCriteria: 'ALL' } },
      { TargetStacks: 'NONE', StackFilters: { FilteringCriteria: 'ALL' } },
    ],
  ])('%s', (_l, input, expected) => {
    const out = JSON.parse(disabledHookConfiguration(liveConfig(input), CFG_ARN));
    expect(out).toEqual({ CloudFormationConfiguration: { HookConfiguration: expected } });
  });

  it.each([undefined, 'not json', '{}', '{"CloudFormationConfiguration":{"HookConfiguration":[]}}'])(
    'refuses a configuration with no HookConfiguration object (%s)',
    (cfg) => {
      expect(() => disabledHookConfiguration(cfg, CFG_ARN)).toThrow(/HookConfiguration/);
    }
  );
});
