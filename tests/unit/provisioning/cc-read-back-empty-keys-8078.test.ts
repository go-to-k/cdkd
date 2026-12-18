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
  clearRemovableMembersCache,
  removableMembersOf,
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
// The registry schema's shape for the paths these tests touch (trimmed from
// AWS::CodePipeline::Pipeline's: GitConfiguration requires SourceActionName).
const PIPELINE_SCHEMA = {
  properties: {
    Name: { type: 'string' },
    PipelineType: { type: 'string' },
    Variables: { type: 'array', items: { $ref: '#/definitions/VariableDeclaration' } },
    Triggers: { type: 'array', items: { $ref: '#/definitions/PipelineTriggerDeclaration' } },
    Labels: { type: 'array', items: { type: 'string' } },
    Description: { type: 'string' },
  },
  definitions: {
    VariableDeclaration: {
      type: 'object',
      properties: { Name: { type: 'string' }, DefaultValue: { type: 'string' } },
      required: ['Name'],
    },
    PipelineTriggerDeclaration: {
      type: 'object',
      properties: {
        ProviderType: { type: 'string' },
        GitConfiguration: { $ref: '#/definitions/GitConfiguration' },
      },
      required: ['ProviderType'],
    },
    GitConfiguration: {
      type: 'object',
      properties: {
        SourceActionName: { type: 'string' },
        Push: { type: 'array', items: { $ref: '#/definitions/GitPushFilter' } },
        PullRequest: { type: 'array', items: { type: 'object' } },
      },
      required: ['SourceActionName'],
    },
    GitPushFilter: {
      type: 'object',
      properties: { Branches: { $ref: '#/definitions/GitBranchFilterCriteria' } },
    },
    GitBranchFilterCriteria: {
      type: 'object',
      properties: {
        Includes: { type: 'array', items: { type: 'string' } },
        Excludes: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  readOnlyProperties: ['/properties/Version'],
  createOnlyProperties: ['/properties/Name'],
};
const REMOVABLE = removableMembersOf(PIPELINE_SCHEMA);
const ALL = (): boolean => true;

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
    expect(withUndeclaredEmptyMembersRemoved([CHANGE], TEMPLATE, LIVE, REMOVABLE)).toEqual([
      CHANGE,
      REMOVE_PULL_REQUEST,
      REMOVE_EXCLUDES,
    ]);
  });

  it('removes them when the template declares no Triggers at all (AWS added a default trigger)', () => {
    const { Triggers: _t, ...noTriggers } = TEMPLATE;
    expect(withUndeclaredEmptyMembersRemoved([CHANGE], noTriggers, LIVE, REMOVABLE)).toEqual([
      CHANGE,
      REMOVE_PULL_REQUEST,
      REMOVE_EXCLUDES,
    ]);
  });

  it('removes them when the desired bag is the read-back holding the same empties (drift --revert)', () => {
    expect(withUndeclaredEmptyMembersRemoved([CHANGE], LIVE, LIVE, REMOVABLE, true)).toEqual([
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
    expect(withUndeclaredEmptyMembersRemoved([CHANGE], declared, LIVE, REMOVABLE)).toEqual([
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
    expect(withUndeclaredEmptyMembersRemoved([triggersOp], TEMPLATE, LIVE, REMOVABLE)).toEqual([triggersOp]);
    // An op below an empty member: the member is not "not set" any more.
    const below: JsonPatchOp = { op: 'add', path: '/Triggers/0/GitConfiguration/PullRequest/0', value: {} };
    expect(withUndeclaredEmptyMembersRemoved([below], TEMPLATE, LIVE, REMOVABLE)).toEqual([below, REMOVE_EXCLUDES]);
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
    expect(withUndeclaredEmptyMembersRemoved(toEmpty, desired, live, REMOVABLE)).toEqual(toEmpty);
  });

  it('never removes a map entry, a required member, or a create-only / read-only path (schema guard)', () => {
    const schema = {
      properties: {
        Other: { type: 'integer' },
        // A Keyspaces table reads back `ClusteringKeyColumns: []` (create-only);
        // removing it is refused: "createOnlyProperties
        // [/properties/ClusteringKeyColumns] cannot be updated" (measured).
        ClusteringKeyColumns: { type: 'array', items: { type: 'object' } },
        Tags: { type: 'array', items: { $ref: '#/definitions/Tag' } },
        DefaultArguments: { type: 'object', patternProperties: { '.*': { type: 'string' } } },
        Env: { type: 'object', additionalProperties: { type: 'string' } },
        Rules: { type: 'array', items: { $ref: '#/definitions/Rule' } },
        Notes: { type: 'string' },
        Either: { oneOf: [{ type: 'string' }, { type: 'array' }] },
      },
      definitions: {
        Tag: {
          type: 'object',
          properties: { Key: { type: 'string' }, Value: { type: 'string' } },
          required: ['Key', 'Value'],
        },
        Rule: {
          type: 'object',
          properties: { Id: { type: 'string' }, Arn: { type: 'string' }, Names: { type: 'array' } },
        },
      },
      createOnlyProperties: ['/properties/ClusteringKeyColumns'],
      readOnlyProperties: ['/properties/Rules/*/Arn'],
    };
    const live = {
      Other: 1,
      ClusteringKeyColumns: [],
      Tags: [{ Key: 'flag', Value: '' }],
      DefaultArguments: { '--enable-metrics': '' },
      Env: { EMPTY: '' },
      Rules: [{ Id: 'r', Arn: '', Names: [] }],
      Notes: '',
      Either: '',
      Unknown: [],
    };
    const patch: JsonPatchOp[] = [{ op: 'replace', path: '/Other', value: 2 }];
    // Only the optional, schema-named members go; the declared tag and map
    // entries stay even though the desired bag holds them (a deploy and a revert).
    for (const [desired, readBack] of [
      [{ Other: 2 }, false],
      [{ ...live, Other: 2 }, true],
    ] as const) {
      expect(
        withUndeclaredEmptyMembersRemoved(patch, desired, live, removableMembersOf(schema), readBack)
      ).toEqual([...patch, { op: 'remove', path: '/Rules/0/Names' }, { op: 'remove', path: '/Notes' }]);
    }
  });

  it('on a deploy sends an empty value the template declares; on a revert treats it as the read-back', () => {
    // CloudFormation sends a declared `""` / `[]`; only the read-back bag of a
    // drift --revert carries an equal empty value that is not the user's.
    const live = { Other: 1, Notes: '', Labels: [] };
    const desired = { Other: 2, Notes: '', Labels: [] };
    const patch: JsonPatchOp[] = [{ op: 'replace', path: '/Other', value: 2 }];
    expect(withUndeclaredEmptyMembersRemoved(patch, desired, live, ALL)).toEqual(patch);
    expect(withUndeclaredEmptyMembersRemoved(patch, desired, live, ALL, true)).toEqual([
      ...patch,
      { op: 'remove', path: '/Notes' },
      { op: 'remove', path: '/Labels' },
    ]);
  });

  it('the send wrapper removes nothing without a type or schema, and looks the schema up only when needed', async () => {
    const live = { Other: 1, Tags: [] };
    const patch: JsonPatchOp[] = [{ op: 'replace', path: '/Other', value: 2 }];
    const sends: Array<readonly JsonPatchOp[]> = [];
    const send = (ops: readonly JsonPatchOp[]) => {
      sends.push(ops);
      return Promise.resolve('ok');
    };
    await sendWithEmptyKeyRetry({ patch, desired: {}, send, readLiveModel: () => Promise.resolve(live), onRetry: vi.fn() });
    const lookup = vi.fn().mockResolvedValue(ALL);
    await sendWithEmptyKeyRetry({
      patch,
      desired: {},
      send,
      readLiveModel: () => Promise.resolve({ Other: 1 }),
      removable: lookup,
      onRetry: vi.fn(),
    });
    // A schema that could not be read removes nothing either.
    await sendWithEmptyKeyRetry({
      patch,
      desired: {},
      send,
      readLiveModel: () => Promise.resolve(live),
      removable: () => Promise.resolve(undefined),
      onRetry: vi.fn(),
    });
    expect(sends).toEqual([patch, patch, patch]);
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
    expect(withUndeclaredEmptyMembersRemoved(patch, { Other: 2 }, live, ALL)).toEqual(patch);
  });

  it('removes an empty string member as well as a list, at the top level too', () => {
    const patch: JsonPatchOp[] = [{ op: 'replace', path: '/Other', value: 2 }];
    expect(
      withUndeclaredEmptyMembersRemoved(patch, { Other: 2 }, { Other: 1, Name: '', Tags: [] }, ALL)
    ).toEqual([...patch, { op: 'remove', path: '/Name' }, { op: 'remove', path: '/Tags' }]);
  });

  it('escapes a key holding "/" or "~" in the pointer it removes', () => {
    const patch: JsonPatchOp[] = [{ op: 'replace', path: '/Other', value: 2 }];
    expect(
      withUndeclaredEmptyMembersRemoved(patch, { Other: 2 }, { Other: 1, Map: { 'a/b~c': [], Kept: 1 } }, ALL)
    ).toEqual([...patch, { op: 'remove', path: '/Map/a~1b~0c' }]);
  });

  it('returns the patch unchanged without a live model or with an unparseable op', () => {
    expect(withUndeclaredEmptyMembersRemoved([CHANGE], TEMPLATE, undefined, ALL)).toEqual([CHANGE]);
    const odd: JsonPatchOp[] = [{ op: 'move', path: '/A', from: '/B' } as unknown as JsonPatchOp];
    expect(withUndeclaredEmptyMembersRemoved(odd, {}, { Tags: [] }, ALL)).toEqual(odd);
    expect(withUndeclaredEmptyMembersRemoved([], {}, { Tags: [] }, ALL)).toEqual([]);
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
    clearRemovableMembersCache();
    mockCloudFormationSend.mockResolvedValue({ Schema: JSON.stringify(PIPELINE_SCHEMA) });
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
