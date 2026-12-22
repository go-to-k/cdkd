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
    Settings: { type: 'object', properties: { On: {} }, required: ['On'] },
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

const update = (desired: Bag, previous: Bag): Promise<unknown> =>
  new CloudControlProvider().update('R', 'r-1', 'AWS::Test::Thing', desired, previous);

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
    model = { Id: 'r-1', Name: 'n', Settings: { On: { Inner: {} } } };
    refusals = [{ failed: 'inner is required' }];
    await update({ Name: 'n2' }, { Name: 'n' });
    expect(patches()[1]).toContainEqual({ op: 'remove', path: '/Settings' });
    expect(warn.mock.calls.filter(([line]) => String(line).includes('/Settings'))).toHaveLength(1);
  });

  it('an accepted update costs one patch and no more reads than before', async () => {
    model = { Id: 'r-1', Name: 'n', Settings: {}, Tags: [SYSTEM] };
    refusals = [];
    await update({ Name: 'n2' }, { Name: 'n' });
    expect(patches()).toHaveLength(1);
    expect(commands('GetResourceCommand').length).toBeLessThanOrEqual(2);
  });
});
