import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const child = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(() => child),
  };
  return { getLogger: () => child };
});

import { getLogger } from '../../../src/utils/logger.js';
import {
  readModelSchemaOf,
  unsetMembersNamedIn,
} from '../../../src/provisioning/cc-read-model-refusals.js';
import {
  firstRefusalBehind,
  readModelReconcilingSend,
} from '../../../src/provisioning/cloud-control/read-model-reconcile.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

type Bag = Record<string, unknown>;

/** AWS's refusals as measured on us-east-1. */
const validation = (text: string): Error =>
  Object.assign(new Error(text), {
    name: 'ValidationException',
    $metadata: { httpStatusCode: 400 },
  });
const failed = (text: string, ccErrorCode = 'InvalidRequest'): Error =>
  Object.assign(new Error(`UPDATE failed for R: ${text}`), {
    name: 'CloudControlOperationFailedError',
    ccOperation: 'UPDATE',
    ccErrorCode,
  });
const SYSTEM_TAGS = 'aws: prefixed tag key names are not allowed for external use.';
const INCOMPLETE = `Model validation failed (#/CodeReviewSettings: required key [ControlsScanning] not found
#/CodeReviewSettings: required key [GeneralPurposeScanning] not found)`;

async function drive(args: {
  type?: string | undefined;
  schema?: Bag | undefined;
  live: Bag | undefined;
  desired?: Bag;
  previous?: Bag;
  patch: JsonPatchOp[];
  errors?: Error[];
  owner?: object;
}) {
  const sent: JsonPatchOp[][] = [];
  const reads = vi.fn(() => Promise.resolve(structuredClone(args.live)));
  const type = 'type' in args ? args.type : 'AWS::Test::Type';
  const lookup = vi.fn(() =>
    Promise.resolve(args.schema && readModelSchemaOf(type ?? 'AWS::Test::Type', args.schema))
  );
  const send = readModelReconcilingSend({
    resourceType: type,
    desired: args.desired ?? {},
    previous: args.previous ?? {},
    readLiveModel: reads,
    requireModel: (purpose) => Promise.reject(new Error(`unreadable: ${purpose}`)),
    owner: args.owner ?? {},
    schema: lookup,
    send: (patch) => {
      sent.push([...patch]);
      const error = args.errors?.[sent.length - 1];
      return error === undefined ? Promise.resolve('done') : Promise.reject(error);
    },
  });
  const outcome = await send(args.patch).catch((error: unknown) => error);
  return { sent, outcome, reads, lookup };
}

const DESCRIBE: JsonPatchOp = { op: 'add', path: '/Description', value: 'd2' };
const REVIEW_SCHEMA: Bag = {
  properties: {
    Description: { type: 'string' },
    CodeReviewSettings: { $ref: '#/definitions/Review' },
    Tags: { type: 'array' },
  },
  definitions: {
    Review: {
      type: 'object',
      properties: { ControlsScanning: { type: 'boolean' }, GeneralPurposeScanning: {} },
      required: ['ControlsScanning', 'GeneralPurposeScanning'],
    },
  },
};

beforeEach(() => vi.clearAllMocks());

describe('an ordinary update is sent as it is', () => {
  it('adds no read, no schema lookup and no op when AWS accepts the patch', async () => {
    const live = { Description: 'd1', CodeReviewSettings: {}, Tags: [{ Key: 'aws:x', Value: '1' }] };
    const { sent, outcome, reads, lookup } = await drive({ live, patch: [DESCRIBE] });
    expect(outcome).toBe('done');
    expect(sent).toEqual([[DESCRIBE]]);
    expect(reads).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('does nothing without a resource type (drift --revert)', async () => {
    const error = validation(INCOMPLETE);
    const { sent, outcome } = await drive({
      type: undefined,
      schema: REVIEW_SCHEMA,
      live: { CodeReviewSettings: {} },
      patch: [DESCRIBE],
      errors: [error],
    });
    expect(outcome).toBe(error);
    expect(sent).toHaveLength(1);
  });
});

describe('an unset member the read model spells empty', () => {
  const live = { Description: 'd1', CodeReviewSettings: {} };
  const removal: JsonPatchOp = { op: 'remove', path: '/CodeReviewSettings' };

  it('is left out after the refusal that names it', async () => {
    const { sent, outcome } = await drive({
      schema: REVIEW_SCHEMA,
      live,
      patch: [DESCRIBE],
      errors: [validation(INCOMPLETE)],
    });
    expect(outcome).toBe('done');
    expect(sent).toEqual([[DESCRIBE], [DESCRIBE, removal]]);
  });

  it('is left out where a map key leads to it, with several refused at once', async () => {
    const unset = { Scope: 'ENTITY', RequiredProperties: [] };
    const functions = { pf: unset, f1: unset };
    const { sent, outcome } = await drive({
      schema: { properties: { Functions: { type: 'object' } } },
      live: { Functions: functions },
      desired: { Functions: { f1: { Scope: 'ENTITY' } } },
      patch: [DESCRIBE],
      errors: [
        validation(
          'Model validation failed (#/Functions/pf/RequiredProperties: expected minimum item count: 1, found: 0\n#/Functions/f1/RequiredProperties: expected minimum item count: 1, found: 0)'
        ),
      ],
    });
    expect(outcome).toBe('done');
    expect(sent[1]).toEqual([
      DESCRIBE,
      { op: 'remove', path: '/Functions/pf/RequiredProperties' },
      { op: 'remove', path: '/Functions/f1/RequiredProperties' },
    ]);
  });

  it('starts a later send of the same update corrected', async () => {
    const owner = {};
    const args = { schema: REVIEW_SCHEMA, live, patch: [DESCRIBE], owner };
    await drive({ ...args, errors: [validation(INCOMPLETE)] });
    const again = await drive(args);
    expect(again.sent).toEqual([[DESCRIBE, removal]]);
  });

  it.each([
    ['declared by the template', { desired: { CodeReviewSettings: {} } }],
    ['holding a value', { live: { CodeReviewSettings: { ControlsScanning: true } } }],
    ['written by the patch', { patch: [{ op: 'add', path: '/CodeReviewSettings', value: {} }] }],
    ['at a create-only path', { fixed: { createOnlyProperties: ['/properties/CodeReviewSettings'] } }],
    [
      'above a create-only path',
      { fixed: { createOnlyProperties: ['/properties/CodeReviewSettings/ControlsScanning'] } },
    ],
    ['at a read-only path', { fixed: { readOnlyProperties: ['/properties/CodeReviewSettings'] } }],
    ['of a type whose schema cannot be read', { schema: undefined }],
  ])('stays when it is %s', async (_label, over) => {
    const { fixed, ...rest } = over as { fixed?: Bag } & Partial<Parameters<typeof drive>[0]>;
    const error = validation(INCOMPLETE);
    const { sent, outcome } = await drive({
      schema: { ...REVIEW_SCHEMA, ...fixed },
      live,
      patch: [DESCRIBE],
      errors: [error],
      ...rest,
    });
    expect(outcome).toBe(error);
    expect(sent).toHaveLength(1);
  });

  it('goes with the parent it would leave empty', async () => {
    const { sent } = await drive({
      schema: { properties: { A: {} } },
      live: { A: { B: {} } },
      patch: [DESCRIBE],
      errors: [validation('Model validation failed (#/A/B: required key [C] not found)')],
    });
    expect(sent[1]).toEqual([DESCRIBE, { op: 'remove', path: '/A' }]);
  });

  it.each<[string, { desired?: Bag; readOnly?: string; op?: JsonPatchOp }, string[]]>([
    ['nothing else holds it', {}, ['/A']],
    ['the template declares the parent', { desired: { A: {} } }, ['/A/B']],
    ['the parent is over a create-only path', { readOnly: '/properties/A/D' }, ['/A/B']],
    [
      'the patch writes under the parent',
      { op: { op: 'remove', path: '/A/D' } },
      ['/A/D', '/A/B'],
    ],
  ])('leaves an emptied parent alone unless it is AWS-only: %s', async (_, when, paths) => {
    const { sent } = await drive({
      schema: { properties: { A: {} }, createOnlyProperties: when.readOnly ? [when.readOnly] : [] },
      live: { A: { B: {}, ...(when.op && { D: 'x' }) } },
      desired: when.desired ?? {},
      patch: [DESCRIBE, ...(when.op ? [when.op] : [])],
      errors: [validation('Model validation failed (#/A/B: required key [X] not found)')],
    });
    expect(sent[1]!.slice(1).map((op) => op.path)).toEqual(paths);
  });

  it('climbs through every parent it empties', async () => {
    const { sent } = await drive({
      schema: { properties: { A: {} } },
      live: { A: { B: { C: { D: {} } } }, Z: 1 },
      patch: [DESCRIBE],
      errors: [validation('Model validation failed (#/A/B/C/D: required key [X] not found)')],
    });
    expect(sent[1]).toEqual([DESCRIBE, { op: 'remove', path: '/A' }]);
  });

  it('goes with the parent when several refused members were all it held', async () => {
    const { sent } = await drive({
      schema: { properties: { A: {} } },
      live: { A: { B: {}, C: {} } },
      patch: [DESCRIBE],
      errors: [
        validation(
          'Model validation failed (#/A/B: required key [X] not found\n#/A/C: required key [X] not found)'
        ),
      ],
    });
    expect(sent[1]).toEqual([DESCRIBE, { op: 'remove', path: '/A' }]);
  });

  it('leaves a lone empty value to its own retry, and a root key to the absent-key one', () => {
    expect(
      unsetMembersNamedIn('Model validation failed (#/A: expected minLength: 1, actual: 0)')
    ).toEqual([]);
    expect(unsetMembersNamedIn('Model validation failed (#: required key [A] not found)')).toEqual([]);
    expect(unsetMembersNamedIn('(#/A/0/B: required key [C] not found)')).toEqual([]);
  });

  it('keeps the first refusal behind every later error of the same update', async () => {
    const owner = {};
    const args = { schema: REVIEW_SCHEMA, live, patch: [DESCRIBE], owner };
    await drive({ ...args, errors: [validation(INCOMPLETE), validation('ExtraConfig is invalid')] });
    const third = validation('third');
    await drive({ ...args, errors: [third] });
    expect(firstRefusalBehind(third)).toBe(INCOMPLETE);
    await drive(args);
    const later = validation('later');
    await drive({ ...args, errors: [later] });
    expect(firstRefusalBehind(later)).toBeUndefined();
  });

  it('propagates the refusal of the corrected send, and never repeats the same patch', async () => {
    const second = validation(INCOMPLETE);
    const { sent, outcome } = await drive({
      schema: REVIEW_SCHEMA,
      live,
      patch: [DESCRIBE],
      errors: [validation(INCOMPLETE), second],
    });
    expect(outcome).toBe(second);
    expect(sent).toHaveLength(2);
  });
});

describe('a tag change on a resource that holds aws: tags', () => {
  const schema: Bag = { properties: { Tags: { type: 'array' } } };
  const system = { Key: 'aws:cloudformation:stack-name', Value: 'S' };
  const live = { Tags: [{ Key: 'a', Value: 'b' }, system] };

  it.each([
    ['a removed Tags', { op: 'remove', path: '/Tags' }, [system]],
    [
      'a changed list',
      { op: 'add', path: '/Tags', value: [{ Key: 'a', Value: 'c' }] },
      [{ Key: 'a', Value: 'c' }, system],
    ],
  ])('carries them over after the refusal: %s', async (_label, op, value) => {
    for (const error of [validation(SYSTEM_TAGS), failed(SYSTEM_TAGS)]) {
      const patch = [DESCRIBE, op as JsonPatchOp];
      const { sent, outcome } = await drive({ schema, live, patch, errors: [error] });
      expect(outcome).toBe('done');
      expect(sent).toEqual([patch, [DESCRIBE, { op: 'add', path: '/Tags', value }]]);
    }
  });

  it('carries them over in a map, under the property the schema names', async () => {
    const { sent } = await drive({
      schema: { properties: { TagMap: {} }, tagging: { tagProperty: '/properties/TagMap' } },
      live: { TagMap: { a: 'b', 'aws:x': '1' } },
      patch: [{ op: 'add', path: '/TagMap', value: { a: 'c' } }],
      errors: [validation(SYSTEM_TAGS)],
    });
    expect(sent[1]).toEqual([{ op: 'add', path: '/TagMap', value: { a: 'c', 'aws:x': '1' } }]);
  });

  it.each([
    ['no aws: tag is held', { live: { Tags: [{ Key: 'a', Value: 'b' }] } }],
    ['the patch leaves the tags alone', { patch: [DESCRIBE] }],
    ['the refusal is a denial', { error: failed(SYSTEM_TAGS, 'AccessDenied') }],
    ['the refusal says something else', { error: failed('Tag quota exceeded') }],
  ])('propagates the refusal when %s', async (_label, over) => {
    const { error = failed(SYSTEM_TAGS), ...rest } = over as { error?: Error } & Partial<
      Parameters<typeof drive>[0]
    >;
    const patch: JsonPatchOp[] = [{ op: 'remove', path: '/Tags' }];
    const { sent, outcome } = await drive({ schema, live, patch, errors: [error], ...rest });
    expect(outcome).toBe(error);
    expect(sent).toHaveLength(1);
  });

  it('makes both corrections when AWS refuses one after the other, and logs no value', async () => {
    const secret = 'cdkd-8873-secret-value';
    const { sent, outcome } = await drive({
      schema: REVIEW_SCHEMA,
      live: { CodeReviewSettings: {}, Tags: [{ Key: 'aws:x', Value: secret }] },
      patch: [{ op: 'add', path: '/Tags', value: [{ Key: 'k', Value: secret }] }],
      errors: [validation(INCOMPLETE), failed(SYSTEM_TAGS)],
    });
    expect(outcome).toBe('done');
    expect(sent).toHaveLength(3);
    expect(sent[2]!.map((op) => op.path).sort()).toEqual(['/CodeReviewSettings', '/Tags']);
    const lines = JSON.stringify(vi.mocked(getLogger().debug).mock.calls);
    expect(lines).toContain('/CodeReviewSettings');
    expect(lines).not.toContain(secret);
  });
});

describe('measured rows act on the first send', () => {
  const NODES = 'AWS::EKS::Nodegroup';
  const nodes = { Version: '1.35', ReleaseVersion: '1.35.11-20261216', Labels: {} };
  const dropRelease: JsonPatchOp = { op: 'remove', path: '/ReleaseVersion' };
  const upgrade: JsonPatchOp = { op: 'add', path: '/Version', value: '1.36' };

  it.each([
    ['a Version upgrade', { Version: '1.36' }, upgrade],
    ['a removed Version', {}, { op: 'remove', path: '/Version' }],
  ])('EKS node group, %s: the read-back release is left out', async (_label, desired, op) => {
    const { sent } = await drive({
      type: NODES,
      live: nodes,
      desired,
      previous: { Version: '1.35' },
      patch: [op as JsonPatchOp],
    });
    expect(sent).toEqual([[op, dropRelease]]);
  });

  it.each([
    [
      'written by the patch',
      { Version: '1.36' },
      [upgrade, { op: 'add', path: '/ReleaseVersion', value: '1.36.7-20261216' }],
      nodes,
    ],
    ['beside an unchanged Version', { Version: '1.35' }, [DESCRIBE], nodes],
    ['when AWS already runs the Version', { Version: '1.36' }, [upgrade], { ...nodes, Version: '1.36' }],
    ['when AWS reads none back', { Version: '1.36' }, [upgrade], { Version: '1.35' }],
  ])('EKS node group: ReleaseVersion is sent as it is %s', async (_label, desired, patch, live) => {
    const { sent } = await drive({ type: NODES, live, desired, patch: patch as JsonPatchOp[] });
    expect(sent).toEqual([patch]);
  });

  it.each(['1.35', '1.36'])(
    'EKS node group at %s: a declared release the patch omits is sent as declared',
    async (Version) => {
      const { sent } = await drive({
        type: NODES,
        live: { ...nodes, Version },
        desired: { Version: '1.36', ReleaseVersion: '1.36.7-20261216' },
        patch: [upgrade],
      });
      expect(sent).toEqual([
        [upgrade, { op: 'add', path: '/ReleaseVersion', value: '1.36.7-20261216' }],
      ]);
    }
  );

  it('reports the refusal, not an unsent update, when the model is lost after a send', async () => {
    const owner = {};
    const refused = validation('Taints cannot be removed');
    const args = { type: NODES, patch: [upgrade], owner };
    await drive({ ...args, live: nodes, errors: [refused] });
    const again = await drive({ ...args, live: undefined });
    expect(again.sent).toEqual([]);
    expect(again.outcome).toBe(refused);
  });

  it('sends nothing when the model a row needs cannot be read, and the rest as it is', async () => {
    const blind = await drive({ type: NODES, live: undefined, patch: [upgrade] });
    expect(blind.sent).toEqual([]);
    expect((blind.outcome as Error).message).toBe('unreadable: move ReleaseVersion with Version');
    const release: JsonPatchOp = { op: 'add', path: '/ReleaseVersion', value: '1.36.7-20261216' };
    const whole = await drive({ type: NODES, live: undefined, patch: [upgrade, release] });
    expect(whole.sent).toEqual([[upgrade, release]]);
    const runtime: JsonPatchOp[] = [
      { op: 'remove', path: '/ProtocolConfiguration' },
      { op: 'add', path: '/HooksConfiguration/Build/Warmup/Action/HttpPost/Port', value: 8080 },
    ];
    const RUNTIME = 'AWS::BedrockAgentCore::Runtime';
    const selfContained = await drive({ type: RUNTIME, live: undefined, patch: runtime });
    expect(selfContained.sent).toEqual([runtime]);
    const derived = await drive({ type: RUNTIME, live: undefined, patch: [runtime[0]!] });
    expect(derived.sent).toEqual([]);
    const other = await drive({ type: NODES, live: undefined, patch: [DESCRIBE] });
    expect(other.sent).toEqual([[DESCRIBE]]);
    const TWIN = 'AWS::IoTTwinMaker::ComponentType';
    const plain = await drive({ type: TWIN, live: undefined, patch: [DESCRIBE] });
    expect(plain.sent).toEqual([[DESCRIBE]]);
    const child = await drive({
      type: TWIN,
      live: undefined,
      previous: { ExtendsFrom: ['parent'] },
      patch: [DESCRIBE],
    });
    expect(child.sent).toEqual([]);
  });

  it('AgentCore runtime: the hook port AWS derived goes with a changed protocol', async () => {
    const hooks = (port?: number): Bag => ({
      Build: { Warmup: { Action: { HttpPost: { Path: '/w', ...(port && { Port: port }) } } } },
    });
    const patch: JsonPatchOp[] = [{ op: 'remove', path: '/ProtocolConfiguration' }];
    const args = {
      type: 'AWS::BedrockAgentCore::Runtime',
      live: { ProtocolConfiguration: 'MCP', HooksConfiguration: hooks(8000) },
      patch,
    };
    const { sent } = await drive({ ...args, desired: { HooksConfiguration: hooks() } });
    expect(sent[0]).toEqual([
      ...patch,
      { op: 'remove', path: '/HooksConfiguration/Build/Warmup/Action/HttpPost/Port' },
    ]);
    const declared = await drive({ ...args, desired: { HooksConfiguration: hooks(8000) } });
    expect(declared.sent[0]).toEqual(patch);
  });

  describe('proxy attributes', () => {
    const type = 'AWS::ElasticLoadBalancingProxy::Proxy';
    const waf = { Key: 'waf.web_acl_arn', Value: '' };
    const level = (Value: string) => ({ Key: 'envoy.log_level', Value });
    const live = { Attributes: [waf, level('error')] };
    const previous = { Attributes: [level('error')] };

    it.each([
      ['a removed list', {}, { op: 'remove', path: '/Attributes' }, [waf]],
      [
        'a changed value',
        { Attributes: [level('info')] },
        { op: 'add', path: '/Attributes', value: [level('info')] },
        [waf, level('info')],
      ],
    ])('%s drops only what the template dropped', async (_label, desired, op, value) => {
      const { sent } = await drive({ type, live, desired, previous, patch: [op as JsonPatchOp] });
      expect(sent).toEqual([[{ op: 'add', path: '/Attributes', value }]]);
    });

    it('keeps the attribute AWS refuses to reset when the record is its own full list', async () => {
      const error = failed(
        'Cannot remove proxy attribute(s) [waf.web_acl_arn] because the service does not expose a default value to reset them to. Keep them in the template.'
      );
      const patch: JsonPatchOp[] = [{ op: 'remove', path: '/Attributes' }];
      const { sent, outcome } = await drive({
        type,
        live,
        desired: {},
        previous: live,
        patch,
        errors: [error],
      });
      expect(outcome).toBe('done');
      expect(sent).toEqual([
        [{ op: 'add', path: '/Attributes', value: [] }],
        [{ op: 'add', path: '/Attributes', value: [waf] }],
      ]);
    });

    it.each([
      ['dropped by the template', { previous: { Attributes: [{ ...waf, Value: 'arn:x' }] } }],
      ['in a record that is AWS\'s own full list', { previous: undefined }],
    ])('refuses to keep a set attribute %s', async (_label, over) => {
      const held = { Attributes: [{ ...waf, Value: 'arn:x' }, level('error')] };
      const error = failed('Cannot remove proxy attribute(s) [waf.web_acl_arn] because ...');
      const { sent, outcome } = await drive({
        type,
        live: held,
        desired: {},
        previous: over.previous ?? held,
        patch: [{ op: 'remove', path: '/Attributes' }],
        errors: [error],
      });
      expect(outcome).toBe(error);
      expect(sent).toHaveLength(1);
    });

    it('a tag change sends no attributes', async () => {
      const patch: JsonPatchOp[] = [{ op: 'remove', path: '/Tags' }];
      const { sent } = await drive({ type, live, desired: previous, previous, patch });
      expect(sent).toEqual([patch]);
    });
  });

  describe('TwinMaker inherited definitions', () => {
    const type = 'AWS::IoTTwinMaker::ComponentType';
    const live = {
      ExtendsFrom: ['parent'],
      PropertyDefinitions: { inherited: { DataType: {} }, own: { DataType: {} } },
      PropertyGroups: { group: { PropertyNames: ['inherited'] } },
      Functions: { f: { RequiredProperties: [] } },
    };
    const own = { PropertyDefinitions: { own: { DataType: {} } } };
    const cleaned: JsonPatchOp[] = [
      { op: 'remove', path: '/Functions' },
      { op: 'remove', path: '/PropertyDefinitions/inherited' },
      { op: 'remove', path: '/PropertyGroups' },
    ];

    it('are left out of an update that keeps ExtendsFrom, and of one that drops it', async () => {
      const kept = await drive({
        type,
        live,
        desired: { ...own, ExtendsFrom: ['parent'] },
        // Beneath a member that goes away, so it must go first.
        patch: [DESCRIBE, { op: 'remove', path: '/Functions/f/RequiredProperties' }],
      });
      expect(kept.sent).toEqual([[DESCRIBE, ...cleaned]]);
      const drop: JsonPatchOp = { op: 'remove', path: '/ExtendsFrom' };
      const dropped = await drive({ type, live, desired: own, patch: [drop] });
      expect(dropped.sent).toEqual([[drop, ...cleaned]]);
    });

    it('keep a map the template declares empty, and act when ExtendsFrom is new', async () => {
      const { sent } = await drive({
        type,
        live: { PropertyDefinitions: { inherited: {} } },
        desired: { PropertyDefinitions: {}, ExtendsFrom: ['parent'] },
        patch: [DESCRIBE],
      });
      expect(sent).toEqual([[DESCRIBE, { op: 'remove', path: '/PropertyDefinitions/inherited' }]]);
    });

    it('stay when the type extends nothing', async () => {
      const { sent } = await drive({
        type,
        live: { ...live, ExtendsFrom: [] },
        desired: own,
        patch: [DESCRIBE],
      });
      expect(sent).toEqual([[DESCRIBE]]);
    });
  });

  describe('TwinMaker tags of a component type an entity uses', () => {
    const type = 'AWS::IoTTwinMaker::ComponentType';
    const tag: JsonPatchOp = { op: 'add', path: '/Tags', value: { a: '2' } };
    const flags = {
      IsExternalId: false,
      IsStoredExternally: false,
      IsTimeSeries: false,
      IsRequiredInEntity: false,
      Configurations: {},
    };
    const text = { DataType: { Type: 'STRING' } };
    const textRead = { ...flags, DataType: { Type: 'STRING', AllowedValues: [] } };
    const listed = {
      DataType: { Type: 'LIST', NestedType: { Type: 'INTEGER' } },
      DefaultValue: { ListValue: [{ IntegerValue: 1 }] },
    };
    const listedRead = {
      ...flags,
      DataType: {
        Type: 'LIST',
        AllowedValues: [],
        NestedType: { Type: 'INTEGER', AllowedValues: [] },
      },
      DefaultValue: { ListValue: [{ IntegerValue: 1, ListValue: [], MapValue: {} }], MapValue: {} },
    };
    const groups = { g: { GroupType: 'TABULAR', PropertyNames: ['p'] } };
    const desired = { PropertyDefinitions: { p: text, q: listed }, PropertyGroups: groups };
    const live = {
      ExtendsFrom: [],
      PropertyGroups: groups,
      Functions: {},
      PropertyDefinitions: { p: textRead, q: listedRead },
      CompositeComponentTypes: {},
      IsSingleton: false,
    };
    const emptied = ['CompositeComponentTypes', 'ExtendsFrom', 'Functions', 'IsSingleton'].map(
      (key): JsonPatchOp => ({ op: 'remove', path: `/${key}` })
    );
    const declared: JsonPatchOp = {
      op: 'replace',
      path: '/PropertyDefinitions',
      value: desired.PropertyDefinitions,
    };

    it.each([
      ['on its own', [tag]],
      ['beside cdkd\'s removal of an empty member', [tag, { op: 'remove', path: '/ExtendsFrom' }]],
    ])('go out with the definitions as declared, %s', async (_label, patch) => {
      const { sent } = await drive({ type, live, desired, patch: patch as JsonPatchOp[] });
      expect(sent[0]).toHaveLength(emptied.length + 2);
      expect(sent[0]).toEqual(expect.arrayContaining([tag, ...emptied, declared]));
    });

    it('of a child leave the inherited definitions out as well', async () => {
      const own = { ExtendsFrom: ['parent'], PropertyDefinitions: { own: text } };
      const { sent } = await drive({
        type,
        live: {
          ...live,
          ExtendsFrom: ['parent'],
          PropertyDefinitions: { p: textRead, own: textRead },
        },
        desired: own,
        patch: [tag],
      });
      expect(sent[0]).toHaveLength(6);
      expect(sent[0]).toEqual(
        expect.arrayContaining([
          tag,
          { op: 'remove', path: '/Functions' },
          { op: 'remove', path: '/PropertyGroups' },
          { op: 'remove', path: '/CompositeComponentTypes' },
          { op: 'remove', path: '/IsSingleton' },
          { op: 'replace', path: '/PropertyDefinitions', value: own.PropertyDefinitions },
        ])
      );
    });

    it('keep a definition changed outside the template', async () => {
      const outside = {
        ...live,
        IsSingleton: true,
        PropertyDefinitions: { p: textRead, q: { ...listedRead, IsTimeSeries: true } },
      };
      const { sent } = await drive({ type, live: outside, desired, patch: [tag] });
      expect(sent).toEqual([[tag, ...emptied.slice(0, 3)]]);
    });

    it.each([
      ['false', { BooleanValue: false }],
      ['an empty list', { ListValue: [] }],
      ['an empty map', { MapValue: {} }],
    ])('keep a default value of %s set outside the template', async (_label, DefaultValue) => {
      const flag = { ...textRead, DefaultValue };
      const outside = { ...live, PropertyDefinitions: { p: flag, q: listedRead } };
      const { sent } = await drive({ type, live: outside, desired, patch: [tag] });
      expect(sent).toEqual([[tag, ...emptied]]);
    });

    it.each([
      ['a definition', { op: 'add', path: '/PropertyDefinitions/r', value: text }],
      ['the description', DESCRIBE],
    ])('stay as they are when the update changes %s', async (_label, op) => {
      const change = op as JsonPatchOp;
      const { sent } = await drive({ type, live, desired, patch: [tag, change] });
      expect(sent).toEqual([[tag, change]]);
    });

    it('are not changed without the live model', async () => {
      const { sent, outcome } = await drive({ type, live: undefined, desired, patch: [tag] });
      expect(sent).toEqual([]);
      expect((outcome as Error).message).toContain('send the definitions as the template declares');
    });
  });

  it('EC2 route: the GatewayId alias of a VPC endpoint goes with a new target', async () => {
    const type = 'AWS::EC2::Route';
    const moved: JsonPatchOp[] = [
      { op: 'remove', path: '/VpcEndpointId' },
      { op: 'add', path: '/NetworkInterfaceId', value: 'eni-1' },
    ];
    const live = { VpcEndpointId: 'vpce-1', GatewayId: 'vpce-1' };
    const desired = { NetworkInterfaceId: 'eni-1' };
    const { sent } = await drive({ type, live, desired, patch: moved });
    expect(sent).toEqual([[...moved, { op: 'remove', path: '/GatewayId' }]]);

    const toGateway: JsonPatchOp[] = [
      { op: 'remove', path: '/VpcEndpointId' },
      { op: 'add', path: '/GatewayId', value: 'igw-1' },
    ];
    const gateway = await drive({ type, live, desired: { GatewayId: 'igw-1' }, patch: toGateway });
    expect(gateway.sent).toEqual([toGateway]);
    const other = await drive({ type, live, desired: { VpcEndpointId: 'vpce-1' }, patch: [DESCRIBE] });
    expect(other.sent).toEqual([[DESCRIBE]]);
  });
});

describe('under --resource-timeout', () => {
  it('sends no corrected patch, and reads nothing more, once the deadline fired during the refused send', async () => {
    vi.useFakeTimers();
    try {
      const sent: JsonPatchOp[][] = [];
      const refusal = validation(INCOMPLETE);
      const reads = vi.fn(() => Promise.resolve({ Description: 'd1', CodeReviewSettings: {} }));
      const send = readModelReconcilingSend({
        resourceType: 'AWS::Test::Type',
        desired: {},
        previous: {},
        readLiveModel: reads,
        requireModel: (purpose) => Promise.reject(new Error(`unreadable: ${purpose}`)),
        owner: {},
        schema: () => Promise.resolve(readModelSchemaOf('AWS::Test::Type', REVIEW_SCHEMA)),
        send: async (patch) => {
          sent.push([...patch]);
          if (sent.length > 1) return 'done';
          await new Promise((r) => setTimeout(r, 2_000));
          throw refusal;
        },
      });
      let inner: unknown;
      const outer = withResourceDeadline(
        () =>
          send([DESCRIBE]).then(
            (v) => (inner = v),
            (e: unknown) => (inner = e)
          ),
        { warnAfterMs: 100, timeoutMs: 1_000, onTimeout: () => new Error('deadline fired') }
      ).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(10_000);
      await outer;
      expect(sent).toEqual([[DESCRIBE]]);
      expect(inner).toBe(refusal);
      expect(reads).not.toHaveBeenCalled();
      expect(firstRefusalBehind(refusal)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
