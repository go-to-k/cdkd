import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// go-to-k/cdkd#8078 (recurrence of #6569 / #6676 / #7798 / #8033): a V2
// CodePipeline's Cloud Control read model holds empty trigger lists the
// template never declares, and `UpdatePipeline` refuses every update carrying
// them. The undeclared empty members of the request model are removed before
// the first send, for every resource type.

const mockCloudControlSend = vi.hoisted(() => vi.fn());
const mockCloudFormationSend = vi.hoisted(() => vi.fn());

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
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(() => child),
  };
  return { getLogger: () => ({ ...child, child: () => child }) };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  sendWithEmptyKeyRetry,
  withUndeclaredEmptyMembersRemoved,
} from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';

const TYPE = 'AWS::CodePipeline::Pipeline';

// What the template declares (the integ fixture's Trig1), in the shape Cloud
// Control reads it back.
const TRIGGER = {
  ProviderType: 'CodeStarSourceConnection',
  GitConfiguration: { SourceActionName: 'Src', Push: [{ Branches: { Includes: ['main'] } }] },
};
const TEMPLATE = {
  PipelineType: 'V2',
  Variables: [{ Name: 'V1', DefaultValue: 'x' }],
  Triggers: [TRIGGER],
};
// The measured read model right after the create (us-east-1, 2026-12-12).
const LIVE = {
  PipelineType: 'V2',
  Name: 'p1',
  Variables: [{ DefaultValue: 'x', Name: 'V1' }],
  Triggers: [
    {
      GitConfiguration: {
        PullRequest: [],
        Push: [{ Branches: { Includes: ['main'], Excludes: [] } }],
        SourceActionName: 'Src',
      },
      ProviderType: 'CodeStarSourceConnection',
    },
  ],
};
const CHANGE: JsonPatchOp = {
  op: 'replace',
  path: '/Variables',
  value: [{ Name: 'V1', DefaultValue: 'y' }],
};
const REMOVE_PULL_REQUEST: JsonPatchOp = {
  op: 'remove',
  path: '/Triggers/0/GitConfiguration/PullRequest',
};
const REMOVE_EXCLUDES: JsonPatchOp = {
  op: 'remove',
  path: '/Triggers/0/GitConfiguration/Push/0/Branches/Excludes',
};

describe('withUndeclaredEmptyMembersRemoved', () => {
  it('removes the measured V2 pipeline empty trigger lists, beside the declared trigger', () => {
    expect(withUndeclaredEmptyMembersRemoved([CHANGE], TEMPLATE, LIVE)).toEqual([
      CHANGE,
      REMOVE_PULL_REQUEST,
      REMOVE_EXCLUDES,
    ]);
  });

  it('removes them when the template declares no Triggers at all (AWS added a default trigger)', () => {
    const { Triggers: _t, ...noTriggers } = TEMPLATE;
    expect(withUndeclaredEmptyMembersRemoved([CHANGE], noTriggers, LIVE)).toEqual([
      CHANGE,
      REMOVE_PULL_REQUEST,
      REMOVE_EXCLUDES,
    ]);
  });

  it('removes them when the desired bag is the read-back holding the same empties (drift --revert)', () => {
    expect(withUndeclaredEmptyMembersRemoved([CHANGE], LIVE, LIVE)).toEqual([
      CHANGE,
      REMOVE_PULL_REQUEST,
      REMOVE_EXCLUDES,
    ]);
  });

  it('keeps a member the template declares non-empty (go-to-k/cdkd#8062 names it on refusal)', () => {
    const declared = {
      ...TEMPLATE,
      Triggers: [
        {
          ...TRIGGER,
          GitConfiguration: {
            ...TRIGGER.GitConfiguration,
            Push: [{ Branches: { Includes: ['main'], Excludes: ['old'] } }],
          },
        },
      ],
    };
    expect(withUndeclaredEmptyMembersRemoved([CHANGE], declared, LIVE)).toEqual([
      CHANGE,
      REMOVE_PULL_REQUEST,
    ]);
  });

  it('never rewrites what an op writes, nor removes above an op', () => {
    // A replace of the whole Triggers writes the template's value: declared.
    const triggersOp: JsonPatchOp = {
      op: 'replace',
      path: '/Triggers',
      value: [{ ...TRIGGER, GitConfiguration: { ...TRIGGER.GitConfiguration, PullRequest: [] } }],
    };
    expect(withUndeclaredEmptyMembersRemoved([triggersOp], TEMPLATE, LIVE)).toEqual([triggersOp]);
    // An op below an empty member: the member is not "not set" any more.
    const below: JsonPatchOp = { op: 'add', path: '/Triggers/0/GitConfiguration/PullRequest/0', value: {} };
    expect(withUndeclaredEmptyMembersRemoved([below], TEMPLATE, LIVE)).toEqual([below, REMOVE_EXCLUDES]);
  });

  it('sends a value the template CHANGES to an empty list or string as written', () => {
    // The op covers the path: the empty value is the user's, declared.
    const toEmpty: JsonPatchOp[] = [
      { op: 'replace', path: '/Labels', value: [] },
      { op: 'replace', path: '/Description', value: '' },
      {
        op: 'replace',
        path: '/Triggers',
        value: [{ ...TRIGGER, GitConfiguration: { ...TRIGGER.GitConfiguration, Push: [] } }],
      },
    ];
    const live = { ...LIVE, Labels: ['a'], Description: 'd' };
    const desired = { ...TEMPLATE, Labels: [], Description: '' };
    expect(withUndeclaredEmptyMembersRemoved(toEmpty, desired, live)).toEqual(toEmpty);
  });

  it('never removes a create-only or read-only path, nor above or below one (Keyspaces, measured)', () => {
    // A Keyspaces table reads back `ClusteringKeyColumns: []` (create-only);
    // removing it is refused: "createOnlyProperties
    // [/properties/ClusteringKeyColumns] cannot be updated".
    const live = { Other: 1, ClusteringKeyColumns: [], Nested: { List: [{ Ro: '' }] }, Tags: [] };
    const patch: JsonPatchOp[] = [{ op: 'replace', path: '/Other', value: 2 }];
    expect(
      withUndeclaredEmptyMembersRemoved(patch, { Other: 2 }, live, [
        ['ClusteringKeyColumns'],
        ['Nested', 'List', '*', 'Ro'],
      ])
    ).toEqual([...patch, { op: 'remove', path: '/Tags' }]);
    // An ancestor protected covers its members too.
    expect(withUndeclaredEmptyMembersRemoved(patch, { Other: 2 }, live, [['Nested']])).toEqual([
      ...patch,
      { op: 'remove', path: '/ClusteringKeyColumns' },
      { op: 'remove', path: '/Tags' },
    ]);
  });

  it('the send wrapper removes nothing without a type to guard by, and looks the schema up only when needed', async () => {
    const live = { Other: 1, Tags: [] };
    const patch: JsonPatchOp[] = [{ op: 'replace', path: '/Other', value: 2 }];
    const sends: Array<readonly JsonPatchOp[]> = [];
    const send = (ops: readonly JsonPatchOp[]) => {
      sends.push(ops);
      return Promise.resolve('ok');
    };
    await sendWithEmptyKeyRetry({ patch, desired: {}, send, readLiveModel: () => Promise.resolve(live), onRetry: vi.fn() });
    const lookup = vi.fn().mockResolvedValue([]);
    await sendWithEmptyKeyRetry({
      patch,
      desired: {},
      send,
      readLiveModel: () => Promise.resolve({ Other: 1 }),
      protectedPaths: lookup,
      onRetry: vi.fn(),
    });
    expect(sends).toEqual([patch, patch]);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('leaves empty maps, array elements, and non-empty values alone', () => {
    const live = {
      Other: 1,
      Settings: {},
      Nested: { Config: {} },
      Names: ['', 'a'],
      Lists: [[]],
      Full: ['x'],
      Text: 't',
    };
    const patch: JsonPatchOp[] = [{ op: 'replace', path: '/Other', value: 2 }];
    expect(withUndeclaredEmptyMembersRemoved(patch, { Other: 2 }, live)).toEqual(patch);
  });

  it('removes an empty string member as well as a list, at the top level too', () => {
    const patch: JsonPatchOp[] = [{ op: 'replace', path: '/Other', value: 2 }];
    expect(
      withUndeclaredEmptyMembersRemoved(patch, { Other: 2 }, { Other: 1, Name: '', Tags: [] })
    ).toEqual([...patch, { op: 'remove', path: '/Name' }, { op: 'remove', path: '/Tags' }]);
  });

  it('escapes a key holding "/" or "~" in the pointer it removes', () => {
    const patch: JsonPatchOp[] = [{ op: 'replace', path: '/Other', value: 2 }];
    expect(
      withUndeclaredEmptyMembersRemoved(patch, { Other: 2 }, { Other: 1, Map: { 'a/b~c': [] } })
    ).toEqual([...patch, { op: 'remove', path: '/Map/a~1b~0c' }]);
  });

  it('returns the patch unchanged without a live model or with an unparseable op', () => {
    expect(withUndeclaredEmptyMembersRemoved([CHANGE], TEMPLATE, undefined)).toEqual([CHANGE]);
    const odd: JsonPatchOp[] = [{ op: 'move', path: '/A', from: '/B' } as unknown as JsonPatchOp];
    expect(withUndeclaredEmptyMembersRemoved(odd, {}, { Tags: [] })).toEqual(odd);
    expect(withUndeclaredEmptyMembersRemoved([], {}, { Tags: [] })).toEqual([]);
  });
});

describe('CloudControlProvider.update of a V2 CodePipeline (go-to-k/cdkd#8078)', () => {
  const commandName = (c: unknown): string => (c as { constructor: { name: string } }).constructor.name;
  const sentPatches = (): JsonPatchOp[][] =>
    mockCloudControlSend.mock.calls
      .map(([c]) => c as { input: { PatchDocument?: string } })
      .filter((c) => commandName(c) === 'UpdateResourceCommand')
      .map((c) => JSON.parse(c.input.PatchDocument!) as JsonPatchOp[]);

  beforeEach(() => {
    vi.clearAllMocks();
    clearWriteOnlyPropertiesCache();
    clearReadOnlyPropertiesCache();
    clearCreateOnlyPropertiesCache();
    mockCloudFormationSend.mockResolvedValue({ Schema: JSON.stringify({}) });
    mockCloudControlSend.mockImplementation((cmd: unknown) => {
      switch (commandName(cmd)) {
        case 'UpdateResourceCommand':
          return Promise.resolve({ ProgressEvent: { RequestToken: 'tok' } });
        case 'GetResourceRequestStatusCommand':
          return Promise.resolve({
            ProgressEvent: { OperationStatus: 'SUCCESS', Identifier: 'p1', ResourceModel: JSON.stringify(LIVE) },
          });
        case 'GetResourceCommand':
          return Promise.resolve({
            ResourceDescription: { Identifier: 'p1', Properties: JSON.stringify(LIVE) },
          });
        default:
          return Promise.resolve({});
      }
    });
  });

  it('sends the Variables change with the empty trigger lists removed, in one UpdateResource', async () => {
    await new CloudControlProvider().update(
      'Trig1',
      'p1',
      TYPE,
      { ...TEMPLATE, Variables: [{ Name: 'V1', DefaultValue: 'y' }] },
      TEMPLATE
    );
    const [patch, ...rest] = sentPatches();
    expect(rest).toEqual([]);
    expect(patch).toContainEqual(REMOVE_PULL_REQUEST);
    expect(patch).toContainEqual(REMOVE_EXCLUDES);
    expect(patch!.filter((op) => op.path.startsWith('/Triggers'))).toHaveLength(2);
  });

  it('does the same for drift --revert, whose desired bag is the read-back', async () => {
    await new CloudControlProvider().update(
      'Trig1',
      'p1',
      TYPE,
      LIVE,
      { ...LIVE, Variables: [{ Name: 'V1', DefaultValue: 'z' }] },
      { desiredFromAwsReadback: true }
    );
    const [patch] = sentPatches();
    expect(patch).toContainEqual(REMOVE_PULL_REQUEST);
    expect(patch).toContainEqual(REMOVE_EXCLUDES);
  });
});
