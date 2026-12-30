/** A real deploy, with only the provider and the AWS clients replaced. */
import { beforeEach, expect, it, vi } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import type { StackState } from '../../../src/types/state.js';
import { clearRecordedSecretExpressions } from '../../../src/deployment/secret-redaction.js';

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);
vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => {
  class FakeSecretsManagerClient {
    readonly config = { region: () => Promise.resolve('us-east-1') };
    async send(): Promise<unknown> {
      return { SecretString: JSON.stringify({ user: 'sa' }), VersionId: 'v1' };
    }
    destroy(): void {}
  }
  return { ...((await importOriginal()) as object), SecretsManagerClient: FakeSecretsManagerClient };
});
vi.mock('@aws-sdk/client-sts', async (importOriginal) => {
  class FakeSTSClient {
    readonly config = { region: () => Promise.resolve('us-east-1') };
    async send(): Promise<unknown> {
      return { Account: '123456789012', Arn: 'arn:aws:iam::123456789012:user/t', UserId: 'u' };
    }
    destroy(): void {}
  }
  return { ...((await importOriginal()) as object), STSClient: FakeSTSClient };
});

const REFERENCE = '{{resolve:secretsmanager:db:SecretString:user}}';
const PARENT = 'MicrosoftSqlServerSettings';
const both = (server: string, user: string) => ({
  EngineName: 'sqlserver',
  ServerName: server,
  Username: user,
  [PARENT]: { BcpPacketSize: 8192, ServerName: server, Username: user },
});

beforeEach(() => clearRecordedSecretExpressions());

it.each([
  ['top level', { ServerName: `x-${REFERENCE}-y`, Username: REFERENCE, [PARENT]: { BcpPacketSize: 8192 } }],
  ['engine settings', { [PARENT]: { BcpPacketSize: 8192, ServerName: `x-${REFERENCE}-y`, Username: REFERENCE } }],
])('a deploy saves no short secret where the template declares it in the %s', async (_where, declared) => {
  const provider = {
    create: vi.fn().mockResolvedValue({ physicalId: 'arn', attributes: {} }),
    update: vi.fn(),
    delete: vi.fn(),
    getAttribute: vi.fn(),
    readCurrentState: vi.fn(() => Promise.resolve(both('x-sa-y', 'sa'))),
  };
  const saved: string[] = [];
  const backend = {
    getState: vi.fn().mockResolvedValue(null),
    saveState: vi.fn((_stack: string, _region: string, state: StackState) => {
      saved.push(JSON.stringify(state));
      return Promise.resolve('etag');
    }),
    stackInstanceIdForFirstWrite: vi.fn(() => '00000000-0000-4000-8000-000000000000'),
  };
  const engine = new DeployEngine(
    backend as never,
    {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    } as never,
    new DagBuilder(),
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor: vi.fn().mockReturnValue({ provider, provisionedBy: 'sdk' }),
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
    } as never,
    { dryRun: false, noRollback: true } as never,
    'us-east-1',
    {
      updateForStack: vi.fn().mockResolvedValue(undefined),
      prefetch: vi.fn().mockResolvedValue(undefined),
      lookup: vi.fn().mockResolvedValue(null),
      loadCount: 1,
      patchEntry: vi.fn().mockResolvedValue(undefined),
    } as never
  );
  await engine.deploy('s', {
    Resources: { E: { Type: 'AWS::DMS::Endpoint', Properties: { EngineName: 'sqlserver', ...declared } } },
  });
  expect(provider.create.mock.calls[0]![2]).toMatchObject(
    JSON.parse(JSON.stringify(declared).replaceAll(REFERENCE, 'sa')) as object
  );
  expect(JSON.stringify(provider.create.mock.calls[0]![2])).not.toContain('{{resolve:');
  const last = JSON.parse(saved[saved.length - 1]!) as StackState;
  expect(last.resources['E']!.observedProperties).toEqual(both(`x-${REFERENCE}-y`, REFERENCE));
  expect(saved.join()).not.toContain('x-sa-y');
});
