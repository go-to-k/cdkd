import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { withResourceDeadline } from '../../../src/deployment/resource-deadline.js';
import { settleUnsettledPrevious } from '../../../src/deployment/unsettled-convergence.js';
import { clearCreateOnlyPropertiesCache } from '../../../src/provisioning/create-only-properties.js';
import { clearReadOnlyPropertiesCache } from '../../../src/provisioning/read-only-properties.js';
import { clearWriteOnlyPropertiesCache } from '../../../src/provisioning/write-only-properties.js';
import { fakeAttempts } from './fake-attempts.js';

const { cc, cfn, ga } = vi.hoisted(() => ({ cc: vi.fn(), cfn: vi.fn(), ga: vi.fn() }));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: cc, config: { region: () => Promise.resolve('eu-west-1') } },
    cloudFormation: { send: cfn },
  }),
}));
vi.mock('@aws-sdk/client-global-accelerator', async (original) => ({
  ...(await original<object>()),
  GlobalAcceleratorClient: class {
    private readonly attempts = fakeAttempts();
    middlewareStack = this.attempts.middlewareStack;
    send = (command: unknown) => this.attempts.attempt(async () => ga(command));
    destroy = () => undefined;
  },
}));

type Bag = Record<string, unknown>;
type Command = { constructor: { name: string }; input: Bag };
type Op = { op: string; path: string; value?: unknown };
const TYPE = 'AWS::GlobalAccelerator::CrossAccountAttachment';
const ARN = 'arn:aws:globalaccelerator::account:attachment/1';
const order: string[] = [];
let live: { Name: string; tags: Record<string, string> };
/** What reads still answer although AWS already holds `live`, until that time. */
let lagging: { until: number; shown: typeof live } | undefined;
let patchSentAt: number | undefined;
const shown = () => (lagging && Date.now() < lagging.until ? lagging.shown : live);
let provider: CloudControlProvider;

const bag = (Name: string, tags?: Record<string, string>) => ({
  Name,
  ...(tags && { Tags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })) }),
});
// The real read model answers `Tags: []` whatever AWS holds.
const model = () => JSON.stringify({ ...bag(shown().Name, {}), AttachmentArn: ARN });

beforeEach(() => {
  vi.clearAllMocks();
  clearCreateOnlyPropertiesCache();
  clearReadOnlyPropertiesCache();
  clearWriteOnlyPropertiesCache();
  order.length = 0;
  lagging = undefined;
  live = { Name: 'old', tags: { a: 'old', gone: 'x' } };
  cfn.mockResolvedValue({
    Schema: JSON.stringify({
      properties: { Name: {}, Tags: {}, AttachmentArn: {} },
      readOnlyProperties: ['/properties/AttachmentArn'],
      primaryIdentifier: ['/properties/AttachmentArn'],
    }),
  });
  cc.mockImplementation((command: Command) => {
    if (command.constructor.name === 'UpdateResourceCommand') {
      patchSentAt ??= Date.now();
      for (const op of JSON.parse(command.input['PatchDocument'] as string) as Op[]) {
        order.push(op.path);
        if (op.path === '/Name') live.Name = op.value as string;
      }
      const ProgressEvent = { RequestToken: 't', OperationStatus: 'SUCCESS', Identifier: ARN };
      return Promise.resolve({ ProgressEvent });
    }
    if (command.constructor.name === 'GetResourceRequestStatusCommand') {
      const ProgressEvent = { OperationStatus: 'SUCCESS', Identifier: ARN };
      return Promise.resolve({ ProgressEvent });
    }
    return Promise.resolve({ ResourceDescription: { Identifier: ARN, Properties: model() } });
  });
  ga.mockImplementation((command: Command) => {
    if (command.constructor.name === 'ListTagsForResourceCommand')
      return Promise.resolve(bag('', shown().tags));
    order.push(command.constructor.name);
    for (const t of (command.input['Tags'] as Array<{ Key: string; Value: string }>) ?? [])
      live.tags[t.Key] = t.Value;
    for (const key of (command.input['TagKeys'] as string[]) ?? []) delete live.tags[key];
    return Promise.resolve({});
  });
  provider = new CloudControlProvider();
  provider.sleep = () => Promise.resolve();
});

describe('an attachment whose tags Cloud Control cannot change (#8876)', () => {
  it('sends the other properties without the tags, then changes the tags', async () => {
    const before = bag('old', { a: 'old', gone: 'x' });
    const result = await provider.update('R', ARN, TYPE, bag('new', { a: 'new' }), before);
    expect(order).toEqual(['/Name', 'TagResourceCommand', 'UntagResourceCommand']);
    expect(live).toEqual({ Name: 'new', tags: { a: 'new' } });
    expect([...(result.sentTopLevelKeys ?? [])].sort()).toEqual(['Name', 'Tags']);
    expect(result.sentNothing).toBeUndefined();
    expect(result.leftUnsettled).toBeUndefined();
  });

  it('removes every tag without a Cloud Control update when Tags leaves the template', async () => {
    await provider.update('R', ARN, TYPE, bag('old'), bag('old', { a: 'old', gone: 'x' }));
    expect(order).toEqual(['UntagResourceCommand']);
    expect(live.tags).toEqual({});
  });

  it('still sends the other properties when the tags are only reordered', async () => {
    const { Tags } = bag('new', live.tags);
    const reordered = { Name: 'new', Tags: [...(Tags ?? [])].reverse() };
    const result = await provider.update('R', ARN, TYPE, reordered, bag('old', live.tags));
    expect(order).toEqual(['/Name']);
    expect(result.sentNothing).toBeUndefined();
  });

  it('marks both when a tag call fails after Cloud Control applied the rest', async () => {
    const answer = ga.getMockImplementation()!;
    ga.mockImplementation((command: Command) =>
      command.constructor.name === 'TagResourceCommand'
        ? Promise.reject(new Error('denied'))
        : answer(command)
    );
    const markUnsettled = vi.fn();
    const failed = provider.update('R', ARN, TYPE, bag('new', { a: 'new' }), bag('old', { a: 'old' }), {
      markUnsettled,
    });
    await expect(failed).rejects.toThrow('denied');
    expect(live.Name).toBe('new');
    expect(new Set(markUnsettled.mock.calls.flat())).toEqual(new Set(['Name', 'Tags']));
  });

  it('sends no tag call once the resource timed out during the Cloud Control update', async () => {
    const answer = cc.getMockImplementation()!;
    cc.mockImplementation(async (command: Command) => {
      const result: unknown = await answer(command);
      if (command.constructor.name === 'UpdateResourceCommand')
        await new Promise((resolve) => setTimeout(resolve, 60));
      return result;
    });
    const markUnsettled = vi.fn();
    let update: Promise<unknown> = Promise.resolve();
    const timedOut = withResourceDeadline(
      () =>
        (update = provider.update('R', ARN, TYPE, bag('new', { a: 'new' }), bag('old', { a: 'old' }), {
          markUnsettled,
        })),
      { warnAfterMs: 5, timeoutMs: 20, onTimeout: () => new Error('timed out') }
    );
    await expect(timedOut).rejects.toThrow('timed out');
    await expect(update).rejects.toThrow('--resource-timeout');
    expect(order).toEqual(['/Name']);
    expect(new Set(markUnsettled.mock.calls.flat())).toEqual(new Set(['Name', 'Tags']));
  });

  it('has marked both at the moment the resource times out in the tag listing', async () => {
    let answerList = (_: unknown): void => undefined;
    ga.mockImplementation(() => new Promise((resolve) => (answerList = resolve)));
    const markUnsettled = vi.fn();
    let update: Promise<unknown> = Promise.resolve();
    const timedOut = withResourceDeadline(
      () =>
        (update = provider.update('R', ARN, TYPE, bag('new', { a: 'new' }), bag('old', { a: 'old' }), {
          markUnsettled,
        })),
      { warnAfterMs: 5, timeoutMs: 40, onTimeout: () => new Error('timed out') }
    );
    await expect(timedOut).rejects.toThrow('timed out');
    expect(new Set(markUnsettled.mock.calls.flat())).toEqual(new Set(['Name', 'Tags']));
    answerList({ Tags: [] });
    await expect(update).rejects.toThrow('--resource-timeout');
  });

  describe('after Cloud Control applied the name and a tag call failed', () => {
    const recorded = bag('old', { a: 'old', gone: 'x' });
    const template = bag('new', { a: 'new', added: '1' });
    const marks = new Set<string>();
    // The confirmation of unsettled properties waits by the clock.
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      provider.sleep = (ms) => {
        vi.setSystemTime(Date.now() + ms);
        return Promise.resolve();
      };
    });
    afterEach(() => vi.useRealTimers());
    const attempted = new Set<string>();

    /** The retry's previous side comes from the engine's own convergence read. */
    async function again(desired: Bag, extra: object = {}) {
      const identity = { provider, logicalId: 'R', physicalId: ARN, resourceType: TYPE };
      const attemptedItems = new Map([['Tags', attempted]]);
      const previous = await settleUnsettledPrevious({
        ...identity,
        recordedProperties: recorded,
        names: marks,
        previous: recorded,
        desired,
        attemptedItems,
      });
      order.length = 0;
      const result = await provider.update('R', ARN, TYPE, desired, previous, {
        unsettledProperties: marks,
        unsettledRecordedValues: recorded,
        unsettledItems: attemptedItems,
        ...extra,
      });
      expect(result.leftUnsettled).toBeUndefined();
      return result;
    }

    async function fail(command: string) {
      marks.clear();
      attempted.clear();
      const answer = ga.getMockImplementation()!;
      ga.mockImplementation((sent: Command) =>
        sent.constructor.name === command
          ? Promise.reject(Object.assign(new Error('denied'), { $metadata: { httpStatusCode: 403 } }))
          : answer(sent)
      );
      const failed = provider.update('R', ARN, TYPE, template, recorded, {
        markUnsettled: (name) => marks.add(name),
        markAttempted: (_, items) => items.forEach((item) => attempted.add(item)),
      });
      await expect(failed).rejects.toThrow('denied');
      ga.mockImplementation(answer);
      expect([...marks].sort()).toEqual(['Name', 'Tags']);
      expect(live.Name).toBe('new');
    }

    it.each([
      ['TagResourceCommand', ['TagResourceCommand', 'UntagResourceCommand']],
      ['UntagResourceCommand', ['UntagResourceCommand']],
    ])('%s: the next deploy sends only what is missing', async (command, missing) => {
      await fail(command);
      await again(template);
      expect(order).toEqual(missing);
      expect(live).toEqual({ Name: 'new', tags: { a: 'new', added: '1' } });
    });

    it.each(['TagResourceCommand', 'UntagResourceCommand'])(
      '%s: a rollback undoes the half that landed',
      async (command) => {
        await fail(command);
        await again(recorded, { replayingState: true, unsettledRecordedValues: template });
        expect(order).toContain('/Name');
        expect(live).toEqual({ Name: 'old', tags: { a: 'old', gone: 'x' } });
      }
    );

    it('reports the tags confirmed, so the engine drops their mark', async () => {
      await fail('TagResourceCommand');
      const result = await again(template);
      expect(result.confirmedLists).toEqual(['Tags']);
    });

    it('asks Global Accelerator nothing when only the name is unsettled', async () => {
      live = { Name: 'new', tags: { a: 'old', gone: 'x' } };
      marks.clear();
      marks.add('Name');
      ga.mockClear();
      await again({ ...recorded, Name: 'new' });
      expect(ga).not.toHaveBeenCalled();
    });

    // `rollback --revert-failed`: the previous side is what the failed update meant to send.
    const revertFailed = (extra: object = {}) =>
      provider.update('R', ARN, TYPE, bag('old', { a: 'old' }), bag('new', { a: 'old', owner: 'mine' }), {
        replayingState: true,
        previousIsAttempted: true,
        unsettledProperties: new Set(['Name', 'Tags']),
        ...extra,
      });

    it.each([
      ['the tag call failed', ['Name', 'Tags']],
      ['the Cloud Control half failed', ['Name']],
    ])("keeps another owner's tag, and writes no tag, when %s", async (_, unsettled) => {
      live = { Name: 'new', tags: { a: 'old', owner: 'external' } };
      order.length = 0;
      await revertFailed({ unsettledProperties: new Set(unsettled) });
      expect(live).toEqual({ Name: 'old', tags: { a: 'old', owner: 'external' } });
      if (!unsettled.includes('Tags')) expect(order).toEqual(['/Name']);
    });

    it('leaves an unchanged tag someone else edited, with no tag call', async () => {
      live = { Name: 'new', tags: { a: 'edited' } };
      order.length = 0;
      const previous = bag('new', { a: 'old', owner: 'mine' });
      live.tags['owner'] = 'external';
      await provider.update('R', ARN, TYPE, bag('old', { a: 'old' }), previous, {
        replayingState: true,
        previousIsAttempted: true,
        unsettledProperties: new Set(['Name']),
      });
      expect(order).toEqual(['/Name']);
      expect(live.tags).toEqual({ a: 'edited', owner: 'external' });
    });

    it('removes a tag the listing does not show yet, which may be an addition that lags', async () => {
      live = { Name: 'new', tags: { a: 'old' } };
      order.length = 0;
      await revertFailed({ unsettledProperties: new Set(['Name']) });
      expect(order).toContain('UntagResourceCommand');
    });

    // The state masks a key that holds a secret, and the journal masks a value that holds one.
    it.each([
      ['removes a tag whose recorded key and value are masked', ['team***'], '***', {}],
      ["keeps another owner's tag when nothing was recorded", [], '***', { teamstage: 'stage' }],
      ["keeps another owner's tag beside a value of asterisks", [], '****', { teamstage: 'stage' }],
    ])('%s', async (_, items, Value, left) => {
      live = { Name: 'new', tags: { a: 'old', teamstage: 'stage' } };
      const previous = bag('new', { a: 'old', teamstage: Value });
      await provider.update('R', ARN, TYPE, bag('old', { a: 'old' }), previous, {
        replayingState: true,
        previousIsAttempted: true,
        unsettledProperties: new Set(['Name', 'Tags']),
        ...(items.length > 0 && { unsettledItems: new Map([['Tags', new Set(items)]]) }),
      });
      expect(live.tags).toEqual({ a: 'old', ...left });
    });

    it('removes a tag AWS shows as sent, although a force quit lost the record of it', async () => {
      live = { Name: 'new', tags: { a: 'old', owner: 'mine' } };
      await revertFailed();
      expect(live).toEqual({ Name: 'old', tags: { a: 'old' } });
    });

    it('removes a tag the failed update is recorded as having set, also one changed since', async () => {
      live = { Name: 'new', tags: { a: 'old', owner: 'changed' } };
      await revertFailed({ unsettledItems: new Map([['Tags', new Set(['owner'])]]) });
      expect(live).toEqual({ Name: 'old', tags: { a: 'old' } });
    });

    it('removes the tags a successful update set, also one changed since', async () => {
      live = { Name: 'new', tags: { a: 'old', owner: 'changed' } };
      const previous = bag('new', { a: 'old', owner: 'mine' });
      const context = { replayingState: true };
      await provider.update('R', ARN, TYPE, bag('old', { a: 'old' }), previous, context);
      expect(live).toEqual({ Name: 'old', tags: { a: 'old' } });
    });

    it('sends no tag call again when only the confirming read failed', async () => {
      await fail('UntagResourceCommand');
      delete live.tags['gone'];
      await again(template);
      expect(order).toEqual([]);
    });

    it.each([
      ['a rollback', { replayingState: true, unsettledRecordedValues: template }],
      ['a template that went back', {}],
    ])('%s does not take a read that lags for the recorded state', async (_, extra) => {
      await fail('UntagResourceCommand');
      lagging = { until: Date.now() + 30_000, shown: { Name: 'old', tags: { a: 'old', gone: 'x' } } };
      patchSentAt = undefined;
      const start = Date.now();
      await again(recorded, extra);
      // At once, not by the re-send that follows a minute of stable reads.
      expect(patchSentAt! - start).toBeLessThan(5_000);
      if ('replayingState' in extra) expect(order.slice(0, 2)).toEqual(['/Name', 'TagResourceCommand']);
      expect(live).toEqual({ Name: 'old', tags: { a: 'old', gone: 'x' } });
    });

    it('sends the name again when the template goes back to the recorded one', async () => {
      await fail('UntagResourceCommand');
      await again(recorded);
      expect(order).toContain('/Name');
      expect(live).toEqual({ Name: 'old', tags: { a: 'old', gone: 'x' } });
    });
  });

  it('marks only the tags unsettled when AWS does not show them yet', async () => {
    ga.mockImplementation(() => Promise.resolve(bag('', { a: 'old' })));
    const before = bag('old', { a: 'old' });
    const result = await provider.update('R', ARN, TYPE, bag('new', { a: 'new' }), before);
    expect(result.leftUnsettled).toEqual(['Tags']);
    expect(result.effectiveProperties).toEqual(bag('new', { a: 'old' }));
    expect(live.Name).toBe('new');
  });
});
