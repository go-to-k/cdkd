/**
 * go-to-k/cdkd#9604: an SDK type that reads its map as strings refuses a number, and the registry
 * schema of some such maps says only `object`. Every member the schemas leave untyped, of each type
 * an SDK provider sends, is listed: converted (`UNTYPED_STRING_MAPS`) or not, with the reason.
 */
import type * as ApiGw from '@aws-sdk/client-api-gateway';
import type * as ApiGwV2 from '@aws-sdk/client-apigatewayv2';
import type * as Budgets from '@aws-sdk/client-budgets';
import type * as Glue from '@aws-sdk/client-glue';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';
import { withUntypedStringMaps } from '../../../scripts/gen-property-scalar-types.js';
import { UNTYPED_STRING_MAPS } from '../../../scripts/untyped-string-maps.js';
import { convertScalars } from '../../../src/deployment/scalar-coerce.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';

const { openObjects } = JSON.parse(
  readFileSync(new URL('../../fixtures/cfn-registry-scalar-types.json', import.meta.url), 'utf8')
) as { openObjects: Record<string, string[]> };
const registry = new ProviderRegistry();
registerAllProviders(registry, await loadProviderClasses());

const DOCUMENT = 'a JSON document: a number in it is a number';
const MARKER = 'an empty SDK structure';
/** Members that are not a map of strings, and why. */
const NOT_STRING_MAPS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'AWS::ApiGateway::Method': {
    'MethodResponses[].ResponseParameters': 'a map of booleans',
    RequestParameters: 'a map of booleans',
  },
  'AWS::ApiGateway::RestApi': { Body: DOCUMENT, Policy: DOCUMENT },
  'AWS::ApiGatewayV2::Api': { Body: DOCUMENT },
  'AWS::ApiGatewayV2::Stage': { RouteSettings: 'a map of structures' },
  'AWS::BedrockAgentCore::Evaluator': {
    'EvaluatorConfig.Derived.ModelConfig.BedrockEvaluatorModelConfig.AdditionalModelRequestFields':
      DOCUMENT,
    'EvaluatorConfig.LlmAsAJudge.ModelConfig.BedrockEvaluatorModelConfig.AdditionalModelRequestFields':
      DOCUMENT,
  },
  'AWS::Budgets::Budget': {
    'Budget.CostFilters': 'a map of lists',
    'Budget.PlannedBudgetLimits': 'a map of structures',
  },
  'AWS::CloudFormation::Stack': { StackPolicyBody: DOCUMENT, TemplateBody: DOCUMENT },
  'AWS::DynamoDB::GlobalTable': {
    'Replicas[].ReplicaStreamSpecification.ResourcePolicy.PolicyDocument': DOCUMENT,
    'Replicas[].ResourcePolicy.PolicyDocument': DOCUMENT,
  },
  'AWS::DynamoDB::Table': {
    'ResourcePolicy.PolicyDocument': DOCUMENT,
    'StreamSpecification.ResourcePolicy.PolicyDocument': DOCUMENT,
  },
  'AWS::EC2::VPCEndpoint': { PolicyDocument: DOCUMENT },
  'AWS::ECR::Repository': { RepositoryPolicyText: DOCUMENT },
  'AWS::ECS::Service': { 'DeploymentConfiguration.LifecycleHooks[].HookDetails': DOCUMENT },
  'AWS::EFS::FileSystem': { FileSystemPolicy: DOCUMENT },
  'AWS::EMR::Cluster': { AdditionalInfo: DOCUMENT },
  'AWS::Events::Archive': { EventPattern: DOCUMENT },
  'AWS::Events::EventBus': { Policy: DOCUMENT },
  'AWS::Events::Rule': { EventPattern: DOCUMENT },
  'AWS::IAM::Group': { 'Policies[].PolicyDocument': DOCUMENT },
  'AWS::IAM::ManagedPolicy': { PolicyDocument: DOCUMENT },
  'AWS::IAM::Policy': { PolicyDocument: DOCUMENT },
  'AWS::IAM::Role': { AssumeRolePolicyDocument: DOCUMENT, 'Policies[].PolicyDocument': DOCUMENT },
  'AWS::IAM::User': { 'Policies[].PolicyDocument': DOCUMENT },
  'AWS::KMS::Key': { KeyPolicy: DOCUMENT },
  'AWS::Logs::DeliveryDestination': {
    'DeliveryDestinationPolicy.DeliveryDestinationPolicy': DOCUMENT,
  },
  'AWS::Logs::LogGroup': {
    DataProtectionPolicy: DOCUMENT,
    'FieldIndexPolicies[]': DOCUMENT,
    ResourcePolicyDocument: DOCUMENT,
  },
  'AWS::S3::BucketPolicy': { PolicyDocument: DOCUMENT },
  'AWS::S3Tables::Table': {
    'IcebergMetadata.IcebergSchemaV2.SchemaV2FieldList[].Type': DOCUMENT,
  },
  'AWS::SNS::Subscription': {
    DeliveryPolicy: DOCUMENT,
    FilterPolicy: DOCUMENT,
    RedrivePolicy: DOCUMENT,
    ReplayPolicy: DOCUMENT,
  },
  'AWS::SNS::Topic': { ArchivePolicy: DOCUMENT, DataProtectionPolicy: DOCUMENT },
  'AWS::SNS::TopicPolicy': { PolicyDocument: DOCUMENT },
  'AWS::SQS::Queue': { RedriveAllowPolicy: DOCUMENT, RedrivePolicy: DOCUMENT },
  'AWS::SQS::QueuePolicy': { PolicyDocument: DOCUMENT },
  'AWS::SSM::Document': { Content: DOCUMENT },
  'AWS::StepFunctions::StateMachine': {
    Definition: DOCUMENT,
  },
};
const WAF_MARKERS =
  /\.(ASN|All|AllQueryArguments|Count|ForwardedIP|HTTPMethod|IP|Method|None|QueryString|UriPath)$/;

const reasonNot = (type: string, path: string): string | undefined =>
  type === 'AWS::WAFv2::WebACL' && WAF_MARKERS.test(path) ? MARKER : NOT_STRING_MAPS[type]?.[path];

/** Listed for another reason than an SDK map of strings, which the table's comments give. */
const NOT_BY_SDK_TYPE = [
  'AWS::RDS::DBClusterParameterGroup Parameters',
  'AWS::RDS::DBParameterGroup Parameters',
  'AWS::StepFunctions::StateMachine DefinitionSubstitutions',
];

const population = Object.entries(openObjects)
  .filter(
    ([type]) =>
      type.startsWith('AWS::RDS::DB') ||
      (registry.getRegisteredTypes().includes(type) && registry.getProviderType(type) === 'sdk')
  )
  .flatMap(([type, paths]) => paths.map((path) => ({ type, path })));

/** `true` where the SDK takes only strings as the map's values: `vp run typecheck:test` checks it. */
type StringMap<T> = [NonNullable<NonNullable<T>[keyof NonNullable<T>]>] extends [string] ? true : false;
type ConnectionInput = NonNullable<Glue.CreateConnectionCommandInput['ConnectionInput']>;
type AuthInput = NonNullable<ConnectionInput['AuthenticationConfiguration']>;
type TableInput = NonNullable<Glue.CreateTableCommandInput['TableInput']>;
type Storage = NonNullable<TableInput['StorageDescriptor']>;

const SDK_TYPES: Readonly<Record<string, Readonly<Record<string, boolean>>>> = {
  'AWS::ApiGatewayV2::Route': {
    RequestModels: true satisfies StringMap<ApiGwV2.CreateRouteCommandInput['RequestModels']>,
  },
  'AWS::ApiGatewayV2::Stage': {
    StageVariables: true satisfies StringMap<ApiGwV2.CreateStageCommandInput['StageVariables']>,
    Tags: true satisfies StringMap<ApiGwV2.CreateStageCommandInput['Tags']>,
    RouteSettings: false satisfies StringMap<ApiGwV2.CreateStageCommandInput['RouteSettings']>,
  },
  'AWS::ApiGateway::Method': {
    RequestParameters: false satisfies StringMap<ApiGw.PutMethodCommandInput['requestParameters']>,
    'MethodResponses[].ResponseParameters':
      false satisfies StringMap<ApiGw.PutMethodResponseCommandInput['responseParameters']>,
  },
  'AWS::Budgets::Budget': {
    'Budget.CostFilters': false satisfies StringMap<Budgets.Budget['CostFilters']>,
    'Budget.PlannedBudgetLimits': false satisfies StringMap<Budgets.Budget['PlannedBudgetLimits']>,
  },
  'AWS::Glue::Connection': {
    'ConnectionInput.AthenaProperties': true satisfies StringMap<ConnectionInput['AthenaProperties']>,
    'ConnectionInput.AuthenticationConfiguration.CustomAuthenticationCredentials':
      true satisfies StringMap<AuthInput['CustomAuthenticationCredentials']>,
    'ConnectionInput.AuthenticationConfiguration.OAuth2Properties.TokenUrlParametersMap':
      true satisfies StringMap<NonNullable<AuthInput['OAuth2Properties']>['TokenUrlParametersMap']>,
    'ConnectionInput.ConnectionProperties':
      true satisfies StringMap<ConnectionInput['ConnectionProperties']>,
    'ConnectionInput.PythonProperties': true satisfies StringMap<ConnectionInput['PythonProperties']>,
    'ConnectionInput.SparkProperties': true satisfies StringMap<ConnectionInput['SparkProperties']>,
    Tags: true satisfies StringMap<Glue.CreateConnectionCommandInput['Tags']>,
  },
  'AWS::Glue::Crawler': { Tags: true satisfies StringMap<Glue.CreateCrawlerCommandInput['Tags']> },
  'AWS::Glue::Database': {
    'DatabaseInput.Parameters': true satisfies StringMap<
      NonNullable<Glue.CreateDatabaseCommandInput['DatabaseInput']>['Parameters']
    >,
  },
  'AWS::Glue::Job': {
    DefaultArguments: true satisfies StringMap<Glue.CreateJobCommandInput['DefaultArguments']>,
    NonOverridableArguments:
      true satisfies StringMap<Glue.CreateJobCommandInput['NonOverridableArguments']>,
    Tags: true satisfies StringMap<Glue.CreateJobCommandInput['Tags']>,
  },
  'AWS::Glue::Table': {
    'TableInput.Parameters': true satisfies StringMap<TableInput['Parameters']>,
    'TableInput.StorageDescriptor.Parameters': true satisfies StringMap<Storage['Parameters']>,
    'TableInput.StorageDescriptor.SerdeInfo.Parameters':
      true satisfies StringMap<NonNullable<Storage['SerdeInfo']>['Parameters']>,
    'TableInput.StorageDescriptor.SkewedInfo.SkewedColumnValueLocationMaps': true satisfies StringMap<
      NonNullable<Storage['SkewedInfo']>['SkewedColumnValueLocationMaps']
    >,
  },
  'AWS::Glue::Trigger': {
    'Actions[].Arguments': true satisfies StringMap<Glue.Action['Arguments']>,
    Tags: true satisfies StringMap<Glue.CreateTriggerCommandInput['Tags']>,
  },
  'AWS::Glue::Workflow': {
    DefaultRunProperties:
      true satisfies StringMap<Glue.CreateWorkflowCommandInput['DefaultRunProperties']>,
    Tags: true satisfies StringMap<Glue.CreateWorkflowCommandInput['Tags']>,
  },
};

const rowsOf = (table: Readonly<Record<string, readonly string[]>>): string[] =>
  Object.entries(table).flatMap(([type, paths]) => paths.map((path) => `${type} ${path}`));

describe('objects the registry schema leaves untyped, of the types an SDK provider sends', () => {
  const listed = new Set(rowsOf(UNTYPED_STRING_MAPS));

  it('are each a listed map of strings or a listed something else, never both', () => {
    expect(population.length).toBeGreaterThan(110);
    const wrong = population
      .filter(({ type, path }) => listed.has(`${type} ${path}`) === (reasonNot(type, path) !== undefined))
      .map(({ type, path }) => `${type} ${path}`);
    expect(wrong, 'read the SDK type of the member, then list it').toEqual([]);
  });

  it('has no listed row that left the population', () => {
    const known = new Set(population.map(({ type, path }) => `${type} ${path}`));
    const others = Object.entries(NOT_STRING_MAPS).flatMap(([type, paths]) =>
      Object.keys(paths).map((path) => `${type} ${path}`)
    );
    expect([...listed, ...others].filter((row) => !known.has(row))).toEqual([]);
  });

  it('are listed as the SDK types them, and every map row has its type checked', () => {
    const typed = Object.entries(SDK_TYPES).flatMap(([type, paths]) =>
      Object.entries(paths).map(([path, strings]) => [`${type} ${path}`, strings] as const)
    );
    expect(typed.filter(([row, strings]) => listed.has(row) !== strings)).toEqual([]);
    expect([...listed].filter((row) => !typed.some(([known]) => known === row)).sort()).toEqual(
      NOT_BY_SDK_TYPE
    );
  });

  it.each(rowsOf(UNTYPED_STRING_MAPS))('%s is sent as text', async (row) => {
    const [type, path] = row.split(' ') as [string, string];
    const bag = (value: unknown): Record<string, unknown> =>
      path
        .replaceAll('[]', '.[]')
        .split('.')
        .reduceRight<unknown>((inner, key) => (key === '[]' ? [inner] : { [key]: inner }), {
          '--n': value,
        }) as Record<string, unknown>;
    for (const [value, sent] of [[7, '7'], [1.5, '1.5'], [true, 'true'], ['1.50', '1.50']] as const) {
      expect((await convertScalars(type, bag(value))).properties).toEqual(bag(sent));
    }
    for (const given of ['1.50', '0120']) {
      const numberParameters = { template: bag({ Ref: 'N' }), text: new Map([['N', given]]) };
      expect(
        (await convertScalars(type, bag(Number(given)), { numberParameters })).properties
      ).toEqual(bag(given));
    }
  });

  it('keep the types of a document', async () => {
    const pattern = { EventPattern: { detail: { code: [5, true] } } };
    expect((await convertScalars('AWS::Events::Rule', pattern)).properties).toEqual(pattern);
  });

  it('refuse a listed map the schema types by now', () => {
    expect(() => withUntypedStringMaps('AWS::Glue::Crawler', { Tags: { '{}': 's' } })).toThrow(
      'the schema types it now'
    );
  });
});
