/**
 * Property twin of `specs/tla/rule-revert` (`NoEmptySecret`,
 * `RefusedWritesNothing`, go-to-k/cdkd#8391): a state-borne create or update
 * of an `AWS::ElasticLoadBalancingV2::ListenerRule` on AWS Emulator (`drift
 * --revert` or a rollback replay) restoring its priority and an
 * `authenticate-oidc` action. A fake ELBv2 follows the emulator's MEASURED
 * semantics (1.0.1237): `ModifyRule` / `CreateRule` accept an OIDC action
 * without a client secret, with or without `UseExistingClientSecret`, and
 * leave the rule's secret empty. Whatever the action carries, no finished
 * call leaves an empty secret, and a refused one writes nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';
import { setAwsEndpointOverrideSource } from '../../../src/utils/aws-client-defaults.js';

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 8391);
const NUM_RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 80);
const PREFIX = 'arn:aws:elasticloadbalancing:us-east-1:000000000000';
const LISTENER = `${PREFIX}:listener/app/lb/0123456789abcdef/fedcba9876543210`;
const RULE = `${PREFIX}:listener-rule/app/lb/0123456789abcdef/fedcba9876543210/00112233aabbccdd`;
const OIDC = {
  Issuer: 'https://idp.example.com',
  AuthorizationEndpoint: 'https://idp.example.com/a',
  TokenEndpoint: 'https://idp.example.com/t',
  UserInfoEndpoint: 'https://idp.example.com/u',
  ClientId: 'c',
};
type Bag = Record<string, unknown>;

/** The fake rule, as AWS Emulator holds it: its priority and its OIDC client secret. */
const rule = vi.hoisted(() => ({ priority: 0, secret: '', created: false, newCopyDeleted: false }));
const send = vi.hoisted(() =>
  vi.fn(async (cmd: { constructor: { name: string }; input: Record<string, any> }) => {
    const secretOf = (actions: Array<Record<string, any>> | undefined): string | undefined => {
      const oidc = actions?.find((a) => a['AuthenticateOidcConfig'] !== undefined)?.['AuthenticateOidcConfig'];
      return oidc === undefined ? undefined : (oidc['ClientSecret'] ?? '');
    };
    switch (cmd.constructor.name) {
      case 'SetRulePrioritiesCommand':
        rule.priority = cmd.input['RulePriorities'][0].Priority;
        return {};
      case 'ModifyRuleCommand':
      case 'CreateRuleCommand': {
        const secret = secretOf(cmd.input['Actions']);
        if (secret !== undefined) rule.secret = secret.trim();
        if (cmd.constructor.name === 'CreateRuleCommand') {
          rule.created = true;
          rule.priority = cmd.input['Priority'];
          return { Rules: [{ RuleArn: RULE }] };
        }
        return {};
      }
      default:
        return { TagDescriptions: [{ ResourceArn: RULE, Tags: [] }] };
    }
  })
);
vi.mock('@aws-sdk/client-elastic-load-balancing-v2', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-elastic-load-balancing-v2')>()),
  ElasticLoadBalancingV2Client: function ElasticLoadBalancingV2Client() {
    return { send, config: { region: async () => 'us-east-1' } };
  },
}));

const { EmulatorListenerRuleProvider } = await import(
  '../../../src/provisioning/providers/elbv2-listener-rule-emulator-provider.js'
);
const { ELBv2Provider } = await import('../../../src/provisioning/providers/elbv2-provider.js');

const forward = { Type: 'forward', TargetGroupArn: `${PREFIX}:targetgroup/tg/0123456789abcdef`, Order: 2 };
const oidcAction = (config: Bag): Bag => ({ Type: 'authenticate-oidc', Order: 1, AuthenticateOidcConfig: config });

beforeEach(() => setAwsEndpointOverrideSource(() => ({ endpoint: 'https://127.0.0.1:9297' })));
afterEach(() => setAwsEndpointOverrideSource(undefined));

describe('a state-borne rule write restoring an OIDC action (specs/tla/rule-revert)', () => {
  it('never finishes with an empty secret, and writes nothing when it refuses', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('secret', 'none', 'empty', 'whitespace', 'use-existing', 'use-existing-false'),
        fc.constantFrom('revert', 'replay', 'replay-create'),
        async (carried, path) => {
          rule.priority = 33;
          rule.secret = 'held';
          rule.created = false;
          rule.newCopyDeleted = false;
          const config =
            carried === 'secret'
              ? { ...OIDC, ClientSecret: 'restored' }
              : carried === 'none'
                ? OIDC
                : carried === 'empty' || carried === 'whitespace'
                  ? { ...OIDC, ClientSecret: carried === 'empty' ? '' : '   ' }
                  : { ...OIDC, UseExistingClientSecret: carried === 'use-existing' };
          const desired = [oidcAction(config), forward];
          const previous = [oidcAction({ ...OIDC, ClientId: 'out-of-band' }), forward];
          const provider = new EmulatorListenerRuleProvider(new ELBv2Provider());
          const bag = { ListenerArn: LISTENER, Priority: 20, Actions: desired, Conditions: [] };
          let failed = false;
          try {
            if (path === 'replay-create') {
              // As the rollback's delete-first re-create runs it
              // (`refuseCreateBeforeDelete`): the pre-flight, then the new
              // copy's delete, then the create.
              const context = { replayingState: true };
              provider.refuseCreate('Rule', 'AWS::ElasticLoadBalancingV2::ListenerRule', bag, context);
              rule.newCopyDeleted = true;
              await provider.create('Rule', 'AWS::ElasticLoadBalancingV2::ListenerRule', bag, context);
            } else {
              await provider.update(
                'Rule',
                RULE,
                'AWS::ElasticLoadBalancingV2::ListenerRule',
                bag,
                { ListenerArn: LISTENER, Priority: 33, Actions: previous, Conditions: [] },
                path === 'revert' ? { desiredFromAwsReadback: true } : { replayingState: true }
              );
            }
          } catch {
            failed = true;
          }
          if (failed) {
            expect(rule.priority).toBe(33);
            expect(rule.secret).toBe('held');
            expect(rule.created).toBe(false);
            // A refusal comes before the delete-first delete: nothing is lost.
            expect(rule.newCopyDeleted).toBe(false);
          } else {
            expect(rule.priority).toBe(20);
            expect(rule.secret.trim()).not.toBe('');
          }
          expect(failed).toBe(carried !== 'secret');
        }
      ),
      { seed: SEED, numRuns: NUM_RUNS }
    );
  });
});
