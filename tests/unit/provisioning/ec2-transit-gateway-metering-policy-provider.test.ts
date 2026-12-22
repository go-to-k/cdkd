import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  CreateTagsCommand,
  CreateTransitGatewayMeteringPolicyCommand,
  DeleteTagsCommand,
  DeleteTransitGatewayMeteringPolicyCommand,
  DescribeTransitGatewayMeteringPoliciesCommand,
  EC2Client,
  ModifyTransitGatewayMeteringPolicyCommand,
} from '@aws-sdk/client-ec2';

const mockSend = vi.hoisted(() => vi.fn());
const mockRegion = vi.hoisted(() => vi.fn());
const mockWarn = vi.hoisted(() => vi.fn());
const realClient = vi.hoisted(() => ({ current: undefined as unknown }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    ec2: realClient.current ?? { send: mockSend, config: { region: mockRegion } },
  }),
}));
vi.mock('../../../src/utils/logger.js', async (original) => {
  const logger = { debug: () => {}, info: () => {}, warn: mockWarn, error: () => {} };
  return {
    ...(await original<Record<string, unknown>>()),
    getLogger: () => ({ ...logger, child: () => logger }),
  };
});

import { EC2TransitGatewayMeteringPolicyProvider } from '../../../src/provisioning/providers/ec2-transit-gateway-metering-policy-provider.js';
import { hasCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { isNameCollisionError, markReplayMayCollide } from '../../../src/deployment/retryable-errors.js';
import { RESOURCE_NOT_FOUND, type UpdateContext } from '../../../src/types/resource.js';
import {
  CreatedResourceSink,
  collectCreatedResources,
  reportedCreatedResource,
} from '../../../src/provisioning/created-resource-sink.js';
import {
  disarmInterruptWatchForTests,
  interruptWatchTestSeam,
  isInterruptedWaitError,
} from '../../../src/provisioning/interrupt-watch.js';
import { withStackScope } from '../../../src/provisioning/resource-name/stack-scope.js';
import { withRetry } from '../../../src/deployment/retry.js';
import { withStackRecords } from '../../../src/deployment/stack-records-scope.js';
import { settleUnsettledPrevious } from '../../../src/deployment/unsettled-convergence.js';
import type { ResourceState } from '../../../src/types/state.js';
import { ResourceUpdateNotSupportedError } from '../../../src/utils/error-handler.js';

const TYPE = 'AWS::EC2::TransitGatewayMeteringPolicy';
const ID = 'tgw-mp-0123456789abcdef0';
const GATEWAY = 'tgw-0123456789abcdef0';
const EFFECTIVE = new Date('2026-12-22T15:00:00.000Z');

/** The policy EC2 holds; the fake refuses what EC2 refuses (measured, #8878). */
let live: { middleboxes: string[]; tags: Record<string, string> } | undefined;
let states: string[];

const awsError = (name: string, message = 'AWS text naming arn:aws:iam::123456789012:role/x') =>
  Object.assign(new Error(message), {
    name,
    $fault: 'client',
    $metadata: { httpStatusCode: 400 },
  });
const notFound = () => awsError('InvalidTransitGatewayMeteringPolicyId.NotFound');
const shape = (State: string) => ({
  TransitGatewayMeteringPolicyId: ID,
  TransitGatewayId: GATEWAY,
  MiddleboxAttachmentIds: [...live!.middleboxes],
  State,
  UpdateEffectiveAt: EFFECTIVE,
  Tags: Object.entries({ 'aws:cloudformation:stack-name': 's', ...live!.tags }).map(
    ([Key, Value]) => ({ Key, Value })
  ),
});

function fakeEc2(command: unknown): unknown {
  const input = (command as { input: Record<string, unknown> }).input;
  const named = [
    input['TransitGatewayMeteringPolicyId'],
    (input['TransitGatewayMeteringPolicyIds'] as string[] | undefined)?.[0],
    (input['Resources'] as string[] | undefined)?.[0],
  ].find((id) => id !== undefined);
  const filtered = command instanceof DescribeTransitGatewayMeteringPoliciesCommand && named === undefined;
  const creating = command instanceof CreateTransitGatewayMeteringPolicyCommand;
  if (!creating && !filtered && named !== ID) throw notFound();
  if (command instanceof CreateTransitGatewayMeteringPolicyCommand) {
    if (live !== undefined) throw awsError('MeteringPolicyLimitExceeded', 'already exists');
    live = {
      middleboxes: [...(command.input.MiddleboxAttachmentIds ?? [])],
      tags: Object.fromEntries(
        (command.input.TagSpecifications?.[0]?.Tags ?? []).map((t) => [t.Key!, t.Value!])
      ),
    };
    return { TransitGatewayMeteringPolicy: shape('pending') };
  }
  if (command instanceof DescribeTransitGatewayMeteringPoliciesCommand) {
    if (live === undefined) throw notFound();
    return { TransitGatewayMeteringPolicies: [shape(states.shift() ?? 'available')] };
  }
  if (live === undefined) throw notFound();
  if (command instanceof ModifyTransitGatewayMeteringPolicyCommand) {
    const add = command.input.AddMiddleboxAttachmentIds ?? [];
    const remove = command.input.RemoveMiddleboxAttachmentIds ?? [];
    if (add.length + remove.length === 0) throw awsError('MissingParameter');
    if (add.some((id) => live!.middleboxes.includes(id))) throw awsError('InvalidParameterValue');
    if (remove.some((id) => !live!.middleboxes.includes(id))) {
      throw awsError('InvalidParameterValue');
    }
    live.middleboxes = [...live.middleboxes.filter((id) => !remove.includes(id)), ...add];
    return { TransitGatewayMeteringPolicy: shape('modifying') };
  }
  if (command instanceof CreateTagsCommand) {
    for (const tag of command.input.Tags ?? []) live.tags[tag.Key!] = tag.Value!;
    return {};
  }
  if (command instanceof DeleteTagsCommand) {
    for (const tag of command.input.Tags ?? []) delete live.tags[tag.Key!];
    return {};
  }
  if (command instanceof DeleteTransitGatewayMeteringPolicyCommand) {
    live = undefined;
    return {};
  }
  throw new Error('unexpected command');
}

const provider = (): EC2TransitGatewayMeteringPolicyProvider => {
  const p = new EC2TransitGatewayMeteringPolicyProvider();
  p.policyWait.sleep = () => Promise.resolve();
  return p;
};
const sent = <T>(ctor: new (...args: never[]) => T): T[] =>
  mockSend.mock.calls.map((c) => c[0]).filter((c): c is T => c instanceof ctor);
const update = (
  desired: Record<string, unknown>,
  previous: Record<string, unknown>,
  context?: UpdateContext
) =>
  provider().update(
    'Policy',
    ID,
    TYPE,
    { TransitGatewayId: GATEWAY, ...desired },
    { TransitGatewayId: GATEWAY, ...previous },
    context
  );

beforeEach(() => {
  live = undefined;
  states = [];
  mockSend.mockImplementation(async (command: unknown) => fakeEc2(command));
  mockRegion.mockResolvedValue('us-east-1');
});

describe('create', () => {
  it('sends every property, waits for available and records what CloudFormation serves', async () => {
    states = ['pending'];
    const result = await provider().create('Policy', TYPE, {
      TransitGatewayId: GATEWAY,
      MiddleboxAttachmentIds: ['att-1'],
      Tags: [{ Key: 'k', Value: 'v' }],
    });
    expect(sent(CreateTransitGatewayMeteringPolicyCommand)[0]!.input).toEqual({
      TransitGatewayId: GATEWAY,
      MiddleboxAttachmentIds: ['att-1'],
      TagSpecifications: [
        { ResourceType: 'transit-gateway-metering-policy', Tags: [{ Key: 'k', Value: 'v' }] },
      ],
    });
    expect(sent(DescribeTransitGatewayMeteringPoliciesCommand)).toHaveLength(2);
    expect(result).toEqual({
      physicalId: ID,
      attributes: {
        TransitGatewayMeteringPolicyId: ID,
        State: 'available',
        UpdateEffectiveAt: '2026-12-22T15:00:00Z',
      },
    });
  });

  it('omits what the template omits', async () => {
    await provider().create('Policy', TYPE, { TransitGatewayId: GATEWAY });
    expect(sent(CreateTransitGatewayMeteringPolicyCommand)[0]!.input).toEqual({
      TransitGatewayId: GATEWAY,
    });
  });

  it('refuses a malformed list before any call, but only warns on a rollback replay', async () => {
    const properties = { TransitGatewayId: GATEWAY, MiddleboxAttachmentIds: 'att-1' };
    await expect(provider().create('Policy', TYPE, properties)).rejects.toThrow(
      /MiddleboxAttachmentIds must be a list of ids .* was not created/
    );
    expect(mockSend).not.toHaveBeenCalled();
    const replayed = await provider().create('Policy', TYPE, properties, { replayingState: true });
    expect(replayed.effectiveProperties).toEqual({ TransitGatewayId: GATEWAY });
    expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining('MiddleboxAttachmentIds'));
  });

  it('names the policy that holds the gateway, without reading as a name collision', async () => {
    live = { middleboxes: [], tags: {} };
    const error = await provider()
      .create('Policy', TYPE, { TransitGatewayId: GATEWAY })
      .then(
        () => undefined,
        (e: unknown) => e as Error
      );
    expect(error?.message).toContain('MeteringPolicyLimitExceeded');
    expect(error?.message).toContain(`It is ${ID}`);
    expect(error?.message).toContain(`--resource Policy=${ID}`);
    expect(error?.message).not.toContain('123456789012');
    // A collision would let a replacement delete the old policy first.
    expect(isNameCollisionError(error!.message)).toBe(false);
    expect(hasCreatedBeforeFailure(error)).toBe(false);
    expect(sent(DescribeTransitGatewayMeteringPoliciesCommand)[0]!.input).toEqual({
      Filters: [{ Name: 'transit-gateway-id', Values: [GATEWAY] }],
    });
  });

  const collide = (records: [string, string][], replacing?: string) => {
    live = { middleboxes: [], tags: {} };
    const view = records.map(
      ([id, physicalId]) => [id, { resourceType: TYPE, physicalId } as ResourceState] as const
    );
    const leaving = replacing && {
      replacing: [replacing, { resourceType: TYPE, physicalId: ID } as ResourceState] as const,
    };
    return withStackRecords({ live: () => view, survivors: () => view, ...leaving }, () =>
      provider()
        .create('Policy', TYPE, { TransitGatewayId: GATEWAY })
        .then(
          () => '',
          (e: unknown) => (e as Error).message
        )
    );
  };

  it("never offers this stack's own policy for deletion or import", async () => {
    const renamed = await collide([['OldPolicy', ID]]);
    expect(renamed).toContain('It is OldPolicy of this same stack');
    expect(renamed).toContain('Do not delete or import the policy.');
    const replaced = await collide([], 'Policy');
    expect(replaced).toContain('Deploy its removal, then add it again.');
    for (const text of [renamed, replaced]) expect(text).not.toContain('--resource');
    expect(await collide([['Other', 'tgw-mp-1']])).toContain(`--resource Policy=${ID}`);
    // `cdkd import` takes no nested stack.
    const nested = await withStackScope(
      { stackName: 'Parent~Child', stackInstanceId: undefined, nameGenerations: undefined },
      () => collide([])
    );
    expect(nested).toContain(`It is ${ID}: delete it if nothing uses it.`);
    expect(nested).not.toContain('import');
  });

  it('keeps the refusal when the holder is on its way out or cannot be looked up', async () => {
    states = ['deleting'];
    expect(await collide([])).toMatch(/allows only one\.$/);
    mockSend.mockImplementation(async (command: unknown) => {
      if (command instanceof DescribeTransitGatewayMeteringPoliciesCommand) throw awsError('Other');
      return fakeEc2(command);
    });
    expect(await collide([])).toMatch(/MeteringPolicyLimitExceeded.* allows only one\.$/);
  });

  it('is not created twice when only the read after it is denied', async () => {
    mockSend.mockImplementation(async (command: unknown) => {
      if (command instanceof DescribeTransitGatewayMeteringPoliciesCommand) {
        throw awsError('UnauthorizedOperation', 'You are not authorized to perform this operation.');
      }
      return fakeEc2(command);
    });
    await expect(
      withRetry(
        () => provider().create('Policy', TYPE, { TransitGatewayId: GATEWAY }),
        'Policy',
        { maxRetries: 2, initialDelayMs: 0 }
      )
    ).rejects.toThrow('UnauthorizedOperation');
    expect(sent(CreateTransitGatewayMeteringPolicyCommand)).toHaveLength(1);
  });

  it('reports the id before the wait, so an interrupted deploy keeps it', async () => {
    let reported: unknown;
    mockSend.mockImplementation(async (command: unknown) => {
      if (command instanceof DescribeTransitGatewayMeteringPoliciesCommand) {
        reported = reportedCreatedResource('Policy', TYPE);
      }
      return fakeEc2(command);
    });
    await collectCreatedResources(new CreatedResourceSink('Policy', TYPE), () =>
      provider().create('Policy', TYPE, { TransitGatewayId: GATEWAY })
    );
    expect(JSON.stringify(reported)).toContain(ID);
  });

  it('stops the wait on Ctrl-C, the policy marked as created', async () => {
    interruptWatchTestSeam.commandOwnsInterrupts = () => true;
    try {
      states = ['pending', 'pending', 'pending'];
      const p = provider();
      p.policyWait.sleep = () => {
        process.emit('SIGINT');
        return Promise.resolve();
      };
      const error = await p
        .create('Policy', TYPE, { TransitGatewayId: GATEWAY })
        .catch((e: unknown) => e);
      expect(isInterruptedWaitError(error)).toBe(true);
      expect(hasCreatedBeforeFailure(error)).toBe(true);
    } finally {
      disarmInterruptWatchForTests();
      delete interruptWatchTestSeam.commandOwnsInterrupts;
    }
  });

  it('marks the policy as created when the wait fails', async () => {
    states = ['deleting'];
    const error = await provider()
      .create('Policy', TYPE, { TransitGatewayId: GATEWAY })
      .catch((e: unknown) => e);
    expect((error as Error).message).toContain('will not become available');
    expect(hasCreatedBeforeFailure(error)).toBe(true);
  });

  it('gives up at the deadline', async () => {
    states = Array.from({ length: 5 }, () => 'pending');
    const p = provider();
    p.policyWait.timeoutMs = 0;
    await expect(p.create('Policy', TYPE, { TransitGatewayId: GATEWAY })).rejects.toThrow(
      /is pending, and the wait for it to become available ran out/
    );
  });

  it.each([
    ['a throttled read', () => awsError('RequestLimitExceeded', 'Request limit exceeded.')],
    ['a 5xx', () => Object.assign(awsError('InternalError'), { $metadata: { httpStatusCode: 500 } })],
  ])('keeps polling through %s', async (_name, failure) => {
    let first = true;
    mockSend.mockImplementation(async (command: unknown) => {
      if (command instanceof DescribeTransitGatewayMeteringPoliciesCommand && first) {
        first = false;
        throw failure();
      }
      return fakeEc2(command);
    });
    const result = await provider().create('Policy', TYPE, { TransitGatewayId: GATEWAY });
    expect(result.attributes?.['State']).toBe('available');
  });
});

describe('update', () => {
  it('sends the difference in one call and re-reads the attributes', async () => {
    live = { middleboxes: ['att-1', 'att-2'], tags: {} };
    const result = await update(
      { MiddleboxAttachmentIds: ['att-2', 'att-3'] },
      { MiddleboxAttachmentIds: ['att-1', 'att-2'] }
    );
    expect(sent(ModifyTransitGatewayMeteringPolicyCommand).map((c) => c.input)).toEqual([
      {
        TransitGatewayMeteringPolicyId: ID,
        AddMiddleboxAttachmentIds: ['att-3'],
        RemoveMiddleboxAttachmentIds: ['att-1'],
      },
    ]);
    expect(result.attributes).toMatchObject({ State: 'available' });
  });

  it('empties the list when MiddleboxAttachmentIds is removed', async () => {
    live = { middleboxes: ['att-1'], tags: {} };
    await update({}, { MiddleboxAttachmentIds: ['att-1'] });
    expect(live.middleboxes).toEqual([]);
  });

  it('sends nothing for a reordered list or when the change already landed', async () => {
    live = { middleboxes: ['att-1', 'att-2'], tags: {} };
    const reordered = await update(
      { MiddleboxAttachmentIds: ['att-2', 'att-1'] },
      { MiddleboxAttachmentIds: ['att-1', 'att-2'] }
    );
    expect(mockSend).not.toHaveBeenCalled();
    expect(reordered.attributes).toBeUndefined();
    // A retry after an answer that was lost: EC2 would refuse the same add again.
    states = ['modifying', 'modifying'];
    const retried = await update(
      { MiddleboxAttachmentIds: ['att-1', 'att-2'] },
      { MiddleboxAttachmentIds: [] }
    );
    expect(retried.attributes).toMatchObject({ State: 'available' });
    expect(sent(ModifyTransitGatewayMeteringPolicyCommand)).toHaveLength(0);
  });

  it('sends no removal of an attachment that is gone already', async () => {
    live = { middleboxes: [], tags: {} };
    await update({ MiddleboxAttachmentIds: [] }, { MiddleboxAttachmentIds: ['att-1'] });
    expect(sent(ModifyTransitGatewayMeteringPolicyCommand)).toHaveLength(0);
  });

  it('reads back the recorded, declared and attempted ids of an unsettled list', async () => {
    const names = new Set(['MiddleboxAttachmentIds']);
    const read = async () =>
      (await provider().readUnsettled(
        ID,
        'Policy',
        TYPE,
        names,
        { MiddleboxAttachmentIds: ['att-recorded'] },
        { MiddleboxAttachmentIds: ['att-declared'] },
        new Map([['MiddleboxAttachmentIds', new Set(['att-attempted'])]])
      )) as Record<string, unknown>;
    const named = ['att-recorded', 'att-declared', 'att-attempted'];
    live = { middleboxes: ['att-manual', ...named], tags: {} };
    expect((await read())['MiddleboxAttachmentIds']).toEqual(named);
    live = { middleboxes: [], tags: {} };
    expect((await read())['MiddleboxAttachmentIds']).toEqual([]);
  });

  it('leaves an attachment neither side names', async () => {
    live = { middleboxes: ['att-1', 'att-manual'], tags: {} };
    await update({}, { MiddleboxAttachmentIds: ['att-1'] });
    expect(live.middleboxes).toEqual(['att-manual']);
  });

  it('converges a failed change without touching an attachment added by hand (#5498)', async () => {
    live = { middleboxes: ['att-1', 'att-manual'], tags: {} };
    const attempted: [string, readonly string[]][] = [];
    await update(
      { MiddleboxAttachmentIds: ['att-new'] },
      { MiddleboxAttachmentIds: ['att-1'] },
      { markAttempted: (path, items) => attempted.push([path, items]) }
    );
    expect(attempted).toEqual([['MiddleboxAttachmentIds', ['att-new']]]);
    // The deploy failed later; the next one goes back to att-1.
    const recorded = { TransitGatewayId: GATEWAY, MiddleboxAttachmentIds: ['att-1'] };
    const names = new Set(['MiddleboxAttachmentIds']);
    const previous = await settleUnsettledPrevious({
      provider: provider(),
      logicalId: 'Policy',
      physicalId: ID,
      resourceType: TYPE,
      recordedProperties: recorded,
      previous: recorded,
      desired: recorded,
      names,
      attemptedItems: new Map([['MiddleboxAttachmentIds', new Set(['att-new'])]]),
    });
    expect(previous['MiddleboxAttachmentIds']).toEqual(['att-new']);
    const result = await provider().update('Policy', ID, TYPE, recorded, previous, {
      unsettledProperties: names,
    });
    expect(live.middleboxes).toEqual(['att-manual', 'att-1']);
    expect(result.attributes).toMatchObject({ State: 'available' });
  });

  it.each([
    ['a 5xx', () => Object.assign(awsError('InternalError'), { $metadata: { httpStatusCode: 500 } })],
    ['a repeat of its own change', () => markReplayMayCollide(awsError('InvalidParameterValue'))],
  ])('takes a modify as done when EC2 holds the change behind %s', async (_name, failure) => {
    live = { middleboxes: ['att-1'], tags: {} };
    let lands = true;
    mockSend.mockImplementation(async (command: unknown) => {
      if (command instanceof ModifyTransitGatewayMeteringPolicyCommand) {
        if (lands) fakeEc2(command);
        throw failure();
      }
      return fakeEc2(command);
    });
    const attempted: unknown[] = [];
    const run = () =>
      update(
        { MiddleboxAttachmentIds: ['att-2'] },
        { MiddleboxAttachmentIds: ['att-1'] },
        { markAttempted: (path, items) => attempted.push([path, items]) }
      );
    expect((await run()).attributes).toMatchObject({ State: 'available' });
    // Not proven to be this call's add, so convergence must not remove it (#5498).
    expect(attempted).toEqual([]);
    live = { middleboxes: ['att-1'], tags: {} };
    lands = false;
    await expect(run()).rejects.toThrow(/Failed to update/);
  });

  it.each([
    ['an add', ['att-1', 'att-2'], ['att-1']],
    ['a removal', [], ['att-1']],
  ])('fails when %s behind a 5xx did not land', async (_name, want, had) => {
    live = { middleboxes: had, tags: {} };
    mockSend.mockImplementation(async (command: unknown) => {
      if (command instanceof ModifyTransitGatewayMeteringPolicyCommand) {
        throw Object.assign(awsError('InternalError'), { $metadata: { httpStatusCode: 500 } });
      }
      return fakeEc2(command);
    });
    await expect(
      update({ MiddleboxAttachmentIds: want }, { MiddleboxAttachmentIds: had })
    ).rejects.toThrow('InternalError');
  });

  it('reports the modify, not the read, when the change cannot be confirmed', async () => {
    live = { middleboxes: ['att-1'], tags: {} };
    let modified = false;
    mockSend.mockImplementation(async (command: unknown) => {
      if (command instanceof ModifyTransitGatewayMeteringPolicyCommand) {
        modified = true;
        throw Object.assign(awsError('InternalError'), { $metadata: { httpStatusCode: 500 } });
      }
      if (modified) throw awsError('UnauthorizedOperation');
      return fakeEc2(command);
    });
    await expect(update({}, { MiddleboxAttachmentIds: ['att-1'] })).rejects.toThrow('InternalError');
  });

  it('diffs against the list of a policy that has settled', async () => {
    live = { middleboxes: ['att-1'], tags: {} };
    states = ['modifying'];
    let reads = 0;
    mockSend.mockImplementation(async (command: unknown) => {
      if (command instanceof DescribeTransitGatewayMeteringPoliciesCommand && reads++ === 1) {
        live!.middleboxes = ['att-2'];
      }
      return fakeEc2(command);
    });
    await update({ MiddleboxAttachmentIds: ['att-2'] }, { MiddleboxAttachmentIds: ['att-1'] });
    expect(sent(ModifyTransitGatewayMeteringPolicyCommand)).toHaveLength(0);
  });

  it('refuses to converge while EC2 is still changing the list, or it cannot be read', async () => {
    live = { middleboxes: [], tags: {} };
    const moving = (...names: string[]) =>
      provider().unsettledInTransition(ID, 'Policy', TYPE, new Set(names));
    states = ['modifying'];
    expect(await moving('MiddleboxAttachmentIds', 'Tags')).toEqual(
      new Set(['MiddleboxAttachmentIds'])
    );
    expect(await moving('MiddleboxAttachmentIds')).toEqual(new Set());
    expect(await moving('Tags')).toEqual(new Set());
    mockSend.mockRejectedValueOnce(awsError('UnauthorizedOperation'));
    expect(await moving('MiddleboxAttachmentIds')).toEqual(new Set(['MiddleboxAttachmentIds']));
    mockSend.mockRejectedValueOnce(awsError('RequestLimitExceeded', 'Request limit exceeded.'));
    await expect(moving('MiddleboxAttachmentIds')).rejects.toThrow('Request limit exceeded');
  });

  it('only adds, and says so, when the recorded list is unreadable', async () => {
    live = { middleboxes: ['att-old'], tags: {} };
    await update({ MiddleboxAttachmentIds: ['att-1'] }, { MiddleboxAttachmentIds: 'junk' });
    expect(live.middleboxes).toEqual(['att-old', 'att-1']);
    expect(mockWarn).toHaveBeenCalledWith(expect.stringContaining('left att-old in place'));
  });

  it('refuses a malformed desired list on every path, before any call', async () => {
    for (const context of [undefined, { replayingState: true }]) {
      await expect(
        update({ MiddleboxAttachmentIds: 'junk' }, { MiddleboxAttachmentIds: ['att-1'] }, context)
      ).rejects.toThrow(/must be a list of ids .* was not updated/);
    }
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('fails on a policy that is gone rather than reporting the removal done', async () => {
    await expect(update({}, { MiddleboxAttachmentIds: ['att-1'] })).rejects.toThrow(
      /Failed to update transit gateway metering policy Policy/
    );
  });

  it('removes, changes and adds tags, and marks each property before its write', async () => {
    live = { middleboxes: [], tags: { a: '1', b: '2' } };
    const order: string[] = [];
    mockSend.mockImplementation(async (command: unknown) => {
      order.push((command as object).constructor.name);
      return fakeEc2(command);
    });
    await update(
      { MiddleboxAttachmentIds: ['att-1'], Tags: [{ Key: 'b', Value: '3' }, { Key: 'c', Value: '4' }] },
      { Tags: [{ Key: 'a', Value: '1' }, { Key: 'b', Value: '2' }] },
      { markUnsettled: (key) => order.push(key) }
    );
    expect(live.tags).toEqual({ b: '3', c: '4' });
    expect(order).toEqual([
      'DescribeTransitGatewayMeteringPoliciesCommand',
      'MiddleboxAttachmentIds',
      'ModifyTransitGatewayMeteringPolicyCommand',
      'DescribeTransitGatewayMeteringPoliciesCommand',
      'Tags',
      'DeleteTagsCommand',
      'CreateTagsCommand',
    ]);
  });

  it('sends every declared tag again after a failed tag write', async () => {
    live = { middleboxes: [], tags: {} };
    const Tags = [{ Key: 'k', Value: 'v' }];
    await update({ Tags }, { Tags }, { unsettledProperties: new Set(['Tags']) });
    expect(live.tags).toEqual({ k: 'v' });
  });

  it('refuses a gateway change and another region', async () => {
    await expect(update({ TransitGatewayId: 'tgw-2' }, {})).rejects.toBeInstanceOf(
      ResourceUpdateNotSupportedError
    );
    await expect(update({}, {}, { expectedRegion: 'eu-west-1' })).rejects.toThrow(/eu-west-1/);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('round-trips readCurrentState without a write', async () => {
    live = { middleboxes: ['att-1'], tags: { k: 'v' } };
    const read = (await provider().readCurrentState(ID, 'Policy', TYPE)) as Record<string, unknown>;
    expect(read).toEqual({
      TransitGatewayId: GATEWAY,
      MiddleboxAttachmentIds: ['att-1'],
      Tags: [{ Key: 'k', Value: 'v' }],
    });
    mockSend.mockClear();
    await provider().update('Policy', ID, TYPE, read, read, { desiredFromAwsReadback: true });
    expect(mockSend).not.toHaveBeenCalled();
  });
});

it('sends create and modify through a client that does not repeat a 5xx', async () => {
  const shared = new EC2Client({ region: 'eu-west-1' });
  const via = new Map<string, EC2Client>();
  const send = vi.spyOn(EC2Client.prototype, 'send').mockImplementation(async function (
    this: EC2Client,
    command: unknown
  ) {
    via.set((command as object).constructor.name, this);
    return fakeEc2(command);
  } as never);
  realClient.current = shared;
  try {
    const p = provider();
    await p.create('Policy', TYPE, { TransitGatewayId: GATEWAY });
    const bag = { TransitGatewayId: GATEWAY };
    await p.update('Policy', ID, TYPE, { ...bag, MiddleboxAttachmentIds: ['att-1'] }, bag);
  } finally {
    realClient.current = undefined;
    send.mockRestore();
  }
  expect(via.get('DescribeTransitGatewayMeteringPoliciesCommand')).toBe(shared);
  for (const name of ['Create', 'Modify']) {
    const client = via.get(`${name}TransitGatewayMeteringPolicyCommand`)!;
    expect(client).not.toBe(shared);
    expect(await client.config.region()).toBe('eu-west-1');
    const strategy = (await client.config.retryStrategy()) as unknown as {
      acquireInitialRetryToken: (scope: string) => Promise<unknown>;
      refreshRetryTokenForRetry: (token: unknown, info: unknown) => Promise<unknown>;
    };
    const token = await strategy.acquireInitialRetryToken('');
    const serverError = Object.assign(new Error('InternalError'), {
      name: 'InternalError',
      $fault: 'server',
      $metadata: { httpStatusCode: 500 },
    });
    await expect(
      strategy.refreshRetryTokenForRetry(token, { error: serverError, errorType: 'SERVER_ERROR' })
    ).rejects.toThrow('no SDK retry of a 5xx');
  }
});

describe('delete', () => {
  const remove = (expectedRegion = 'us-east-1') =>
    provider().delete('Policy', ID, TYPE, undefined, { expectedRegion });

  it('deletes with one call', async () => {
    live = { middleboxes: [], tags: {} };
    await remove();
    expect(live).toBeUndefined();
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it('takes a policy that is gone as deleted, only in the recorded region', async () => {
    await expect(remove()).resolves.toBeUndefined();
    await expect(remove('eu-west-1')).rejects.toThrow(/eu-west-1/);
  });

  it('fails on any other refusal, without the caller identity', async () => {
    mockSend.mockRejectedValue(awsError('UnauthorizedOperation'));
    const error = (await remove().catch((e: unknown) => e)) as Error;
    expect(error.message).toContain('UnauthorizedOperation');
    expect(error.message).not.toContain('123456789012');
  });
});

describe('reads', () => {
  it('reads a missing or deleting policy as not found', async () => {
    expect(await provider().readCurrentState(ID, 'Policy', TYPE)).toBe(RESOURCE_NOT_FOUND);
    live = { middleboxes: [], tags: {} };
    states = ['deleting'];
    expect(await provider().readCurrentState(ID, 'Policy', TYPE)).toBe(RESOURCE_NOT_FOUND);
  });

  it('reports an empty list only where the record declares one, and no aws: tag', async () => {
    live = { middleboxes: [], tags: {} };
    expect(await provider().readCurrentState(ID, 'Policy', TYPE, {})).toEqual({
      TransitGatewayId: GATEWAY,
    });
    expect(
      await provider().readCurrentState(ID, 'Policy', TYPE, { MiddleboxAttachmentIds: [] })
    ).toEqual({ TransitGatewayId: GATEWAY, MiddleboxAttachmentIds: [] });
  });

  it('reads absence only for its own id form and region', async () => {
    const absent = (id: string, type = TYPE, expectedRegion = 'us-east-1') =>
      provider().readResourceAbsence(id, type, { expectedRegion });
    expect(await absent(ID)).toBe(true);
    expect(await absent('tgw-1')).toBeUndefined();
    expect(await absent(ID, 'AWS::EC2::TransitGateway')).toBeUndefined();
    expect(await absent(ID, TYPE, 'eu-west-1')).toBeUndefined();
    live = { middleboxes: [], tags: {} };
    states = ['available', 'deleting', 'deleted'];
    expect([await absent(ID), await absent(ID), await absent(ID)]).toEqual([false, false, true]);
    mockSend.mockResolvedValueOnce({});
    expect(await absent(ID)).toBeUndefined();
    mockSend.mockResolvedValueOnce({ TransitGatewayMeteringPolicies: [] });
    expect(await absent(ID)).toBe(true);
    mockSend.mockResolvedValueOnce({
      TransitGatewayMeteringPolicies: [{ TransitGatewayMeteringPolicyId: 'tgw-mp-1' }],
    });
    expect(await absent(ID)).toBeUndefined();
  });

  it('imports only a live policy named by --resource', async () => {
    const input = { logicalId: 'Policy', resourceType: TYPE, properties: {} } as never as {
      knownPhysicalId?: string;
    };
    const run = (knownPhysicalId?: string) =>
      provider().import({ ...input, ...(knownPhysicalId && { knownPhysicalId }) } as never);
    expect(await run()).toBeNull();
    expect(await run(ID)).toBeNull();
    live = { middleboxes: [], tags: {} };
    expect(await run(ID)).toMatchObject({ physicalId: ID, attributes: { State: 'available' } });
  });

  it('answers each attribute', async () => {
    live = { middleboxes: [], tags: {} };
    const get = (name: string) => provider().getAttribute(ID, TYPE, name);
    expect(await get('TransitGatewayMeteringPolicyId')).toBe(ID);
    expect(await get('State')).toBe('available');
    expect(await get('UpdateEffectiveAt')).toBe('2026-12-22T15:00:00Z');
  });
});
