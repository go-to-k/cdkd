/**
 * go-to-k/cdkd#8841: Cloud Control's update declares the paths its sent PatchDocument wrote whole:
 * an add / replace at its path, never a remove. A patch on
 * `/Variables/T` never declares all of `Variables`.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { patchWrittenValuePaths } from '../../../src/provisioning/cc-patch-written-paths.js';

const mockCloudControlSend = vi.hoisted(() => vi.fn());
const mockCloudFormationSend = vi.hoisted(() => vi.fn());
const logged = vi.hoisted(() => ({ warn: [] as string[], info: [] as string[] }));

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
  const child = {
    debug: vi.fn(),
    info: vi.fn((m: string) => logged.info.push(m)),
    warn: vi.fn((m: string) => logged.warn.push(m)),
    error: vi.fn(),
    child: vi.fn(() => child),
  };
  return { getLogger: () => ({ ...child, child: () => child }) };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { clearRemovableMembersCache } from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';

const TYPE = 'AWS::Demo::Holder';
const ID = 'holder-1';
const SCHEMA = {
  typeName: TYPE,
  properties: {
    Name: { type: 'string' },
    Variables: { type: 'object', additionalProperties: { type: 'string' } },
    Description: { type: 'string' },
  },
  required: ['Name'],
  createOnlyProperties: ['/properties/Name'],
  primaryIdentifier: ['/properties/Name'],
};

const commandName = (c: unknown): string => (c as { constructor: { name: string } }).constructor.name;
const sentPatches = (): JsonPatchOp[][] =>
  mockCloudControlSend.mock.calls
    .map(([c]) => c as { input: { PatchDocument?: string } })
    .filter((c) => commandName(c) === 'UpdateResourceCommand')
    .map((c) => JSON.parse(c.input.PatchDocument!) as JsonPatchOp[]);

let live: Record<string, unknown>;

beforeEach(() => {
  vi.clearAllMocks();
  clearWriteOnlyPropertiesCache();
  clearReadOnlyPropertiesCache();
  clearCreateOnlyPropertiesCache();
  clearRemovableMembersCache();
  mockCloudFormationSend.mockResolvedValue({ Schema: JSON.stringify(SCHEMA) });
  mockCloudControlSend.mockImplementation((cmd: unknown) => {
    switch (commandName(cmd)) {
      case 'UpdateResourceCommand': {
        const ops = JSON.parse((cmd as { input: { PatchDocument: string } }).input.PatchDocument) as JsonPatchOp[];
        for (const op of ops) {
          const [top, member] = op.path.slice(1).split('/');
          if (member === undefined) {
            if (op.op === 'remove') delete live[top!];
            else live[top!] = op.value;
          } else {
            const bag = { ...(live[top!] as Record<string, unknown>) };
            if (op.op === 'remove') delete bag[member];
            else bag[member] = op.value;
            live[top!] = bag;
          }
        }
        return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
      }
      case 'GetResourceRequestStatusCommand':
        return Promise.resolve({ ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: ID } });
      case 'GetResourceCommand':
        return Promise.resolve({ ResourceDescription: { Identifier: ID, Properties: JSON.stringify(live) } });
      default:
        return Promise.resolve({});
    }
  });
});

describe('Cloud Control update declares what its patch wrote whole (#8841)', () => {
  const before = { Name: ID, Variables: { T: 'held', U: 'u' }, Description: 'a' };

  it('declares exactly the paths of the patch it sent', async () => {
    live = { ...before };
    const result = await new CloudControlProvider().update('H', ID, TYPE, { ...before, Variables: { T: 'other', U: 'u' } }, before);
    const ops = sentPatches().at(-1)!;
    expect(ops).toEqual([{ op: 'add', path: '/Variables', value: { T: 'other', U: 'u' } }]);
    expect(result.wroteWholeValuesAt).toEqual(patchWrittenValuePaths(ops));
  });

  it('an update that sends no patch declares nothing', async () => {
    live = { ...before };
    const result = await new CloudControlProvider().update('H', ID, TYPE, before, before);
    expect(sentPatches()).toEqual([]);
    expect(result.wroteWholeValuesAt).toBeUndefined();
  });

  it('a template dropping the whole held property sends a remove, which declares nothing', async () => {
    live = { ...before };
    const { Variables: _dropped, ...without } = before;
    const result = await new CloudControlProvider().update('H', ID, TYPE, without, before);
    expect(sentPatches().at(-1)).toContainEqual({ op: 'remove', path: '/Variables' });
    expect(result.wroteWholeValuesAt ?? []).not.toContainEqual(['Variables']);
  });

  it('a Description-only change never declares Variables', async () => {
    live = { ...before };
    const result = await new CloudControlProvider().update('H', ID, TYPE, { ...before, Description: 'b' }, before);
    expect(sentPatches().at(-1)).toEqual([{ op: 'add', path: '/Description', value: 'b' }]);
    expect(result.wroteWholeValuesAt).toEqual([['Description']]);
  });
});

describe('patchWrittenValuePaths', () => {
  // A remove proves nothing: Cloud Control can report it applied while AWS keeps the value.
  it('an add / replace declares its path; a remove never does', () => {
    expect(
      patchWrittenValuePaths([
        { op: 'replace', path: '/Variables/T' },
        { op: 'add', path: '/A~1B/x~0y' },
        { op: 'remove', path: '/Variables/U' },
        { op: 'remove', path: '/Description' },
        { op: 'test', path: '/Name' },
        { op: 'replace', path: '' },
        { op: 'replace', path: '/Variables//T' },
      ])
    ).toEqual([['Variables', 'T'], ['A/B', 'x~y']]);
  });
});
