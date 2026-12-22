import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockCloudControlSend = vi.hoisted(() => vi.fn());
const mockCloudFormationSend = vi.hoisted(() => vi.fn());
const warn = vi.hoisted(() => vi.fn());

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: {
      send: mockCloudControlSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
    cloudFormation: { send: mockCloudFormationSend },
  }),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const child = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn(), child: () => child };
  return { getLogger: () => child };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { clearRemovableMembersCache } from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import { clearReadModelSchemaCache } from '../../../src/provisioning/cc-read-model-refusals.js';
import { ccModelReadRetryDelays } from '../../../src/provisioning/cloud-control/read.js';
import { isRefusedBeforeSend } from '../../../src/provisioning/cloud-control/update-live-read.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';

type Bag = Record<string, unknown>;
type Command = { constructor: { name: string }; input: { PatchDocument?: string } };

const SCHEMA = {
  properties: {
    Id: {},
    Name: {},
    Settings: {
      type: 'object',
      properties: { On: { type: 'object', properties: { Inner: {} } } },
      required: ['On'],
    },
    Tags: { type: 'array' },
  },
  readOnlyProperties: ['/properties/Id'],
  primaryIdentifier: ['/properties/Id'],
  tagging: { taggable: true, tagProperty: '/properties/Tags' },
};
const SYSTEM = { Key: 'aws:cloudformation:stack-name', Value: 'S' };
let model: Bag;
/** Answers for the updates in order; undefined applies the patch. */
let refusals: Array<{ sync: Error } | { failed: string } | undefined>;
const commands = (name: string): Command[] =>
  mockCloudControlSend.mock.calls
    .map(([c]) => c as Command)
    .filter((c) => c.constructor.name === name);
const patches = (): JsonPatchOp[][] =>
  commands('UpdateResourceCommand').map((c) => JSON.parse(c.input.PatchDocument!) as JsonPatchOp[]);

beforeEach(() => {
  vi.clearAllMocks();
  clearWriteOnlyPropertiesCache();
  clearReadOnlyPropertiesCache();
  clearCreateOnlyPropertiesCache();
  clearRemovableMembersCache();
  clearReadModelSchemaCache();
  mockCloudFormationSend.mockResolvedValue({ Schema: JSON.stringify(SCHEMA) });
  let status: Bag = {};
  mockCloudControlSend.mockImplementation((cmd: unknown) => {
    const { constructor, input } = cmd as Command;
    switch (constructor.name) {
      case 'UpdateResourceCommand': {
        const refusal = refusals.shift();
        if (refusal !== undefined && 'sync' in refusal) return Promise.reject(refusal.sync);
        if (refusal !== undefined) {
          status = {
            OperationStatus: 'FAILED',
            ErrorCode: 'InvalidRequest',
            StatusMessage: refusal.failed,
          };
        } else {
          for (const op of JSON.parse(input.PatchDocument!) as JsonPatchOp[]) {
            const key = op.path.slice(1);
            if (op.op === 'remove') delete model[key];
            else model[key] = op.value;
          }
          status = { OperationStatus: 'SUCCESS', Identifier: 'r-1' };
        }
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
      }
      case 'GetResourceRequestStatusCommand':
        return Promise.resolve({ ProgressEvent: status });
      case 'GetResourceCommand':
        return Promise.resolve({
          ResourceDescription: { Identifier: 'r-1', Properties: JSON.stringify(model) },
        });
      default:
        return Promise.resolve({});
    }
  });
});

const update = (desired: Bag, previous: Bag, type = 'AWS::Test::Thing'): Promise<unknown> =>
  new CloudControlProvider().update('R', 'r-1', type, desired, previous);

describe('CloudControlProvider.update corrects the read model after a refusal', () => {
  it('a tag removal keeps the aws: tags of a resource CloudFormation created', async () => {
    model = { Id: 'r-1', Name: 'n', Tags: [{ Key: 'a', Value: 'b' }, SYSTEM] };
    refusals = [{ failed: 'aws: prefixed tag key names are not allowed for external use.' }];
    await update({ Name: 'n' }, { Name: 'n', Tags: [{ Key: 'a', Value: 'b' }] });
    expect(patches()).toEqual([
      [{ op: 'remove', path: '/Tags' }],
      [{ op: 'add', path: '/Tags', value: [SYSTEM] }],
    ]);
  });

  it('an unrelated change leaves out the unset object the model repeats', async () => {
    model = { Id: 'r-1', Name: 'n', Settings: {} };
    refusals = [
      {
        sync: Object.assign(
          new Error('Model validation failed (#/Settings: required key [On] not found)'),
          { name: 'ValidationException', $metadata: { httpStatusCode: 400 } }
        ),
      },
    ];
    await update({ Name: 'n2' }, { Name: 'n' });
    const sent = patches();
    expect(sent).toHaveLength(2);
    expect(sent[0]).not.toContainEqual({ op: 'remove', path: '/Settings' });
    expect(sent[1]).toContainEqual({ op: 'remove', path: '/Settings' });
  });

  it('a refusal that names nothing re-sends without the undeclared settings, with a warning', async () => {
    model = { Id: 'r-1', Name: 'n', Settings: { On: {} } };
    refusals = [{ failed: 'inner is required' }];
    await update({ Name: 'n2' }, { Name: 'n' });
    expect(patches()[1]).toContainEqual({ op: 'remove', path: '/Settings' });
    expect(warn.mock.calls.filter(([line]) => String(line).includes('/Settings'))).toHaveLength(1);
  });

  it('a node group upgrade drops the read-back release, and a declared one is sent', async () => {
    const type = 'AWS::EKS::Nodegroup';
    const release = '1.35.11-20261216';
    model = { Id: 'r-1', Version: '1.35', ReleaseVersion: release };
    refusals = [];
    await update({ Version: '1.36' }, { Version: '1.35' }, type);
    expect(patches()[0]).toContainEqual({ op: 'remove', path: '/ReleaseVersion' });
    expect(commands('GetResourceCommand')).toHaveLength(2);

    vi.clearAllMocks();
    model = { Id: 'r-1', Version: '1.35', ReleaseVersion: release };
    const declared = { ReleaseVersion: '1.36.7-20261216' };
    await update({ Version: '1.36', ...declared }, { Version: '1.35', ...declared }, type);
    expect(patches()[0]).toContainEqual({
      op: 'add',
      path: '/ReleaseVersion',
      value: '1.36.7-20261216',
    });
  });

  it('a proxy attribute change drops only what the previous template declared', async () => {
    const level = (Value: string) => ({ Key: 'envoy.log_level', Value });
    const waf = { Key: 'waf.web_acl_arn', Value: '' };
    const idle = { Key: 'dropped', Value: 'x' };
    model = { Id: 'r-1', Attributes: [waf, level('error'), idle] };
    refusals = [];
    await update(
      { Attributes: [level('info')] },
      { Attributes: [level('error'), idle] },
      'AWS::ElasticLoadBalancingProxy::Proxy'
    );
    expect(patches()[0]).toContainEqual({
      op: 'add',
      path: '/Attributes',
      value: [waf, level('info')],
    });
  });

  it('a corrected re-send that fails another way reports both refusals', async () => {
    model = { Id: 'r-1', Name: 'n', Tags: [{ Key: 'a', Value: 'b' }, SYSTEM] };
    const tags = 'aws: prefixed tag key names are not allowed for external use.';
    refusals = [{ failed: tags }, { failed: 'tag quota exceeded' }];
    const error = await update({ Name: 'n' }, { Name: 'n', Tags: [{ Key: 'a', Value: 'b' }] }).catch(
      (e: unknown) => e
    );
    const text = `${(error as Error).message} ${((error as Error).cause as Error)?.message}`;
    expect(text).toContain('tag quota exceeded');
    expect(text).toContain(tags);
  });

  it.each([
    ['AWS::EKS::Nodegroup', 'Version', 'AccessDeniedException', 'move ReleaseVersion'],
    ['AWS::EKS::Nodegroup', 'Version', 'ResourceNotFoundException', 'move ReleaseVersion'],
    ['AWS::EKS::Nodegroup', 'Version', 'ThrottlingException', 'move ReleaseVersion'],
    [
      'AWS::ElasticLoadBalancingProxy::Proxy',
      'Attributes',
      'AccessDeniedException',
      'keep the attributes the template does not list',
    ],
  ])('stops a %s %s change whose model read fails with %s', async (type, key, name, purpose) => {
    model = { Id: 'r-1' };
    refusals = [];
    ccModelReadRetryDelays.sleep = () => Promise.resolve();
    const answer = mockCloudControlSend.getMockImplementation()!;
    mockCloudControlSend.mockImplementation((cmd: unknown) =>
      (cmd as Command).constructor.name === 'GetResourceCommand'
        ? Promise.reject(Object.assign(new Error('secret detail'), { name }))
        : (answer(cmd) as Promise<unknown>)
    );
    const error = (await update({ [key]: ['n'] }, { [key]: ['o'] }, type).catch(
      (e: unknown) => e
    )) as Error & { logicalId?: string };
    delete ccModelReadRetryDelays.sleep;
    expect(patches()).toEqual([]);
    expect(error.logicalId).toBe('R');
    expect(isRefusedBeforeSend(error)).toBe(true);
    expect(error.message).toContain(`GetResource failed (${name})`);
    expect(error.message).toContain(purpose);
    expect(error.message.includes('still throttled')).toBe(name === 'ThrottlingException');
  });

  it('an accepted update costs one patch and no more reads than before', async () => {
    model = { Id: 'r-1', Name: 'n', Settings: {}, Tags: [SYSTEM] };
    refusals = [];
    await update({ Name: 'n2' }, { Name: 'n' });
    expect(patches()).toHaveLength(1);
    expect(commands('GetResourceCommand').length).toBe(2);
  });
});
