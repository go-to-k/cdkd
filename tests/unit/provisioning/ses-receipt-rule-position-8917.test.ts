/**
 * go-to-k/cdkd#8917: removing `After` from an `AWS::SES::ReceiptRule` moves the rule to the head of
 * its rule set, as CloudFormation does.
 *
 * The fake rule set keeps the order AWS was measured to keep: a Cloud Control patch carrying `After`
 * moves the rule behind it, one that changes `Rule` without `After` moves it to the head, and any
 * other patch leaves it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  replayFailedOperations,
  replayRollback,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import { previewTypeAndServiceTokenRefusals } from '../../../src/cli/commands/diff-recursive/refusals.js';
import { removesReceiptRuleAfter } from '../../../src/provisioning/cloud-control/ses-receipt-rule-position.js';
import { withRetry } from '../../../src/deployment/retry.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';
import type { UpdateContext } from '../../../src/types/resource.js';

const cc = vi.fn();
const cfn = vi.fn();
const ses = vi.fn();
const regions = vi.fn();
const destroyed = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudControl: { send: cc, config: { region: async () => 'eu-west-1' } },
    cloudFormation: { send: cfn },
  }),
}));
vi.mock('@aws-sdk/client-ses', async (original) => ({
  ...(await original<typeof import('@aws-sdk/client-ses')>()),
  SESClient: class {
    constructor(config: { region: string }) {
      regions(config.region);
    }
    send = ses;
    destroy = destroyed;
  },
}));

const TYPE = 'AWS::SES::ReceiptRule';
const SET = 'rules';
const id = (name: string): string => `${name}|${SET}`;
type Bag = Record<string, unknown>;
const props = (name: string, after?: string, enabled = false): Bag => ({
  RuleSetName: SET,
  Rule: { Name: name, Enabled: enabled },
  ...(after !== undefined && { After: after }),
});

let order: string[];
let lastId: string | undefined;
let models: Map<string, Bag>;
let patches: Array<Array<{ op: string; path: string; value?: unknown }>>;
let provider: CloudControlProvider;

function moveBehind(name: string, after: string | undefined): void {
  if (after !== undefined && !order.includes(after)) {
    throw Object.assign(new Error(`Rule does not exist: ${after}`), {
      name: 'RuleDoesNotExistException',
    });
  }
  order = order.filter((rule) => rule !== name);
  order.splice(after === undefined ? 0 : order.indexOf(after) + 1, 0, name);
}

function applyPatch(name: string, ops: (typeof patches)[number]): void {
  const model = structuredClone(models.get(name)!);
  const before = JSON.stringify(model);
  let after: string | undefined;
  for (const { path, value } of ops) {
    if (path === '/After') after = value as string;
    else if (path === '/Rule') model['Rule'] = value;
    else (model['Rule'] as Bag)[path.split('/')[2]!] = value;
  }
  models.set(name, model);
  if (after !== undefined || JSON.stringify(model) !== before) moveBehind(name, after);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  order = ['a', 'b', 'c'];
  models = new Map(
    order.map((name) => [
      name,
      { RuleSetName: SET, RuleName: name, Rule: { Name: name, Enabled: false } },
    ])
  );
  patches = [];
  lastId = undefined;
  cfn.mockResolvedValue({
    Schema: JSON.stringify({
      properties: { After: { type: 'string' }, Rule: { type: 'object' } },
      readOnlyProperties: ['/properties/RuleName'],
      writeOnlyProperties: ['/properties/After'],
      createOnlyProperties: ['/properties/Rule/Name', '/properties/RuleSetName'],
    }),
  });
  cc.mockImplementation(async (cmd) => {
    switch (cmd.constructor.name) {
      case 'GetResourceCommand': {
        const name = cmd.input.Identifier.split('|')[0];
        return {
          ResourceDescription: {
            Identifier: cmd.input.Identifier,
            Properties: JSON.stringify(models.get(name)),
          },
        };
      }
      case 'UpdateResourceCommand': {
        const ops = JSON.parse(cmd.input.PatchDocument);
        patches.push(ops);
        applyPatch(cmd.input.Identifier.split('|')[0], ops);
        return { ProgressEvent: { RequestToken: 'token', OperationStatus: 'IN_PROGRESS' } };
      }
      case 'CreateResourceCommand': {
        const { After, ...model } = JSON.parse(cmd.input.DesiredState);
        const name = model.Rule.Name;
        models.set(name, { ...model, RuleName: name });
        moveBehind(name, After);
        lastId = id(name);
        return { ProgressEvent: { RequestToken: 'token', OperationStatus: 'IN_PROGRESS' } };
      }
      case 'DeleteResourceCommand': {
        const name = cmd.input.Identifier.split('|')[0];
        order = order.filter((rule) => rule !== name);
        models.delete(name);
        return { ProgressEvent: { RequestToken: 'token', OperationStatus: 'IN_PROGRESS' } };
      }
      case 'GetResourceRequestStatusCommand':
        return {
          ProgressEvent: { RequestToken: 'token', OperationStatus: 'SUCCESS', Identifier: lastId },
        };
      default:
        throw new Error(cmd.constructor.name);
    }
  });
  ses.mockImplementation(async (cmd) => {
    expect(cmd.constructor.name).toBe('SetReceiptRulePositionCommand');
    expect(cmd.input.RuleSetName).toBe(SET);
    moveBehind(cmd.input.RuleName, cmd.input.After);
    return {};
  });
  provider = new CloudControlProvider();
  provider.sleep = async (ms: number) => {
    vi.setSystemTime(Date.now() + ms);
  };
});
afterEach(() => {
  vi.useRealTimers();
});

const update = (name: string, desired: Bag, previous: Bag, context?: UpdateContext) =>
  provider.update('Rule', id(name), TYPE, desired, previous, context);

describe('deploy: After removed (#8917)', () => {
  it('alone: sends no Cloud Control update and moves the rule to the head', async () => {
    const result = await update('b', props('b'), props('b', 'a'));
    expect(order).toEqual(['b', 'a', 'c']);
    expect(patches).toEqual([]);
    expect(ses).toHaveBeenCalledTimes(1);
    expect(ses.mock.calls[0]![0].input).toEqual({ RuleSetName: SET, RuleName: 'b' });
    expect(regions).toHaveBeenCalledWith('eu-west-1');
    expect(destroyed).toHaveBeenCalledTimes(1);
    // The rule moved, so the engine must not treat the update as one that wrote nothing.
    expect(result.sentNothing).toBeUndefined();
  });

  it('with a Rule change: applies both', async () => {
    await update('b', props('b', undefined, true), props('b', 'a'));
    expect(order).toEqual(['b', 'a', 'c']);
    expect(models.get('b')!['Rule']).toEqual({ Name: 'b', Enabled: true });
    expect(ses).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a null After', { ...props('b'), After: null }],
    ['an undefined After', { ...props('b'), After: undefined }],
  ])('%s is a removal', async (_label, desired) => {
    await update('b', desired, props('b', 'a'));
    expect(order).toEqual(['b', 'a', 'c']);
  });

  it('a retry after a failed move, whose record read lost After, still moves the rule', async () => {
    await update('b', props('b'), props('b'), { unsettledProperties: new Set(['After']) });
    expect(order).toEqual(['b', 'a', 'c']);
    expect(ses).toHaveBeenCalled();
  });
});

describe('an update that removes no After makes no SES call (#8917)', () => {
  it.each([
    ['After kept, Rule changed', props('b', 'a', true), props('b', 'a'), ['a', 'b', 'c']],
    ['After changed', props('b', 'c'), props('b', 'a'), ['a', 'c', 'b']],
    ['After added', props('a', 'c'), props('a'), ['b', 'c', 'a']],
    ['no After on either side', props('a', undefined, true), props('a'), ['a', 'b', 'c']],
  ])('%s', async (_label, desired, previous, expected) => {
    await update((desired['Rule'] as Bag)['Name'] as string, desired, previous);
    expect(order).toEqual(expected);
    expect(ses).not.toHaveBeenCalled();
    expect(regions).not.toHaveBeenCalled();
  });

  it('a drift revert, whose sides are read back without After, never moves the rule', async () => {
    const context = { desiredFromAwsReadback: true } as UpdateContext;
    await update('b', props('b', 'a', true), props('b', 'a'), context);
    expect(order).toEqual(['a', 'b', 'c']);
    expect(ses).not.toHaveBeenCalled();
    expect(removesReceiptRuleAfter(TYPE, props('b', 'a'), props('b'), context)).toBe(false);
  });

  it('another type with an After property is untouched', () => {
    expect(removesReceiptRuleAfter('AWS::X::Y', { After: 'a' }, {}, undefined)).toBe(false);
  });
});

describe('a failed move fails the update (#8917)', () => {
  const denied = Object.assign(
    new Error(
      'User: arn:aws:iam::123456789012:user/me is not authorized to perform: ses:SetReceiptRulePosition with s3cr3t'
    ),
    { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } }
  );

  it('names the cause and next step, masked, and marks what the update touched unsettled', async () => {
    ses.mockRejectedValue(denied);
    const marked: string[] = [];
    const error = await update('b', props('b', undefined, true), props('b', 'a'), {
      markUnsettled: (name) => marked.push(name),
      maskSecrets: (text: string) => text.replaceAll('s3cr3t', '***'),
    } as UpdateContext).then(
      () => undefined,
      (e: Error) => e
    );
    expect(error?.message).toContain('may keep its old position');
    expect(error?.message).toContain('ses:SetReceiptRulePosition');
    expect(error?.message).not.toContain('s3cr3t');
    expect(error?.message).not.toContain('123456789012');
    expect([...new Set(marked)].sort()).toEqual(['After', 'Rule']);
    expect(destroyed).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a denied move is not retried', denied, 1],
    [
      'a throttled move is retried',
      Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' }),
      2,
    ],
  ])('%s', async (_case, failure, attempts) => {
    ses.mockRejectedValue(failure);
    await expect(
      withRetry(() => update('b', props('b', undefined, true), props('b', 'a')), 'Rule', {
        maxRetries: 1,
        sleep: async () => {},
      })
    ).rejects.toThrow('may keep its old position');
    expect(ses).toHaveBeenCalledTimes(attempts);
  });

  it.each(['b', '|rules', 'b|', 'b|rules|x'])(
    'an unreadable identifier %j is refused, not guessed',
    async (physicalId) => {
      await expect(
        provider.update('Rule', physicalId, TYPE, props('b'), props('b', 'a'))
      ).rejects.toThrow(/could not identify the receipt rule/);
      expect(ses).not.toHaveBeenCalled();
    }
  );
});

describe('rollback (#8917)', () => {
  const record = (name: string, properties: Bag): ResourceState => ({
    physicalId: id(name),
    resourceType: TYPE,
    provisionedBy: 'cc-api',
    properties,
    attributes: {},
    dependencies: [],
  });

  function context(warn = vi.fn()): RollbackExecutorContext {
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn,
      error: vi.fn(),
      setLevel: vi.fn(),
      child: () => logger,
    } as unknown as RollbackExecutorContext['logger'];
    return {
      region: 'eu-west-1',
      logger,
      providerRegistry: {
        getProviderFor: () => ({ provider, provisionedBy: 'cc-api' }),
      } as unknown as RollbackExecutorContext['providerRegistry'],
    };
  }

  async function replay(
    arm: 'completed' | 'failed',
    name: string,
    restored: Bag,
    forward: Bag
  ): Promise<{ record: ResourceState; warned: string }> {
    const warn = vi.fn();
    const ctx = context(warn);
    const op = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: TYPE,
      physicalId: id(name),
      provisionedBy: 'cc-api',
      previousState: record(name, restored),
      ...(arm === 'failed' && { attemptedProperties: forward }),
    };
    const state = { R: record(name, arm === 'failed' ? restored : forward) };
    const outcome =
      arm === 'completed'
        ? await replayRollback([op as unknown as CompletedOperation], state, 'S', ctx)
        : await replayFailedOperations([op as unknown as FailedOperation], state, 'S', ctx);
    expect(outcome.failures).toBe(0);
    return { record: state.R, warned: warn.mock.calls.map((c) => String(c[0])).join('\n') };
  }

  it('of a deploy that renamed the neighbour re-creates it before putting the rule behind it', async () => {
    // Forward: `a` replaced by `x`, and `b` lost After.
    order = ['b', 'x', 'c'];
    models.set('x', { RuleSetName: SET, RuleName: 'x', Rule: { Name: 'x', Enabled: false } });
    models.delete('a');
    const op = (logicalId: string, physicalId: string, previousState: ResourceState) => ({
      logicalId,
      changeType: 'UPDATE',
      resourceType: TYPE,
      physicalId,
      provisionedBy: 'cc-api',
      previousState,
    });
    const state: Record<string, ResourceState> = {
      First: record('x', props('x')),
      Second: record('b', props('b')),
    };
    const outcome = await replayRollback(
      [
        op('First', id('x'), record('a', props('a'))),
        op('Second', id('b'), { ...record('b', props('b', 'a')), dependencies: ['First'] }),
      ] as unknown as CompletedOperation[],
      state,
      'S',
      context()
    );
    expect(outcome.failures).toBe(0);
    expect(order).toEqual(['a', 'b', 'c']);
    expect(state['Second']?.properties?.['After']).toBe('a');
  });

  describe.each(['completed', 'failed'] as const)('%s update', (arm) => {
    it('that removed After puts the rule back behind its old neighbour', async () => {
      await update('b', props('b'), props('b', 'a'));
      expect(order).toEqual(['b', 'a', 'c']);
      const { record: after } = await replay(arm, 'b', props('b', 'a'), props('b'));
      expect(order).toEqual(['a', 'b', 'c']);
      expect(after.properties?.['After']).toBe('a');
      expect(ses).toHaveBeenCalledTimes(1);
    });

    it('that removed After and changed Rule restores both', async () => {
      await update('b', props('b', undefined, true), props('b', 'a'));
      await replay(arm, 'b', props('b', 'a'), props('b', undefined, true));
      expect(order).toEqual(['a', 'b', 'c']);
      expect(models.get('b')!['Rule']).toEqual({ Name: 'b', Enabled: false });
    });

    it('whose old neighbour was re-created puts the rule behind the new one', async () => {
      await update('b', props('b'), props('b', 'a'));
      order = ['a', ...order.filter((name) => name !== 'a')];
      await replay(arm, 'b', props('b', 'a'), props('b'));
      expect(order).toEqual(['a', 'b', 'c']);
    });

    it('that added After returns the rule to the head, with no kept-value warning', async () => {
      await update('a', props('a', 'c'), props('a'));
      expect(order).toEqual(['b', 'c', 'a']);
      const { record: after, warned } = await replay(arm, 'a', props('a'), props('a', 'c'));
      expect(order).toEqual(['a', 'b', 'c']);
      expect(Object.hasOwn(after.properties ?? {}, 'After')).toBe(false);
      expect(warned).toBe('');
    });
  });
});

it('cdkd diff blocks on no After removal (#8917)', () => {
  const change: ResourceChange = {
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: TYPE,
    desiredProperties: props('b'),
    propertyChanges: [
      { path: 'After', oldValue: 'a', newValue: undefined, requiresReplacement: false },
    ],
  };
  const { blocking } = previewTypeAndServiceTokenRefusals(
    new Map([['R', change]]),
    { R: { resourceType: TYPE, physicalId: id('b'), properties: props('b', 'a') } as ResourceState },
    (type) => type,
    () => ({ provisionedBy: 'cc-api' })
  );
  expect(blocking).toEqual([]);
});
