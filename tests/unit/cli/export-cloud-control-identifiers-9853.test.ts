/**
 * go-to-k/cdkd#9853: `cdkd export` builds the import identifier of any resource Cloud Control
 * manages from its physical id. The population is every type the registry identifies by several
 * members and `COMPOSITE_ID_SPLITTERS` does not name, driven through `buildImportPlan`.
 */
import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vite-plus/test';
import { buildImportPlan } from '../../../src/cli/commands/export/import-plan.js';
import { COMPOSITE_ID_SPLITTERS } from '../../../src/cli/commands/export/composite-id-splitters.js';
import {
  MEASURED_WITHOUT_READ_HANDLER,
  physicalIdIsNotImportIdentifier,
} from '../../../src/cli/commands/export/type-schema.js';
import { IMPORT_UNSUPPORTED_RECREATABLE_TYPES } from '../../../src/cli/commands/export/plan-types.js';
import type { AwsClients } from '../../../src/utils/aws-clients.js';
import type { StackState } from '../../../src/types/state.js';

const REGISTRY = (
  JSON.parse(
    readFileSync(new URL('../../fixtures/cfn-primary-identifiers.json', import.meta.url), 'utf8')
  ) as { primaryIdentifiers: Record<string, string[]> }
).primaryIdentifiers;

const POPULATION = Object.entries(REGISTRY).filter(
  ([type, fields]) =>
    fields.length > 1 &&
    !Object.hasOwn(COMPOSITE_ID_SPLITTERS, type) &&
    !IMPORT_UNSUPPORTED_RECREATABLE_TYPES.has(type) &&
    !MEASURED_WITHOUT_READ_HANDLER.has(type) &&
    physicalIdIsNotImportIdentifier(type) === undefined
);

async function plan(
  resourceType: string,
  fields: readonly string[],
  physicalId: string,
  properties: Record<string, unknown>,
  provisionedBy: 'sdk' | 'cc-api' | 'not recorded' = 'cc-api'
) {
  const cfn = {
    send: async () => ({
      Schema: JSON.stringify({
        primaryIdentifier: fields.map((f) => `/properties/${f}`),
        handlers: { read: {} },
      }),
    }),
  } as unknown as AwsClients['cloudFormation'];
  const state = {
    version: 19,
    stackName: 'MyStack',
    region: 'us-east-1',
    resources: {
      Thing: {
        physicalId,
        resourceType,
        properties,
        attributes: {},
        dependencies: [],
        ...(provisionedBy !== 'not recorded' && { provisionedBy }),
      },
    },
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
  const template = { Resources: { Thing: { Type: resourceType, Properties: { ...properties } } } };
  const { phase1Imports, blocked } = await buildImportPlan(state, template, cfn, 'MyStack');
  return { identifier: phase1Imports[0]?.resourceIdentifier, reason: blocked[0]?.reason };
}

const valuesOf = (fields: readonly string[]): Record<string, string> =>
  Object.fromEntries(fields.map((field, i) => [field, `value-${i}`]));

describe('export identifiers of Cloud Control-managed resources (#9853)', () => {
  it('covers the types that had no entry', () => {
    expect(POPULATION.length).toBeGreaterThanOrEqual(280);
    expect(POPULATION.map(([type]) => type)).toContain('AWS::Cognito::UserPoolIdentityProvider');
  });

  it('builds every type identifier from the joined physical id, in the registry order', async () => {
    const wrong: string[] = [];
    for (const [type, fields] of POPULATION) {
      const values = valuesOf(fields);
      const id = Object.values(values).join('|');
      // With nothing recorded, and with the first member recorded.
      for (const properties of [{}, { [fields[0]!]: 'value-0' }]) {
        const { identifier, reason } = await plan(type, fields, id, properties);
        if (JSON.stringify(identifier) !== JSON.stringify(values)) wrong.push(`${type}: ${reason}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('refuses every type whose physical id disagrees with a recorded member', async () => {
    const accepted: string[] = [];
    for (const [type, fields] of POPULATION) {
      const id = Object.values(valuesOf(fields)).join('|');
      const { identifier, reason } = await plan(type, fields, id, {
        [fields.at(-1)!]: 'another-value',
      });
      if (identifier !== undefined || !reason?.includes('does not carry the recorded')) {
        accepted.push(type);
      }
    }
    expect(accepted).toEqual([]);
  });

  const FIELDS = ['LogGroupName', 'FilterName'];

  it.each(['only-one', 'a|b|c', 'a|', '|b', ''])('refuses the physical id "%s"', async (id) => {
    const { identifier, reason } = await plan('AWS::Logs::MetricFilter', FIELDS, id, {});
    expect(identifier).toBeUndefined();
    expect(reason).toBeDefined();
  });

  it('takes a member that itself holds a | from the recorded properties', async () => {
    const properties = { LogGroupName: 'group', FilterName: 'a|b' };
    const { identifier } = await plan('AWS::Logs::MetricFilter', FIELDS, 'group|a|b', properties);
    expect(identifier).toEqual(properties);
  });

  it.each(['sdk', 'not recorded'] as const)(
    'does not guess for a record Cloud Control does not manage (%s)',
    async (provisionedBy) => {
      const { identifier, reason } = await plan(
        'AWS::Fake::Composite',
        ['First', 'Second'],
        'a|b',
        {},
        provisionedBy
      );
      expect(identifier).toBeUndefined();
      expect(reason).toMatch(/composite primary identifier \(2 fields: First, Second\)/);
    }
  );
});

describe('entries for types an SDK provider or Cloud Control may create (#9853)', () => {
  const ARN = 'arn:aws:ecs:us-east-1:123456789012:service/prod/web';
  it.each([
    [ARN, { Cluster: 'prod' }, { ServiceArn: ARN, Cluster: 'prod' }],
    [ARN, {}, { ServiceArn: ARN, Cluster: 'prod' }],
    [
      'arn:aws:ecs:us-east-1:123456789012:service/web',
      {},
      { ServiceArn: 'arn:aws:ecs:us-east-1:123456789012:service/web', Cluster: 'default' },
    ],
    [`${ARN}|prod`, {}, { ServiceArn: ARN, Cluster: 'prod' }],
  ])('AWS::ECS::Service %s %o', (id, properties, expected) => {
    expect(COMPOSITE_ID_SPLITTERS['AWS::ECS::Service']!(id, properties).resourceIdentifier).toEqual(
      expected
    );
  });

  it.each(['web', `${ARN}|`, `${ARN}|a|b`])('AWS::ECS::Service refuses %s', (id) => {
    expect(() => COMPOSITE_ID_SPLITTERS['AWS::ECS::Service']!(id, {})).toThrow('expected a service ARN');
  });

  it.each([
    [
      'arn:aws:wafv2:us-east-1:123456789012:global/webacl/acl/id1',
      { Name: 'acl', Id: 'id1', Scope: 'CLOUDFRONT' },
    ],
    ['acl|id1|REGIONAL', { Name: 'acl', Id: 'id1', Scope: 'REGIONAL' }],
  ])('AWS::WAFv2::WebACL %s', (id, expected) => {
    expect(COMPOSITE_ID_SPLITTERS['AWS::WAFv2::WebACL']!(id, {}).resourceIdentifier).toEqual(expected);
  });

  it('AWS::WAFv2::WebACL refuses another ARN', () => {
    expect(() =>
      COMPOSITE_ID_SPLITTERS['AWS::WAFv2::WebACL']!('arn:aws:wafv2:us-east-1:123456789012:regional', {})
    ).toThrow('is not a web ACL ARN');
  });
});
