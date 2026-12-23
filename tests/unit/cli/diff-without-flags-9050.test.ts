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
import { withWarningSink } from '../../../src/utils/log-warning-sink.js';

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
  resources: object = { SecretTable: { Type: TABLE, Properties: table('b') } }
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
    },
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
  const template = {
    Parameters: { Flag: { Type: 'String' } },
    Conditions: { Gate: { 'Fn::Equals': [{ Ref: 'Flag' }, 'on'] } },
    Resources: resources,
  } as unknown as CloudFormationTemplate;
  const warnings: string[] = [];
  const { blocking } = await withWarningSink(
    (line) => warnings.push(line),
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
  return { blocking: blocking.join('\n'), warnings: warnings.join('\n') };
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

  it('only warns when the resource reads one on that condition', async () => {
    const { blocking, warnings } = await diff(without(), {
      Other: { Type: 'AWS::SQS::Queue', Condition: 'Gate', Properties: {} },
      Reader: { Type: 'AWS::SQS::Queue', Properties: { QueueName: { Ref: 'Other' } } },
      SecretTable: {
        Type: TABLE,
        Properties: {
          ...table('b'),
          Tags: [{ Key: 'k', Value: { 'Fn::GetAtt': ['Reader', 'Arn'] } }],
        },
      },
    });
    expect(blocking).toBe('');
    expect(warnings).toContain(LIFTED);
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
