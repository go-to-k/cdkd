import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { fakeAttempts } from './fake-attempts.js';
import { settleUnsettledPrevious } from '../../../src/deployment/unsettled-convergence.js';
import { serviceTagBaseline } from '../../../src/provisioning/cloud-control/rollback-tag-ownership.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';

const cc = vi.fn();
const cfn = vi.fn();
const native = vi.fn();
const dispose = vi.fn();
const regions = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: cc, config: { region: async () => 'eu-west-1' } },
    cloudFormation: { send: cfn },
  }),
}));
vi.mock('@aws-sdk/client-customer-profiles', async (original) => ({
  ...(await original<typeof import('@aws-sdk/client-customer-profiles')>()),
  CustomerProfilesClient: class {
    constructor(config: { region: string }) {
      regions(config.region);
    }
    private readonly attempts = fakeAttempts();
    middlewareStack = this.attempts.middlewareStack;
    send = (command: unknown) => this.attempts.attempt(async () => native(command));
    destroy = dispose;
  },
}));

const type = 'AWS::CustomerProfiles::SegmentDefinition';
const id = 'domain|segment';
const arn = 'arn:aws:profile:eu-west-1:account:domains/domain/segment-definitions/segment';
const names = { DomainName: 'domain', SegmentDefinitionName: 'segment', DisplayName: 'segment' };
const external = { Key: 'other', Value: 'keep' };
const oldTag = { Key: 'managed', Value: 'old' };
const change = { Key: 'managed', Value: 'updated' };
type Bag = Record<string, unknown>;
function groups(d: Bag) {
  return {
    Include: 'ALL',
    Groups: [{ Type: 'ALL' }, { Type: 'ALL', Dimensions: [{ ProfileAttributes: {} }, d] }],
  };
}
const profile = {
  ProfileAttributes: { AccountNumber: { DimensionType: 'INCLUSIVE', Values: ['one'] } },
};
const base = { ...names, SegmentGroups: groups(profile) };
const model = {
  ...names,
  SegmentDefinitionArn: arn,
  SegmentGroups: groups({ ...profile, CalculatedAttributes: {} }),
};
let live: Bag;
let tags: Map<string, string>;
let provider: CloudControlProvider;
const update = (desired: Bag, previous: Bag) =>
  provider.update('Segment', id, type, desired, previous);

afterEach(() => {
  vi.useRealTimers();
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  live = model;
  tags = new Map([external, oldTag].map((t) => [t.Key, t.Value]));
  cfn.mockResolvedValue({
    Schema: JSON.stringify({
      properties: { SegmentDefinitionArn: { type: 'string' } },
      readOnlyProperties: ['/properties/SegmentDefinitionArn'],
      writeOnlyProperties: [],
    }),
  });
  cc.mockImplementation(async (cmd) => {
    switch (cmd.constructor.name) {
      case 'GetResourceCommand':
        return {
          ResourceDescription: {
            Identifier: id,
            Properties: JSON.stringify({
              ...live,
              Tags: Array.from(tags, ([Key, Value]) => ({ Key, Value })),
            }),
          },
        };
      case 'UpdateResourceCommand':
        throw new Error('Cloud Control refused the patch');
      default:
        throw new Error(cmd.constructor.name);
    }
  });
  native.mockImplementation(async (cmd) => {
    const { resourceArn } = cmd.input;
    expect(resourceArn).toBe(arn);
    switch (cmd.constructor.name) {
      case 'TagResourceCommand':
        for (const [k, v] of Object.entries<string>(cmd.input.tags)) tags.set(k, v);
        break;
      case 'UntagResourceCommand':
        for (const key of cmd.input.tagKeys) tags.delete(key);
        break;
      default:
        throw new Error(cmd.constructor.name);
    }
    return {};
  });
  provider = new CloudControlProvider();
  provider.sleep = async (ms: number) => {
    vi.setSystemTime(Date.now() + ms);
  };
});

describe('Customer Profiles tag-only updates (#8242)', () => {
  for (const branch of ['ProfileAttributes', 'CalculatedAttributes']) {
    for (const oldValue of [undefined, 'old']) {
      for (const newValue of [undefined, '', 'new']) {
        if (oldValue === newValue) continue;
        it(`${branch}: ${oldValue} -> ${newValue}`, async () => {
          const segment = { ...names, SegmentGroups: groups({ [branch]: { criterion: {} } }) };
          live = {
            ...model,
            SegmentGroups: groups({
              CalculatedAttributes: {},
              ProfileAttributes: {},
              [branch]: { criterion: {} },
            }),
          };
          if (oldValue === undefined) tags.delete('managed');
          const previous = {
            ...segment,
            Description: 'retained',
            SegmentSort: {},
            ...(oldValue !== undefined && { Tags: [oldTag] }),
          };
          const desired = {
            ...segment,
            ...(newValue !== undefined && { Tags: [{ Key: 'managed', Value: newValue }] }),
          };
          const result = await update(desired, previous);
          expect(result).toMatchObject({
            physicalId: id,
            wasReplaced: false,
            sentTopLevelKeys: newValue === undefined ? [] : ['Tags'],
          });
          expect(tags.get('managed')).toBe(newValue);
          expect(tags.get('other')).toBe('keep');
          expect(regions).toHaveBeenCalledWith('eu-west-1');
          expect(dispose).toHaveBeenCalledOnce();
          expect(native).toHaveBeenCalledOnce();
          expect(result.attributes?.['SegmentDefinitionArn']).toBe(arn);
        });
      }
    }
  }

  it("keeps another owner's tag when a rollback undoes a refused tag call (#8876)", async () => {
    const mine = { Key: 'other', Value: 'mine' };
    const spies = (['warn', 'log', 'error'] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => undefined)
    );
    await provider.update('Segment', id, type, { ...base, Tags: [oldTag] }, { ...base, Tags: [oldTag, mine] }, {
      replayingState: true,
      previousIsAttempted: true,
      unsettledProperties: new Set(['Tags']),
    });
    const printed = spies.flatMap((spy) => spy.mock.calls.flat()).join('\n');
    for (const spy of spies) spy.mockRestore();
    expect(tags.get('other')).toBe('keep');
    expect(printed).toContain('a tag with the key other, but');
  });

  it('removes no unrecorded tag when the live tags are unreadable (#8876)', () => {
    const previous = { Tags: [oldTag, external] };
    const context = { previousIsAttempted: true as const };
    const baseline = serviceTagBaseline(previous, { Tags: [oldTag] }, { Tags: [{ Key: 'other' }] }, context);
    expect(baseline['Tags']).toEqual([oldTag]);
  });

  it('resends the desired tags when the previous write is unsettled', async () => {
    const same = { ...base, Tags: [oldTag] };
    native.mockRejectedValueOnce(new Error('resend rejected'));
    await expect(
      provider.update('Segment', id, type, same, same, { unsettledProperties: new Set(['Tags']) })
    ).rejects.toThrow('resend rejected');
    expect(native.mock.calls[0]?.[0].input).toEqual({ resourceArn: arn, tags: { managed: 'old' } });
  });
  it('retries a partial update without removing unrelated keys', async () => {
    const previous = { ...base, Tags: [oldTag] };
    const desired = { ...base, Tags: [{ Key: 'new', Value: 'added' }] };
    const apply = native.getMockImplementation()!;
    native.mockImplementationOnce(apply).mockRejectedValueOnce(new Error('tag removal denied'));
    await expect(update(desired, previous)).rejects.toThrow('tag removal denied');
    expect(dispose).toHaveBeenCalledOnce();
    expect(tags.get('new')).toBe('added');
    await update(desired, previous);
    expect(Object.fromEntries(tags)).toEqual({ new: 'added', other: 'keep' });
  });
  it('recovers a partial write when the next deploy returns to the old template', async () => {
    const previous = { ...base, Tags: [oldTag, { Key: 'drop', Value: 'restore' }] };
    tags.set('drop', 'restore');
    const desired = { ...base, Tags: [change, { Key: 'new', Value: 'added' }] };
    const markUnsettled = vi.fn();
    const markAttempted = vi.fn();
    native
      .mockImplementationOnce(native.getMockImplementation()!)
      .mockRejectedValueOnce(new Error('remove failed'));
    await expect(
      provider.update('Segment', id, type, desired, previous, { markUnsettled, markAttempted })
    ).rejects.toThrow('remove failed');
    expect(markUnsettled).toHaveBeenCalledWith('Tags');
    expect(markUnsettled).toHaveBeenCalledBefore(native);
    expect(markAttempted).toHaveBeenCalledWith('Tags', ['new']);
    expect(markAttempted.mock.invocationCallOrder[0]).toBeGreaterThan(
      native.mock.invocationCallOrder[0]!
    );
    expect(markAttempted.mock.invocationCallOrder[0]).toBeLessThan(
      native.mock.invocationCallOrder[1]!
    );
    const names = new Set(['Tags']);
    const attemptedItems = new Map([['Tags', new Set<string>(markAttempted.mock.calls[0]![1])]]);
    const current = await settleUnsettledPrevious({
      provider,
      logicalId: 'Segment',
      physicalId: id,
      resourceType: type,
      recordedProperties: previous,
      names,
      previous,
      desired: previous,
      attemptedItems,
    });
    const result = await provider.update('Segment', id, type, previous, current, {
      unsettledProperties: names,
      unsettledItems: attemptedItems,
    });
    expect(result.leftUnsettled).toBeUndefined();
    expect(Object.fromEntries(tags)).toEqual({ managed: 'old', drop: 'restore', other: 'keep' });
  });
  it.each([true, false])(
    'removes an attempted key first seen during confirmation (old tags: %s)',
    async (hasTags) => {
      if (!hasTags) tags.delete('managed');
      const previous = hasTags ? { ...base, Tags: [oldTag] } : base;
      const start = Date.now();
      const sleep = provider.sleep;
      provider.sleep = async (ms: number) => {
        await sleep(ms);
        if (Date.now() - start === 10000) tags.set('late', 'added');
      };
      const result = await provider.update('Segment', id, type, previous, previous, {
        unsettledProperties: new Set(['Tags']),
        unsettledItems: new Map([['Tags', new Set(['late'])]]),
      });
      expect(result.leftUnsettled).toBeUndefined();
      expect(Date.now() - start).toBeGreaterThanOrEqual(120000);
      expect(
        native.mock.calls
          .filter(([command]) => command.input.tagKeys)
          .map(([command]) => command.input.tagKeys)
      ).toEqual([['late']]);
      expect(Object.fromEntries(tags)).toEqual(
        hasTags ? { managed: 'old', other: 'keep' } : { other: 'keep' }
      );
    }
  );
  it('waits for a managed removal, tolerating unrelated keys during replay', async () => {
    const start = Date.now();
    const result = await provider.update(
      'Segment',
      id,
      type,
      base,
      { ...base, Tags: [oldTag] },
      { unsettledProperties: new Set(['Tags']), replayingState: true }
    );
    expect(result.leftUnsettled).toBeUndefined();
    expect(Date.now() - start).toBe(60000);
    expect(Object.fromEntries(tags)).toEqual({ other: 'keep' });
  });
  it('leaves the old value unsettled when the confirmation read lags', async () => {
    native.mockResolvedValueOnce({});
    const result = await update({ ...base, Tags: [change] }, { ...base, Tags: [oldTag] });
    expect(result.leftUnsettled).toEqual(['Tags']);
    expect(result.effectiveProperties?.['Tags']).toEqual([oldTag]);
  });
  it('fails when drift revert still reports the old tag', async () => {
    native.mockResolvedValueOnce({});
    await expect(
      provider.update(
        'Segment',
        id,
        type,
        { ...base, Tags: [change] },
        { ...base, Tags: [oldTag] },
        { desiredFromAwsReadback: true }
      )
    ).rejects.toThrow('did not confirm');
  });
  it('fails closed to keep the attempted key when a new tag is unconfirmed', async () => {
    tags.delete('managed');
    native.mockResolvedValueOnce({});
    const markAttempted = vi.fn();
    await expect(
      provider.update('Segment', id, type, { ...base, Tags: [change] }, base, { markAttempted })
    ).rejects.toThrow('did not confirm');
    expect(markAttempted).toHaveBeenCalledWith('Tags', ['managed']);
  });
  const settings = {
    Description: 'retained',
    SegmentSort: { Attributes: [{ Name: 'AccountNumber', Order: 'DESC' }] },
  };
  it('restores tags alongside settings still held during rollback', async () => {
    live = { ...model, ...settings };
    const result = await provider.update(
      'Segment',
      id,
      type,
      { ...base, ...settings, Tags: [change] },
      { ...base, Tags: [oldTag] },
      { replayingState: true }
    );
    expect(result.sentTopLevelKeys).toEqual(['Tags']);
    expect(result.effectiveProperties).toBeUndefined();
    expect(tags.get('managed')).toBe('updated');
  });
  it('applies just the tags when CloudFormation keeps changed settings', async () => {
    live = { ...model, ...settings };
    const result = await update(
      { ...base, Description: 'changed', SegmentSort: { Attributes: [] }, Tags: [change] },
      { ...base, ...settings, Tags: [oldTag] }
    );
    expect(result.sentTopLevelKeys).toEqual(['Tags']);
    expect(result.effectiveProperties).toEqual({ ...base, ...settings, Tags: [change] });
    expect(tags.get('managed')).toBe('updated');
  });
  // #8765: the failed deploy's removal of the settings was never sent (an
  // omitRemoval row), so the revert re-adds nothing and restores the tags
  // only. The live model lacking the settings is a record/AWS disagreement
  // older than this deploy (an unsent removal cannot cause it), not one this
  // revert creates.
  it('a rollback restores the tags without re-adding settings the removal never sent', async () => {
    const result = await provider.update(
      'Segment',
      id,
      type,
      { ...base, ...settings, Tags: [change] },
      { ...base, Tags: [oldTag] },
      { replayingState: true }
    );
    expect(result.sentTopLevelKeys).toEqual(['Tags']);
    expect(tags.get('managed')).toBe('updated');
  });
  it('refuses a rollback that cannot restore a setting the failed deploy changed', async () => {
    await expect(
      provider.update(
        'Segment',
        id,
        type,
        { ...base, ...settings, Tags: [change] },
        { ...base, Description: 'changed', Tags: [oldTag] },
        { replayingState: true }
      )
    ).rejects.toThrow('keeps Description');
    expect(native).not.toHaveBeenCalled();
  });
  it('leaves unknown properties to Cloud Control', async () => {
    await expect(
      update({ ...base, FutureField: 'changed', Tags: [change] }, { ...base, Tags: [oldTag] })
    ).rejects.toThrow('Cloud Control refused');
    expect(native).not.toHaveBeenCalled();
  });
  it('keeps the ordinary route when the read model has one branch', async () => {
    live = { ...model, SegmentGroups: base.SegmentGroups };
    await expect(update({ ...base, Tags: [change] }, { ...base, Tags: [oldTag] })).rejects.toThrow(
      'Cloud Control refused'
    );
    expect(native).not.toHaveBeenCalled();
  });
  it('refuses a different live identity before writing', async () => {
    live = { ...model, DomainName: 'other' };
    await expect(update(base, { ...base, Tags: [oldTag] })).rejects.toThrow('Cannot identify');
    expect(native).not.toHaveBeenCalled();
  });
  it('limits SDK tag validation to a tag write on a conflicting model', async () => {
    const duplicate = { ...base, Tags: [oldTag, change] };
    const result = await update({ ...duplicate, Description: 'new' }, duplicate);
    expect(result.sentNothing).toBe(true);
    live = { ...model, SegmentGroups: base.SegmentGroups };
    await expect(update(duplicate, base)).rejects.toThrow('Cloud Control refused');
    expect(native).not.toHaveBeenCalled();
  });
  it.each([['bad'], [oldTag, change]])(
    'refuses invalid tags before writing (%#)',
    async (...invalid) => {
      await expect(update({ ...base, Tags: invalid }, { ...base, Tags: [oldTag] })).rejects.toThrow(
        /Tags|tag keys/
      );
      expect(native).not.toHaveBeenCalled();
    }
  );
});
