import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const { calls, answers, withClient } = vi.hoisted(() => {
  const calls: { region: string; name: string; input: Record<string, unknown> }[] = [];
  const answers: { [command: string]: (input: Record<string, unknown>) => unknown } = {};
  return {
    calls,
    answers,
    withClient: (client: string) => async (importOriginal: () => Promise<unknown>) => ({
      ...((await importOriginal()) as Record<string, unknown>),
      [client]: vi.fn(function (config: { region: string }) {
        return {
          middlewareStack: { addRelativeTo: () => undefined },
          destroy: () => undefined,
          send: async (c: { constructor: { name: string }; input: Record<string, unknown> }) => {
            const name = `${client} ${c.constructor.name}`;
            calls.push({ region: config.region, name, input: c.input });
            return answers[name]?.(c.input) ?? {};
          },
        };
      }),
    }),
  };
});
vi.mock('@aws-sdk/client-resource-groups-tagging-api', withClient('ResourceGroupsTaggingAPIClient'));
vi.mock('@aws-sdk/client-synthetics', withClient('SyntheticsClient'));
vi.mock('@aws-sdk/client-lambda', withClient('LambdaClient'));

import { removeDroppedListEntries } from '../../../src/provisioning/cloud-control/list-entry-removals.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';

type Bag = Record<string, unknown>;
const BOT = 'AWS::Lex::Bot';
const CANARY = 'AWS::Synthetics::Canary';
const FN = 'arn:aws:lambda:us-west-2:111111111111:function:cwsyn-phys-id';
const UNTAG_ALIAS = 'ResourceGroupsTaggingAPIClient UntagResourcesCommand';
const warn = vi.fn();
const marked = vi.fn();

const tags = (all: Record<string, string>) =>
  Object.entries(all).map(([Key, Value]) => ({ Key, Value }));
const model = vi.fn();
const run = (type: string, previous: Bag, desired: Bag, context: Bag = {}) =>
  removeDroppedListEntries(type, previous, desired, {
    logicalId: 'R',
    physicalId: 'phys',
    context: { markUnsettled: marked, ...context } as never,
    // What an update that sent no patch returns.
    result: { physicalId: 'phys', wasReplaced: false } as never,
    region: async () => 'us-east-1',
    cloudControl: { send: model } as never,
    warn,
  });
const untags = () => calls.filter((c) => c.name.includes('Untag'));

beforeEach(() => {
  model.mockResolvedValue({
    ResourceDescription: { Properties: '{"Arn":"arn:aws:lex:us-east-1:111111111111:bot/phys"}' },
  });
  calls.length = 0;
  for (const name of Object.keys(answers)) delete answers[name];
  answers['SyntheticsClient GetCanaryCommand'] = () => ({ Canary: { EngineArn: `${FN}:3` } });
});

describe('tags of the test alias of a Lex bot (#9774)', () => {
  const bag = (all: Record<string, string>): Bag => ({ TestBotAliasTags: tags(all) });

  it.each([
    ['one taken out', bag({ a: '1', b: '2' }), bag({ a: '1' }), ['b']],
    ['a changed value and one taken out', bag({ a: '1', b: '2' }), bag({ a: '9' }), ['b']],
    ['the whole list removed', bag({ a: '1', b: '2' }), {}, ['a', 'b']],
  ])('%s', async (_what, previous, desired, TagKeys) => {
    await run(BOT, previous, desired);
    expect(calls).toEqual([
      {
        region: 'us-east-1',
        name: UNTAG_ALIAS,
        input: {
          ResourceARNList: ['arn:aws:lex:us-east-1:111111111111:bot-alias/phys/TSTALIASID'],
          TagKeys,
        },
      },
    ]);
    expect(marked).toHaveBeenCalledWith('TestBotAliasTags');
  });

  it.each([
    ['a changed value', bag({ a: '1' }), bag({ a: '2' }), {}],
    ['a tag added', bag({ a: '1' }), bag({ a: '1', b: '2' }), {}],
    ['a revert to a read without the list', bag({ a: '1' }), {}, { desiredFromAwsReadback: true }],
  ])('sends nothing for %s', async (_what, previous, desired, context) => {
    await run(BOT, previous, desired, context);
    expect(calls).toEqual([]);
    expect(model).not.toHaveBeenCalled();
  });

  it('removes what a failed update sent, too', async () => {
    await run(BOT, {}, bag({ a: '1' }), {
      unsettledProperties: new Set(['TestBotAliasTags']),
      unsettledRecordedValues: bag({ a: '1', b: '2' }),
      sentByFailedUpdates: [bag({ c: '3' })],
    });
    expect(untags().map((c) => c.input['TagKeys'])).toEqual([['b', 'c']]);
  });

  it('warns about a redacted key and removes the others', async () => {
    await run(BOT, bag({ '***': '1', b: '2' }), bag({ s: '1' }));
    expect(untags().map((c) => c.input['TagKeys'])).toEqual([['b']]);
    expect(warn.mock.calls.flat().join()).toContain('came from a secret');
  });

  it('fails when the API answers 200 with a refusal, naming the permissions', async () => {
    answers[UNTAG_ALIAS] = () => ({
      FailedResourcesMap: { x: { StatusCode: 403, ErrorCode: 'AccessDeniedException', ErrorMessage: 'no' } },
    });
    const error = await run(BOT, bag({ a: '1' }), bag({})).catch((e: unknown) => e);
    expect(String(error)).toContain('Allow cloudformation:GetResource, tag:UntagResources and lex:UntagResource');
    expect(isMarkedNonRetryable(error)).toBe(true);
  });

  it('fails when the read returns no bot ARN, naming the resource', async () => {
    model.mockResolvedValue({});
    await expect(run(BOT, bag({ a: '1' }), bag({}))).rejects.toThrow(/^R: the update was applied.*ARN of the bot/);
    expect(calls).toEqual([]);
  });
});

describe('tags of a canary replica (#9774)', () => {
  const replica = (all: Record<string, string> | undefined, more: Bag = {}): Bag => ({
    Location: 'us-west-2',
    ...(all !== undefined && { Tags: tags(all) }),
    ...more,
  });
  const bag = (...replicas: Bag[]): Bag => ({ Replicas: replicas });
  const toFunction = { ResourcesToReplicateTags: ['lambda-function'] };
  const canaryArn = 'arn:aws:synthetics:us-west-2:111111111111:canary:phys';

  it.each([
    ['one taken out', replica({ a: '1' }), ['b']],
    ['the whole list removed', replica(undefined), ['a', 'b']],
  ])('%s: the canary only', async (_what, desired, TagKeys) => {
    await run(CANARY, bag(replica({ a: '1', b: '2' })), bag(desired));
    expect(untags()).toEqual([
      { region: 'us-west-2', name: 'SyntheticsClient UntagResourceCommand', input: { ResourceArn: canaryArn, TagKeys } },
    ]);
  });

  it('takes the tag off every function the canary tags', async () => {
    answers['SyntheticsClient GetCanaryCommand'] = () => ({
      Canary: { EngineArn: `${FN}:3`, EngineConfigs: [{ EngineArn: `${FN}:3` }, { EngineArn: `${FN}-ff:1` }] },
    });
    await run(CANARY, bag(replica({ a: '1', b: '2' }, toFunction)), bag(replica({ a: '1' }, toFunction)));
    expect(untags().map((c) => [c.region, c.input['ResourceArn'] ?? c.input['Resource'], c.input['TagKeys']])).toEqual([
      ['us-west-2', canaryArn, ['b']],
      ['us-west-2', FN, ['b']],
      ['us-west-2', `${FN}-ff`, ['b']],
    ]);
  });

  it('compares each replica with the record of its own Region', async () => {
    const east = replica({ b: '2' }, { Location: 'us-east-2' });
    await run(CANARY, bag(replica({ a: '1', b: '2' }), east), bag(east, replica({ a: '1' })));
    expect(untags().map((c) => [c.region, c.input['TagKeys']])).toEqual([['us-west-2', ['b']]]);
  });

  it.each([
    ['a replica taken out', bag(replica({ a: '1' })), bag(), {}],
    ['a replica added', bag(), bag(replica({ a: '1' })), {}],
    ['a changed value', bag(replica({ a: '1' })), bag(replica({ a: '2' })), {}],
    ['a revert to a read without the tags', bag(replica({ a: '1' })), bag(replica(undefined)), { desiredFromAwsReadback: true }],
  ])('sends nothing for %s', async (_what, previous, desired, context) => {
    await run(CANARY, previous, desired, context);
    expect(calls).toEqual([]);
  });

  it.each([
    ['Tags', { Location: 'us-west-2', Tags: '***' }],
    ['Location', { Location: '***', Tags: tags({ a: '1' }) }],
  ])('warns when the recorded %s is redacted', async (_what, recorded) => {
    await run(CANARY, bag(recorded), bag(replica(undefined)));
    expect(warn.mock.calls.flat().join()).toContain('came from a secret');
    expect(calls).toEqual([]);
  });

  it('says nothing for a recorded tag value that came from a secret', async () => {
    await run(CANARY, bag(replica({ a: '***' })), bag(replica({ a: 'v' })));
    expect(warn).not.toHaveBeenCalled();
  });

  it('fails when Synthetics names no function', async () => {
    answers['SyntheticsClient GetCanaryCommand'] = () => ({ Canary: {} });
    await expect(run(CANARY, bag(replica({ a: '1' })), bag(replica({})))).rejects.toThrow('us-west-2');
    expect(untags()).toEqual([]);
  });
});
