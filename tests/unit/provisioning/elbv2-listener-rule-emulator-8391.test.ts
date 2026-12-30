import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';
import {
  runWithRealAws,
  setAwsEndpointOverrideSource,
} from '../../../src/utils/aws-client-defaults.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import { ConsoleLogger } from '../../../src/utils/logger.js';
import { isMarkedNotGone } from '../../../src/provisioning/not-gone.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors/marks.js';
import { listenerArnOfRule } from '../../../src/provisioning/providers/elbv2-listener-rule-emulator-provider.js';
import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import type { ResourceState } from '../../../src/types/state.js';

let clientRegion = 'us-east-1';
const send = vi.fn();
vi.mock('@aws-sdk/client-elastic-load-balancing-v2', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-elastic-load-balancing-v2')>()),
  ElasticLoadBalancingV2Client: function ElasticLoadBalancingV2Client() {
    return { send: (cmd: unknown) => send(cmd), config: { region: async () => clientRegion } };
  },
}));

const TYPE = 'AWS::ElasticLoadBalancingV2::ListenerRule';
const PREFIX = 'arn:aws:elasticloadbalancing:us-east-1:000000000000';
const LISTENER = `${PREFIX}:listener/app/lb/9df3ee88c2d60b85/d0ac05080b8bb653`;
const RULE = `${PREFIX}:listener-rule/app/lb/9df3ee88c2d60b85/d0ac05080b8bb653/40a13bf748cbae80`;
const TG = `${PREFIX}:targetgroup/tg/8253798709467ab2`;
const classes = await loadProviderClasses();

function registry(): ProviderRegistry {
  const reg = new ProviderRegistry();
  registerAllProviders(reg, classes);
  return reg;
}
const provider = () =>
  registry().getProvider(TYPE) as InstanceType<typeof classes.EmulatorListenerRuleProvider>;

const BAG = {
  ListenerArn: LISTENER,
  Priority: 10,
  Actions: [{ Type: 'forward', TargetGroupArn: TG }],
  Conditions: [{ Field: 'path-pattern', PathPatternConfig: { Values: ['/a/*'] } }],
};
/** What the emulator's DescribeRules answered for BAG (measured, AWS Emulator 1.0.1237). */
const DESCRIBED = {
  RuleArn: RULE,
  Priority: '10',
  Conditions: [{ Field: 'path-pattern', Values: ['/a/*'], PathPatternConfig: { Values: ['/a/*'] } }],
  Actions: [
    {
      Type: 'forward',
      TargetGroupArn: TG,
      ForwardConfig: {
        TargetGroups: [{ TargetGroupArn: TG, Weight: 1 }],
        TargetGroupStickinessConfig: { Enabled: false },
      },
    },
  ],
  IsDefault: false,
  Transforms: [],
};

let responses: Record<string, unknown>;
const commands = () => send.mock.calls.map(([cmd]) => cmd.constructor.name as string);
const input = (name: string) =>
  send.mock.calls.find(([cmd]) => cmd.constructor.name === name)?.[0].input as Record<string, unknown>;
const failure = (run: Promise<unknown>): Promise<Error> =>
  run.then(
    () => new Error('resolved'),
    (e: unknown) => e as Error
  );
const awsError = (name: string, message: string) =>
  Object.assign(new Error(message), { name, $metadata: { httpStatusCode: 400 } });

beforeEach(() => {
  clientRegion = 'us-east-1';
  setAwsEndpointOverrideSource(() => ({ endpoint: 'https://127.0.0.1:9297' }));
  responses = {
    CreateRuleCommand: { Rules: [{ RuleArn: RULE, IsDefault: false }] },
    DescribeRulesCommand: { Rules: [DESCRIBED] },
    DescribeTagsCommand: { TagDescriptions: [{ ResourceArn: RULE, Tags: [] }] },
  };
  send.mockImplementation(async (cmd: { constructor: { name: string } }) => {
    const reply = responses[cmd.constructor.name];
    if (reply instanceof Error) throw reply;
    return reply ?? {};
  });
});
afterEach(() => {
  setAwsEndpointOverrideSource(undefined);
  vi.restoreAllMocks();
});

describe('routing (go-to-k/cdkd#8391)', () => {
  it('serves the type through the emulator provider under --aws-emulator', () => {
    expect(registry().getProviderType(TYPE)).toBe('sdk');
    expect(provider().constructor.name).toBe('EmulatorListenerRuleProvider');
  });

  it('keeps Cloud Control on real AWS', () => {
    setAwsEndpointOverrideSource(undefined);
    const reg = new ProviderRegistry();
    runWithRealAws(() => registerAllProviders(reg, classes));
    expect(reg.getProviderType(TYPE)).toBe('cloud-control');
  });

  it('keeps a record Cloud Control created on Cloud Control', () => {
    const reg = registry();
    expect(reg.getProviderFor({ resourceType: TYPE, properties: BAG }).provisionedBy).toBe('sdk');
    expect(
      reg.getProviderFor({ resourceType: TYPE, properties: BAG, provisionedBy: 'cc-api' }).provisionedBy
    ).toBe('cc-api');
  });
});

describe('create', () => {
  it('creates the rule with the declared request and records the rule ARN', async () => {
    const result = await provider().create('Rule', TYPE, {
      ...BAG,
      Transforms: [{ Type: 'url-rewrite', UrlRewriteConfig: { Rewrites: [{ Regex: '^/a', Replace: '/' }] } }],
      Tags: [{ Key: 'k', Value: 'v' }],
    });
    expect(commands()).toEqual(['CreateRuleCommand']);
    expect(input('CreateRuleCommand')).toEqual({
      ListenerArn: LISTENER,
      Priority: 10,
      Actions: BAG.Actions,
      Conditions: BAG.Conditions,
      Transforms: [{ Type: 'url-rewrite', UrlRewriteConfig: { Rewrites: [{ Regex: '^/a', Replace: '/' }] } }],
      Tags: [{ Key: 'k', Value: 'v' }],
    });
    expect(result).toEqual({ physicalId: RULE, attributes: { RuleArn: RULE, IsDefault: false } });
  });

  it('accepts a priority spelled as a string and sends the number', async () => {
    await provider().create('Rule', TYPE, { ...BAG, Priority: '7' });
    expect(input('CreateRuleCommand')['Priority']).toBe(7);
  });

  it('drops a condition\'s read-back Values echo beside its *Config member', async () => {
    await provider().create('Rule', TYPE, { ...BAG, Conditions: DESCRIBED.Conditions }, { replayingState: true });
    expect(input('CreateRuleCommand')['Conditions']).toEqual(BAG.Conditions);
  });

  it.each([
    ['Priority', 0],
    ['Priority', 50001],
    ['Priority', 'ten'],
    ['Actions', []],
    ['Actions', 'forward'],
    ['Conditions', { Field: 'x' }],
    ['Transforms', 'url-rewrite'],
    ['ListenerArn', ''],
    ['Tags', 'k=v'],
  ])('refuses a malformed %s before any call', async (key, value) => {
    const p = provider();
    await expect(p.create('Rule', TYPE, { ...BAG, [key]: value })).rejects.toThrow(key);
    expect(() => p.refuseCreate('Rule', TYPE, { ...BAG, [key]: value })).toThrow();
    expect(send).not.toHaveBeenCalled();
  });

  it('on a replay, leaves out unusable Transforms and Tags, records without them, and still refuses a rule with no usable actions', async () => {
    const warn = vi.spyOn(ConsoleLogger.prototype, 'warn').mockImplementation(() => {});
    const result = await provider().create(
      'Rule',
      TYPE,
      { ...BAG, Transforms: 'x', Tags: 'y' },
      { replayingState: true }
    );
    expect(input('CreateRuleCommand')).not.toHaveProperty('Transforms');
    expect(input('CreateRuleCommand')).not.toHaveProperty('Tags');
    expect(result.effectiveProperties).toEqual(BAG);
    expect(warn).toHaveBeenCalledTimes(2);
    send.mockClear();
    await expect(
      provider().create('Rule', TYPE, { ...BAG, Actions: 'x' }, { replayingState: true })
    ).rejects.toThrow(/needs a usable Actions/);
    expect(send).not.toHaveBeenCalled();
  });

  it('wraps an AWS refusal naming the resource', async () => {
    responses['CreateRuleCommand'] = awsError('PriorityInUseException', "Priority '10' is currently in use");
    const error = await failure(provider().create('Rule', TYPE, BAG));
    expect(error.message).toMatch(/^Failed to create Rule: .*Priority '10' is currently in use/);
  });

  it('fails a create whose answer names no rule', async () => {
    responses['CreateRuleCommand'] = { Rules: [] };
    await expect(provider().create('Rule', TYPE, BAG)).rejects.toThrow(/no rule ARN/);
  });
});

describe('update', () => {
  it('moves the priority with SetRulePriorities alone when only it changed', async () => {
    await provider().update('Rule', RULE, TYPE, { ...BAG, Priority: 20 }, BAG);
    expect(commands()).toEqual(['SetRulePrioritiesCommand']);
    expect(input('SetRulePrioritiesCommand')).toEqual({
      RulePriorities: [{ RuleArn: RULE, Priority: 20 }],
    });
  });

  it('sends ModifyRule with only the conditions when only a condition changed', async () => {
    const conditions = [{ Field: 'host-header', HostHeaderConfig: { Values: ['a.example.com'] } }];
    const result = await provider().update('Rule', RULE, TYPE, { ...BAG, Conditions: conditions }, BAG);
    expect(commands()).toEqual(['ModifyRuleCommand']);
    expect(input('ModifyRuleCommand')).toEqual({ RuleArn: RULE, Conditions: conditions });
    expect(result).toEqual({
      physicalId: RULE,
      wasReplaced: false,
      attributes: { RuleArn: RULE, IsDefault: false },
      leftOutProperties: ['Actions', 'Transforms'],
    });
  });

  it('sends ModifyRule with only the actions when only an action changed', async () => {
    const actions = [{ Type: 'fixed-response', FixedResponseConfig: { StatusCode: '200' } }];
    await provider().update('Rule', RULE, TYPE, { ...BAG, Actions: actions }, BAG);
    expect(input('ModifyRuleCommand')).toEqual({ RuleArn: RULE, Actions: actions });
  });

  describe('an OIDC action without its secret (go-to-k/cdkd#8391 review)', () => {
    const OIDC = {
      Issuer: 'https://idp.example.com',
      AuthorizationEndpoint: 'https://idp.example.com/a',
      TokenEndpoint: 'https://idp.example.com/t',
      UserInfoEndpoint: 'https://idp.example.com/u',
      ClientId: 'c',
    };
    const oidc = (extra: Record<string, unknown>) => [
      { Type: 'authenticate-oidc', Order: 1, AuthenticateOidcConfig: { ...OIDC, ...extra } },
      { Type: 'forward', TargetGroupArn: TG, Order: 2 },
    ];
    const REFUSAL =
      /an authenticate-oidc action would be sent without its client secret, and cdkd cannot prove AWS Emulator still holds it.*nothing was changed\. Deploy the stack from a template whose action declares the ClientSecret and differs from the recorded one, so the deploy sends it; or run cdkd drift --accept to keep the rule as it is\.$/;

    it.each([
      ['drift --revert, no flag', {}, { desiredFromAwsReadback: true }],
      ['a rollback replay, UseExistingClientSecret: true', { UseExistingClientSecret: true }, { replayingState: true }],
      ['a rollback replay, UseExistingClientSecret: false', { UseExistingClientSecret: false }, { replayingState: true }],
      ['drift --revert, an empty ClientSecret', { ClientSecret: '' }, { desiredFromAwsReadback: true }],
      ['a rollback replay, a whitespace ClientSecret', { ClientSecret: '  ' }, { replayingState: true }],
      ['a rollback replay, a non-string ClientSecret', { ClientSecret: 7 }, { replayingState: true }],
    ])('refuses %s before any write, non-retryable', async (_label, extra, context) => {
      const error = await failure(
        provider().update('Rule', RULE, TYPE, { ...BAG, Priority: 20, Actions: oidc(extra) }, BAG, context)
      );
      expect(error.message).toMatch(REFUSAL);
      expect(isMarkedNonRetryable(error)).toBe(true);
      expect(commands()).toEqual([]);
    });

    it('refuses it in the replayed create\'s pre-flight, which runs before a delete-first rollback deletes', () => {
      expect(() =>
        provider().refuseCreate('Rule', TYPE, { ...BAG, Actions: oidc({}) }, { replayingState: true })
      ).toThrow(REFUSAL);
      expect(() => provider().refuseCreate('Rule', TYPE, { ...BAG, Actions: oidc({}) })).not.toThrow();
      expect(() =>
        provider().refuseCreate('Rule', TYPE, { ...BAG, Actions: oidc({ ClientSecret: 's' }) }, { replayingState: true })
      ).not.toThrow();
      expect(send).not.toHaveBeenCalled();
    });

    it('refuses a replayed create of such an action before any call', async () => {
      await expect(
        provider().create('Rule', TYPE, { ...BAG, Actions: oidc({}) }, { replayingState: true })
      ).rejects.toThrow(REFUSAL);
      expect(send).not.toHaveBeenCalled();
    });

    it('lets a state-borne action through when it carries its secret, or when Actions is not sent', async () => {
      await provider().update('Rule', RULE, TYPE, { ...BAG, Actions: oidc({ ClientSecret: 's' }) }, BAG, {
        replayingState: true,
      });
      expect(commands()).toEqual(['ModifyRuleCommand']);
      send.mockClear();
      const bag = { ...BAG, Actions: oidc({}) };
      await provider().update('Rule', RULE, TYPE, { ...bag, Priority: 20 }, bag, { desiredFromAwsReadback: true });
      expect(commands()).toEqual(['SetRulePrioritiesCommand']);
    });

    it('sends the template\'s action as declared: nothing is added or refused there', async () => {
      await provider().update('Rule', RULE, TYPE, { ...BAG, Actions: oidc({}) }, BAG);
      expect(input('ModifyRuleCommand')['Actions']).toEqual(oidc({}));
      send.mockClear();
      await provider().update('Rule', RULE, TYPE, { ...BAG, Actions: oidc({ ClientSecret: 's3cr3t' }) }, BAG);
      const declared = input('ModifyRuleCommand')['Actions'] as Array<Record<string, any>>;
      expect(declared[0]!['AuthenticateOidcConfig']).not.toHaveProperty('UseExistingClientSecret');
      expect(declared[0]!['AuthenticateOidcConfig']['ClientSecret']).toBe('s3cr3t');
    });

    it('settles a re-send that succeeded: the unsettled proof compares without the secret the read-back never holds', () => {
      const p = provider();
      const desired = { Actions: oidc({ ClientSecret: 's3cr3t' }) };
      expect(p.canonicalizeUnsettledProperties(TYPE, desired)).toEqual(
        p.canonicalizeUnsettledProperties(TYPE, { Actions: oidc({}) })
      );
      expect(p.canonicalizeUnsettledProperties(TYPE, { Actions: oidc({ UseExistingClientSecret: true }) })).toEqual(
        p.canonicalizeUnsettledProperties(TYPE, { Actions: oidc({}) })
      );
      expect(p.canonicalizeUnsettledProperties(TYPE, desired)).not.toEqual(
        p.canonicalizeUnsettledProperties(TYPE, { Actions: oidc({ ClientId: 'other' }) })
      );
    });

    it('re-sends an action whose earlier update failed, secret and all, while its mark stays', async () => {
      const bag = { ...BAG, Actions: oidc({ ClientSecret: 's3cr3t' }) };
      const result = await provider().update('Rule', RULE, TYPE, bag, bag, {
        unsettledProperties: new Set(['Actions']),
        changedProperties: new Set(),
      });
      expect(result.leftOutProperties).not.toContain('Actions');
      expect(input('ModifyRuleCommand')).toEqual({ RuleArn: RULE, Actions: bag.Actions });
    });
  });

  it('marks Priority unsettled before SetRulePriorities, even when that call fails', async () => {
    const marked: string[] = [];
    responses['SetRulePrioritiesCommand'] = awsError('PriorityInUseException', 'in use');
    await failure(
      provider().update('Rule', RULE, TYPE, { ...BAG, Priority: 20 }, BAG, {
        markUnsettled: (key: string) => marked.push(key),
      })
    );
    expect(marked).toEqual(['Priority']);
  });

  it('applies a replay whose record spells the listener as a secret reference', async () => {
    await provider().update(
      'Rule',
      RULE,
      TYPE,
      { ...BAG, ListenerArn: '{{resolve:secretsmanager:listener}}', Priority: 20 },
      BAG,
      { replayingState: true }
    );
    expect(commands()).toEqual(['SetRulePrioritiesCommand']);
  });

  it('addresses a rule ARN whose ids are not hex, as another emulator build may mint', async () => {
    const odd = 'arn:aws:elasticloadbalancing:us-east-1:000000000000:listener-rule/app/lb/LB-1/L-2/R-3';
    expect(listenerArnOfRule(odd)).toBe('arn:aws:elasticloadbalancing:us-east-1:000000000000:listener/app/lb/LB-1/L-2');
    await provider().delete('Rule', odd, TYPE);
    expect(input('DeleteRuleCommand')).toEqual({ RuleArn: odd });
  });

  it('re-sends a key an earlier failed update left unsettled, and marks each key before its write', async () => {
    const marked: string[] = [];
    await provider().update('Rule', RULE, TYPE, BAG, BAG, {
      unsettledProperties: new Set(['Priority', 'Conditions']),
      markUnsettled: (key: string) => marked.push(key),
    });
    expect(commands()).toEqual(['SetRulePrioritiesCommand', 'ModifyRuleCommand']);
    expect(input('ModifyRuleCommand')).toEqual({ RuleArn: RULE, Conditions: BAG.Conditions });
    expect(marked).toEqual(['Priority', 'Conditions']);
  });

  it('leaves the priority unsettled when ModifyRule then fails, and wraps the failure', async () => {
    const marked: string[] = [];
    responses['ModifyRuleCommand'] = awsError('ValidationError', 'bad condition');
    const error = await failure(
      provider().update(
        'Rule',
        RULE,
        TYPE,
        { ...BAG, Priority: 20, Conditions: [{ Field: 'host-header', HostHeaderConfig: { Values: ['x'] } }] },
        BAG,
        { markUnsettled: (key: string) => marked.push(key) }
      )
    );
    expect(error.message).toMatch(/^Failed to update Rule: .*bad condition/);
    expect(marked).toEqual(['Priority', 'Conditions']);
  });

  it('puts every desired tag again when Tags are unsettled, removing only the record\'s keys', async () => {
    const marked: string[] = [];
    await provider().update(
      'Rule',
      RULE,
      TYPE,
      { ...BAG, Tags: [{ Key: 'b', Value: '2' }] },
      { ...BAG, Tags: [{ Key: 'a', Value: '1' }, { Key: 'b', Value: '2' }] },
      { unsettledProperties: new Set(['Tags']), markUnsettled: (key: string) => marked.push(key) }
    );
    expect(commands()).toEqual(['RemoveTagsCommand', 'AddTagsCommand']);
    expect(input('RemoveTagsCommand')).toEqual({ ResourceArns: [RULE], TagKeys: ['a'] });
    expect(input('AddTagsCommand')).toEqual({ ResourceArns: [RULE], Tags: [{ Key: 'b', Value: '2' }] });
    expect(marked).toEqual(['Tags']);
  });

  it('sends one AddTags for an unsettled re-put beside a changed tag, and keeps a malformed record add-only', async () => {
    await provider().update(
      'Rule',
      RULE,
      TYPE,
      { ...BAG, Tags: [{ Key: 'b', Value: '3' }, { Key: 'c', Value: '4' }] },
      { ...BAG, Tags: [{ Key: 'b', Value: '2' }] },
      { unsettledProperties: new Set(['Tags']) }
    );
    expect(commands()).toEqual(['AddTagsCommand']);
    expect(input('AddTagsCommand')).toEqual({
      ResourceArns: [RULE],
      Tags: [
        { Key: 'b', Value: '3' },
        { Key: 'c', Value: '4' },
      ],
    });
    send.mockClear();
    vi.spyOn(ConsoleLogger.prototype, 'warn').mockImplementation(() => {});
    await provider().update(
      'Rule',
      RULE,
      TYPE,
      { ...BAG, Tags: [{ Key: 'a', Value: '2' }] },
      { ...BAG, Tags: [{ Key: 'a' }, { Key: 'b', Value: '1' }] },
      { unsettledProperties: new Set(['Tags']) }
    );
    expect(commands()).not.toContain('RemoveTagsCommand');
  });

  it('adds only the new tag on an ordinary tag change, re-putting none it already holds', async () => {
    await provider().update(
      'Rule',
      RULE,
      TYPE,
      { ...BAG, Tags: [{ Key: 'a', Value: '1' }, { Key: 'b', Value: '2' }] },
      { ...BAG, Tags: [{ Key: 'a', Value: '1' }] }
    );
    expect(commands()).toEqual(['AddTagsCommand']);
    expect(input('AddTagsCommand')).toEqual({ ResourceArns: [RULE], Tags: [{ Key: 'b', Value: '2' }] });
  });

  it('on a template-path update, sends only the keys the engine names as changed', async () => {
    const recorded = {
      ...BAG,
      Actions: [{ Type: 'forward', TargetGroupArn: '{{resolve:secretsmanager:tg}}' }],
      Tags: [{ Key: 'k', Value: '{{resolve:secretsmanager:v}}' }],
    };
    const result = await provider().update('Rule', RULE, TYPE, { ...BAG, Priority: 20, Tags: [{ Key: 'k', Value: 'plain' }] }, recorded, {
      changedProperties: new Set(['Priority']),
    });
    expect(result.leftOutProperties).toEqual(['Actions', 'Conditions', 'Transforms']);
    expect(commands()).toEqual(['SetRulePrioritiesCommand']);
  });

  it('on a replay, warns about unusable tags before any write and keeps the recorded ones', async () => {
    const warn = vi.spyOn(ConsoleLogger.prototype, 'warn').mockImplementation(() => {});
    const tags = [{ Key: 'a', Value: '1' }];
    const result = await provider().update(
      'Rule',
      RULE,
      TYPE,
      { ...BAG, Priority: 20, Tags: 'k=v' },
      { ...BAG, Tags: tags },
      { replayingState: true }
    );
    expect(commands()).toEqual(['SetRulePrioritiesCommand']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(result.effectiveProperties).toMatchObject({ Tags: tags });
  });

  it('refuses malformed template tags before any write', async () => {
    const error = await failure(
      provider().update('Rule', RULE, TYPE, { ...BAG, Priority: 20, Tags: 'k=v' }, BAG)
    );
    expect(error.message).toMatch(/Tags/);
    expect(send).not.toHaveBeenCalled();
  });

  it('re-sends a valid priority whose recorded value is unusable', async () => {
    await provider().update('Rule', RULE, TYPE, BAG, { ...BAG, Priority: 'junk' });
    expect(commands()).toEqual(['SetRulePrioritiesCommand']);
  });

  it('sends no reset for a recorded empty Transforms the template leaves out', async () => {
    await provider().update('Rule', RULE, TYPE, BAG, { ...BAG, Transforms: [] });
    expect(commands()).toEqual([]);
  });

  it('updates a record that lacks ListenerArn, taking the listener off the rule ARN', async () => {
    const { ListenerArn: _l, ...noListener } = BAG;
    await provider().update('Rule', RULE, TYPE, { ...noListener, Priority: 20 }, noListener, {
      replayingState: true,
    });
    expect(commands()).toEqual(['SetRulePrioritiesCommand']);
  });

  it('accepts the same listener the record spells otherwise (a secret-derived reference), comparing with the rule ARN', async () => {
    await provider().update(
      'Rule',
      RULE,
      TYPE,
      { ...BAG, Priority: 20 },
      { ...BAG, ListenerArn: '{{resolve:secretsmanager:listener}}' }
    );
    expect(commands()).toEqual(['SetRulePrioritiesCommand']);
  });

  it('refuses a record of another region before any call', async () => {
    const error = await failure(
      provider().update('Rule', RULE, TYPE, { ...BAG, Priority: 20 }, BAG, { expectedRegion: 'eu-west-1' })
    );
    expect(error.message).toMatch(/region/);
    expect(send).not.toHaveBeenCalled();
  });

  it('on drift --revert, warns about an unusable key and leaves it out rather than refusing', async () => {
    const warn = vi.spyOn(ConsoleLogger.prototype, 'warn').mockImplementation(() => {});
    await provider().update('Rule', RULE, TYPE, { ...BAG, Actions: 'junk' }, BAG, {
      desiredFromAwsReadback: true,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(commands()).toEqual([]);
  });

  it('drops a skipped key the previous record lacks from what it records', async () => {
    vi.spyOn(ConsoleLogger.prototype, 'warn').mockImplementation(() => {});
    const result = await provider().update(
      'Rule',
      RULE,
      TYPE,
      { ...BAG, Transforms: 'junk' },
      BAG,
      { replayingState: true }
    );
    expect(result.effectiveProperties).toEqual(BAG);
  });

  it('re-sends unsettled transforms equal to the record', async () => {
    const transforms = [{ Type: 'url-rewrite', UrlRewriteConfig: { Rewrites: [{ Regex: 'a', Replace: 'b' }] } }];
    const bag = { ...BAG, Transforms: transforms };
    await provider().update('Rule', RULE, TYPE, bag, bag, { unsettledProperties: new Set(['Transforms']) });
    expect(input('ModifyRuleCommand')).toEqual({ RuleArn: RULE, Transforms: transforms });
  });

  it('sends a declared UseExistingClientSecret as declared', async () => {
    const actions = [
      { Type: 'authenticate-oidc', Order: 1, AuthenticateOidcConfig: { ClientId: 'c', UseExistingClientSecret: false } },
    ];
    await provider().update('Rule', RULE, TYPE, { ...BAG, Actions: actions }, BAG);
    expect(input('ModifyRuleCommand')['Actions']).toEqual(actions);
  });

  it('leaves a skipped required key the record lacks out of what it records, reading nothing', async () => {
    vi.spyOn(ConsoleLogger.prototype, 'warn').mockImplementation(() => {});
    const { Priority: _p, ...noPriority } = BAG;
    const result = await provider().update('Rule', RULE, TYPE, { ...BAG, Priority: 'junk' }, noPriority, {
      replayingState: true,
    });
    expect(result.effectiveProperties).not.toHaveProperty('Priority');
    expect(commands()).not.toContain('DescribeRulesCommand');
  });

  it('sends nothing when nothing changed', async () => {
    await provider().update('Rule', RULE, TYPE, BAG, BAG);
    expect(commands()).toEqual([]);
  });

  it('resets the transforms a removal leaves, and sends new ones', async () => {
    const transforms = [{ Type: 'url-rewrite', UrlRewriteConfig: { Rewrites: [{ Regex: 'a', Replace: 'b' }] } }];
    await provider().update('Rule', RULE, TYPE, BAG, { ...BAG, Transforms: transforms });
    expect(input('ModifyRuleCommand')).toMatchObject({ RuleArn: RULE, ResetTransforms: true });
    expect(input('ModifyRuleCommand')).not.toHaveProperty('Transforms');
    send.mockClear();
    await provider().update('Rule', RULE, TYPE, { ...BAG, Transforms: transforms }, BAG);
    expect(input('ModifyRuleCommand')).toMatchObject({ Transforms: transforms });
    expect(input('ModifyRuleCommand')).not.toHaveProperty('ResetTransforms');
  });

  it('adds and removes tags', async () => {
    await provider().update(
      'Rule',
      RULE,
      TYPE,
      { ...BAG, Tags: [{ Key: 'b', Value: '2' }] },
      { ...BAG, Tags: [{ Key: 'a', Value: '1' }] }
    );
    expect(input('RemoveTagsCommand')).toEqual({ ResourceArns: [RULE], TagKeys: ['a'] });
    expect(input('AddTagsCommand')).toEqual({ ResourceArns: [RULE], Tags: [{ Key: 'b', Value: '2' }] });
  });

  it('on drift --revert, sends the read-back conditions without the Values echo', async () => {
    const revert = { ...BAG, Conditions: DESCRIBED.Conditions, Priority: 10 };
    await provider().update(
      'Rule',
      RULE,
      TYPE,
      revert,
      { ...BAG, Conditions: [{ Field: 'host-header', HostHeaderConfig: { Values: ['x'] } }] },
      { desiredFromAwsReadback: true }
    );
    expect(input('ModifyRuleCommand')['Conditions']).toEqual(BAG.Conditions);
  });

  it('refuses a new listener on the template path: ListenerArn is create-only', async () => {
    const error = await failure(
      provider().update('Rule', RULE, TYPE, { ...BAG, ListenerArn: `${LISTENER}0` }, BAG)
    );
    expect(error.message).toMatch(/ListenerArn is create-only, so the rule cannot move to another listener in place\.$/);
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses a malformed template value before any call', async () => {
    await expect(provider().update('Rule', RULE, TYPE, { ...BAG, Priority: -1 }, BAG)).rejects.toThrow(
      /Priority must be an integer/
    );
    expect(send).not.toHaveBeenCalled();
  });

  it('on a rollback replay, keeps the previous value of an unusable key and records it', async () => {
    const warn = vi.spyOn(ConsoleLogger.prototype, 'warn').mockImplementation(() => {});
    const result = await provider().update(
      'Rule',
      RULE,
      TYPE,
      { ...BAG, Priority: 'junk', Conditions: [{ Field: 'host-header', HostHeaderConfig: { Values: ['y'] } }] },
      { ...BAG, Priority: 5 },
      { replayingState: true }
    );
    expect(commands()).toEqual(['ModifyRuleCommand']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(result.effectiveProperties).toMatchObject({ Priority: 5 });
  });

  it('records the live reading for a skipped key whose previous value is unusable too', async () => {
    vi.spyOn(ConsoleLogger.prototype, 'warn').mockImplementation(() => {});
    const result = await provider().update(
      'Rule',
      RULE,
      TYPE,
      { ...BAG, Priority: 'junk' },
      { ...BAG, Priority: 'old-junk' },
      { replayingState: true }
    );
    expect(result.effectiveProperties).toMatchObject({ Priority: 10 });
  });

  it('refuses a rule ARN of another region than the client before any write', async () => {
    clientRegion = 'eu-west-1';
    const error = await failure(provider().update('Rule', RULE, TYPE, { ...BAG, Priority: 20 }, BAG));
    expect(error.message).toMatch(/region us-east-1, but this run's ELBv2 client is in eu-west-1/);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('delete', () => {
  it('deletes the rule by its ARN', async () => {
    await provider().delete('Rule', RULE, TYPE);
    expect(commands()).toEqual(['DeleteRuleCommand']);
    expect(input('DeleteRuleCommand')).toEqual({ RuleArn: RULE });
  });

  it('reads a rule already gone as deleted', async () => {
    responses['DeleteRuleCommand'] = awsError('RuleNotFoundException', 'Rule not found');
    await expect(provider().delete('Rule', RULE, TYPE)).resolves.toBeUndefined();
  });

  it('marks any other failure not-gone', async () => {
    responses['DeleteRuleCommand'] = awsError('AccessDenied', 'denied');
    const error = await failure(provider().delete('Rule', RULE, TYPE));
    expect(isMarkedNotGone(error)).toBe(true);
    expect(error.message).toMatch(/^Failed to delete Rule/);
  });

  it.each([
    ['an id that is not a rule ARN', 'ea8c0b22-d9b0-4a61-b8f9-245269cd0da6', 'us-east-1', /not a listener rule ARN/],
    ['a rule of another region than the client', RULE, 'eu-west-1', /cannot address it/],
  ])('refuses %s as not gone, sending nothing', async (_label, id, region, says) => {
    clientRegion = region;
    const error = await failure(provider().delete('Rule', id, TYPE));
    expect(error.message).toMatch(says);
    expect(isMarkedNotGone(error)).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses a record of another region', async () => {
    const error = await failure(provider().delete('Rule', RULE, TYPE, {}, { expectedRegion: 'eu-west-1' }));
    expect(isMarkedNotGone(error)).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('readCurrentState', () => {
  it('reads the rule in the template shape, with the listener the record names', async () => {
    responses['DescribeTagsCommand'] = {
      TagDescriptions: [{ ResourceArn: RULE, Tags: [{ Key: 'k', Value: 'v' }] }],
    };
    const state = await provider().readCurrentState(RULE, 'Rule', TYPE, BAG);
    expect(state).toEqual({
      ListenerArn: LISTENER,
      Priority: 10,
      Actions: DESCRIBED.Actions,
      Conditions: DESCRIBED.Conditions,
      Tags: [{ Key: 'k', Value: 'v' }],
    });
  });

  it('leaves out the OIDC client secret AWS Emulator\'s DescribeRules returns (the schema says write-only)', async () => {
    const oidc = { Issuer: 'https://idp.example.com', ClientId: 'c' };
    responses['DescribeRulesCommand'] = {
      Rules: [
        {
          ...DESCRIBED,
          Actions: [{ Type: 'authenticate-oidc', Order: 1, AuthenticateOidcConfig: { ...oidc, ClientSecret: 's3cr3t' } }],
        },
      ],
    };
    const state = (await provider().readCurrentState(RULE, 'Rule', TYPE, BAG)) as Record<string, unknown>;
    expect(state['Actions']).toEqual([{ Type: 'authenticate-oidc', Order: 1, AuthenticateOidcConfig: oidc }]);
    expect(JSON.stringify(state)).not.toContain('s3cr3t');
  });

  it('reports an empty Transforms when the record declares it and the rule holds none', async () => {
    const state = (await provider().readCurrentState(RULE, 'Rule', TYPE, { ...BAG, Transforms: [] })) as Record<
      string,
      unknown
    >;
    expect(state['Transforms']).toEqual([]);
  });

  it('derives the listener from the rule ARN when the record has none, and reports transforms it holds', async () => {
    const transforms = [{ Type: 'url-rewrite', UrlRewriteConfig: { Rewrites: [{ Regex: 'a', Replace: 'b' }] } }];
    responses['DescribeRulesCommand'] = { Rules: [{ ...DESCRIBED, Transforms: transforms }] };
    const state = (await provider().readCurrentState(RULE, 'Rule', TYPE, {})) as Record<string, unknown>;
    expect(state['ListenerArn']).toBe(LISTENER);
    expect(state['Transforms']).toEqual(transforms);
  });

  it('reads a gone rule as not found, and an id that is no rule ARN as unreadable', async () => {
    responses['DescribeRulesCommand'] = awsError('RuleNotFoundException', 'One or more rules not found');
    await expect(provider().readCurrentState(RULE, 'Rule', TYPE, BAG)).resolves.toBe(RESOURCE_NOT_FOUND);
    await expect(provider().readCurrentState('ea8c0b22', 'Rule', TYPE, BAG)).resolves.toBeUndefined();
  });

  it('throws any other read failure', async () => {
    responses['DescribeRulesCommand'] = awsError('Throttling', 'Rate exceeded');
    await expect(provider().readCurrentState(RULE, 'Rule', TYPE, BAG)).rejects.toThrow('Rate exceeded');
  });

  it('compares a template baseline with the read-back of the same rule as equal, OIDC secret and filled ForwardConfig included', async () => {
    const oidc = {
      Issuer: 'https://idp.example.com',
      AuthorizationEndpoint: 'https://idp.example.com/a',
      TokenEndpoint: 'https://idp.example.com/t',
      UserInfoEndpoint: 'https://idp.example.com/u',
      ClientId: 'c',
    };
    const declared = {
      ...BAG,
      Actions: [
        { Type: 'authenticate-oidc', Order: 1, AuthenticateOidcConfig: { ...oidc, ClientSecret: 'x' } },
        { ...BAG.Actions[0], Order: 2 },
      ],
    };
    const readBack = {
      ...BAG,
      Actions: [
        { Type: 'authenticate-oidc', Order: 1, AuthenticateOidcConfig: oidc },
        { ...DESCRIBED.Actions[0], Order: 2 },
      ],
      Conditions: DESCRIBED.Conditions,
      Tags: [],
    };
    const drift = (aws: Record<string, unknown>) =>
      computeDriftChanges({
        resource: { resourceType: TYPE, physicalId: RULE, properties: declared, attributes: {} } as unknown as ResourceState,
        logicalId: 'Rule',
        provider: provider(),
        comparisonBaseline: declared,
        aws,
        resolvePrincipalUniqueId: async () => undefined,
      });
    await expect(drift(readBack)).resolves.toEqual([]);
    const moved = await drift({
      ...readBack,
      Actions: [readBack.Actions[0], { ...DESCRIBED.Actions[0], TargetGroupArn: `${TG}0`, Order: 2 }],
    });
    expect(moved.map((c) => c.path)).toEqual(['Actions']);
  });

  it.each([
    ['sticky', { ...DESCRIBED.Actions[0]!.ForwardConfig, TargetGroupStickinessConfig: { Enabled: true } }],
    [
      'weight 5',
      { ...DESCRIBED.Actions[0]!.ForwardConfig, TargetGroups: [{ TargetGroupArn: TG, Weight: 5 }] },
    ],
    [
      'a second group',
      {
        ...DESCRIBED.Actions[0]!.ForwardConfig,
        TargetGroups: [...DESCRIBED.Actions[0]!.ForwardConfig.TargetGroups, { TargetGroupArn: `${TG}0`, Weight: 1 }],
      },
    ],
  ])('keeps a ForwardConfig ELBv2 did not fill in (%s) in the drift comparison', (_label, forward) => {
    const bag = { Actions: [{ ...DESCRIBED.Actions[0], ForwardConfig: forward }] };
    expect(provider().canonicalizeDriftProperties(TYPE, bag)).toEqual(bag);
  });

  it('compares a legacy {Field, Values} template condition equal to its read-back, both sides folded', async () => {
    const legacy = { ...BAG, Conditions: [{ Field: 'path-pattern', Values: ['/a/*'] }] };
    const changes = await computeDriftChanges({
      resource: { resourceType: TYPE, physicalId: RULE, properties: legacy, attributes: {} } as unknown as ResourceState,
      logicalId: 'Rule',
      provider: provider(),
      comparisonBaseline: legacy,
      aws: { ...BAG, Conditions: DESCRIBED.Conditions, Actions: DESCRIBED.Actions, Tags: [] },
      resolvePrincipalUniqueId: async () => undefined,
    });
    expect(changes).toEqual([]);
    const moved = await computeDriftChanges({
      resource: { resourceType: TYPE, physicalId: RULE, properties: legacy, attributes: {} } as unknown as ResourceState,
      logicalId: 'Rule',
      provider: provider(),
      comparisonBaseline: legacy,
      aws: {
        ...BAG,
        Conditions: [{ Field: 'path-pattern', Values: ['/b/*'], PathPatternConfig: { Values: ['/b/*'] } }],
        Actions: DESCRIBED.Actions,
        Tags: [],
      },
      resolvePrincipalUniqueId: async () => undefined,
    });
    expect(moved.map((c) => c.path)).toEqual(['Conditions']);
  });

  it('folds in the unsettled proof only what ELBv2 fills in, besides the OIDC secret', () => {
    const bag = { Actions: [DESCRIBED.Actions[0]], Conditions: DESCRIBED.Conditions };
    expect(provider().canonicalizeUnsettledProperties(TYPE, bag)).toEqual({
      Actions: [BAG.Actions[0]],
      Conditions: BAG.Conditions,
    });
  });

  it('treats undeclared transforms as default, so an added one is drift', () => {
    const p = provider();
    expect(p.getDriftAbsentMeansDefaultKeys(TYPE, BAG)).toEqual(['Transforms']);
    expect(p.getDriftAbsentMeansDefaultKeys(TYPE, { ...BAG, Transforms: [] })).toEqual([]);
  });
});

describe('readResourceAbsence and import', () => {
  it('reads a gone rule as absent and a live one as present, in the stack region only', async () => {
    const p = provider();
    await expect(p.readResourceAbsence(RULE, TYPE, { expectedRegion: 'us-east-1' })).resolves.toBe(false);
    responses['DescribeRulesCommand'] = awsError('RuleNotFoundException', 'not found');
    await expect(p.readResourceAbsence(RULE, TYPE, { expectedRegion: 'us-east-1' })).resolves.toBe(true);
    send.mockClear();
    await expect(p.readResourceAbsence(RULE, TYPE, { expectedRegion: 'eu-west-1' })).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it('adopts a rule by its ARN or by the template listener and priority, never a default rule', async () => {
    const p = provider();
    const base = { logicalId: 'Rule', resourceType: TYPE, stackName: 's', region: 'us-east-1' };
    await expect(p.import({ ...base, knownPhysicalId: RULE, properties: {} } as never)).resolves.toEqual({
      physicalId: RULE,
      attributes: { RuleArn: RULE, IsDefault: false },
    });
    send.mockClear();
    await expect(p.import({ ...base, properties: BAG } as never)).resolves.toMatchObject({ physicalId: RULE });
    expect(input('DescribeRulesCommand')).toEqual({ ListenerArn: LISTENER });
    // A rule ARN on another listener than the template's is not this rule.
    send.mockClear();
    await expect(
      p.import({ ...base, knownPhysicalId: RULE, properties: { ...BAG, ListenerArn: `${LISTENER}0` } } as never)
    ).resolves.toBeNull();
    expect(send).not.toHaveBeenCalled();
    // An unresolved reference names no listener to compare with.
    await expect(
      p.import({
        ...base,
        knownPhysicalId: RULE,
        properties: { ...BAG, ListenerArn: '{{resolve:ssm:listener}}' },
      } as never)
    ).resolves.toMatchObject({ physicalId: RULE });
    responses['DescribeRulesCommand'] = { Rules: [{ ...DESCRIBED, Priority: 'default', IsDefault: true }] };
    await expect(p.import({ ...base, knownPhysicalId: RULE, properties: {} } as never)).resolves.toBeNull();
    await expect(p.import({ ...base, properties: { ...BAG, Priority: 11 } } as never)).resolves.toBeNull();
  });
});

describe('import by listener and priority', () => {
  const base = { logicalId: 'Rule', resourceType: TYPE, stackName: 's', region: 'us-east-1' };

  it('follows NextMarker to a later page', async () => {
    const pages = [
      { Rules: [{ ...DESCRIBED, RuleArn: `${RULE}0`, Priority: '1' }], NextMarker: 'm1' },
      { Rules: [DESCRIBED] },
    ];
    send.mockImplementation(async (cmd: { constructor: { name: string } }) =>
      cmd.constructor.name === 'DescribeRulesCommand' ? pages.shift() : {}
    );
    await expect(provider().import({ ...base, properties: BAG } as never)).resolves.toMatchObject({
      physicalId: RULE,
    });
    expect(send.mock.calls.map(([cmd]) => cmd.input)).toEqual([
      { ListenerArn: LISTENER },
      { ListenerArn: LISTENER, Marker: 'm1' },
    ]);
  });

  it('finds nothing on a listener that is gone, and throws any other failure', async () => {
    responses['DescribeRulesCommand'] = awsError('ListenerNotFoundException', 'listener not found');
    await expect(provider().import({ ...base, properties: BAG } as never)).resolves.toBeNull();
    responses['DescribeRulesCommand'] = awsError('Throttling', 'Rate exceeded');
    await expect(provider().import({ ...base, properties: BAG } as never)).rejects.toThrow('Rate exceeded');
  });
});

describe('changedProperties consumers (go-to-k/cdkd#5112)', () => {
  it('reads the set under --aws-emulator only, where the SDK provider serves the type', async () => {
    const { readsChangedProperties } = await import(
      '../../../src/provisioning/changed-properties-consumers.js'
    );
    expect(readsChangedProperties(TYPE, true)).toBe(true);
    expect(readsChangedProperties(TYPE, false)).toBe(false);
  });
});

describe('listenerArnOfRule', () => {
  it('names the listener of a rule ARN, and nothing for another id', () => {
    expect(listenerArnOfRule(RULE)).toBe(LISTENER);
    expect(listenerArnOfRule(LISTENER)).toBeUndefined();
    expect(listenerArnOfRule('ea8c0b22-d9b0-4a61-b8f9-245269cd0da6')).toBeUndefined();
  });
});
