/**
 * go-to-k/cdkd#9081: types whose schema makes `Tags` create-only although CloudFormation applies a
 * stack-tag change to them in place. ARNs and model shapes are copied from Cloud Control reads.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { fakeAttempts } from './fake-attempts.js';

const { cfn, calls, state } = vi.hoisted(() => ({
  cfn: vi.fn(),
  calls: [] as Array<{ client: string; region: unknown; command: string; input: unknown }>,
  state: { held: new Map<string, string>(), refuse: undefined as object | undefined, answer: undefined as ((command: string) => Error | undefined) | undefined },
}));

type Sent = { constructor: { name: string }; input: Record<string, unknown> };
type Bag = Record<string, unknown>;

function fake(client: string) {
  return class {
    private readonly attempts = fakeAttempts();
    middlewareStack = this.attempts.middlewareStack;
    constructor(readonly config: { region: unknown }) {}
    send(command: Sent) {
      const once = async () => {
        const { input } = command;
        calls.push({ client, region: this.config.region, command: command.constructor.name, input });
        const failure = state.answer?.(command.constructor.name);
        if (failure) throw failure;
        if (state.refuse) {
          return { FailedResourcesMap: { [(input['ResourceARNList'] as string[])[0]!]: state.refuse } };
        }
        const given = (input['Tags'] ?? input['tags'] ?? {}) as Bag;
        const entries = (given['Items'] ?? given) as Bag | Array<{ Key: string; Value: string }>;
        for (const [key, value] of Array.isArray(entries)
          ? entries.map((t) => [t.Key, t.Value] as const)
          : Object.entries(entries))
          state.held.set(key, value as string);
        const gone = (input['TagKeys'] ?? input['tagKeys'] ?? []) as string[] | { Items: string[] };
        const keys = Array.isArray(gone) ? gone : gone.Items;
        // Access Grants removes only the first key of a request, and answers success.
        for (const key of client === 's3control' ? keys.slice(0, 1) : keys) state.held.delete(key);
        return { FailedResourcesMap: {} };
      };
      // As the SDK's retry does.
      return this.attempts.attempt(once).catch((error: { $metadata?: { httpStatusCode?: number } }) => {
        if ((error.$metadata?.httpStatusCode ?? 0) < 500) throw error;
        return this.attempts.attempt(once);
      });
    }
    destroy() {}
  };
}
vi.mock('../../../src/provisioning/describe-type.js', async (original) => ({
  ...(await original<object>()),
  scheduleDescribeType: (type: string) => ({
    promise: Promise.resolve().then(() => cfn(type)),
    promote: () => undefined,
    cancel: () => false,
  }),
}));
vi.mock('@aws-sdk/client-resource-groups-tagging-api', async (original) => ({
  ...(await original<object>()),
  ResourceGroupsTaggingAPIClient: fake('tagging'),
}));
vi.mock('@aws-sdk/client-s3-control', async (original) => ({
  ...(await original<object>()),
  S3ControlClient: fake('s3control'),
}));
vi.mock('@aws-sdk/client-omics', async (original) => ({
  ...(await original<object>()),
  OmicsClient: fake('omics'),
}));

const { IN_PLACE_TAG_TYPES } = await import('../../../src/provisioning/in-place-tag-types.js');
const { CREATE_ONLY_TAG_ROWS } = await import(
  '../../../src/provisioning/cloud-control/create-only-tag-services.js'
);
const { applyTypeTags, SERVICE_TAG_TYPES } = await import(
  '../../../src/provisioning/cloud-control/service-tag-types.js'
);
const { segmentTagsHeld } = await import('../../../src/provisioning/cloud-control/segment-tags.js');
const { unprovenTagKeys } = await import(
  '../../../src/provisioning/cloud-control/rollback-tag-ownership.js'
);
const { clearCreateOnlyPropertiesCache, getCreateOnlyPropertyPaths } = await import(
  '../../../src/provisioning/create-only-properties.js'
);
const { applyStackTagsToTemplate, clearStackTagTargetCache } = await import(
  '../../../src/provisioning/stack-tag-targets.js'
);
const { buildRevertNewProperties } = await import(
  '../../../src/cli/commands/drift/revert-payload.js'
);
const { findRevertPreservedTagKeys, findRevertUnbaselinedAwsKeys } = await import(
  '../../../src/cli/commands/drift/revert-merge.js'
);
const { unsetKeyRevertSplit } = await import(
  '../../../src/cli/commands/drift/revert-unset-keys.js'
);
const { printRevertPlan } = await import('../../../src/cli/commands/drift/plan.js');
const { CC_TOP_LEVEL_REMOVALS } = await import(
  '../../../src/provisioning/cc-top-level-removals.js'
);
const { resender } = await import('../../../src/provisioning/cloud-control/unapplied-update.js');
const { serviceStepWholeKeys } = await import(
  '../../../src/provisioning/cloud-control/omics-workflow-update.js'
);
const { JsonPatchGenerator } = await import('../../../src/provisioning/json-patch-generator.js');
const { DiffCalculator } = await import('../../../src/analyzer/diff-calculator.js');

const list = (bag: Record<string, string>) =>
  Object.entries(bag).map(([Key, Value]) => ({ Key, Value }));
const map = (bag: Record<string, string>) => ({ ...bag });
type Shape = (bag: Record<string, string>) => unknown;

const S3 = 'arn:aws:s3:eu-west-1:123456789012:access-grants/default';
const ML = 'arn:aws:medialive:eu-west-1:123456789012:';
interface Row {
  readonly client: string;
  readonly shape: Shape;
  readonly arn: string;
  readonly id: string;
  readonly model: (arn: string) => Bag;
}
const row = (client: string, shape: Shape, arn: string, id: string, key: string): Row => ({
  client,
  shape,
  arn,
  id,
  model: (value) => ({ [key]: value }),
});
const mediaLive = (kind: string) => row('tagging', map, `${ML}${kind}:8109172`, '8109172', 'Arn');
const PANEL = 'arn:aws:route53-recovery-control::123456789012:controlpanel/5e7e';
const PROJECT = 'arn:aws:sagemaker:eu-west-1:123456789012:project/p';
const STORE = 'arn:aws:omics:eu-west-1:123456789012:';
const ROWS: Record<string, Row> = {
  'AWS::MediaLive::CloudWatchAlarmTemplate': mediaLive('cloudwatch-alarm-template'),
  'AWS::MediaLive::CloudWatchAlarmTemplateGroup': mediaLive('cloudwatch-alarm-template-group'),
  'AWS::MediaLive::EventBridgeRuleTemplate': mediaLive('eventbridge-rule-template'),
  'AWS::MediaLive::EventBridgeRuleTemplateGroup': mediaLive('eventbridge-rule-template-group'),
  'AWS::MediaLive::SignalMap': mediaLive('signal-map'),
  'AWS::Omics::AnnotationStore': row('omics', map, `${STORE}annotationStore/s`, 's', 'StoreArn'),
  'AWS::Omics::VariantStore': row('omics', map, `${STORE}variantStore/s`, 's', 'StoreArn'),
  'AWS::Route53RecoveryControl::ControlPanel': row('tagging', list, PANEL, PANEL, 'ControlPanelArn'),
  'AWS::S3::AccessGrant': row('s3control', list, `${S3}/grant/g`, 'g', 'AccessGrantArn'),
  'AWS::S3::AccessGrantsInstance': row('s3control', list, S3, S3, 'AccessGrantsInstanceArn'),
  'AWS::S3::AccessGrantsLocation': row(
    's3control',
    list,
    `${S3}/location/l`,
    'l',
    'AccessGrantsLocationArn'
  ),
  'AWS::SageMaker::Project': row('tagging', list, PROJECT, PROJECT, 'ProjectArn'),
};
const TYPES = Object.keys(ROWS);

const tagsOf = (count: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`k${i}`, 'v']));

const SET = { change: 'new', add: 'y' };
const WIRE: Record<string, (arn: string) => [unknown, unknown]> = {
  tagging: (arn) => [
    { ResourceARNList: [arn], Tags: SET },
    { ResourceARNList: [arn], TagKeys: ['drop'] },
  ],
  s3control: (ResourceArn) => [
    { AccountId: '123456789012', ResourceArn, Tags: list(SET) },
    { AccountId: '123456789012', ResourceArn, TagKeys: ['drop'] },
  ],
  omics: (resourceArn) => [
    { resourceArn, tags: SET },
    { resourceArn, tagKeys: ['drop'] },
  ],
};

function run(type: string, over: { previous?: Bag; desired?: Bag; model?: Bag; patch?: string[]; context?: object; invalidate?: () => void } = {}) {
  const { shape, model, arn, id } = ROWS[type]!;
  const read = () =>
    Promise.resolve({ ...model(arn), Tags: shape(Object.fromEntries(state.held)), ...over.model });
  return applyTypeTags(type, {
    logicalId: 'R',
    physicalId: id,
    previous: over.previous ?? { Tags: shape({ keep: '1', change: 'old', drop: 'x' }) },
    desired: over.desired ?? { Tags: shape({ keep: '1', ...SET }) },
    patch: (over.patch ?? ['/Tags']).map((path) => ({ op: 'add' as const, path, value: {} })),
    context: over.context as never,
    unapplied: [],
    live: { read, readRequired: read, invalidate: over.invalidate ?? (() => undefined) },
    region: () => Promise.resolve('eu-west-1'),
    warn: () => undefined,
    sleep: () => Promise.resolve(),
  });
}

beforeEach(() => {
  calls.length = 0;
  state.refuse = undefined;
  state.answer = undefined;
  state.held = new Map(Object.entries({ keep: '1', change: 'old', drop: 'x', other: 'o' }));
  clearCreateOnlyPropertiesCache();
  clearStackTagTargetCache();
  cfn.mockReset();
});

describe('the types whose create-only Tags change in place (#9081)', () => {
  it('each has a tag service, and only they have one here', () => {
    expect([...IN_PLACE_TAG_TYPES.keys()].sort()).toEqual([...TYPES].sort());
    expect(CREATE_ONLY_TAG_ROWS.map(([type]) => type).sort()).toEqual([...TYPES].sort());
    for (const type of TYPES) expect(SERVICE_TAG_TYPES.has(type)).toBe(true);
  });

  it.each(TYPES)('%s: removes several tags at once', async (type) => {
    const { shape } = ROWS[type]!;
    const result = await run(type, { desired: { Tags: shape({ keep: '1' }) } });
    expect([...state.held.keys()]).toEqual(['keep', 'other']);
    expect(result?.unsettled).toBeUndefined();
  });

  it.each(TYPES)('%s: sends the difference by its ARN and answers its own model shape', async (type) => {
    const { client, arn, shape, model } = ROWS[type]!;
    const region = type.startsWith('AWS::Route53') ? 'us-west-2' : 'eu-west-1';
    const result = await run(type);
    const [tag, untag] = WIRE[client]!(arn);
    expect(calls.map((c) => [c.client, c.region, c.input])).toEqual([
      [client, region, tag],
      [client, region, untag],
    ]);
    // Another owner's tag stays.
    expect(Object.fromEntries(state.held)).toEqual({ keep: '1', ...SET, other: 'o' });
    expect(result).toMatchObject({ sent: true });
    expect(result?.model).toEqual({ ...model(arn), Tags: shape(Object.fromEntries(state.held)) });
    expect(result?.unsettled).toBeUndefined();
  });

  it.each(TYPES)('%s: the first stack tags, and the removal of the last one', async (type) => {
    const { shape } = ROWS[type]!;
    await run(type, { previous: {}, desired: { Tags: shape({ team: 'a' }) } });
    expect(state.held.get('team')).toBe('a');
    await run(type, { previous: { Tags: shape({ team: 'a' }) }, desired: {} });
    expect([...state.held.keys()]).toEqual(['keep', 'change', 'drop', 'other']);
  });

  it.each(['AWS::SageMaker::Project', 'AWS::MediaLive::SignalMap'])(
    '%s: swaps a tag at the 50-tag limit by removing first',
    async (type) => {
      const { shape } = ROWS[type]!;
      const full = tagsOf(50);
      state.held = new Map([...Object.entries(full), ['aws:reserved', 'r']]);
      const { k0: _dropped, ...rest } = full;
      await run(type, {
        previous: { Tags: shape(full) },
        desired: { Tags: shape({ ...rest, swapped: 'v' }) },
      });
      expect(calls.map((c) => c.command)).toEqual(['UntagResourcesCommand', 'TagResourcesCommand']);
      expect([...state.held.keys()]).toEqual(['k1', ...Object.keys(rest).slice(1), 'aws:reserved', 'swapped']);
    }
  );

  it.each([
    ['49 tags and a reserved one', 49, { 'aws:reserved': 'r' }, 1],
    ['a swap that leaves too many anyway', 50, {}, 2],
  ])('tags first with %s', async (_, count, reserved, added) => {
    const full = tagsOf(count);
    state.held = new Map(Object.entries({ ...full, ...reserved }));
    const { k0: _dropped, ...rest } = full;
    const fresh = Object.fromEntries(Array.from({ length: added }, (_, i) => [`new${i}`, 'v']));
    await run('AWS::SageMaker::Project', {
      previous: { Tags: list(full) },
      desired: { Tags: list({ ...rest, ...fresh }) },
    });
    expect(calls.map((c) => c.command)).toEqual(['TagResourcesCommand', 'UntagResourcesCommand']);
  });

  it('marks the tags unsettled and drops the cached read when the first removal fails', async () => {
    const full = tagsOf(50);
    state.held = new Map(Object.entries(full));
    const { k0: _dropped, ...rest } = full;
    state.refuse = { StatusCode: 400, ErrorCode: 'Refused', ErrorMessage: 'no untag' };
    const markUnsettled = vi.fn();
    const invalidate = vi.fn();
    await expect(
      run('AWS::SageMaker::Project', {
        previous: { Tags: list(full) },
        desired: { Tags: list({ ...rest, swapped: 'v' }) },
        context: { markUnsettled },
        invalidate,
      })
    ).rejects.toThrow('no untag');
    expect(calls.map((c) => c.command)).toEqual(['UntagResourcesCommand']);
    expect(markUnsettled).toHaveBeenCalledWith('Tags');
    expect(invalidate).toHaveBeenCalled();
  });

  it('counts a recorded key AWS no longer holds against the limit', async () => {
    const full = tagsOf(50);
    const { k0: _gone, ...live } = full;
    state.held = new Map(Object.entries(live));
    const { k1: _dropped, ...rest } = full;
    await run('AWS::SageMaker::Project', {
      previous: { Tags: list(full) },
      desired: { Tags: list({ ...rest, alt: 'v' }) },
      context: { unsettledProperties: new Set(['Tags']) },
    });
    expect(calls.map((c) => c.command)).toEqual(['UntagResourcesCommand', 'TagResourcesCommand']);
  });

  it('does not hold an ambiguous first removal against a refused addition', async () => {
    const full = tagsOf(50);
    state.held = new Map(Object.entries(full));
    const { k0: _dropped, ...rest } = full;
    const marked = vi.fn();
    state.answer = (command) =>
      command === 'UntagResourcesCommand' && calls.length === 1
        ? Object.assign(new Error('unavailable'), { $metadata: { httpStatusCode: 503 } })
        : command === 'TagResourcesCommand'
          ? Object.assign(new Error('refused'), { $metadata: { httpStatusCode: 400 } })
          : undefined;
    await expect(
      run('AWS::SageMaker::Project', {
        previous: { Tags: list(full) },
        desired: { Tags: list({ ...rest, swapped: 'v' }) },
        context: { markAttempted: marked },
      })
    ).rejects.toThrow('refused');
    expect(calls.map((c) => c.command)).toEqual([
      'UntagResourcesCommand',
      'UntagResourcesCommand',
      'TagResourcesCommand',
    ]);
    expect(marked).not.toHaveBeenCalled();
  });

  it.each(TYPES)('%s: re-sends an emptied tag property whole', (type) => {
    const { shape } = ROWS[type]!;
    const patch = resender(
      new JsonPatchGenerator(),
      { Tags: shape({}) },
      { unsettledProperties: new Set(['Tags']), unsettledRecordedValues: {} },
      serviceStepWholeKeys(type)
    )({ Tags: shape({ n: 'x' }) });
    expect(patch.some((op) => op.path.startsWith('/Tags'))).toBe(true);
  });

  it('gives Cloud Control the other changes first, then sets the tags', async () => {
    const type = 'AWS::MediaLive::EventBridgeRuleTemplate';
    const result = await run(type, { patch: ['/Description', '/Tags'] });
    expect(result?.rest?.patch.map((op) => op.path)).toEqual(['/Description']);
    expect(calls).toEqual([]);
    expect(await result?.rest?.finish()).toMatchObject({ sent: true });
    expect(state.held.get('add')).toBe('y');
  });

  it('refuses before any call when the model holds no ARN', async () => {
    const failed = run('AWS::MediaLive::SignalMap', { model: { Arn: undefined } });
    await expect(failed).rejects.toThrow('Cannot identify the signal map');
    expect(calls).toEqual([]);
  });

  it.each([
    [400, false],
    [500, true],
    [undefined, true],
  ])('fails on a refusal the Tagging API reports in a 200 answer (%s)', async (StatusCode, maySet) => {
    state.refuse = { StatusCode, ErrorCode: 'InvalidParameterException', ErrorMessage: 'no such type' };
    await expect(run('AWS::SageMaker::Project')).rejects.toMatchObject({
      name: 'InvalidParameterException',
      message: 'no such type',
    });
    const client = await SERVICE_TAG_TYPES.get('AWS::SageMaker::Project')!.open('eu-west-1', PROJECT);
    await expect(client.tag({ a: '1' })).rejects.toThrow('no such type');
    expect(client.maySet()).toBe(maySet);
  });
});

describe('the shared tag comparisons read every shape', () => {
  it.each([['list', list], ['map', map]] as Array<[string, Shape]>)('%s', (_, shape) => {
    const [a, b] = [shape({ a: '1' }), shape({ b: '1' })];
    expect(segmentTagsHeld(a, b, shape({ b: '1', other: 'o' }))).toBe(true);
    expect(segmentTagsHeld(a, b, shape({ a: '1', b: '1' }))).toBe(false);
    const context = { previousIsAttempted: true, unsettledItems: new Map() } as never;
    expect(unprovenTagKeys({ Tags: a }, { Tags: b }, context)).toEqual(['a']);
  });
});

describe('drift --revert of a map-shaped tag property', () => {
  const drifts = [{ path: 'Tags.team' }] as never;
  const held = { team: 'outside', other: 'o', 'aws:cloudformation:stack-name': 's' };

  it('keeps the reserved tags AWS holds and removes the others', () => {
    const next = buildRevertNewProperties(drifts, { Tags: { team: 'a' } }, { Tags: held });
    expect(next).toEqual({ Tags: { team: 'a', 'aws:cloudformation:stack-name': 's' } });
  });

  it('keeps the baseline value of a reserved key both hold, and lists a kept one once', () => {
    const aws = { Tags: { 'aws:a': 'live', 'aws:b': 'b', other: 'o' } };
    const base = { Tags: { 'aws:a': 'recorded' } };
    expect(buildRevertNewProperties([{ path: 'Tags.aws:a' }] as never, base, aws)).toEqual({
      Tags: { 'aws:a': 'recorded', 'aws:b': 'b' },
    });
    expect(findRevertUnbaselinedAwsKeys([{ path: 'Tags.aws:a' }] as never, base, aws)).toEqual([
      'Tags.other',
    ]);
  });

  it('lists a reserved-looking key a revert removes from a map that holds no tags', () => {
    const aws = { Condition: { 'aws:SourceArn': 'a', kept: 'k' } };
    const base = { Condition: { kept: 'old' } };
    expect(findRevertUnbaselinedAwsKeys([{ path: 'Condition.kept' }] as never, base, aws)).toEqual([
      'Condition.aws:SourceArn',
    ]);
  });

  it.each([...IN_PLACE_TAG_TYPES])('%s: resets tags the record never held only if measured', (type, shape) => {
    const unmeasured = /::(SignalMap|AnnotationStore|VariantStore)$/.test(type);
    const Tags = shape === 'array' ? [{ Key: 'x', Value: '1' }] : { x: '1' };
    expect(
      unsetKeyRevertSplit(
        type,
        { properties: {}, observedProperties: {}, ccUnsetKeysAtCapture: ['Tags'] },
        [{ path: 'Tags' }] as never,
        { Tags }
      )
    ).toEqual(unmeasured ? { reset: [], refused: ['Tags'] } : { reset: ['Tags'], refused: [] });
  });

  it('keeps the reserved tags of a map when the record holds no tags', () => {
    const split = (Tags: Record<string, string>) =>
      unsetKeyRevertSplit(
        'AWS::MediaLive::EventBridgeRuleTemplate',
        { properties: {}, observedProperties: {}, ccUnsetKeysAtCapture: ['Tags'] },
        [{ path: 'Tags' }] as never,
        { Tags }
      );
    expect(split({ x: '1', 'aws:x': 's' })).toEqual({
      reset: [],
      resetByValue: { Tags: { 'aws:x': 's' } },
      refused: [],
    });
    expect(split({ x: '1' })).toEqual({ reset: ['Tags'], refused: [] });
  });

  it('resets a map that holds no tags whole, whatever its keys', () => {
    const [type, key] = [...CC_TOP_LEVEL_REMOVALS]
      .flatMap(([t, rows]) => Object.entries(rows).map(([k, row]) => [t, k, row] as const))
      .find(([, k, row]) => row.verdict === 'reset' && !row.onlyWhileValue && !/tags/i.test(k))!;
    expect(
      unsetKeyRevertSplit(
        type,
        { properties: {}, observedProperties: {}, ccUnsetKeysAtCapture: [key] },
        [{ path: key }] as never,
        { [key]: { 'aws:SourceArn': 'a' } }
      )
    ).toEqual({ reset: [key], refused: [] });
  });

  it('names the reserved tag of a map it keeps in the plan', () => {
    const outcome = {
      ...{ kind: 'drifted', logicalId: 'Rule', resourceType: 'AWS::MediaLive::EventBridgeRuleTemplate' },
      changes: [{ path: 'Tags', stateValue: undefined, awsValue: { x: '1', 'aws:x': 's' } }],
      ...{ awsProperties: { Tags: { x: '1', 'aws:x': 's' } }, secrets: new Map() },
      ...{ maskedPaths: new Set(), uncertifiedPaths: [], secretsIncomplete: false },
    };
    const record = { physicalId: 'r', resourceType: outcome.resourceType, properties: {} };
    const report = {
      ...{ stackName: 'S', region: 'us-east-1', etag: '', migrationPending: false, warnings: [] },
      state: { resources: { Rule: { ...record, observedProperties: {} } } },
      ...{ producerRegions: { regions: [], complete: true }, outcomes: [outcome] },
    };
    const unset = { reset: [], refused: [], resetByValue: { Tags: { 'aws:x': 's' } } };
    let text = '';
    const out = { write: (chunk: string) => void (text += chunk), stream: process.stdout };
    printRevertPlan(
      ...([[report], out, undefined, undefined, undefined, undefined, new Map([[outcome, unset]])] as never as Parameters<typeof printRevertPlan>)
    );
    expect(text).toContain('KEEPS 1 AWS-authored tag');
    expect(text).toContain('Tags.aws:x');
  });

  it('keeps no other key: a claim mapping is no tag', () => {
    const next = buildRevertNewProperties(
      [{ path: 'PrincipalTags.AmazonECSManaged' }] as never,
      { PrincipalTags: { team: 'department' } },
      { PrincipalTags: { team: 'department', AmazonECSManaged: 'sub' } }
    );
    expect(next).toEqual({ PrincipalTags: { team: 'department' } });
  });

  it('names the tags it keeps', () => {
    const kept = findRevertPreservedTagKeys(drifts, { Tags: { team: 'a' } }, { Tags: held });
    expect(kept).toEqual(['Tags.aws:cloudformation:stack-name']);
  });
});

describe('planning a tag change', () => {
  const schemaOf = (type: string) => {
    const Tag = { type: 'object', properties: { Key: {}, Value: {} }, required: ['Key'] };
    const { shape } = ROWS[type] ?? { shape: list };
    const Tags =
      shape === map
        ? { type: 'object', patternProperties: { '.+': { type: 'string' } } }
        : { type: 'array', items: Tag };
    return {
      Schema: JSON.stringify({
        tagging: { taggable: true, tagUpdatable: true, tagProperty: '/properties/Tags' },
        createOnlyProperties: ['/properties/Name', '/properties/Tags'],
        properties: { Name: {}, Tags },
      }),
    };
  };

  it.each(TYPES)('%s: takes the stack tags, and a change of them is no replacement', async (type) => {
    cfn.mockImplementation((t: string) => Promise.resolve(schemaOf(t)));
    const { shape } = ROWS[type]!;
    const template = (tags?: unknown) => ({
      Resources: { R: { Type: type, Properties: { Name: 'n', ...(tags ? { Tags: tags } : {}) } } },
    });
    const warn = vi.fn();
    const bare = await applyStackTagsToTemplate(template(), { team: 'a' }, warn);
    expect(bare.Resources['R']!.Properties).toEqual({ Name: 'n', Tags: shape({ team: 'a' }) });
    const own = await applyStackTagsToTemplate(
      template(shape({ team: 'own', x: '1' })),
      { team: 'a', cost: '1' },
      warn
    );
    expect(own.Resources['R']!.Properties!['Tags']).toEqual(shape({ team: 'own', x: '1', cost: '1' }));
    expect(warn).not.toHaveBeenCalled();
    expect(await getCreateOnlyPropertyPaths(type)).toEqual([['Name']]);

    const record = (Properties: Bag) => ({ physicalId: 'id', resourceType: type, properties: Properties });
    const planned = async (from: Bag, to: Bag) => {
      const changes = await new DiffCalculator().calculateDiff(
        { version: 1, stackName: 's', resources: { R: record(from) }, outputs: {}, lastModified: 0 } as never,
        { Resources: { R: { Type: type, Properties: to } } } as never
      );
      return changes.get('R')?.propertyChanges?.map((c) => [c.path, c.requiresReplacement]);
    };
    const [a, b] = [shape({ team: 'a' }), shape({ team: 'b', cost: '1' })];
    expect(await planned({ Name: 'n', Tags: a }, { Name: 'n', Tags: b })).toEqual([['Tags', false]]);
    expect(await planned({ Name: 'n' }, { Name: 'n', Tags: b })).toEqual([['Tags', false]]);
    expect(await planned({ Name: 'n', Tags: a }, { Name: 'n' })).toEqual([['Tags', false]]);
    expect(await planned({ Name: 'n', Tags: a }, { Name: 'm', Tags: a })).toEqual([['Name', true]]);
  });

  it.each(TYPES)('%s: answers the same from the bundled snapshot', async (type) => {
    cfn.mockRejectedValue(new Error('AccessDenied'));
    expect((await getCreateOnlyPropertyPaths(type)).some((path) => path[0] === 'Tags')).toBe(false);
    const template = { Resources: { R: { Type: type, Properties: { Name: 'n' } } } };
    const tagged = await applyStackTagsToTemplate(template, { team: 'a' }, vi.fn());
    expect(tagged.Resources['R']!.Properties!['Tags']).toEqual(ROWS[type]!.shape({ team: 'a' }));
  });

  it('still leaves the tags off a type it has no tag service for, and says so', async () => {
    cfn.mockImplementation((t: string) => Promise.resolve(schemaOf(t)));
    const warn = vi.fn();
    const template = { Resources: { R: { Type: 'AWS::Test::New', Properties: { Name: 'n' } } } };
    expect(await applyStackTagsToTemplate(template, { team: 'a' }, warn)).toBe(template);
    expect(String(warn.mock.calls[0]?.[0])).toContain('declare Tags on the resource');
    expect(await getCreateOnlyPropertyPaths('AWS::Test::New')).toEqual([['Name'], ['Tags']]);
  });
});
