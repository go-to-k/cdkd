import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

// go-to-k/cdkd#8798: an Omics workflow's Cloud Control read model holds
// `ParameterTemplate.<input>.Description: ""` for an undescribed WDL input, which
// the schema refuses, and `ParameterTemplate` is create-only: no Cloud Control
// patch can update the resource (measured). CloudFormation's handler applies
// the update through the Omics API, so cdkd does too, and never sends
// `UpdateResource` for these types.

const cc = vi.fn();
const omics = vi.fn();
const regions = vi.fn();
const dispose = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: cc, config: { region: async () => 'us-east-1' } },
    // DescribeType fails: every lookup answers from cdkd's committed snapshot.
    cloudFormation: { send: vi.fn(async () => Promise.reject(new Error('denied'))) },
  }),
}));
vi.mock('@aws-sdk/client-omics', async (original) => ({
  ...(await original<typeof import('@aws-sdk/client-omics')>()),
  OmicsClient: class {
    constructor(config: { region: string }) {
      regions(config.region);
    }
    send = omics;
    destroy = dispose;
  },
}));

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { settleUnsettledPrevious } from '../../../src/deployment/unsettled-convergence.js';
import {
  applyOmicsWorkflowUpdate,
  planOmicsWorkflowUpdate,
} from '../../../src/provisioning/cloud-control/omics-workflow-update.js';
import {
  collectingTagSends, OWN_TAGS, tagsNotSentIn, tagsRemovedIn, type TagSend,
} from '../../../src/provisioning/tag-sends.js';
import { resender } from '../../../src/provisioning/cloud-control/unapplied-update.js';
import { JsonPatchGenerator } from '../../../src/provisioning/json-patch-generator.js';
import { CC_TOP_LEVEL_REMOVALS } from '../../../src/provisioning/cc-top-level-removals.js';

type Bag = Record<string, unknown>;
const WF = 'AWS::Omics::Workflow';
const WFV = 'AWS::Omics::WorkflowVersion';
const WF_ARN = 'arn:aws:omics:us-east-1:123456789012:workflow/8789728';
const WFV_ARN = `${WF_ARN}/version/v1`;
const definition = { DefinitionUri: 's3://bucket/wf.zip', Engine: 'WDL', Main: 'main.wdl' };
const template = { ...definition, Name: 'wf', Description: 'd1', StorageType: 'STATIC', Tags: { k: 'v' } };
const versionTemplate = {
  ...definition,
  WorkflowId: '8789728',
  VersionName: 'v1',
  Description: 'd1',
  StorageType: 'STATIC',
  StorageCapacity: 1200,
  Tags: { k: 'v' },
};

let models: Map<string, Bag>;
let provider: CloudControlProvider;

function readModel(type: string, id: string): Bag {
  const model = models.get(id);
  if (!model) throw Object.assign(new Error('not found'), { name: 'ResourceNotFoundException' });
  return { ...model, ParameterTemplate: { s: { Description: '', Optional: true } }, _type: type };
}

beforeEach(() => {
  vi.clearAllMocks();
  models = new Map<string, Bag>([
    [
      '8789728',
      { Id: '8789728', Arn: WF_ARN, Name: 'wf', Description: 'd1', StorageType: 'STATIC', Tags: { k: 'v' } },
    ],
    [
      WFV_ARN,
      {
        Arn: WFV_ARN,
        WorkflowId: '8789728',
        VersionName: 'v1',
        Description: 'd1',
        StorageType: 'STATIC',
        StorageCapacity: 1200,
        Tags: { k: 'v' },
      },
    ],
  ]);
  cc.mockImplementation(async (cmd) => {
    switch (cmd.constructor.name) {
      case 'GetResourceCommand': {
        const { _type, ...model } = readModel(cmd.input.TypeName, cmd.input.Identifier);
        void _type;
        return {
          ResourceDescription: { Identifier: cmd.input.Identifier, Properties: JSON.stringify(model) },
        };
      }
      case 'UpdateResourceCommand':
        // What Cloud Control answers for every patch of such a resource.
        throw Object.assign(
          new Error(
            'Model validation failed (#/ParameterTemplate/s/Description: failed validation constraint for keyword [pattern])'
          ),
          { name: 'ValidationException' }
        );
      default:
        throw new Error(`unexpected ${cmd.constructor.name}`);
    }
  });
  omics.mockImplementation(async (cmd) => {
    const input = cmd.input as Bag;
    const set = (id: string, patch: Bag) => models.set(id, { ...models.get(id)!, ...patch });
    const fields = (i: Bag): Bag =>
      Object.fromEntries(
        Object.entries({
          Name: i['name'],
          Description: i['description'],
          StorageType: i['storageType'],
          StorageCapacity: i['storageCapacity'],
        }).filter(([, v]) => v !== undefined)
      );
    switch (cmd.constructor.name) {
      case 'UpdateWorkflowCommand':
        set(input['id'] as string, fields(input));
        break;
      case 'UpdateWorkflowVersionCommand':
        set(`${WF_ARN.replace('8789728', input['workflowId'] as string)}/version/${input['versionName']}`, fields(input));
        break;
      case 'TagResourceCommand':
      case 'UntagResourceCommand': {
        const id = input['resourceArn'] === WF_ARN ? '8789728' : (input['resourceArn'] as string);
        const tags = { ...(models.get(id)!['Tags'] as Bag) };
        for (const [k, v] of Object.entries((input['tags'] ?? {}) as Bag))
          Object.defineProperty(tags, k, { value: v, enumerable: true, writable: true, configurable: true });
        for (const k of (input['tagKeys'] ?? []) as string[]) delete tags[k];
        // Omics' limit: 50 tags per resource.
        if (Object.keys(tags).length > 50) throw Object.assign(new Error('too many tags'), { name: 'ValidationException' });
        set(id, { Tags: tags });
        break;
      }
      default:
        throw new Error(`unexpected ${cmd.constructor.name}`);
    }
    return {};
  });
  provider = new CloudControlProvider();
});

afterEach(() => {
  vi.useRealTimers();
});

const sentCc = () => cc.mock.calls.map(([c]) => c.constructor.name);
const sentOmics = () => omics.mock.calls.map(([c]) => [c.constructor.name, c.input]);

describe('go-to-k/cdkd#8798: Omics workflow updates go through the Omics API', () => {
  it('a Description change of a workflow: UpdateWorkflow, no UpdateResource', async () => {
    const result = await provider.update('Wf', '8789728', WF, { ...template, Description: 'd2' }, template);
    expect(sentOmics()).toEqual([['UpdateWorkflowCommand', { id: '8789728', description: 'd2' }]]);
    expect(sentCc()).not.toContain('UpdateResourceCommand');
    expect(regions).toHaveBeenCalledWith('us-east-1');
    expect(dispose).toHaveBeenCalled();
    expect(models.get('8789728')!['Description']).toBe('d2');
    expect(result.wasReplaced).toBe(false);
    expect(result.sentTopLevelKeys).toEqual(['Description']);
  });

  it('a tag change says which tags it left alone (go-to-k/cdkd#9634)', async () => {
    const sends: TagSend[] = [];
    const from = { ...template, Tags: { color: 'red', team: 'core', old: 'o' } };
    const Tags = { color: 'blue', team: 'core' };
    await collectingTagSends(sends, () => provider.update('Wf', '8789728', WF, { ...from, Tags }, from));
    expect(tagsNotSentIn(sends, OWN_TAGS, new Map(Object.entries(Tags)))).toEqual(new Set(['team']));
    expect(tagsRemovedIn(sends, OWN_TAGS, new Set(Object.keys(Tags)))).toEqual(new Set(['old']));
  });

  it('a workflow version: UpdateWorkflowVersion by workflow id and version name', async () => {
    const desired = { ...versionTemplate, Description: 'd2', StorageType: 'DYNAMIC' };
    await provider.update('WfV', WFV_ARN, WFV, desired, versionTemplate);
    expect(sentOmics()).toEqual([
      [
        'UpdateWorkflowVersionCommand',
        {
          workflowId: '8789728',
          versionName: 'v1',
          description: 'd2',
          storageType: 'DYNAMIC',
        },
      ],
    ]);
    expect(sentCc()).not.toContain('UpdateResourceCommand');
  });

  it('Tags: changed and added keys tagged, removed recorded keys untagged; a removal clears them', async () => {
    await provider.update('Wf', '8789728', WF, { ...template, Tags: { k: 'v2', n: 'x' } }, template);
    expect(sentOmics()).toEqual([
      ['TagResourceCommand', { resourceArn: WF_ARN, tags: { k: 'v2', n: 'x' } }],
    ]);
    omics.mockClear();
    const tagged = { ...template, Tags: { k: 'v2', n: 'x' } };
    const { Tags: _dropped, ...untagged } = tagged;
    void _dropped;
    await provider.update('WfV', WFV_ARN, WFV, { ...versionTemplate, Tags: undefined }, versionTemplate);
    expect(sentOmics()).toEqual([['UntagResourceCommand', { resourceArn: WFV_ARN, tagKeys: ['k'] }]]);
    omics.mockClear();
    await provider.update('Wf', '8789728', WF, untagged, tagged);
    expect(sentOmics()).toEqual([['UntagResourceCommand', { resourceArn: WF_ARN, tagKeys: ['k', 'n'] }]]);
  });

  it('a kept removal (CloudFormation keeps Description) sends nothing and keeps the value', async () => {
    const { Description: _d, ...desired } = template;
    void _d;
    const result = await provider.update('Wf', '8789728', WF, desired, template);
    expect(omics).not.toHaveBeenCalled();
    expect(sentCc()).not.toContain('UpdateResourceCommand');
    expect(models.get('8789728')!['Description']).toBe('d1');
    expect(result.sentNothing).toBe(true);
  });

  it('a value Omics does not confirm fails the update with its cause', async () => {
    omics.mockImplementation(async () => ({})); // accepted, never applied
    await expect(
      provider.update('Wf', '8789728', WF, { ...template, Description: 'd2' }, template)
    ).rejects.toThrow(/Omics did not confirm the update of Wf \(Description\)/);
  });

  it('a partial failure marks only the keys a call was about to write, then propagates', async () => {
    const marks = () => {
      const markUnsettled = vi.fn();
      const markAttempted = vi.fn();
      return { markUnsettled, markAttempted, context: { markUnsettled, markAttempted } };
    };
    const desired = { ...template, Description: 'd2', Tags: { k: 'v', n: 'x' } };
    // Every call accepted, the Description never applied: the confirm fails after TagResource.
    const base = omics.getMockImplementation()!;
    omics.mockImplementation(async (cmd) =>
      cmd.constructor.name === 'UpdateWorkflowCommand' ? {} : base(cmd)
    );
    const a = marks();
    await expect(
      provider.update('Wf', '8789728', WF, { ...desired, Tags: { n: 'x' } }, template, a.context as never)
    ).rejects.toThrow(/Omics did not confirm/);
    expect(a.markUnsettled.mock.calls.map(([k]) => k)).toEqual(['Description', 'Tags']);
    expect(a.markAttempted).toHaveBeenCalledWith('Tags', ['n']);
    expect(dispose).toHaveBeenCalled();
    // UpdateWorkflow refused: Tags are never marked, nor sent.
    omics.mockClear();
    omics.mockImplementation(async (cmd) => {
      if (cmd.constructor.name === 'UpdateWorkflowCommand') throw new Error('refused');
      return base(cmd);
    });
    const b = marks();
    await expect(
      provider.update('Wf', '8789728', WF, { ...desired, Description: 'd3' }, template, b.context as never)
    ).rejects.toThrow(/refused/);
    expect(b.markUnsettled.mock.calls.map(([k]) => k)).toEqual(['Description']);
    expect(sentOmics().map(([name]) => name)).toEqual(['UpdateWorkflowCommand']);
  });

  it('a tag a failed update added is untagged by the revert (map-shaped attempted tags, #5498)', async () => {
    const base = omics.getMockImplementation()!;
    omics.mockImplementation(async (cmd) =>
      cmd.constructor.name === 'UpdateWorkflowCommand' ? {} : base(cmd)
    );
    const markAttempted = vi.fn();
    const forward = { ...template, Description: 'd2', Tags: { n: 'x' } };
    await expect(
      provider.update('Wf', '8789728', WF, forward, template, { markUnsettled: vi.fn(), markAttempted } as never)
    ).rejects.toThrow(/Omics did not confirm/);
    expect(models.get('8789728')!['Tags']).toEqual({ n: 'x' }); // `n` landed, `k` untagged
    omics.mockImplementation(base);
    omics.mockClear();
    vi.useFakeTimers({ toFake: ['Date'] });
    provider.sleep = async (ms: number) => {
      vi.setSystemTime(Date.now() + ms);
    };
    // The revert to the recorded template: the convergence puts the attempted `n` on the previous side.
    const names = new Set(['Tags']);
    const attemptedItems = new Map([['Tags', new Set(markAttempted.mock.calls[0]![1] as string[])]]);
    const previous = await settleUnsettledPrevious({
      provider,
      logicalId: 'Wf',
      physicalId: '8789728',
      resourceType: WF,
      recordedProperties: template,
      names,
      previous: template,
      desired: template,
      attemptedItems,
    });
    expect(previous['Tags']).toEqual({ k: 'v', n: 'x' });
    await provider.update('Wf', '8789728', WF, template, previous, {
      unsettledProperties: names,
      unsettledItems: attemptedItems,
    });
    vi.useRealTimers();
    expect(models.get('8789728')!['Tags']).toEqual({ k: 'v' });
  });

  it('an empty model converges nothing beside map tags; an empty Tags map in a real model is a read (#8811)', async () => {
    const attemptedItems = new Map([['Tags', new Set(['n'])]]);
    let names = new Set(['Tags', 'Description']);
    const settle = () =>
      settleUnsettledPrevious({
        provider,
        logicalId: 'Wf',
        physicalId: '8789728',
        resourceType: WF,
        recordedProperties: template,
        names,
        previous: template,
        desired: template,
        attemptedItems,
      });
    const base = cc.getMockImplementation()!;
    // Cloud Control answering `{}` is unanswered: refused, never "AWS holds no tags".
    cc.mockImplementation(async (cmd) =>
      cmd.constructor.name === 'GetResourceCommand'
        ? { ResourceDescription: { Identifier: '8789728', Properties: '{}' } }
        : base(cmd)
    );
    await expect(settle()).rejects.toThrow(/could not be read to converge it/);
    // Tags alone keep their unreadable path: left as recorded (the caller warns).
    names = new Set(['Tags']);
    expect((await settle())['Tags']).toEqual(template['Tags']);
    cc.mockImplementation(base);
    // A model that answers, with an empty Tags map: the map branch adds nothing.
    const held = models.get('8789728')!;
    models.set('8789728', { ...held, Tags: {} });
    const previous = await settle();
    expect(previous['Tags']).toEqual(template['Tags']);
    models.set('8789728', held);
  });

  it('a read-back with malformed Tags does not confirm an untag', async () => {
    const base = omics.getMockImplementation()!;
    omics.mockImplementation(async (cmd) => {
      const out = await base(cmd);
      models.set('8789728', { ...models.get('8789728')!, Tags: 'garbled' });
      return out;
    });
    await expect(
      provider.update('Wf', '8789728', WF, { ...template, Tags: {} }, template)
    ).rejects.toThrow(/Omics did not confirm the update of Wf \(Tags\)/);
  });

  it('a kept removal alone reads nothing before sending nothing', async () => {
    const { Description: _d, ...desired } = template;
    void _d;
    await provider.update('Wf', '8789728', WF, desired, template);
    expect(sentCc()).not.toContain('GetResourceCommand');
  });

  it('a physical id that does not match the read model is refused before any Omics call', async () => {
    models.set('999', { ...models.get('8789728')! });
    await expect(
      provider.update('Wf', '999', WF, { ...template, Description: 'd2' }, template)
    ).rejects.toThrow(/Cannot identify Wf for its Omics update/);
    expect(omics).not.toHaveBeenCalled();
  });
});

describe('go-to-k/cdkd#8798 review: tag edge cases', () => {
  const at50 = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`t${i}`, 'v']));

  it('a key swap at the 50-tag limit untags first, then tags', async () => {
    models.set('8789728', { ...models.get('8789728')!, Tags: at50 });
    const { t49: _gone, ...kept } = at50;
    void _gone;
    const previous = { ...template, Tags: at50 };
    await provider.update('Wf', '8789728', WF, { ...template, Tags: { ...kept, t50: 'v' } }, previous);
    expect(sentOmics().map(([name]) => name)).toEqual(['UntagResourceCommand', 'TagResourceCommand']);
    expect(Object.keys(models.get('8789728')!['Tags'] as Bag)).toHaveLength(50);
  });

  it('a TagResource refused after the untag propagates, Tags marked, nothing recorded as added', async () => {
    const base = omics.getMockImplementation()!;
    omics.mockImplementation(async (cmd) => {
      if (cmd.constructor.name === 'TagResourceCommand') throw new Error('refused');
      return base(cmd);
    });
    const markUnsettled = vi.fn();
    const markAttempted = vi.fn();
    await expect(
      provider.update('Wf', '8789728', WF, { ...template, Tags: { n: 'x' } }, template, {
        markUnsettled,
        markAttempted,
      } as never)
    ).rejects.toThrow(/refused/);
    expect(sentOmics().map(([name]) => name)).toEqual(['UntagResourceCommand', 'TagResourceCommand']);
    expect(markUnsettled.mock.calls.map(([k]) => k)).toEqual(['Tags']);
    expect(markAttempted).not.toHaveBeenCalled();
  });

  it('an added key named like an Object member is recorded; a malformed held read fails closed', async () => {
    const markAttempted = vi.fn();
    await provider.update('Wf', '8789728', WF, { ...template, Tags: { k: 'v', constructor: 'c' } }, template, {
      markUnsettled: vi.fn(),
      markAttempted,
    } as never);
    expect(markAttempted).toHaveBeenCalledWith('Tags', ['constructor']);
    omics.mockClear();
    models.set('8789728', { ...models.get('8789728')!, Tags: 'garbled' });
    await expect(
      provider.update('Wf', '8789728', WF, { ...template, Tags: { k: 'v2' } }, template)
    ).rejects.toThrow(/Cannot read the tags of Wf before tagging it/);
    expect(omics).not.toHaveBeenCalled();
  });

  it('an unsettled Tags re-send to an empty map stays whole, so the step untags (resender)', () => {
    const gen = new JsonPatchGenerator();
    const context = { unsettledProperties: new Set(['Tags']) };
    const previous = { Tags: { n: 'x' } };
    const whole = resender(gen, { Tags: {} }, context, new Set(['Tags']))(previous);
    expect(whole).toContainEqual(expect.objectContaining({ path: '/Tags' }));
    expect(planOmicsWorkflowUpdate(WF, whole, previous, { Tags: {} }, true)).toEqual({
      fields: {},
      tagSet: {},
      untag: ['n'],
    });
  });

  it('a revert untags an added key that shows up only after the first read (confirm loop)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    provider.sleep = async (ms: number) => {
      vi.setSystemTime(Date.now() + ms);
    };
    const appearAt = Date.now() + 20_000;
    const realGet = cc.getMockImplementation()!;
    cc.mockImplementation(async (cmd) => {
      if (Date.now() >= appearAt && !(models.get('8789728')!['Tags'] as Bag)['n'] && !omics.mock.calls.some(([c]) => c.constructor.name === 'UntagResourceCommand')) {
        models.set('8789728', { ...models.get('8789728')!, Tags: { k: 'v', n: 'x' } });
      }
      return realGet(cmd);
    });
    const names = new Set(['Tags']);
    await provider.update('Wf', '8789728', WF, template, template, {
      unsettledProperties: names,
      unsettledItems: new Map([['Tags', new Set(['n'])]]),
      replayingState: true,
    } as never);
    expect(sentOmics()).toContainEqual(['UntagResourceCommand', { resourceArn: WF_ARN, tagKeys: ['n'] }]);
    expect(models.get('8789728')!['Tags']).toEqual({ k: 'v' });
  });

  it('a capacity carried with STATIC is sent and confirmed but never marked or reported', async () => {
    models.set('8789728', { ...models.get('8789728')!, StorageType: 'DYNAMIC', StorageCapacity: 1200 });
    const previous = { ...template, StorageType: 'DYNAMIC', StorageCapacity: 1200 };
    const markUnsettled = vi.fn();
    const result = await provider.update('Wf', '8789728', WF, { ...previous, StorageType: 'STATIC' }, previous, {
      markUnsettled,
      markAttempted: vi.fn(),
    } as never);
    expect(sentOmics()).toEqual([
      ['UpdateWorkflowCommand', { id: '8789728', storageType: 'STATIC', storageCapacity: 1200 }],
    ]);
    expect(markUnsettled.mock.calls.map(([k]) => k)).toEqual(['StorageType']);
    expect(result.sentTopLevelKeys).toEqual(['StorageType']);
  });

  it('a tag key `__proto__` stays an own key through the plan and the Cloud Control bag', async () => {
    const desired = JSON.parse('{"Tags":{"__proto__":"p","k":"v"}}') as Bag;
    expect(Object.keys(planOmicsWorkflowUpdate(WF, [{ op: 'add', path: '/Tags', value: desired['Tags'] }], { Tags: { k: 'v' } }, desired)!.tagSet)).toEqual(['__proto__']);
    await provider.update('Wf', '8789728', WF, { ...template, ...desired }, template);
    expect(sentOmics()).toEqual([['TagResourceCommand', { resourceArn: WF_ARN, tags: JSON.parse('{"__proto__":"p"}') }]]);
    expect(Object.keys(models.get('8789728')!['Tags'] as Bag).sort()).toEqual(['__proto__', 'k']);
  });

  it('a malformed held tag read refuses before any Omics client exists', async () => {
    models.set('8789728', { ...models.get('8789728')!, Tags: 'garbled' });
    await expect(
      provider.update('Wf', '8789728', WF, { ...template, Tags: { k: 'v2' } }, template)
    ).rejects.toThrow(/Cannot read the tags of Wf before tagging it/);
    expect(regions).not.toHaveBeenCalled();
    expect(dispose).not.toHaveBeenCalled();
  });

  it('a step with only kept removals reads and sends nothing', async () => {
    const live = { readRequired: vi.fn(), invalidate: vi.fn() };
    const result = await applyOmicsWorkflowUpdate(WF, {
      logicalId: 'Wf',
      physicalId: '8789728',
      previous: template,
      desired: { ...template, Description: undefined },
      patch: [{ op: 'remove', path: '/Description' }],
      context: undefined,
      live: live as never,
      region: async () => 'us-east-1',
    });
    expect(result).toEqual({ sent: false, written: [] });
    expect(live.readRequired).not.toHaveBeenCalled();
  });
});

describe('planOmicsWorkflowUpdate', () => {
  const previous = { Description: 'd1', Tags: { k: 'v' } };
  it('declines any op it does not map, so the update goes to Cloud Control as before', () => {
    for (const patch of [
      [{ op: 'add' as const, path: '/Main', value: 'x' }],
      [{ op: 'add' as const, path: '/Description/x', value: 'x' }],
      [{ op: 'remove' as const, path: '/Description/x' }],
      [{ op: 'add' as const, path: '/Tags/k/x', value: 'x' }],
    ]) {
      expect(planOmicsWorkflowUpdate(WF, patch, previous, { Description: 'x', Main: 'x' })).toBeUndefined();
    }
    expect(planOmicsWorkflowUpdate('AWS::Omics::RunGroup', [], previous, previous)).toBeUndefined();
    // Workflow StorageCapacity is create-only (a change replaces): not this step's.
    expect(
      planOmicsWorkflowUpdate(WF, [{ op: 'add', path: '/StorageCapacity', value: 2 }], {}, { StorageCapacity: 2 })
    ).toBeUndefined();
  });

  it('a STATIC version storage type goes with the declared capacity', () => {
    const desired = { StorageType: 'STATIC', StorageCapacity: 1200 };
    expect(
      planOmicsWorkflowUpdate(WFV, [{ op: 'replace', path: '/StorageType', value: 'STATIC' }], {}, desired)
    ).toEqual({ fields: { storageType: 'STATIC', storageCapacity: 1200 }, tagSet: {}, untag: [] });
    // A DYNAMIC version has no capacity to send.
    expect(
      planOmicsWorkflowUpdate(WFV, [{ op: 'replace', path: '/StorageType', value: 'DYNAMIC' }], {}, { ...desired, StorageType: 'DYNAMIC' })
    ).toEqual({ fields: { storageType: 'DYNAMIC' }, tagSet: {}, untag: [] });
  });

  it('a workflow switched to STATIC sends its declared capacity too', () => {
    const desired = { StorageType: 'STATIC', StorageCapacity: 1200 };
    expect(
      planOmicsWorkflowUpdate(WF, [{ op: 'replace', path: '/StorageType', value: 'STATIC' }], {}, desired)
    ).toEqual({ fields: { storageType: 'STATIC', storageCapacity: 1200 }, tagSet: {}, untag: [] });
  });

  it('one tag key of the #8098 re-send is taken', () => {
    expect(
      planOmicsWorkflowUpdate(WF, [{ op: 'add', path: '/Tags/k', value: 'v' }], previous, previous, true)
    ).toEqual({ fields: {}, tagSet: { k: 'v' }, untag: [] });
  });

  it('re-tags every desired key when Tags are unsettled (#8098)', () => {
    expect(
      planOmicsWorkflowUpdate(WF, [{ op: 'add', path: '/Tags', value: { k: 'v' } }], previous, previous, true)
    ).toEqual({ fields: {}, tagSet: { k: 'v' }, untag: [] });
  });

  it('every mapped key has a measured removal row, as every row maps a key', () => {
    for (const type of [WF, WFV]) {
      const rows = CC_TOP_LEVEL_REMOVALS.get(type) ?? {};
      expect(Object.keys(rows).sort()).toEqual(
        expect.arrayContaining(type === WF ? ['Description', 'Name', 'StorageType', 'Tags'] : ['Description', 'StorageCapacity', 'StorageType', 'Tags'])
      );
      expect(rows['Tags']?.verdict).toBe('reset');
      for (const key of Object.keys(rows).filter((k) => k !== 'Tags'))
        expect(rows[key]?.verdict).toBe('kept-cfn-parity');
    }
  });
});
