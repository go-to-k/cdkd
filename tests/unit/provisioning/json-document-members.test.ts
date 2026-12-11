import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import {
  documentFromJsonString,
  jsonStringFromDocument,
} from '../../../src/provisioning/json-document-member.js';
import { ECSProvider } from '../../../src/provisioning/providers/ecs-provider.js';
import { EMRClusterProvider } from '../../../src/provisioning/providers/emr-cluster-provider.js';
import { bodyParameters } from '../../../src/provisioning/providers/apigateway/rest-api.js';
import { sdkIcebergMetadata } from '../../../src/provisioning/providers/s3-tables/shared.js';

// go-to-k/cdkd#7878: a CloudFormation property declared `type: [string,
// object]` ("mixed" in the schema fixtures) reaches a provider in either
// spelling, and CloudFormation sends the SAME wire value for both. Which way
// cdkd converts depends on the SDK member it fills:
//   - document: a Smithy `__DocumentType`; a JSON-string spelling is parsed
//     (ECS `HookDetails`: CFn A/B us-east-1 2026-12-08, template '{"a":"b"}'
//     read back as `hookDetails: {"a": "b"}` under CFn, as the string under cdkd);
//   - string: an object spelling is sent as its JSON text;
//   - map: the string spelling is the map as JSON text;
//   - n/a: not a JSON-document union (array-or-object, string-or-list), or not
//     sent at all.
// Every "mixed" row of every schema fixture must be classified here, so a new
// type or a schema bump that adds one fails until someone checks its provider.

type Kind = 'document' | 'string' | 'map' | 'n/a';
const MEMBERS: Record<string, { kind: Kind; site: string }> = {
  'AWS::ApiGateway::RestApi Policy': { kind: 'string', site: 'apigateway/rest-api.ts restApiPolicyString' },
  'AWS::ApiGateway::RestApi Parameters': { kind: 'map', site: 'apigateway/rest-api.ts bodyParameters' },
  'AWS::ApiGateway::RestApi Body': { kind: 'string', site: 'apigateway/rest-api.ts (object stringified, then encoded)' },
  'AWS::AutoScaling::AutoScalingGroup NotificationConfiguration.TopicARN': {
    kind: 'n/a',
    site: 'a topic ARN or a list of them, not a JSON document',
  },
  'AWS::CloudFormation::Stack TemplateBody': { kind: 'n/a', site: 'nested-stack-provider.ts reads the synthesized child template' },
  'AWS::DynamoDB::Table KeySchema': { kind: 'n/a', site: 'oneOf array / object, not a JSON-string spelling' },
  'AWS::EC2::VPCEndpoint PolicyDocument': { kind: 'string', site: 'ec2-vpc-endpoint/shape.ts' },
  'AWS::ECR::Repository RepositoryPolicyText': { kind: 'string', site: 'ecr-provider.ts' },
  'AWS::ECS::Service DeploymentLifecycleHook.HookDetails': {
    kind: 'document',
    site: 'ecs/convert-service.ts convertDeploymentConfiguration',
  },
  'AWS::EMR::Cluster AdditionalInfo': { kind: 'string', site: 'emr-cluster/create.ts createPreflight' },
  'AWS::Events::EventBus Policy': { kind: 'string', site: 'eventbridge-bus-provider.ts' },
  'AWS::Events::Rule EventPattern': { kind: 'string', site: 'eventbridge-rule/create.ts, update.ts' },
  'AWS::IAM::Group Policy.PolicyDocument': { kind: 'string', site: 'iam-user-group/group.ts' },
  'AWS::IAM::ManagedPolicy PolicyDocument': { kind: 'string', site: 'iam-managed-policy/create.ts, update.ts' },
  'AWS::IAM::Policy PolicyDocument': { kind: 'string', site: 'iam-policy/create.ts, update.ts' },
  'AWS::IAM::Role AssumeRolePolicyDocument': { kind: 'string', site: 'iam-role/create.ts, update.ts' },
  'AWS::IAM::Role Policy.PolicyDocument': { kind: 'string', site: 'iam-role/create.ts, update.ts' },
  'AWS::IAM::User Policy.PolicyDocument': { kind: 'string', site: 'iam-user-group/user-create.ts, user-update.ts' },
  'AWS::KMS::Key KeyPolicy': { kind: 'string', site: 'kms/key-create.ts, key-update.ts' },
  'AWS::S3::BucketPolicy PolicyDocument': { kind: 'string', site: 'emulator-secure-transport.ts serializeResourcePolicy' },
  'AWS::S3Tables::Table SchemaV2Field.Type': {
    kind: 'document',
    site: 's3-tables/shared.ts sdkIcebergMetadata (a primitive type name passes through)',
  },
  'AWS::SNS::Subscription ReplayPolicy': { kind: 'string', site: 'sns-subscription-provider.ts' },
  'AWS::SNS::Subscription FilterPolicy': { kind: 'string', site: 'sns-subscription-provider.ts' },
  'AWS::SNS::Subscription RedrivePolicy': { kind: 'string', site: 'sns-subscription-provider.ts' },
  'AWS::SNS::Subscription DeliveryPolicy': { kind: 'string', site: 'sns-subscription-provider.ts' },
  'AWS::SNS::TopicPolicy PolicyDocument': { kind: 'string', site: 'emulator-secure-transport.ts serializeResourcePolicy' },
  'AWS::SQS::Queue RedriveAllowPolicy': { kind: 'string', site: 'sqs-queue-provider.ts' },
  'AWS::SQS::Queue RedrivePolicy': { kind: 'string', site: 'sqs-queue-provider.ts serializeRedrivePolicy' },
  'AWS::SQS::QueuePolicy PolicyDocument': { kind: 'string', site: 'emulator-secure-transport.ts serializeResourcePolicy' },
  'AWS::SSM::Document Content': { kind: 'string', site: 'ssm-document/shape.ts documentContent (JSON or YAML per DocumentFormat)' },
};

const SCHEMA_DIR = join(import.meta.dirname, '../../fixtures/cfn-schemas');

function mixedRows(): string[] {
  const rows: string[] = [];
  for (const file of readdirSync(SCHEMA_DIR).filter((f) => f.startsWith('AWS-'))) {
    const schema = JSON.parse(readFileSync(join(SCHEMA_DIR, file), 'utf8')) as {
      resourceType: string;
      propertyShapes?: Record<string, string>;
      definitionShapes?: Record<string, Record<string, string>>;
    };
    for (const [prop, shape] of Object.entries(schema.propertyShapes ?? {})) {
      if (shape === 'mixed') rows.push(`${schema.resourceType} ${prop}`);
    }
    for (const [def, props] of Object.entries(schema.definitionShapes ?? {})) {
      for (const [prop, shape] of Object.entries(props)) {
        if (shape !== 'mixed') continue;
        rows.push(`${schema.resourceType} ${def === '#top' ? prop : `${def}.${prop}`}`);
      }
    }
  }
  return rows.sort();
}

// Generated documents: both helpers must hold for every one of them.
const DOCUMENTS: Record<string, unknown>[] = [
  { a: 'b' },
  {},
  { nested: { list: [1, 'two', { three: true }], nil: null } },
  { 'key with space': 'v', Upper: 1, n: -1.5 },
  { Statement: [{ Effect: 'Allow', Action: ['s3:GetObject'], Resource: '*' }] },
];
const SPELLINGS = DOCUMENTS.flatMap((doc) => [
  JSON.stringify(doc),
  JSON.stringify(doc, null, 2),
  `  ${JSON.stringify(doc)}`,
]);

describe('[string, object] properties: every schema row is classified (#7878)', () => {
  it('classifies exactly the fixtures\' mixed rows', () => {
    expect(mixedRows()).toEqual(Object.keys(MEMBERS).sort());
  });
  it('found the population (floor)', () => {
    expect(mixedRows().length).toBeGreaterThanOrEqual(29);
  });
});

describe('documentFromJsonString / jsonStringFromDocument', () => {
  it('parses every JSON-object spelling and passes the object through', () => {
    for (const doc of DOCUMENTS) {
      for (const text of [JSON.stringify(doc), JSON.stringify(doc, null, 2), `  ${JSON.stringify(doc)}`]) {
        expect(documentFromJsonString(text)).toEqual(doc);
      }
      expect(documentFromJsonString(doc)).toBe(doc);
    }
  });
  it('leaves a string that is not a JSON object for AWS to judge', () => {
    for (const v of ['plain', '{not json', '[1,2]', '"x"', '42', '', 'null']) {
      expect(documentFromJsonString(v)).toBe(v);
    }
    expect(documentFromJsonString(undefined)).toBeUndefined();
  });
  it('stringifies every object and passes a string through', () => {
    for (const doc of DOCUMENTS) {
      expect(JSON.parse(jsonStringFromDocument(doc) as string)).toEqual(doc);
    }
    for (const text of SPELLINGS) expect(jsonStringFromDocument(text)).toBe(text);
    expect(jsonStringFromDocument(undefined)).toBeUndefined();
  });
});

// The rows whose provider had no conversion for one spelling, driven through
// that provider's own input builder with BOTH spellings of every document.
describe('both spellings reach the wire as CloudFormation sends them', () => {
  const ecs = new ECSProvider();
  const hookDetailsOf = (details: unknown): unknown =>
    ecs.convertDeploymentConfiguration({
      LifecycleHooks: [
        {
          HookTargetArn: 'arn:aws:lambda:us-east-1:123456789012:function:hook',
          RoleArn: 'arn:aws:iam::123456789012:role/hook',
          LifecycleStages: ['PRE_SCALE_UP'],
          HookDetails: details,
        },
      ],
    })?.lifecycleHooks?.[0]?.hookDetails;

  it('ECS HookDetails (document): a JSON string is sent as the object', () => {
    for (const doc of DOCUMENTS) {
      expect(hookDetailsOf(doc)).toEqual(doc);
      for (const text of [JSON.stringify(doc), JSON.stringify(doc, null, 2)]) {
        expect(hookDetailsOf(text)).toEqual(doc);
      }
    }
  });

  it('ECS HookDetails: inner keys are kept verbatim, not case-flipped', () => {
    expect(hookDetailsOf('{"Upper":{"Inner":1}}')).toEqual({ Upper: { Inner: 1 } });
  });

  it('EMR AdditionalInfo (string): an object is sent as its JSON text', () => {
    const emr = new EMRClusterProvider();
    const infoOf = (info: unknown): unknown =>
      emr.refuseCreate('Cluster', 'AWS::EMR::Cluster', {
        Name: 'c',
        ReleaseLabel: 'emr-7.0.0',
        Instances: {},
        JobFlowRole: 'r',
        ServiceRole: 's',
        AdditionalInfo: info,
      }).AdditionalInfo;
    for (const doc of DOCUMENTS) {
      expect(JSON.parse(infoOf(doc) as string)).toEqual(doc);
      expect(infoOf(JSON.stringify(doc))).toBe(JSON.stringify(doc));
    }
  });

  it('S3Tables SchemaV2 field Type (document): a JSON string is sent as the object', () => {
    const typeOf = (type: unknown): unknown =>
      sdkIcebergMetadata({
        IcebergSchemaV2: {
          SchemaV2FieldType: 'struct',
          SchemaV2FieldList: [{ Id: 1, Name: 'f', Type: type, Required: false }],
        },
      }).schemaV2?.fields?.[0]?.type;
    const nested = { type: 'list', 'element-id': 2, element: 'string', 'element-required': false };
    expect(typeOf(nested)).toEqual(nested);
    expect(typeOf(JSON.stringify(nested))).toEqual(nested);
    for (const doc of DOCUMENTS) expect(typeOf(JSON.stringify(doc))).toEqual(doc);
    // A primitive type name is a string on the wire under both routes.
    for (const name of ['int', 'string', 'decimal(10,2)']) expect(typeOf(name)).toBe(name);
  });

  it('RestApi Parameters (map): the JSON-string spelling is read as the map', () => {
    const map = { endpointConfigurationTypes: 'REGIONAL', ignore: 'documentation' };
    expect(bodyParameters(map)).toEqual(map);
    expect(bodyParameters(JSON.stringify(map))).toEqual(map);
    expect(bodyParameters(JSON.stringify(map, null, 2))).toEqual(map);
  });
});
