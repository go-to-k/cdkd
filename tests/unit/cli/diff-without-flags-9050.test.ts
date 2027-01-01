import { describe, expect, it, vi } from 'vite-plus/test';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { computeStackDiff } from '../../../src/cli/commands/diff-recursive.js';
import type { ComputeStackDiffOptions } from '../../../src/cli/commands/diff-recursive/types.js';
import { withPrintingSecrets } from '../../../src/deployment/resource-secrets-scope.js';
import * as providerClasses from '../../../src/provisioning/provider-classes.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import { registerAllProviders } from '../../../src/provisioning/register-providers.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import { withWarningSink, type CollectedWarning } from '../../../src/utils/log-warning-sink.js';

vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('../deployment/_inert-cloudformation-client.js')).withInertCloudFormationClient(
    importOriginal
  )
);

const TABLE = 'AWS::DynamoDB::Table';
const table = (key: unknown) => ({
  TableName: 'tbl',
  BillingMode: 'PAY_PER_REQUEST',
  AttributeDefinitions: [{ AttributeName: key, AttributeType: 'S' }],
  KeySchema: [{ AttributeName: key, KeyType: 'HASH' }],
});
const LIFTED = '--force-stateful-recreation';

async function diff(
  options: ComputeStackDiffOptions,
  resources: object = { SecretTable: { Type: TABLE, Properties: table('b') } },
  recorded: object = {}
) {
  const registry = new ProviderRegistry();
  registerAllProviders(registry, providerClasses);
  const state = {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: 'us-east-1',
    stackName: 'S',
    resources: {
      SecretTable: {
        physicalId: 'tbl',
        resourceType: TABLE,
        properties: table('a'),
        attributes: {},
        dependencies: [],
        provisionedBy: 'sdk',
      },
      ...recorded,
    },
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
  const template = {
    Parameters: {
      Flag: { Type: 'String', Default: 'on' },
      Pin: { Type: 'String', NoEcho: true, Default: 'pin-1234' },
    },
    Conditions: { Gate: { 'Fn::Equals': [{ Ref: 'Flag' }, 'on'] } },
    Resources: resources,
  } as unknown as CloudFormationTemplate;
  const collected: CollectedWarning[] = [];
  const { blocking } = await withWarningSink(
    (warning) => collected.push(warning),
    () =>
      computeStackDiff(
        state,
        template,
        'us-east-1',
        'S',
        { getState: async () => ({ state, etag: 'e' }) } as unknown as S3StateBackend,
        new DiffCalculator(),
        {
          parentUnresolvedParameters: new Set(['Flag']),
          ...options,
          preflight: { registry, ...options.preflight },
        }
      )
  );
  const warnings = collected.map(({ message }) => message).join('\n');
  return { blocking: blocking.join('\n'), warnings, collected };
}
const without = (extra: object = {}) =>
  ({ preflight: { withoutFlags: true, ...extra } }) as unknown as ComputeStackDiffOptions;

describe('a refusal only a flag lifts, judged without flags', () => {
  it('blocks, although an unrelated condition of the stack is not settled', async () => {
    const { blocking, warnings } = await diff(without());
    expect(blocking).toContain(LIFTED);
    expect(warnings).not.toContain(LIFTED);
  });

  it('only warns for cdkd diff', async () => {
    const { blocking, warnings } = await diff({});
    expect(blocking).toBe('');
    expect(warnings).toContain(LIFTED);
  });

  const BAD_SHAPE = { Type: 'AWS::SQS::Queue', Properties: { Tags: { Key: 'k' } } };
  it.each([
    ['a flag lifts', { Type: TABLE, Properties: table('b') }, LIFTED],
    ['no flag lifts', BAD_SHAPE, 'Tags'],
  ])('judges a condition that the parent moves, for a refusal %s', async (_what, row, reason) => {
    const under = (moved: string[], extra: object) =>
      diff(
        {
          ...extra,
          parentUnresolvedParameters: new Set<string>(),
          parentMovedParameters: new Set(moved),
        } as ComputeStackDiffOptions,
        { SecretTable: { ...row, Condition: 'Gate' } }
      );
    const possible = ({ collected }: Awaited<ReturnType<typeof diff>>) =>
      collected.filter((w) => w.refusalOf === 'S' && w.message.includes(reason)).length > 0;

    const stays = await under([], without());
    expect(stays.blocking).toContain(reason);
    const moves = await under(['Flag'], without());
    expect(moves.blocking).toBe('');
    expect(possible(moves)).toBe(true);
    const diffed = await under(['Flag'], {});
    expect(diffed.blocking).toBe('');
    expect(diffed.warnings).toContain(reason);
  });

  it('only warns for a nested stack on an unsettled condition', async () => {
    const { blocking, warnings } = await diff(without({ underCondition: 'Parent' }));
    expect(blocking).toBe('');
    expect(warnings).toContain(LIFTED);
  });

  it('only warns for a nested stack whose engine does not run', async () => {
    const { blocking, warnings } = await diff({ ...without(), ssmNameHeal: 'pending' });
    expect(blocking).toBe('');
    expect(warnings).toContain(LIFTED);
  });

  it('masks a scope-bound value that the display would break up', async () => {
    const id = 'Tab\u0007cd';
    const run = () =>
      diff(
        without(),
        {
          SecretTable: { Type: TABLE, Properties: table('a') },
          [id]: { Type: TABLE, Properties: { ...table('b'), TableName: 'two' } },
          Reader: { Type: 'Custom::Probe', Properties: { ServiceToken: 't', P: { Ref: 'Pin' } } },
        },
        {
          [id]: {
            physicalId: 'two',
            resourceType: TABLE,
            properties: { ...table('a'), TableName: 'two' },
            attributes: {},
            dependencies: [],
            provisionedBy: 'sdk',
          },
        }
      );
    const { blocking } = await withPrintingSecrets(new Map([[id, '***']]), run);
    expect(blocking).toContain(LIFTED);
    expect(blocking).not.toMatch(/Tab.?cd/);
  });

  it.each([
    ['blocking', without()],
    ['a warning', {}],
  ])('masks a value bound only to the running scope: %s', async (_kind, options) => {
    const found = await withPrintingSecrets(new Map([['SecretTable', '***']]), () => diff(options));
    const text = found.blocking + found.warnings;
    expect(text).toContain(LIFTED);
    expect(text).toContain('***');
    expect(text).not.toContain('SecretTable');
  });
});

it('logs a member that an update sends again as a note, not as a possible refusal', async () => {
  const VPN = 'AWS::EC2::ClientVpnEndpoint';
  const endpoint = (Description: string) => ({
    ClientCidrBlock: '10.0.0.0/22',
    ServerCertificateArn: 'arn',
    AuthenticationOptions: [{ Type: 'certificate-authentication' }],
    ConnectionLogOptions: { Enabled: false },
    DevicePostureOptions: { Enabled: true, TrustProviders: ['tp'] },
    Description,
  });
  const routes = new ProviderRegistry();
  registerAllProviders(routes, providerClasses);
  const { blocking, collected } = await diff(
    { createRouteOf: (input) => routes.getProviderFor(input) } as ComputeStackDiffOptions,
    {
      SecretTable: { Type: TABLE, Properties: table('a') },
      Vpn: { Type: VPN, Properties: endpoint('b') },
    },
    {
      Vpn: {
        physicalId: 'cvpn-endpoint-1',
        resourceType: VPN,
        properties: endpoint('a'),
        attributes: {},
        dependencies: [],
        provisionedBy: 'cc-api',
      },
    }
  );
  expect(blocking).toBe('');
  const resent = collected.filter(({ message }) => message.includes('DevicePostureOptions'));
  expect(resent).toHaveLength(1);
  expect(resent[0]).not.toHaveProperty('refusalOf');
});
