/** The ledger's own derivations (`sdk-wire-nested-removals.ts`); the wire harness applies them. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';
import {
  isCfnRequiredMember,
  type MemberSchema,
  nestedRemovalMember,
  NESTED_REMOVALS,
} from './sdk-wire-nested-removals.js';

const schemaOf = (resourceType: string): MemberSchema =>
  JSON.parse(
    readFileSync(
      new URL(
        `../../fixtures/cfn-schemas/${resourceType.replaceAll('::', '-')}.json`,
        import.meta.url
      ),
      'utf8'
    )
  ) as MemberSchema;

describe('nested-removal ledger keys (go-to-k/cdkd#9760)', () => {
  it.each([
    ['AWS::ECS::Service', ['DeploymentConfiguration', 'Strategy'], 'DeploymentConfiguration.Strategy'],
    ['AWS::ECS::Service', ['LoadBalancers', 0, 'AdvancedConfiguration'], 'LoadBalancers.*.AdvancedConfiguration'],
    // Maps and documents: the schema names no member.
    ['AWS::Lambda::Function', ['Environment', 'Variables', 'K'], 'Environment.Variables.{key}'],
    ['AWS::IAM::Role', ['AssumeRolePolicyDocument', 'Statement', 0, 'Condition'], 'AssumeRolePolicyDocument.Statement.*.{key}'],
    ['AWS::ApiGateway::Method', ['Integration', 'RequestParameters', '200'], 'Integration.RequestParameters.{key}'],
    // A fixture without typed paths names its members.
    ['AWS::Route53::RecordSetGroup', ['RecordSets', 0, 'AliasTarget', 'DNSName'], 'RecordSets.*.AliasTarget.DNSName'],
    // A recursive WAF statement the schema stops typing still names its members, and so do map entries.
    ['AWS::WAFv2::WebACL', ['Rules', 0, 'Statement', 'AndStatement', 'Statements', 0, 'GeoMatchStatement', 'CountryCodes'], 'Rules.*.Statement.AndStatement.Statements.*.GeoMatchStatement.CountryCodes'],
    ['AWS::ApiGatewayV2::Stage', ['RouteSettings', 'GET /a', 'LoggingLevel'], 'RouteSettings.{key}.LoggingLevel'],
    // Keys AWS defines inside an untyped map are members.
    ['AWS::LakeFormation::DataLakeSettings', ['Parameters', 'SET_CONTEXT'], 'Parameters.SET_CONTEXT'],
    ['AWS::Glue::Connection', ['ConnectionInput', 'ConnectionProperties', 'USERNAME'], 'ConnectionInput.ConnectionProperties.USERNAME'],
    ['AWS::ApiGatewayV2::Integration', ['RequestParameters', 'Source'], 'RequestParameters.Source'],
    ['AWS::ApiGatewayV2::Integration', ['RequestParameters', 'append:header.a'], 'RequestParameters.{key}'],
    // The same name declared by the schema is a struct.
    ['AWS::DLM::LifecyclePolicy', ['PolicyDetails', 'EventSource', 'Parameters', 'EventType'], 'PolicyDetails.EventSource.Parameters.EventType'],
    ['AWS::ECS::Service', ['DesiredCount'], undefined],
    ['AWS::ECS::Service', ['LoadBalancers', 0], undefined],
    ['AWS::ECS::Service', ['Tags', 0, 'Value'], undefined],
  ] as const)('%s %j is %s', (type, path, key) => {
    expect(nestedRemovalMember(path, schemaOf(type))).toBe(key);
  });

  it('gives two members of one struct two rows', () => {
    const rows = NESTED_REMOVALS['AWS::ECS::Service']!;
    expect(rows).toHaveProperty(['DeploymentConfiguration.Strategy']);
    expect(rows).toHaveProperty(['DeploymentConfiguration.MaximumPercent']);
    // A literal, not read from the ledger, so a rewrite that drops rows fails.
    expect(Object.values(NESTED_REMOVALS).flatMap(Object.keys).length).toBeGreaterThanOrEqual(2600);
  });

  it('derives a required member only where CloudFormation was measured to enforce the path', () => {
    const required = (type: string, path: (string | number)[]): boolean =>
      isCfnRequiredMember(type, path);
    expect(required('AWS::Lambda::EventInvokeConfig', ['DestinationConfig', 'OnFailure', 'Destination'])).toBe(true);
    expect(required('AWS::IAM::Role', ['Policies', 0, 'PolicyName'])).toBe(true);
    expect(required('AWS::Lambda::Function', ['LoggingConfig', 'LogFormat'])).toBe(false);
    // Schema-required, but CloudFormation ignores that on this type.
    expect(
      required('AWS::ElasticLoadBalancingV2::Listener', [
        'MutualAuthentication', 'ClientCertificateIdentityFilters', 0, 'Field',
      ])
    ).toBe(false);
  });
});
