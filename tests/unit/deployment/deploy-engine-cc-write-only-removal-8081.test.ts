/**
 * go-to-k/cdkd#8081: removing a write-only top-level property of a resource
 * updated through Cloud Control is refused before any provider call. The
 * update strips write-only keys, so the removal would send nothing while
 * CloudFormation's handler acts on it (an `AWS::Cassandra::Table`'s
 * `ReplicaSpecifications` reset to the table capacity; an
 * `AWS::Backup::BackupVault`'s `LockConfiguration`, a key holding a nested
 * write-only member, removed).
 *
 * Driven through `DeployEngine.deploy` with the REAL `DiffCalculator`, and
 * through `cdkd diff`'s preview, which must block on the same rows.
 *
 * Both polarities: an SDK route, a delete parameter, a row #8040 measured, a
 * still-declared or changed value, and an empty record all deploy.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  classifyCcRemovals,
  keptRemovalWarning,
} from '../../../src/deployment/rollback-executor/replay-cc-removal-keep.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { allowed, refused } from './cc-write-only-removal-cases.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { CC_WRITE_ONLY_REMOVAL_REFUSED } from '../../../src/provisioning/cc-write-only-removals.js';
import { previewTypeAndServiceTokenRefusals } from '../../../src/cli/commands/diff-recursive/refusals.js';
import { computeStackDiff } from '../../../src/cli/commands/diff-recursive.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import {
  loadProviderClasses,
  registerAllProviders,
} from '../../../src/provisioning/register-providers.js';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

const renderer = {
  start: vi.fn(),
  stop: vi.fn(),
  addTask: vi.fn(),
  removeTask: vi.fn(),
  updateTaskLabel: vi.fn(),
  printAbove: (write: () => void) => write(),
};
vi.mock('../../../src/utils/live-renderer.js', () => ({ getLiveRenderer: () => renderer }));

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: {
      send: vi.fn(() =>
        Promise.reject(
          Object.assign(new Error('not authorized to perform: cloudformation:DescribeType'), {
            name: 'AccessDeniedException',
            $metadata: { httpStatusCode: 403 },
          })
        )
      ),
    },
    sts: { send: vi.fn().mockResolvedValue({ Account: '123456789012' }) },
  }),
}));

vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

const providerClasses = await loadProviderClasses();

const REGION = 'us-east-1';
const STACK = 'cassandra-replica-stack';
const TABLE = 'AWS::Cassandra::Table';
const BASE = {
  KeyspaceName: 'ks',
  TableName: 't',
  PartitionKeyColumns: [{ ColumnName: 'id', ColumnType: 'text' }],
};
const REPLICAS = [{ Region: 'us-west-2', ReadCapacityUnits: 6 }];

type Provider = Record<string, ReturnType<typeof vi.fn>>;
type Backend = { getState: ReturnType<typeof vi.fn>; saveState: ReturnType<typeof vi.fn> };

function makeEngine(
  provider: Provider,
  stateBackend: Backend,
  options: Record<string, unknown> = {},
  provisionedBy: 'cc-api' | 'sdk' = 'cc-api'
) {
  const getProviderFor = vi.fn().mockReturnValue({ provider, provisionedBy });
  const engine = new DeployEngine(
    stateBackend as never,
    {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    } as never,
    new DagBuilder(),
    new DiffCalculator(),
    {
      getProvider: vi.fn().mockReturnValue(provider),
      getProviderFor,
      getRegisteredTypes: vi.fn().mockReturnValue([]),
      validateResourceTypes: vi.fn(),
      validateResourceProperties: vi.fn(),
      ccRouteUnavailableReason: vi.fn().mockReturnValue(undefined),
    } as never,
    { dryRun: false, ...options },
    REGION,
    {
      updateForStack: vi.fn().mockResolvedValue(undefined),
      prefetch: vi.fn().mockResolvedValue(undefined),
      lookup: vi.fn().mockResolvedValue(null),
      patchEntry: vi.fn().mockResolvedValue(undefined),
    } as never
  );
  return { engine, getProviderFor };
}

function provider(): Provider {
  return {
    create: vi.fn(),
    delete: vi.fn().mockResolvedValue(undefined),
    getAttribute: vi.fn(),
    readCurrentState: vi.fn().mockResolvedValue(undefined),
    update: vi.fn((_id: string, physicalId: string) =>
      Promise.resolve({ physicalId, wasReplaced: false, attributes: {} })
    ),
  };
}

function record(type: string, props: Record<string, unknown>): ResourceState {
  return {
    physicalId: 'ks|t',
    resourceType: type,
    provisionedBy: 'cc-api',
    properties: props,
    attributes: {},
    dependencies: [],
  } as ResourceState;
}

function backend(resources: Record<string, ResourceState>): Backend {
  const state: StackState = {
    version: STATE_SCHEMA_VERSION_CURRENT,
    region: REGION,
    stackName: STACK,
    outputs: {},
    lastModified: 0,
    resources,
  };
  return {
    getState: vi.fn().mockResolvedValue({ state: structuredClone(state), etag: 'e' }),
    saveState: vi.fn().mockResolvedValue('e2'),
  };
}

const template = (type: string, props: Record<string, unknown>): CloudFormationTemplate => ({
  Resources: { R: { Type: type, Properties: props } },
});

async function deployError(
  engine: DeployEngine,
  t: CloudFormationTemplate
): Promise<Error & { code?: string }> {
  try {
    await engine.deploy(STACK, t);
  } catch (error) {
    return error as Error & { code?: string };
  }
  throw new Error('deploy resolved; expected a refusal');
}

beforeEach(() => vi.clearAllMocks());

describe('DeployEngine - a write-only removal through Cloud Control (#8081)', () => {
  it('refuses a ReplicaSpecifications removal before any provider call, with the measured cause', async () => {
    const p = provider();
    const stateBackend = backend({ R: record(TABLE, { ...BASE, ReplicaSpecifications: REPLICAS }) });
    const { engine } = makeEngine(p, stateBackend);

    const error = await deployError(engine, template(TABLE, BASE));

    expect(error.code).toBe(CC_WRITE_ONLY_REMOVAL_REFUSED);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect(error.message).toContain(
      `Refusing to deploy ${STACK}: a write-only property removal cannot be applied.`
    );
    expect(error.message).toContain(`R (${TABLE}): ReplicaSpecifications is removed from the template`);
    expect(error.message).toContain('CloudFormation resets each replica region');
    expect(error.message).toContain('keep ReplicaSpecifications declared');
    // Names the property, never its value.
    expect(error.message).not.toContain('us-west-2');
    expect(p['update']).not.toHaveBeenCalled();
    expect(p['create']).not.toHaveBeenCalled();
    expect(p['delete']).not.toHaveBeenCalled();
    expect(stateBackend.saveState).not.toHaveBeenCalled();
  });

  const measuredRemovals = [
    ...refused,
    {
      type: 'AWS::ApiGateway::RestApi',
      key: 'BodyS3Location',
      val: { Bucket: 'example', Key: 'rest.json' },
      base: {
        Name: 'example',
        DisableExecuteApiEndpoint: true,
        EndpointConfiguration: { Types: ['REGIONAL'] },
      },
      cause:
        'API Gateway keeps the imported routes and cdkd could lose the dependencies of their integrations',
      next: 'keep BodyS3Location declared or provide a new Body',
    },
    {
      type: 'AWS::ApiGatewayV2::Api',
      key: 'BodyS3Location',
      val: { Bucket: 'example', Key: 'http.json' },
      base: {},
      cause:
        'API Gateway keeps the imported routes and cdkd could lose the dependencies of their integrations',
      next: 'keep BodyS3Location declared or provide a new Body',
    },
    {
      type: 'AWS::StepFunctions::StateMachine',
      key: 'DefinitionS3Location',
      val: { Bucket: 'example', Key: 'sfn.json' },
      base: { RoleArn: 'role', StateMachineType: 'STANDARD' },
      cause:
        'the state machine keeps its definition and can still invoke resources referenced by its states',
      next: 'keep DefinitionS3Location declared or supply a new DefinitionString',
    },
    {
      type: 'AWS::AppSync::FunctionConfiguration',
      key: 'RequestMappingTemplateS3Location',
      val: 's3://example/req.vtl',
      base: {
        ApiId: 'api',
        DataSourceName: 'Local',
        Name: 'ProbeFn',
        FunctionVersion: '2018-05-29',
        ResponseMappingTemplate: '$util.toJson($ctx.result.value)',
      },
      cause: 'AppSync needs the request template in a mapping pair, and cdkd cannot verify a switch to code',
      next: 'keep RequestMappingTemplateS3Location, send a new RequestMappingTemplate or for a top-level resource, preview replacement using the diff command with --replace-resource R',
    },
    {
      type: 'AWS::AppSync::FunctionConfiguration',
      key: 'ResponseMappingTemplateS3Location',
      val: 's3://example/resp.vtl',
      base: {
        ApiId: 'api',
        DataSourceName: 'Local',
        Name: 'ProbeFn',
        FunctionVersion: '2018-05-29',
        RequestMappingTemplate: '{"version":"2018-05-29","payload":{"value":"probe"}}',
      },
      cause: 'AppSync needs the response template in a mapping pair, and cdkd cannot verify a switch to code',
      next: 'keep ResponseMappingTemplateS3Location, send a new ResponseMappingTemplate or for a top-level resource, preview replacement using the diff command with --replace-resource R',
    },
    {
      type: 'AWS::AppSync::Resolver',
      key: 'RequestMappingTemplateS3Location',
      val: 's3://example/req.vtl',
      base: {
        ApiId: 'api',
        DataSourceName: 'Local',
        FieldName: 'hello',
        TypeName: 'Query',
        ResponseMappingTemplate: '$util.toJson($ctx.result.value)',
      },
      cause: 'AppSync needs the request template in a mapping pair, and cdkd cannot verify a switch to code',
      next: 'keep RequestMappingTemplateS3Location, send a new RequestMappingTemplate or for a top-level resource, preview replacement using the diff command with --replace-resource R',
    },
    {
      type: 'AWS::AppSync::Resolver',
      key: 'ResponseMappingTemplateS3Location',
      val: 's3://example/resp.vtl',
      base: {
        ApiId: 'api',
        DataSourceName: 'Local',
        FieldName: 'hello',
        TypeName: 'Query',
        RequestMappingTemplate: '{"version":"2018-05-29","payload":{"value":"probe"}}',
      },
      cause: 'AppSync needs the response template in a mapping pair, and cdkd cannot verify a switch to code',
      next: 'keep ResponseMappingTemplateS3Location, send a new ResponseMappingTemplate or for a top-level resource, preview replacement using the diff command with --replace-resource R',
    },
    {
      type: 'AWS::AppSync::Resolver',
      key: 'CodeS3Location',
      val: 's3://example/resolver.js',
      base: {
        ApiId: 'api',
        DataSourceName: 'Local',
        FieldName: 'hello',
        TypeName: 'Query',
        Runtime: { Name: 'APPSYNC_JS', RuntimeVersion: '1.0.0' },
      },
      cause: 'CloudFormation needs code with a runtime, and cdkd cannot verify a switch to mapping templates',
      next: 'keep CodeS3Location, provide new Code or for a top-level resource, preview replacement using the diff command with --replace-resource R',
    },
    {
      type: 'AWS::AppSync::ChannelNamespace',
      key: 'CodeS3Location',
      val: 's3://example/channel.js',
      base: { ApiId: 'api', Name: 'demo' },
      cause:
        'CloudFormation clears the namespace handlers, while Cloud Control can keep running the old code',
      next: 'keep CodeS3Location declared or provide new CodeHandlers',
    },
    {
      type: 'AWS::ApiGatewayV2::Api',
      key: 'CredentialsArn',
      val: 'role',
      base: { Name: 'example', ProtocolType: 'HTTP', Target: 'function' },
      cause: 'CloudFormation clears the integration role, while Cloud Control can keep using it',
      next: 'keep CredentialsArn declared or for a top-level resource, preview replacement using the diff command with --replace-resource R',
    },
    {
      type: 'AWS::ApiGatewayV2::Api',
      key: 'RouteKey',
      val: 'GET /check',
      base: { Name: 'example', ProtocolType: 'HTTP', Target: 'target' },
      cause: 'API Gateway keeps the quick-create route active after RouteKey is removed',
      next: 'keep RouteKey declared or for a top-level resource, preview replacement using the diff command with --replace-resource R',
    },
    {
      type: 'AWS::ApiGatewayV2::Api',
      key: 'Target',
      val: 'function',
      base: { Name: 'example', ProtocolType: 'HTTP' },
      cause:
        'API Gateway keeps the quick-create integration, so dropping Target can lose a live dependency',
      next: 'keep Target declared or for a top-level resource, preview replacement using the diff command with --replace-resource R',
    },
    {
      type: 'AWS::ECS::Cluster',
      key: 'ServiceConnectDefaults',
      val: { Namespace: 'example' },
      base: { Configuration: { ExecuteCommandConfiguration: { Logging: 'NONE' } } },
      cause: 'the cluster keeps its default namespace, which new services can still use',
      next: 'keep ServiceConnectDefaults declared or for a top-level resource, preview replacement using the diff command with --replace-resource R',
    },
    {
      type: 'AWS::ECS::Service',
      key: 'Monitoring',
      val: { MetricConfigurations: [{ MetricNames: ['CPUUtilization'], ResolutionSeconds: 20 }] },
      base: { DesiredCount: 0, DeploymentConfiguration: { MaximumPercent: 200 } },
      cause:
        'CloudFormation clears the service metrics, while Cloud Control can keep the previous sampling interval',
      next: 'set Monitoring.MetricConfigurations explicitly',
    },
    {
      type: 'AWS::ECS::Service',
      key: 'ServiceConnectConfiguration',
      val: { Enabled: true, Namespace: 'example' },
      base: { DesiredCount: 0 },
      cause:
        'removing ServiceConnectConfiguration alone disables Service Connect in CloudFormation, while Cloud Control can leave it enabled',
      next: 'set ServiceConnectConfiguration.Enabled to false to disable it',
    },
    {
      type: 'AWS::Events::EventBusPolicy',
      key: 'Action',
      val: 'events:PutEvents',
      base: { StatementId: 'grant', Principal: 'account' },
      cause:
        'EventBridge requires an action without a Statement, and cdkd cannot verify a switch to Statement',
      next: 'keep Action without Statement, or use a new StatementId to replace the policy with a Statement',
    },
    {
      type: 'AWS::Events::EventBusPolicy',
      key: 'Principal',
      val: 'account',
      base: { StatementId: 'grant', Action: 'events:PutEvents' },
      cause:
        'EventBridge requires a principal without a Statement, and cdkd cannot verify a switch to Statement',
      next: 'keep Principal without Statement, or use a new StatementId to replace the policy with a Statement',
    },
    {
      type: 'AWS::S3::Bucket',
      key: 'AccessControl',
      val: 'Private',
      base: { OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerPreferred' }] } },
      cause: 'omitting AccessControl does not prove that S3 removed earlier ACL grants',
      next: 'keep AccessControl declared or for a top-level resource, preview replacement using the diff command with --replace-resource R',
    },
    {
      type: 'AWS::ApiGateway::RestApi',
      key: 'CloneFrom',
      val: 'source-api',
      base: { Name: 'example' },
      cause: 'rejects changes to CloneFrom',
      next: 'keep CloneFrom declared',
    },
    {
      type: 'AWS::ApiGatewayV2::Authorizer',
      key: 'AuthorizerCredentialsArn',
      val: 'arn:aws:iam::example:role/example',
      base: {
        ApiId: 'api',
        AuthorizerType: 'REQUEST',
        Name: 'auth',
        IdentitySource: ['$request.header.Authorization'],
        AuthorizerUri: 'https://example.invalid/authorizer',
        AuthorizerPayloadFormatVersion: '2.0',
      },
      cause: 'keeps its invocation role',
      next: 'keep AuthorizerCredentialsArn declared',
    },
    {
      type: 'AWS::ApiGatewayV2::Authorizer',
      key: 'AuthorizerPayloadFormatVersion',
      val: '2.0',
      base: {
        ApiId: 'api',
        AuthorizerType: 'REQUEST',
        Name: 'auth',
        IdentitySource: ['$request.header.Authorization'],
        AuthorizerUri: 'https://example.invalid/authorizer',
      },
      cause: 'keeps its payload format',
      next: 'set AuthorizerPayloadFormatVersion explicitly',
    },
    {
      type: 'AWS::ApiGatewayV2::Authorizer',
      key: 'AuthorizerResultTtlInSeconds',
      val: 42,
      base: {
        ApiId: 'api',
        AuthorizerType: 'REQUEST',
        Name: 'auth',
        IdentitySource: ['$request.header.Authorization'],
        AuthorizerUri: 'https://example.invalid/authorizer',
        AuthorizerPayloadFormatVersion: '2.0',
      },
      cause: 'keeps the cache lifetime',
      next: 'zero to disable caching',
    },
    {
      type: 'AWS::ApiGatewayV2::Authorizer',
      key: 'AuthorizerUri',
      val: 'https://example.invalid/authorizer',
      base: {
        ApiId: 'api',
        AuthorizerType: 'REQUEST',
        Name: 'auth',
        IdentitySource: ['$request.header.Authorization'],
        AuthorizerPayloadFormatVersion: '2.0',
      },
      cause: 'keeps invoking the configured function',
      next: 'keep AuthorizerUri declared',
    },
    {
      type: 'AWS::ApiGatewayV2::Authorizer',
      key: 'EnableSimpleResponses',
      val: true,
      base: {
        ApiId: 'api',
        AuthorizerType: 'REQUEST',
        Name: 'auth',
        IdentitySource: ['$request.header.Authorization'],
        AuthorizerUri: 'https://example.invalid/authorizer',
        AuthorizerPayloadFormatVersion: '2.0',
      },
      cause: 'keeps the response format',
      next: 'set EnableSimpleResponses explicitly',
    },
    {
      type: 'AWS::ApiGatewayV2::Route',
      key: 'AuthorizerId',
      val: 'auth',
      base: { ApiId: 'api', RouteKey: 'GET /test', AuthorizationType: 'CUSTOM' },
      cause: 'route keeps its authorizer',
      next: 'keep AuthorizerId declared',
    },
    {
      type: 'AWS::ApiGatewayV2::Route',
      key: 'RequestParameters',
      val: { 'route.request.querystring.test': { Required: true } },
      base: { ApiId: 'api', RouteKey: '$connect' },
      cause: 'keeps the required request parameters',
      next: 'declare the intended RequestParameters',
    },
    {
      type: 'AWS::Glue::Table',
      key: 'TableInput',
      val: { Name: 'example', TableType: 'EXTERNAL_TABLE' },
      base: { CatalogId: 'example', DatabaseName: 'db' },
      cause: 'CloudFormation requires table metadata',
      next: 'keep TableInput declared',
    },
    {
      type: 'AWS::Glue::Trigger',
      key: 'StartOnCreation',
      val: true,
      base: { Type: 'SCHEDULED', Actions: [{ JobName: 'job' }], Schedule: 'cron(0 4 1 1 ? 2099)' },
      cause: 'scheduled trigger stays active',
      next: 'keep StartOnCreation declared',
    },
    {
      type: 'AWS::Logs::DeliverySource',
      key: 'ResourceArn',
      val: 'arn:aws:events:us-east-1:example:event-bus/test',
      base: { Name: 'example', LogType: 'INFO_LOGS' },
      cause: 'CloudFormation requires the source ARN',
      next: 'keep ResourceArn declared',
    },
    {
      type: 'AWS::StepFunctions::StateMachine',
      key: 'Definition',
      val: { StartAt: 'Done', States: { Done: { Type: 'Succeed' } } },
      base: { RoleArn: 'arn:aws:iam::example:role/example' },
      cause: 'state machine keeps its definition',
      next: 'keep Definition declared or supply a new DefinitionString',
    },
    {
      type: 'AWS::Lambda::Function',
      key: 'SnapStart',
      val: { ApplyOn: 'PublishedVersions' },
      base: {
        Runtime: 'python3.13',
        Role: 'example-role',
        Handler: 'index.handler',
        Code: { ZipFile: 'def handler(event, context): return 0' },
      },
      cause: 'removing SnapStart alone resets ApplyOn',
      next: 'set SnapStart.ApplyOn to None',
    },
    {
      type: 'AWS::EC2::NatGateway',
      key: 'MaxDrainDurationSeconds',
      val: 8,
      base: { ConnectivityType: 'private', SubnetId: 'subnet-12345678' },
      cause: 'does not confirm the drain interval',
      next: 'keep MaxDrainDurationSeconds declared',
    },
    {
      type: 'AWS::EFS::FileSystem',
      key: 'BypassPolicyLockoutSafetyCheck',
      val: false,
      base: { Encrypted: true },
      cause: 'omitting the lockout check option',
      next: 'keep BypassPolicyLockoutSafetyCheck explicitly false',
    },
    {
      type: 'AWS::StepFunctions::StateMachine',
      key: 'DefinitionSubstitutions',
      val: { description: 'before' },
      base: {
        RoleArn: 'example-role',
        Definition: {
          StartAt: 'Done',
          States: { Done: { Type: 'Succeed' } },
          Comment: '${description}',
        },
      },
      cause: 'leave literal placeholders',
      next: 'keep DefinitionSubstitutions declared',
    },
    ...['AWS::ApiGateway::RestApi', 'AWS::ApiGatewayV2::Api'].map((type) => ({
      type,
      key: 'Body',
      val: { openapi: '3.0.1', paths: { '/test': { get: {} } } },
      base: { Description: 'imported' },
      cause: 'keeps the imported routes',
      next: 'keep Body declared',
    })),
    {
      type: 'AWS::SSM::Parameter',
      key: 'Policies',
      val: '[{"Type":"Expiration","Version":"1.0","Attributes":{"Timestamp":"2035-01-01T00:00:00Z"}}]',
      base: { Tier: 'Advanced', Type: 'String', Value: 'v' },
      cause: 'expiration can still delete the parameter',
      next: 'keep Policies declared',
    },
    {
      type: 'AWS::ApiGatewayV2::Api',
      key: 'DisableSchemaValidation',
      val: true,
      base: { Name: 'api', ProtocolType: 'WEBSOCKET' },
      cause: 'does not report the validation setting',
      next: 'keep DisableSchemaValidation declared',
    },
    {
      type: 'AWS::Backup::BackupVault',
      key: 'LockConfiguration',
      val: {
        MinRetentionDays: 7,
        MaxRetentionDays: 30,
      },
      base: {
        BackupVaultName: 'v',
      },
      cause: 'removes a governance lock',
      next: 'keep LockConfiguration declared',
    },
    {
      type: 'AWS::SES::ReceiptRule',
      key: 'After',
      val: 'First',
      base: {
        RuleSetName: 'rules',
        Rule: {
          Name: 'second',
          Enabled: false,
        },
      },
      cause: 'moves the rule to the head',
      next: 'keep After declared',
    },
    {
      type: 'AWS::CloudFront::KeyValueStore',
      key: 'ImportSource',
      val: {
        SourceType: 'S3',
        SourceArn: 'arn:aws:s3:::test-store/data',
      },
      base: {
        Name: 'test-store',
      },
      cause: 'cannot reuse the store name',
      next: 'use a new Name',
    },
  ];

  it('does not promise that Statement supersedes the individual grant fields (#8310)', async () => {
    const type = 'AWS::Events::EventBusPolicy';
    const p = provider();
    const grant = { Action: 'events:PutEvents', Principal: 'account' };
    const { engine } = makeEngine(
      p,
      backend({ R: record(type, { StatementId: 'grant', ...grant }) })
    );
    const error = await deployError(
      engine,
      template(type, { StatementId: 'grant', Statement: { ...grant, Effect: 'Allow' } })
    );
    expect(error.code).toBe(CC_WRITE_ONLY_REMOVAL_REFUSED);
    expect(error.message).toContain('cannot verify a switch to Statement');
    expect(error.message).toContain('use a new StatementId to replace the policy with a Statement');
    expect(p['update']).not.toHaveBeenCalled();
  });

  it.each(measuredRemovals)(
    'explains $type $key in preview and rollback (#8310)',
    ({ type, key, val, base, cause, next }) => {
      const before = { ...base, [key]: val };
      const change: ResourceChange = {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: type,
        desiredProperties: base,
        propertyChanges: [
          { path: key, oldValue: val, newValue: undefined, requiresReplacement: false },
        ],
      };
      const { blocking } = previewTypeAndServiceTokenRefusals(
        new Map([['R', change]]),
        { R: record(type, before) },
        (t) => t,
        () => ({ provisionedBy: 'cc-api' })
      );
      expect(blocking).toHaveLength(1);
      expect(blocking[0]).toContain(cause);
      expect(blocking[0]).toContain(next);
      const rollback = classifyCcRemovals(type, base, before, undefined, [], true);
      // LoginProfile contains a password reference. Rollback must never copy it.
      const secret = key === 'LoginProfile';
      expect(rollback.keep).toEqual(secret ? [] : [key]);
      expect(rollback.secret).toEqual(secret ? [key] : []);
      expect(classifyCcRemovals(type, base, before).keep).toEqual([]);
      expect(keptRemovalWarning('R', type, key)).toContain(cause);
      expect(keptRemovalWarning('R', type, key)).toContain(next);
    }
  );

  // These removals plan replacement before the in-place check (#8047, #8310).
  // Iceberg's required CatalogConfiguration is create-only.
  const replacements = new Set([
    'ImportSource',
    'IcebergDestinationConfiguration',
    'BlockDeviceMappings', // ec2-instance-replacement-5446.test.ts covers removal.
  ]);
  it.each(measuredRemovals.filter((r) => !replacements.has(r.key)))(
    'refuses $type $key before the update (#8310)',
    async ({ type, key, val, base, cause, next }) => {
      const p = provider();
      const { engine } = makeEngine(p, backend({ R: record(type, { ...base, [key]: val }) }));
      const error = await deployError(engine, template(type, base));
      expect(error.code).toBe(CC_WRITE_ONLY_REMOVAL_REFUSED);
      expect(error.message).toContain(cause);
      expect(error.message).toContain(next);
      expect(p['update']).not.toHaveBeenCalled();
    }
  );

  it.each([
    ...allowed,
    {
      type: 'AWS::ECS::Service',
      key: 'ForceNewDeployment',
      val: { EnableForceNewDeployment: true, ForceNewDeploymentNonce: 'once' },
      base: { DesiredCount: 0, TaskDefinition: 'task' },
    },
    {
      type: 'AWS::Glue::DataQualityRuleset',
      key: 'ClientToken',
      val: 'create-token',
      base: { Name: 'example', Ruleset: 'Rules = [ RowCount > 1 ]' },
    },
    ...[
      { key: 'Mode', val: 'merge' },
      { key: 'FailOnWarnings', val: true },
      { key: 'Parameters', val: { endpointConfigurationTypes: 'REGIONAL' } },
    ].map(({ key, val }) => ({
      type: 'AWS::ApiGateway::RestApi',
      key,
      val,
      base: { Name: 'test' },
    })),
    {
      type: 'AWS::ApiGatewayV2::Api',
      key: 'FailOnWarnings',
      val: false,
      base: { Body: { openapi: '3.0.1' } },
    },
    {
      type: 'AWS::ApiGatewayV2::Api',
      key: 'BasePath',
      val: 'ignore',
      base: { Body: { openapi: '3.0.1' } },
    },
  ])('permits the measured $type $key omission on the CC route (#8310)', async (row) => {
    const { type, key, val, base } = row;
    const p = provider();
    const previousBase = 'previousBase' in row ? row.previousBase : undefined;
    const before = { ...(previousBase ?? base), [key]: val };
    const { engine } = makeEngine(p, backend({ R: record(type, before) }));
    await engine.deploy(STACK, template(type, base));
    expect(p['update']).toHaveBeenCalledTimes(1);
    const rollback = classifyCcRemovals(type, base, before, undefined, [], true);
    expect(rollback.keep).toEqual([]);
    expect(rollback.secret).toEqual([]);
  });

  it.each([
    ['ApplyImmediately', true, { MasterUserAuthenticationType: 'password' }],
    ['CertificateRotationRestart', false, { MasterUserAuthenticationType: 'password' }],
    [
      'UseDefaultProcessorFeatures',
      false,
      { ProcessorFeatures: [{ Name: 'coreCount', Value: '2' }] },
    ],
    ['SourceDbiResourceId', 'db-source', { UseLatestRestorableTime: true }],
    ['UseLatestRestorableTime', true, { SourceDbiResourceId: 'db-source' }],
    ['SourceDBInstanceAutomatedBackupsArn', 'arn:backup', { RestoreTime: '2026-12-15T01:00:00Z' }],
    ['RestoreTime', '2026-12-15T01:00:00Z', { SourceDBInstanceAutomatedBackupsArn: 'arn:backup' }],
  ] as const)('blocks removing DBInstance.%s in isolation (#8310)', async (key, val, retained) => {
    const type = 'AWS::RDS::DBInstance';
    const desired = { DBInstanceClass: 'db.t4g.micro', ...retained };
    const before = { ...desired, [key]: val };
    const p = provider();
    const { engine } = makeEngine(p, backend({ R: record(type, before) }));
    const error = await deployError(engine, template(type, desired));
    expect(error.code).toBe(CC_WRITE_ONLY_REMOVAL_REFUSED);
    expect(error.message).toContain(key);
    expect(p['update']).not.toHaveBeenCalled();
    expect(classifyCcRemovals(type, desired, before, undefined, [], true).keep).toEqual([key]);
    expect(classifyCcRemovals(type, desired, before).keep).toEqual([]);
  });

  it.each([undefined, false, 'false'])(
    'refuses a cluster password removal with ManageMasterUserPassword=%s',
    async (managed) => {
      const type = 'AWS::RDS::DBCluster';
      const base = { Engine: 'aurora-postgresql', MasterUsername: 'testadmin' };
      const before = {
        ...base,
        MasterUserPassword: '{{resolve:secretsmanager:example:SecretString}}',
      };
      const p = provider();
      const { engine } = makeEngine(p, backend({ R: record(type, before) }));
      const desired = managed === undefined ? base : { ...base, ManageMasterUserPassword: managed };
      const error = await deployError(engine, template(type, desired));
      expect(error.code).toBe(CC_WRITE_ONLY_REMOVAL_REFUSED);
      expect(p['update']).not.toHaveBeenCalled();
      expect(classifyCcRemovals(type, desired, before, undefined, [], true).secret).toEqual([
        'MasterUserPassword',
      ]);
    }
  );

  it('still refuses an unmeasured nested write-only removal with the class cause', async () => {
    const type = 'AWS::SES::EmailIdentity';
    const props = { EmailIdentity: 'example.invalid' };
    const p = provider();
    const { engine } = makeEngine(
      p,
      backend({
        R: record(type, {
          ...props,
          DkimSigningAttributes: { NextSigningKeyLength: 'RSA_2048_BIT' },
        }),
      })
    );
    const error = await deployError(engine, template(type, props));
    expect(error.code).toBe(CC_WRITE_ONLY_REMOVAL_REFUSED);
    expect(error.message).toContain('DkimSigningAttributes is write-only');
    expect(error.message).toContain('--replace-resource R');
    expect(p['update']).not.toHaveBeenCalled();
  });

  it('refuses under --dry-run too', async () => {
    const { engine } = makeEngine(
      provider(),
      backend({ R: record(TABLE, { ...BASE, ReplicaSpecifications: REPLICAS }) }),
      { dryRun: true }
    );
    expect((await deployError(engine, template(TABLE, BASE))).code).toBe(
      CC_WRITE_ONLY_REMOVAL_REFUSED
    );
  });

  it('asks the in-place route with the record (sticky provisionedBy, previous properties)', async () => {
    const { engine, getProviderFor } = makeEngine(
      provider(),
      backend({ R: record(TABLE, { ...BASE, ReplicaSpecifications: REPLICAS }) })
    );
    await deployError(engine, template(TABLE, BASE));
    expect(getProviderFor).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceType: TABLE,
        provisionedBy: 'cc-api',
        previousProperties: expect.objectContaining({ ReplicaSpecifications: REPLICAS }),
      })
    );
  });

  it('does not refuse an update the route sends to an SDK provider', async () => {
    const p = provider();
    const { engine } = makeEngine(
      p,
      backend({ R: record(TABLE, { ...BASE, ReplicaSpecifications: REPLICAS }) }),
      {},
      'sdk'
    );
    await engine.deploy(STACK, template(TABLE, BASE));
    expect(p['update']).toHaveBeenCalledTimes(1);
  });

  it('does not refuse a write-only delete parameter (#7514), which the delete reads from the record', async () => {
    const p = provider();
    const type = 'AWS::Athena::WorkGroup';
    const { engine } = makeEngine(
      p,
      backend({ R: record(type, { Name: 'wg', RecursiveDeleteOption: true }) })
    );
    await engine.deploy(STACK, template(type, { Name: 'wg' }));
    expect(p['update']).toHaveBeenCalledTimes(1);
  });

  it('leaves a write-only row #8040 measured to that ledger (EC2 LaunchTemplate TagSpecifications: kept)', async () => {
    const p = provider();
    const type = 'AWS::EC2::LaunchTemplate';
    const data = { LaunchTemplateData: { InstanceType: 't3.micro' } };
    const { engine } = makeEngine(
      p,
      backend({
        R: record(type, { ...data, TagSpecifications: [{ ResourceType: 'launch-template' }] }),
      })
    );
    await engine.deploy(STACK, template(type, data));
    expect(p['update']).toHaveBeenCalledTimes(1);
  });

  it('updates a changed or still-declared ReplicaSpecifications in place', async () => {
    for (const desired of [
      [{ Region: 'us-west-2', ReadCapacityUnits: 7 }],
      REPLICAS, // unchanged, beside a sibling change
    ]) {
      const p = provider();
      const { engine } = makeEngine(
        p,
        backend({ R: record(TABLE, { ...BASE, ReplicaSpecifications: REPLICAS }) })
      );
      await engine.deploy(
        STACK,
        template(TABLE, { ...BASE, ReplicaSpecifications: desired, DefaultTimeToLive: 60 })
      );
      expect(p['update']).toHaveBeenCalledTimes(1);
    }
  });

  it('does not refuse a --recreate-via-cc-api target, which is re-created rather than updated', async () => {
    let caught: unknown;
    try {
      const { engine } = makeEngine(
        provider(),
        backend({ R: record(TABLE, { ...BASE, ReplicaSpecifications: REPLICAS }) }),
        {
          recreateTargets: {
            stackName: STACK,
            viaCcApi: new Set(['R']),
            viaSdkProvider: new Set<string>(),
          },
        }
      );
      await engine.deploy(STACK, template(TABLE, BASE));
    } catch (error) {
      caught = error;
    }
    // The recreate path may fail on this test's provider double; not on this refusal.
    expect((caught as { code?: string } | undefined)?.code).not.toBe(CC_WRITE_ONLY_REMOVAL_REFUSED);
  });

  it('does not refuse when the record holds nothing to remove', async () => {
    const p = provider();
    const { engine } = makeEngine(
      p,
      backend({ R: record(TABLE, { ...BASE, ReplicaSpecifications: [], DefaultTimeToLive: 1 }) })
    );
    await engine.deploy(STACK, template(TABLE, { ...BASE, DefaultTimeToLive: 2 }));
    expect(p['update']).toHaveBeenCalledTimes(1);
  });
});

describe("cdkd diff's preview blocks on the same rows (#8081)", () => {
  const change = (overrides: Partial<ResourceChange> = {}): ResourceChange => ({
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: TABLE,
    desiredProperties: BASE,
    propertyChanges: [
      {
        path: 'ReplicaSpecifications',
        oldValue: REPLICAS,
        newValue: undefined,
        requiresReplacement: false,
      },
    ],
    ...overrides,
  });
  const records = { R: record(TABLE, { ...BASE, ReplicaSpecifications: REPLICAS }) };

  it('adds one blocking reason on a Cloud Control route, asking it with the record', () => {
    const route = vi.fn().mockReturnValue({ provisionedBy: 'cc-api' });
    const { blocking } = previewTypeAndServiceTokenRefusals(
      new Map([['R', change()]]),
      records,
      (t) => t,
      route
    );
    expect(blocking).toHaveLength(1);
    expect(blocking[0]).toContain(`R (${TABLE}): ReplicaSpecifications is removed from the template`);
    expect(blocking[0]).toContain('cdkd deploy refuses this removal before any AWS call.');
    expect(route).toHaveBeenCalledWith(
      expect.objectContaining({ resourceType: TABLE, provisionedBy: 'cc-api' })
    );
  });

  it('adds nothing on an SDK route, without a route, or for a replacement', () => {
    const sdk = vi.fn().mockReturnValue({ provisionedBy: 'sdk' });
    expect(
      previewTypeAndServiceTokenRefusals(new Map([['R', change()]]), records, (t) => t, sdk)
        .blocking
    ).toEqual([]);
    expect(
      previewTypeAndServiceTokenRefusals(new Map([['R', change()]]), records, (t) => t).blocking
    ).toEqual([]);
    const replaced = change({
      propertyChanges: [
        ...change().propertyChanges!,
        { path: 'TableName', oldValue: 't', newValue: 't2', requiresReplacement: true },
      ],
    });
    const cc = vi.fn().mockReturnValue({ provisionedBy: 'cc-api' });
    expect(
      previewTypeAndServiceTokenRefusals(new Map([['R', replaced]]), records, (t) => t, cc).blocking
    ).toEqual([]);
  });
});

describe("cdkd diff's computeStackDiff hands its route to the preview (#8081)", () => {
  it('blocks the removal through the real registry route, and not without a route', async () => {
    const registry = new ProviderRegistry();
    registerAllProviders(registry, providerClasses);
    const state = {
      stackName: STACK,
      region: REGION,
      version: STATE_SCHEMA_VERSION_CURRENT,
      outputs: {},
      lastModified: 0,
      resources: { R: record(TABLE, { ...BASE, ReplicaSpecifications: REPLICAS }) },
    } as StackState;
    const backendStub = { getState: async () => ({ state, etag: 'e' }) } as never;
    const run = (createRouteOf?: unknown) =>
      computeStackDiff(state, template(TABLE, BASE), REGION, STACK, backendStub, new DiffCalculator(), {
        ...(createRouteOf !== undefined && { createRouteOf }),
      } as never);
    const routed = await run((input: never) => registry.getProviderFor(input));
    expect(routed.blocking.join('\n')).toContain(
      `R (${TABLE}): ReplicaSpecifications is removed from the template`
    );
    expect((await run()).blocking.join('\n')).not.toContain('ReplicaSpecifications');
  });
});
