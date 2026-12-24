import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#8708: removing Tags from a Cloud Control-routed OpenSearch
// application failed with "Invalid update request" while CloudFormation's
// update completed. The #8078 pass also removed the read model's empty
// `IamIdentityCenterOptions` ARNs up front, and the handler refuses that
// change without naming the member, so the #8145 loop never dropped it.
// Measured (us-east-1): Tags + those removals, or + removing the whole block,
// is refused; the same Tags patch alone succeeds.

const mockCloudControlSend = vi.hoisted(() => vi.fn());
const mockCloudFormationSend = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: mockCloudControlSend, config: { region: () => Promise.resolve('us-east-1') } },
    cloudFormation: { send: mockCloudFormationSend },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const child = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn(() => child) };
  return { getLogger: () => ({ ...child, child: () => child }) };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  clearRemovableMembersCache,
  sendWithEmptyKeyRetry,
} from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';

const TYPE = 'AWS::OpenSearchService::Application';
// Trimmed from the registry schema (DescribeType, 2026-12-20).
const SCHEMA = {
  properties: {
    Name: { type: 'string' },
    Arn: { type: 'string' },
    Id: { type: 'string' },
    Endpoint: { type: 'string' },
    KmsKeyArn: { type: 'string' },
    AppConfigs: { type: 'array', items: { $ref: '#/definitions/AppConfig' } },
    DataSources: { type: 'array', items: { $ref: '#/definitions/DataSource' } },
    Tags: { type: 'array', items: { $ref: '#/definitions/Tag' } },
    IamIdentityCenterOptions: {
      type: 'object',
      properties: {
        Enabled: { type: 'boolean' },
        IamIdentityCenterInstanceArn: { $ref: '#/properties/Arn' },
        IamRoleForIdentityCenterApplicationArn: { type: 'string' },
      },
    },
  },
  definitions: {
    AppConfig: { type: 'object', properties: { Key: { type: 'string' }, Value: { type: 'string' } }, required: ['Key', 'Value'] },
    DataSource: {
      type: 'object',
      properties: { DataSourceArn: { $ref: '#/properties/Arn' }, DataSourceDescription: { type: 'string' } },
      required: ['DataSourceArn'],
    },
    Tag: { type: 'object', properties: { Key: { type: 'string' }, Value: { type: 'string' } }, required: ['Key', 'Value'] },
  },
  primaryIdentifier: ['/properties/Name'],
  readOnlyProperties: ['/properties/Id', '/properties/Arn'],
  createOnlyProperties: ['/properties/Name', '/properties/KmsKeyArn'],
  writeOnlyProperties: ['/properties/KmsKeyArn'],
};
// The measured read model of an application created declaring Tags and AppConfigs.
const LIVE = {
  DataSources: [{ DataSourceArn: '', DataSourceDescription: '' }],
  AppConfigs: [{ Key: 'opensearchDashboards.dashboardAdmin.users', Value: 'admin' }],
  Endpoint: 'https://application-a-x.us-east-1.opensearch.amazonaws.com',
  Id: 'x',
  Arn: 'arn:aws:opensearch:us-east-1:123456789012:application/x',
  Tags: [{ Key: 'k1', Value: 'v1' }],
  IamIdentityCenterOptions: {
    IamIdentityCenterInstanceArn: '',
    IamRoleForIdentityCenterApplicationArn: '',
    Enabled: false,
  },
  Name: 'a',
};
const DECLARED = {
  Name: 'a',
  AppConfigs: [{ Key: 'opensearchDashboards.dashboardAdmin.users', Value: 'admin' }],
};

const commandName = (c: unknown): string => (c as { constructor: { name: string } }).constructor.name;
const sentPatches = (): JsonPatchOp[][] =>
  mockCloudControlSend.mock.calls
    .map(([c]) => c as { input: { PatchDocument?: string } })
    .filter((c) => commandName(c) === 'UpdateResourceCommand')
    .map((c) => JSON.parse(c.input.PatchDocument!) as JsonPatchOp[]);

describe('CloudControlProvider.update of an OpenSearch application, Tags removed (go-to-k/cdkd#8708)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearWriteOnlyPropertiesCache();
    clearReadOnlyPropertiesCache();
    clearCreateOnlyPropertiesCache();
    clearRemovableMembersCache();
    mockCloudFormationSend.mockResolvedValue({ Schema: JSON.stringify(SCHEMA) });
    mockCloudControlSend.mockImplementation((cmd: unknown) => {
      switch (commandName(cmd)) {
        case 'UpdateResourceCommand':
          return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
        case 'GetResourceRequestStatusCommand':
          return Promise.resolve({
            ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'a', ResourceModel: JSON.stringify(LIVE) },
          });
        case 'GetResourceCommand':
          return Promise.resolve({ ResourceDescription: { Identifier: 'a', Properties: JSON.stringify(LIVE) } });
        default:
          return Promise.resolve({});
      }
    });
  });

  it('sends the Tags removal alone, keeping the empty IamIdentityCenterOptions members', async () => {
    await new CloudControlProvider().update('App', 'a', TYPE, DECLARED, {
      ...DECLARED,
      Tags: [{ Key: 'k1', Value: 'v1' }],
    });
    const patches = sentPatches();
    expect(patches).toHaveLength(1);
    expect(patches[0]!.filter((op) => op.path.startsWith('/IamIdentityCenterOptions'))).toEqual([]);
    expect(patches[0]).toContainEqual({ op: 'remove', path: '/Tags' });
  });

  // go-to-k/cdkd#9103: removing the empty AppConfigs, or the description of the empty data source,
  // is refused over 'appConfigs' while the application holds none (us-east-1, 2026-12-24).
  it('sends a tag change alone to an application that declares no AppConfigs', async () => {
    const live = { ...LIVE, AppConfigs: [] };
    mockCloudControlSend.mockImplementation((cmd: unknown) => {
      switch (commandName(cmd)) {
        case 'UpdateResourceCommand':
          return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
        case 'GetResourceRequestStatusCommand':
          return Promise.resolve({
            ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'a', ResourceModel: JSON.stringify(live) },
          });
        case 'GetResourceCommand':
          return Promise.resolve({ ResourceDescription: { Identifier: 'a', Properties: JSON.stringify(live) } });
        default:
          return Promise.resolve({});
      }
    });
    const tags = (value: string) => ({ Name: 'a', Tags: [{ Key: 'k1', Value: value }] });
    await new CloudControlProvider().update('App', 'a', TYPE, tags('v2'), tags('v1'));
    const patches = sentPatches();
    expect(patches).toHaveLength(1);
    expect(patches[0]!.map((op) => op.path).filter((path) => !path.startsWith('/Tags'))).toEqual([]);
  });
});

describe('an unnamed refusal re-sends once without the up-front removals (go-to-k/cdkd#8708)', () => {
  const CHANGE: JsonPatchOp = { op: 'remove', path: '/Tags' };
  const live = { Tags: [{ Key: 'k', Value: 'v' }], Opt: { Arn: '', Role: '', Enabled: false } };
  const failed = (message: string, ccErrorCode?: string) =>
    Object.assign(new Error(`UPDATE failed for App: ${message}`), {
      name: 'CloudControlOperationFailedError',
      ccOperation: 'UPDATE',
      ...(ccErrorCode !== undefined && { ccErrorCode }),
    });

  async function run(failures: Array<Error | undefined>) {
    const sends: Array<readonly JsonPatchOp[]> = [];
    const onUpFrontRemovalsDropped = vi.fn();
    const result = sendWithEmptyKeyRetry({
      patch: [CHANGE],
      desired: {},
      removable: () => Promise.resolve(() => true),
      send: (ops) => {
        sends.push(ops);
        const fail = failures[sends.length - 1];
        return fail === undefined ? Promise.resolve('ok') : Promise.reject(fail);
      },
      readLiveModel: () => Promise.resolve(live),
      onRetry: vi.fn(),
      onUpFrontRemovalsDropped,
    });
    return { result, sends, onUpFrontRemovalsDropped };
  }

  it.each([
    ['InvalidRequest', 'Invalid request provided: Invalid update request'],
    ['NotUpdatable', "Resource of type 'X' with identifier 'a' is not updatable with parameters provided."],
  ])('re-sends the caller patch alone after a %s refusal', async (code, message) => {
    const { result, sends, onUpFrontRemovalsDropped } = await run([failed(message, code)]);
    await expect(result).resolves.toBe('ok');
    expect(sends[0]).toEqual([CHANGE, { op: 'remove', path: '/Opt/Arn' }, { op: 'remove', path: '/Opt/Role' }]);
    expect(sends[1]).toEqual([CHANGE]);
    expect(onUpFrontRemovalsDropped).toHaveBeenCalledWith(['/Opt/Arn', '/Opt/Role']);
  });

  it('propagates the re-send refusal carrying the first one, after exactly two sends', async () => {
    const { result, sends } = await run([failed('first cause', 'InvalidRequest'), failed('second cause', 'InvalidRequest')]);
    await expect(result).rejects.toThrow(/second cause[\s\S]*first attempt was refused: first cause/);
    expect(sends).toHaveLength(2);
  });

  it.each([
    ['an access denial', failed('Access denied', 'AccessDenied')],
    ['a throttle', failed('Rate exceeded', 'Throttling')],
    ['a timeout', Object.assign(new Error('UPDATE timeout for App after 3600s'), { name: 'ProvisioningError' })],
  ])('never re-sends after %s', async (_, error) => {
    const { result, sends } = await run([error]);
    await expect(result).rejects.toBe(error);
    expect(sends).toHaveLength(1);
  });

  it('re-sends after a synchronous ValidationException naming no member (no handler code)', async () => {
    const sync = Object.assign(new Error('Invalid request: the update is not valid'), { name: 'ValidationException' });
    const { result, sends } = await run([sync]);
    await expect(result).resolves.toBe('ok');
    expect(sends[1]).toEqual([CHANGE]);
  });

  it('never adds a send after another retry was sent and refused: that refusal propagates', async () => {
    const sends: Array<readonly JsonPatchOp[]> = [];
    const second = failed('second refusal', 'InvalidRequest');
    const result = sendWithEmptyKeyRetry({
      patch: [CHANGE],
      desired: {},
      removable: () => Promise.resolve(() => true),
      // #8165: the refusal names an undeclared, non-empty member.
      retryNamedUndeclaredMembers: true,
      namedRemovable: () => Promise.resolve(() => true),
      send: (ops) => {
        sends.push(ops);
        return Promise.reject(sends.length === 1 ? failed('ExtraSetting is not supported here', 'InvalidRequest') : second);
      },
      readLiveModel: () => Promise.resolve({ ...live, Config: { ExtraSetting: 'set' } }),
      onRetry: vi.fn(),
    });
    await expect(result).rejects.toBe(second);
    expect(sends).toHaveLength(2);
    // The whole undeclared Config goes (go-to-k/cdkd#8729).
    expect(sends[1]).toContainEqual({ op: 'remove', path: '/Config' });
  });

  it('never re-sends after an empty-member refusal the empty retry declined', async () => {
    const sends: Array<readonly JsonPatchOp[]> = [];
    // The named member holds a non-empty value, so the #7799 retry declines.
    const error = Object.assign(new Error('Model validation failed (#/Qux: expected minimum item count: 1, found: 0)'), {
      name: 'ValidationException',
    });
    const result = sendWithEmptyKeyRetry({
      patch: [CHANGE],
      desired: {},
      removable: () => Promise.resolve(() => true),
      send: (ops) => {
        sends.push(ops);
        return Promise.reject(error);
      },
      readLiveModel: () => Promise.resolve({ ...live, Qux: ['x'] }),
      onRetry: vi.fn(),
    });
    await expect(result).rejects.toBe(error);
    expect(sends).toHaveLength(1);
  });

  it('never re-sends when nothing was removed up front', async () => {
    const sends: Array<readonly JsonPatchOp[]> = [];
    const error = failed('Invalid update request', 'InvalidRequest');
    const result = sendWithEmptyKeyRetry({
      patch: [CHANGE],
      desired: {},
      removable: () => Promise.resolve(() => true),
      send: (ops) => {
        sends.push(ops);
        return Promise.reject(error);
      },
      readLiveModel: () => Promise.resolve({ Tags: [] }),
      onRetry: vi.fn(),
    });
    await expect(result).rejects.toBe(error);
    expect(sends).toHaveLength(1);
  });
});
