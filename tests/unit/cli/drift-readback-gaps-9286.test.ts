/**
 * go-to-k/cdkd#9286, go-to-k/cdkd#9287: values an SDK read returned and drift left out. Real
 * provider reads (the client answers), the real capture and the real comparison: the property is
 * unset at capture, set outside cdkd, then reported; unchanged, it is not.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

const answers = vi.hoisted(() => ({ byCommand: {} as Record<string, unknown> }));
const client = vi.hoisted(() => ({
  send: async (command: { constructor: { name: string } }) =>
    answers.byCommand[command.constructor.name] ?? {},
  config: { region: async () => 'us-east-1' },
}));
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => new Proxy({}, { get: () => client }),
}));
// These three providers build their own client.
vi.mock('@aws-sdk/client-apigatewayv2', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  ApiGatewayV2Client: vi.fn(() => client),
}));
vi.mock('@aws-sdk/client-cognito-identity-provider', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  CognitoIdentityProviderClient: vi.fn(() => client),
}));
vi.mock('@aws-sdk/client-pipes', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  PipesClient: vi.fn(() => client),
}));

import { computeDriftChanges } from '../../../src/cli/commands/drift/compare-changes.js';
import {
  stampCcUnsetKeysAtCapture,
  unsetKeysForRead,
} from '../../../src/provisioning/cc-unset-at-capture.js';
import { ApiGatewayProvider } from '../../../src/provisioning/providers/apigateway-provider.js';
import { ApiGatewayV2Provider } from '../../../src/provisioning/providers/apigatewayv2-provider.js';
import { CognitoUserPoolProvider } from '../../../src/provisioning/providers/cognito-provider.js';
import { LambdaEventSourceMappingProvider } from '../../../src/provisioning/providers/lambda-eventsource-provider.js';
import { PipesPipeProvider } from '../../../src/provisioning/providers/pipes-provider.js';
import { SSMParameterProvider } from '../../../src/provisioning/providers/ssm-parameter-provider.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';

type Answers = Record<string, unknown>;
interface Case {
  type: string;
  key: string;
  provider: () => ResourceProvider;
  properties: Record<string, unknown>;
  unset: Answers;
  set: Answers;
}

const pipe = { Name: 'p', Source: 'src', Target: 'dst', RoleArn: 'role' };
const parameter = { GetParameterCommand: { Parameter: { Name: 'p', Type: 'String', Value: 'v' } } };
const pool = { DescribeUserPoolCommand: { UserPool: { Id: 'us-east-1_x', Name: 'p' } } };
const throttled = { throttlingRateLimit: 100, loggingLevel: 'OFF' };

const CASES: Case[] = [
  {
    type: 'AWS::Cognito::UserPool',
    key: 'EnabledMfas',
    provider: () => new CognitoUserPoolProvider(),
    properties: { UserPoolName: 'p' },
    unset: { ...pool, GetUserPoolMfaConfigCommand: { MfaConfiguration: 'OFF' } },
    set: {
      ...pool,
      GetUserPoolMfaConfigCommand: { SoftwareTokenMfaConfiguration: { Enabled: true } },
    },
  },
  {
    type: 'AWS::SSM::Parameter',
    key: 'Policies',
    provider: () => new SSMParameterProvider(),
    properties: { Type: 'String', Value: 'v', Tier: 'Advanced' },
    unset: { ...parameter, DescribeParametersCommand: { Parameters: [{ Tier: 'Advanced' }] } },
    set: {
      ...parameter,
      DescribeParametersCommand: {
        Parameters: [
          { Tier: 'Advanced', Policies: [{ PolicyText: '{"Type":"Expiration","Version":"1.0"}' }] },
        ],
      },
    },
  },
  {
    type: 'AWS::Lambda::EventSourceMapping',
    key: 'FilterCriteria',
    provider: () => new LambdaEventSourceMappingProvider(),
    properties: { FunctionName: 'fn' },
    unset: { GetEventSourceMappingCommand: { UUID: 'u', BatchSize: 10 } },
    set: {
      GetEventSourceMappingCommand: {
        UUID: 'u',
        BatchSize: 10,
        FilterCriteria: { Filters: [{ Pattern: '{"body":["x"]}' }] },
      },
    },
  },
  {
    type: 'AWS::ApiGateway::Method',
    key: 'AuthorizationScopes',
    provider: () => new ApiGatewayProvider(),
    properties: {
      RestApiId: 'api',
      ResourceId: 'res',
      HttpMethod: 'GET',
      AuthorizationType: 'COGNITO_USER_POOLS',
      AuthorizerId: 'auth',
    },
    unset: {
      GetMethodCommand: {
        httpMethod: 'GET',
        authorizationType: 'COGNITO_USER_POOLS',
        authorizerId: 'auth',
      },
    },
    set: {
      GetMethodCommand: {
        httpMethod: 'GET',
        authorizationType: 'COGNITO_USER_POOLS',
        authorizerId: 'auth',
        authorizationScopes: ['admin'],
      },
    },
  },
  ...(['SourceParameters', 'TargetParameters'] as const).map(
    (key): Case => ({
      type: 'AWS::Pipes::Pipe',
      key,
      provider: () => new PipesPipeProvider(),
      properties: { Source: 'src', Target: 'dst', RoleArn: 'role' },
      unset: { DescribePipeCommand: { ...pipe, [key]: {} } },
      set: {
        DescribePipeCommand: {
          ...pipe,
          [key]:
            key === 'TargetParameters'
              ? { InputTemplate: '<$.body>' }
              : { FilterCriteria: { Filters: [{ Pattern: '{}' }] } },
        },
      },
    })
  ),
  {
    type: 'AWS::ApiGateway::Stage',
    key: 'MethodSettings',
    provider: () => new ApiGatewayProvider(),
    properties: { RestApiId: 'api', StageName: 'prod' },
    unset: { GetStageCommand: { stageName: 'prod' } },
    set: { GetStageCommand: { stageName: 'prod', methodSettings: { '~1orders/GET': throttled } } },
  },
  {
    type: 'AWS::ApiGateway::Stage',
    key: 'MethodSettings',
    provider: () => new ApiGatewayProvider(),
    properties: {
      RestApiId: 'api',
      StageName: 'prod',
      MethodSettings: [{ ResourcePath: '/*', HttpMethod: '*', ThrottlingRateLimit: 100 }],
    },
    unset: { GetStageCommand: { stageName: 'prod', methodSettings: { '*/*': throttled } } },
    set: {
      GetStageCommand: {
        stageName: 'prod',
        methodSettings: { '*/*': throttled, '~1orders/GET': { throttlingRateLimit: 0 } },
      },
    },
  },
];

CASES.push(
  ...(
    [
      ['AuthorizerCredentialsArn', 'role'],
      ['AuthorizerResultTtlInSeconds', 60],
      ['EnableSimpleResponses', true],
    ] as const
  ).map(([key, value]): Case => {
    const authorizer = { AuthorizerType: 'REQUEST', Name: 'a', AuthorizerUri: 'uri' };
    return {
      type: 'AWS::ApiGatewayV2::Authorizer',
      key,
      provider: () => new ApiGatewayV2Provider(),
      properties: { ApiId: 'api', Name: 'a', AuthorizerType: 'REQUEST', AuthorizerUri: 'uri' },
      unset: { GetAuthorizerCommand: authorizer },
      set: { GetAuthorizerCommand: { ...authorizer, [key]: value } },
    };
  })
);

const PHYSICAL_ID: Readonly<Record<string, string>> = {
  'AWS::ApiGateway::Method': 'api|res|GET',
  'AWS::ApiGateway::Stage': 'prod',
};

async function driftAfter(c: Case, live: Answers): Promise<string[]> {
  const provider = c.provider();
  const id = PHYSICAL_ID[c.type] ?? 'id';
  const read = async (from: Answers): Promise<Record<string, unknown>> => {
    answers.byCommand = from;
    return (await provider.readCurrentState!(id, 'R', c.type, c.properties)) as Record<
      string,
      unknown
    >;
  };
  const record: ResourceState = {
    physicalId: id,
    resourceType: c.type,
    properties: c.properties,
    observedProperties: await read(c.unset),
    provisionedBy: 'sdk',
  };
  stampCcUnsetKeysAtCapture(record, provider);
  const aws = await read(live);
  const compared = await computeDriftChanges({
    resource: record,
    logicalId: 'R',
    provider,
    comparisonBaseline: record.observedProperties!,
    aws,
    resolvePrincipalUniqueId: async () => undefined,
  });
  const unset = unsetKeysForRead(c.type, record, aws, { ccRead: false, provider });
  return [...compared.map((change) => change.path), ...unset];
}

describe('a value set outside cdkd that the SDK read returns is reported (#9286, #9287)', () => {
  it.each(CASES)('$type $key', async (c) => {
    expect((await driftAfter(c, c.set)).join()).toContain(c.key);
  });

  it.each(CASES)('$type $key: nothing while it stays unset', async (c) => {
    expect(await driftAfter(c, c.unset)).toEqual([]);
  });
});
