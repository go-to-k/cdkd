/**
 * Property twin of `specs/tla/rule-revert`'s listener configs (`OneCall`:
 * `NoEmptySecret`, `RefusedWritesNothing`, go-to-k/cdkd#8399): a state-borne
 * create or update of an `AWS::ElasticLoadBalancingV2::Listener` on AWS
 * Emulator (`drift --revert`, a port-only one included, or a rollback replay)
 * whose default actions hold an `authenticate-oidc` action. A fake ELBv2
 * follows the emulator's MEASURED semantics (1.0.1237): one `ModifyListener`
 * / `CreateListener` sets the port and the actions, accepting an OIDC action
 * without a client secret, with or without `UseExistingClientSecret`, and
 * leaving the secret empty. Whatever the action carries, no finished call
 * leaves an empty secret, and a refused one writes nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import fc from 'fast-check';

const SEED = Number(process.env['CDKD_PBT_SEED'] ?? 8399);
const NUM_RUNS = Number(process.env['CDKD_PBT_RUNS'] ?? 80);

/** The fake listener, as AWS Emulator holds it: its port and its OIDC client secret. */
const listener = vi.hoisted(() => ({ port: 0, secret: '', created: false, oldDeleted: false }));
const send = vi.hoisted(() =>
  vi.fn(async (cmd: { constructor: { name: string }; input: Record<string, any> }) => {
    const write = (): void => {
      const oidc = (cmd.input['DefaultActions'] as Array<Record<string, any>> | undefined)?.find(
        (a) => a['AuthenticateOidcConfig'] !== undefined
      )?.['AuthenticateOidcConfig'];
      // The actions replace the listener's: no OIDC action, no secret.
      if (cmd.input['DefaultActions'] !== undefined) {
        listener.secret = oidc === undefined ? '' : String(oidc['ClientSecret'] ?? '').trim();
      }
      if (cmd.input['Port'] !== undefined) listener.port = cmd.input['Port'];
    };
    switch (cmd.constructor.name) {
      case 'ModifyListenerCommand':
        write();
        return {};
      case 'CreateListenerCommand':
        write();
        listener.created = true;
        return { Listeners: [{ ListenerArn: ARN }] };
      case 'DescribeListenersCommand':
        return { Listeners: [] };
      default:
        return {};
    }
  })
);
vi.mock('@aws-sdk/client-elastic-load-balancing-v2', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-elastic-load-balancing-v2')>()),
  ElasticLoadBalancingV2Client: function ElasticLoadBalancingV2Client() {
    return { send, config: { region: async () => 'us-east-1' } };
  },
}));
vi.mock('../../../src/utils/logger.js', () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...logger, child: () => logger }) };
});

const { ELBv2Provider } = await import('../../../src/provisioning/providers/elbv2-provider.js');
const { setAwsEndpointOverrideSource } = await import('../../../src/utils/aws-client-defaults.js');

const TYPE = 'AWS::ElasticLoadBalancingV2::Listener';
const LB = 'arn:aws:elasticloadbalancing:us-east-1:000000000000:loadbalancer/app/lb/0123456789abcdef';
const ARN = 'arn:aws:elasticloadbalancing:us-east-1:000000000000:listener/app/lb/0123456789abcdef/fedcba9876543210';
const OIDC = {
  Issuer: 'https://idp.example.com',
  AuthorizationEndpoint: 'https://idp.example.com/a',
  TokenEndpoint: 'https://idp.example.com/t',
  UserInfoEndpoint: 'https://idp.example.com/u',
  ClientId: 'c',
};
const bag = (port: number, config: Record<string, unknown>): Record<string, unknown> => ({
  LoadBalancerArn: LB,
  Port: port,
  Protocol: 'HTTPS',
  Certificates: [{ CertificateArn: 'arn:aws:acm:us-east-1:000000000000:certificate/abc' }],
  DefaultActions: [
    { Type: 'authenticate-oidc', Order: 1, AuthenticateOidcConfig: config },
    { Type: 'fixed-response', Order: 2, FixedResponseConfig: { StatusCode: '200' } },
  ],
});

beforeEach(() => setAwsEndpointOverrideSource(() => ({ endpoint: 'https://127.0.0.1:9297' })));
afterEach(() => setAwsEndpointOverrideSource(undefined));

describe('a state-borne listener write restoring an OIDC default action (specs/tla/rule-revert, OneCall)', () => {
  it('never finishes with an empty secret, and writes nothing when it refuses', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('secret', 'none', 'empty', 'whitespace', 'use-existing', 'use-existing-false'),
        fc.constantFrom('revert', 'replay', 'replay-create'),
        async (carried, path) => {
          listener.port = 9443;
          listener.secret = 'held';
          listener.created = false;
          listener.oldDeleted = false;
          const config =
            carried === 'secret'
              ? { ...OIDC, ClientSecret: 'restored' }
              : carried === 'none'
                ? OIDC
                : carried === 'empty' || carried === 'whitespace'
                  ? { ...OIDC, ClientSecret: carried === 'empty' ? '' : '   ' }
                  : { ...OIDC, UseExistingClientSecret: carried === 'use-existing' };
          const desired = bag(443, config);
          const provider = new ELBv2Provider();
          let failed = false;
          try {
            if (path === 'replay-create') {
              // As the rollback's delete-first re-create runs it: the
              // pre-flight, then the other copy's delete, then the create.
              const context = { replayingState: true };
              provider.refuseCreate('L', TYPE, desired, context);
              listener.oldDeleted = true;
              await provider.create('L', TYPE, desired, context);
            } else {
              await provider.update(
                'L',
                ARN,
                TYPE,
                desired,
                bag(9443, OIDC),
                path === 'revert' ? { desiredFromAwsReadback: true } : { replayingState: true }
              );
            }
          } catch {
            failed = true;
          }
          if (failed) {
            expect(listener.port).toBe(9443);
            expect(listener.secret).toBe('held');
            expect(listener.created).toBe(false);
            expect(listener.oldDeleted).toBe(false);
          } else {
            expect(listener.port).toBe(443);
            expect(listener.secret).toBe('restored');
          }
          expect(failed).toBe(carried !== 'secret');
        }
      ),
      { seed: SEED, numRuns: NUM_RUNS }
    );
  });
});
