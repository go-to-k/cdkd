import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  completeMarkedCopy,
  recreateMarkerOf,
  refusedForItsMarker,
  removeRecreateMarker,
  withRecreateMarker,
  type MarkedCopyScope,
} from '../../../src/deployment/rollback-executor/recreate-marker.js';
import {
  RECREATE_MARKER_TAG_KEY,
  withoutRecreateMarkerTag,
} from '../../../src/deployment/rollback-executor/recreate-marker-tag.js';
import { removeLeftoverMarker } from '../../../src/deployment/rollback-executor/replay-failed-replaced-deleted.js';
import { markCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';
import type { UpdateContext } from '../../../src/types/resource.js';

vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../../src/provisioning/create-only-properties.js')
  >()),
  getCreateOnlyPropertyPaths: async () => [['RoleName'], ['Nested', 'Leaf']],
}));

const TYPE = 'AWS::IAM::Role';
const KEY = RECREATE_MARKER_TAG_KEY;
type Bag = Record<string, unknown>;

const provider = {
  create: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
  readCurrentState: vi.fn(),
  import: vi.fn(),
  getAttribute: vi.fn(),
};
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
let live: Bag;

const scope = (desired: Bag, over: Bag = {}): MarkedCopyScope =>
  ({
    op: { logicalId: 'R', changeType: 'UPDATE', resourceType: TYPE, physicalId: 'r' },
    oldType: TYPE,
    physicalId: 'r',
    provider: { ...provider, ...over },
    desired,
    prev: {
      physicalId: 'r',
      resourceType: TYPE,
      properties: desired,
      attributes: { RoleId: 'old', Arn: 'arn:old', Extra: 'x' },
      dependencies: [],
    },
    stackName: 'S',
    secrets: new Map(),
    ctx: { region: 'us-east-1', logger },
    mask: (text: string) => text,
  }) as unknown as MarkedCopyScope;

beforeEach(() => {
  live = {};
  provider.readCurrentState.mockImplementation(async () => live);
  provider.import.mockImplementation(async () => ({
    physicalId: 'r',
    attributes: { Arn: 'arn:new' },
  }));
  provider.getAttribute.mockImplementation(async (_id: string, _t: string, key: string) =>
    key === 'Extra' ? 'live-extra' : undefined
  );
  provider.update.mockImplementation(async () => ({ physicalId: 'r', wasReplaced: false }));
});

describe('which re-creates carry the marker (#9625)', () => {
  const op = { recreateToken: 't', oldDeletedBeforeCreate: true } as const;

  it('only a delete-first op with a token, of a listed type, on the SDK route', () => {
    expect(recreateMarkerOf(op, TYPE, 'sdk')).toBe('t');
    expect(recreateMarkerOf(op, TYPE, undefined)).toBe('t');
    expect(recreateMarkerOf(op, TYPE, 'cc-api')).toBeUndefined();
    expect(recreateMarkerOf(op, 'AWS::SQS::Queue', 'sdk')).toBeUndefined();
    expect(recreateMarkerOf({ recreateToken: 't' }, TYPE, 'sdk')).toBeUndefined();
    expect(recreateMarkerOf({ ...op, recreateToken: '' }, TYPE, 'sdk')).toBeUndefined();
    expect(recreateMarkerOf({ oldDeletedBeforeCreate: true }, TYPE, 'sdk')).toBeUndefined();
  });

  it('adds one tag, unless the list is full, unreadable or already holds the key', () => {
    const tags = (n: number): Bag[] =>
      Array.from({ length: n }, (_, i) => ({ Key: `k${i}`, Value: 'v' }));
    expect(withRecreateMarker(TYPE, 'us-east-1', { A: 1 }, 't')).toEqual({ A: 1, Tags: [{ Key: KEY, Value: 't' }] });
    expect(withRecreateMarker(TYPE, 'us-east-1', { Tags: tags(49) }, 't')!['Tags']).toHaveLength(50);
    expect(withRecreateMarker(TYPE, 'us-east-1', { Tags: tags(50) }, 't')).toBeUndefined();
    expect(withRecreateMarker(TYPE, 'us-east-1', { Tags: { k: 'v' } }, 't')).toBeUndefined();
    expect(withRecreateMarker(TYPE, 'us-east-1', { Tags: [{ Key: KEY, Value: 'mine' }] }, 't')).toBeUndefined();
  });

  it("strips only this op's own token", () => {
    const own = { Key: KEY, Value: 't' };
    const other = { Key: KEY, Value: 'mine' };
    expect(withoutRecreateMarkerTag({ Tags: [own] }, 't')).toEqual({ Tags: [] });
    expect(withoutRecreateMarkerTag({ Tags: [own] }, 't', {})).toEqual({});
    expect(withoutRecreateMarkerTag({ Tags: [other] }, 't', {})).toEqual({ Tags: [other] });
  });

  it("goes on a global table's replica in the stack's region, and comes off it", () => {
    const own = { Key: KEY, Value: 't' };
    const far = { Region: 'eu-west-1', Tags: [] };
    const near = { Region: 'us-east-1' };
    const add = (bag: Bag): Bag | undefined =>
      withRecreateMarker('AWS::DynamoDB::GlobalTable', 'us-east-1', bag, 't');
    const marked = add({ Replicas: [far, near] })!;
    expect(marked).toEqual({ Replicas: [far, { ...near, Tags: [own] }] });
    expect(add({ Replicas: [far] })).toBeUndefined();
    expect(add({})).toBeUndefined();
    expect(withoutRecreateMarkerTag(marked, 't', { Replicas: [far, near] })).toEqual({
      Replicas: [far, near],
    });
    expect(withoutRecreateMarkerTag(marked, 't')).toEqual({
      Replicas: [far, { ...near, Tags: [] }],
    });
  });
});

describe('a create refused for its marker (#9625)', () => {
  const wrapped = (cause: Error): Error => new ProvisioningError('x', TYPE, 'R', 'r', cause);
  const named = (name: string): Error => Object.assign(new Error('x'), { name });

  it('is one AWS denied, or refused over its tags, that made nothing', () => {
    expect(refusedForItsMarker(wrapped(named('AccessDenied')), 'R', TYPE)).toBe(true);
    expect(refusedForItsMarker(wrapped(named('InvalidTagParameterException')), 'R', TYPE)).toBe(true);
    expect(refusedForItsMarker(wrapped(named('MalformedPolicyDocument')), 'R', TYPE)).toBe(false);
    const made = markCreatedBeforeFailure(wrapped(named('AccessDenied')), 'R', TYPE, 'r');
    expect(refusedForItsMarker(made, 'R', TYPE)).toBe(false);
  });
});

describe('completing a half-made copy (#9625)', () => {
  const call = (): { desired: Bag; previous: Bag; context: UpdateContext } => {
    const [, , , desired, previous, context] = provider.update.mock.calls[0]!;
    return { desired, previous, context };
  };

  it('sends what AWS lacks or holds differently, never a create-only key, Code, Content, Attachments or Tags', async () => {
    live = { Path: '/p/', Description: 'aws' };
    const desired = {
      RoleName: 'r',
      Path: '/p/',
      Description: 'declared',
      MaxSessionDuration: 7200,
      Code: { ZipFile: 'z' },
      Content: 'c',
      Attachments: [{ Key: 'SourceUrl', Values: ['s3://b/k'] }],
      Tags: [{ Key: 'k', Value: 'v' }],
      Unset: undefined,
    };
    await completeMarkedCopy(scope(desired), 'new');
    expect(provider.update).toHaveBeenCalledTimes(1);
    const { previous, context } = call();
    // The baseline of a name being completed is what AWS holds.
    const { MaxSessionDuration: _lacking, ...held } = desired;
    expect(previous).toEqual({ ...held, Description: 'aws' });
    expect([...context.unsettledProperties!]).toEqual(['Description', 'MaxSessionDuration']);
    expect(context.replayingState).toBe(true);
    // The provider's identity check needs the copy's own identity, not the deleted one's.
    expect(context.recordedAttributes).toMatchObject({ RoleId: 'new', Arn: 'arn:new' });
  });

  it("never names another owner's entries as the baseline, nor takes them for something missing", async () => {
    live = { Attached: ['a', 'foreign'], Inline: [{ N: 'x', D: 1 }], Doc: { mine: 1, theirs: 2 } };
    const desired = { Attached: ['a'], Inline: [{ N: 'x', D: 1 }, { N: 'y', D: 2 }], Doc: { mine: 3 } };
    await completeMarkedCopy(scope(desired), 'new');
    const { previous, context } = call();
    expect(previous).toEqual({ Attached: ['a'], Inline: [{ N: 'x', D: 1 }], Doc: { mine: 1 } });
    expect([...context.unsettledProperties!]).toEqual(['Doc', 'Inline']);
    provider.update.mockClear();
    live = { Attached: ['foreign', 'a'] };
    await completeMarkedCopy(scope({ Attached: ['a'] }), 'new');
    expect(provider.update).not.toHaveBeenCalled();
  });

  it('hides what another owner added to an object that is no policy document', async () => {
    const own = { StreamViewType: 'KEYS_ONLY', Tags: [{ Key: 's', Value: '1' }] };
    live = { StreamSpecification: { ...own, Tags: [...own.Tags, { Key: 'foreign', Value: 'f' }] } };
    await completeMarkedCopy(scope({ StreamSpecification: own, Extra: 1 }), 'new');
    expect(call().previous).toEqual({ StreamSpecification: own });
  });

  it('shows a document that differs only by an addition as AWS holds it, so it is sent', async () => {
    const own = { Effect: 'Allow', Action: 'sts:AssumeRole' };
    const trust = { Statement: [own, { Effect: 'Allow', Action: 'foreign' }] };
    live = { AssumeRolePolicyDocument: trust };
    await completeMarkedCopy(scope({ AssumeRolePolicyDocument: { Statement: [own] } }), 'new');
    expect(call().previous).toEqual({ AssumeRolePolicyDocument: trust });
  });

  it('sends an ordered list AWS holds in another order, foreign entries or not', async () => {
    for (const layers of [
      ['b', 'a'],
      ['b', 'foreign', 'a'],
    ]) {
      provider.update.mockClear();
      live = { Layers: layers };
      const s = scope({ Layers: ['a', 'b'] });
      await completeMarkedCopy({ ...s, oldType: 'AWS::Lambda::Function' }, 'new');
      expect(call().previous).toEqual({ Layers: ['b', 'a'] });
    }
  });

  it('refuses a copy whose status is not the one its create waits for', async () => {
    const waiting = scope({ Lacks: 'x' }, { createPendingStatus: async () => 'incompatible-network' });
    await expect(completeMarkedCopy(waiting, 'new')).rejects.toThrow(
      'AWS reports it as incompatible-network'
    );
    expect(provider.update).not.toHaveBeenCalled();
    await completeMarkedCopy(scope({ Lacks: 'x' }, { createPendingStatus: async () => undefined }), 'n');
    expect(provider.update).toHaveBeenCalledTimes(1);
  });

  it('refuses, before anything is sent, an update that would replace the copy', async () => {
    provider.update.mockImplementation(async (...args: unknown[]) => {
      await (args[5] as UpdateContext).beforeReplace!('create-first');
      return { physicalId: 'other', wasReplaced: true };
    });
    await expect(completeMarkedCopy(scope({ Lacks: 'x' }), 'new')).rejects.toThrow(
      'its update would replace it'
    );
    expect(provider.update).toHaveBeenCalledTimes(1);
  });

  it('refuses a copy its update moved, one still being created, and one it cannot read', async () => {
    provider.update.mockResolvedValueOnce({ physicalId: 'other', wasReplaced: true });
    await expect(completeMarkedCopy(scope({ Lacks: 'x' }), 'new')).rejects.toThrow('another id');
    provider.update.mockClear();
    for (const reader of ['unsettledInTransition', 'ownUpdateInTransition']) {
      const moving = scope({ Lacks: 'x' }, { [reader]: async () => new Set(['Lacks']) });
      await expect(completeMarkedCopy(moving, 'new')).rejects.toThrow('AWS is still creating it');
    }
    provider.readCurrentState.mockResolvedValue(undefined);
    await expect(completeMarkedCopy(scope({ Lacks: 'x' }), 'new')).rejects.toThrow(
      'could not read all of it'
    );
    expect(provider.update).not.toHaveBeenCalled();
  });

  it("records the copy's own attributes, and what the update reports it sent", async () => {
    provider.update.mockResolvedValue({
      physicalId: 'r',
      wasReplaced: false,
      attributes: { Arn: 'arn:updated' },
      effectiveProperties: { Lacks: 'narrowed' },
    });
    expect(await completeMarkedCopy(scope({ Lacks: 'x' }), 'new')).toEqual({
      physicalId: 'r',
      attributes: { Arn: 'arn:updated', Extra: 'live-extra', RoleId: 'new' },
      effectiveProperties: { Lacks: 'narrowed' },
    });
  });

  it('removes the tag as an update that cannot replace, and warns when it would', async () => {
    provider.update.mockImplementation(async (...args: unknown[]) => {
      await (args[5] as UpdateContext).beforeReplace!('create-first');
      return { physicalId: 'other', wasReplaced: true };
    });
    await removeRecreateMarker(scope({ A: 1 }), 't', { RoleId: 'new' });
    const { desired, previous, context } = call();
    expect(desired).toEqual({ A: 1 });
    expect(previous).toEqual({ A: 1, Tags: [{ Key: KEY, Value: 't' }] });
    expect(context.recordedAttributes).toEqual({ RoleId: 'new' });
    expect(logger.warn.mock.calls.flat().join('\n')).toContain(`keeps the tag ${KEY}`);
  });
});

describe('a leftover tag is looked for only on the copy this op restored (#9625)', () => {
  const record = { physicalId: 'r', resourceType: TYPE, properties: {}, attributes: {}, dependencies: [] };
  const leftover = (over: { options?: Bag; record?: Bag }): Promise<void> => {
    const s = scope({});
    return removeLeftoverMarker({
      op: { ...s.op, recreateToken: 't', oldDeletedBeforeCreate: true, previousState: record },
      stateResources: { R: { ...record, ...over.record } },
      ctx: { ...s.ctx, providerRegistry: { getProvider: () => provider } },
      secrets: new Map(),
      mask: s.mask,
      stackName: 'S',
      options: over.options ?? {},
    } as unknown as Parameters<typeof removeLeftoverMarker>[0]);
  };

  it('reads it there, and sends nothing for a destroy, another id or another type', async () => {
    await leftover({});
    expect(provider.readCurrentState).toHaveBeenCalledTimes(1);
    provider.readCurrentState.mockClear();
    await leftover({ options: { forDestroy: true } });
    await leftover({ options: { isInterrupted: () => true } });
    await leftover({ record: { physicalId: 'other' } });
    await leftover({ record: { resourceType: 'AWS::IAM::User' } });
    expect(provider.readCurrentState).not.toHaveBeenCalled();
    expect(provider.update).not.toHaveBeenCalled();
  });
});
