import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import * as appsync from 'aws-cdk-lib/aws-appsync';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';
import type { Construct } from 'constructs';

/**
 * covers: AWS::Cognito::UserPool
 * covers: AWS::KinesisFirehose::DeliveryStream
 * covers: AWS::AppSync::Resolver
 * covers: AWS::SecurityAgent::AgentSpace
 * covers: AWS::SCN::Instance
 * covers: AWS::B2BI::Partnership
 * covers: AWS::IoTTwinMaker::ComponentType
 * covers: AWS::SageMaker::FeatureGroup
 */
export class CcReadBackResendsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.CDKD_TEST_UPDATE ?? 'before';
    const name = `${id}-${process.env.CDKD_TEST_RUN_ID ?? 'standalone'}`;

    const pool = new cdk.CfnResource(this, 'Pool', {
      type: 'AWS::Cognito::UserPool',
      properties: {
        UserPoolName: name,
        UserPoolTier: 'LITE',
        UserPoolTags: { Probe: phase },
      },
    });
    pool.overrideLogicalId('Pool');
    pool.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // Nothing is put on the stream, so the bucket stays empty.
    const bucket = new s3.Bucket(this, 'Bucket', { removalPolicy: cdk.RemovalPolicy.DESTROY });
    const role = new iam.Role(this, 'Role', {
      assumedBy: new iam.ServicePrincipal('firehose.amazonaws.com'),
    });
    bucket.grantReadWrite(role);

    const stream = new cdk.CfnResource(this, 'Stream', {
      type: 'AWS::KinesisFirehose::DeliveryStream',
      properties: {
        DeliveryStreamName: name,
        DeliveryStreamType: 'DirectPut',
        S3DestinationConfiguration: {
          BucketARN: bucket.bucketArn,
          RoleARN: role.roleArn,
          Prefix: `${phase}/`,
        },
        Tags: [{ Key: 'Probe', Value: phase }],
      },
    });
    stream.overrideLogicalId('Stream');
    stream.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    // The role's policy must exist before Firehose validates the destination.
    stream.node.addDependency(role);

    const api = new appsync.CfnGraphQLApi(this, 'Api', { name, authenticationType: 'AWS_IAM' });
    const schema = new appsync.CfnGraphQLSchema(this, 'Schema', {
      apiId: api.attrApiId,
      definition: 'type Query { probe: String }\nschema { query: Query }\n',
    });
    const dataSource = new appsync.CfnDataSource(this, 'NoneSource', {
      apiId: api.attrApiId,
      name: 'none',
      type: 'NONE',
    });
    // `*.js` is not committed under tests/integration, so the code is written at synth time into
    // the gitignored cdk.out.
    const codeDir = join(
      process.env.CDK_OUTDIR ?? fileURLToPath(new URL('../cdk.out', import.meta.url)),
      'resolver-code'
    );
    mkdirSync(codeDir, { recursive: true });
    writeFileSync(
      join(codeDir, 'resolver.js'),
      `// resends-${phase}\nexport function request(ctx) { return {}; }\nexport function response(ctx) { return ctx.result; }\n`
    );
    const code = new s3assets.Asset(this, 'ResolverCode', { path: join(codeDir, 'resolver.js') });
    const resolver = new appsync.CfnResolver(this, 'Resolver', {
      apiId: api.attrApiId,
      typeName: 'Query',
      fieldName: 'probe',
      kind: 'UNIT',
      dataSourceName: dataSource.attrName,
      runtime: { name: 'APPSYNC_JS', runtimeVersion: '1.0.0' },
      codeS3Location: code.s3ObjectUrl,
    });
    resolver.overrideLogicalId('Resolver');
    resolver.addDependency(schema);
    resolver.addDependency(dataSource);

    this.addReadModelResends(name, phase);
  }

  /** Types whose read model holds what their own update refuses. */
  private addReadModelResends(name: string, phase: string): void {
    const tags = phase === 'untagged' ? undefined : [{ Key: 'Probe', Value: phase }];

    const vendedLogs = new cdk.CfnResource(this, 'AgentLogs', {
      type: 'AWS::Logs::LogGroup',
      properties: { LogGroupName: `/aws/vendedlogs/${name}`, RetentionInDays: 1 },
    });
    vendedLogs.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const agentBucket = new s3.Bucket(this, 'AgentBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const agentRole = new iam.Role(this, 'AgentRole', {
      assumedBy: new iam.ServicePrincipal('securityagent.amazonaws.com'),
    });
    const domain = new cdk.CfnResource(this, 'AgentDomain', {
      type: 'AWS::SecurityAgent::TargetDomain',
      properties: { TargetDomainName: `${name}.example.com`, VerificationMethod: 'DNS_TXT' },
    });
    // The second update meets the `CodeReviewSettings: {}` the first one leaves in the read model.
    new cdk.CfnResource(this, 'AgentSpace', {
      type: 'AWS::SecurityAgent::AgentSpace',
      properties: {
        Name: name,
        Description: phase,
        Tags: tags,
        AwsResources: {
          LogGroups: [vendedLogs.getAtt('Arn')],
          S3Buckets: [agentBucket.bucketArn],
          IamRoles: [agentRole.roleArn],
        },
        TargetDomainIds: [domain.getAtt('TargetDomainId')],
      },
    }).overrideLogicalId('AgentSpace');

    // AWS puts its own `aws:scn:` tag on every instance.
    new cdk.CfnResource(this, 'SupplyChain', {
      type: 'AWS::SCN::Instance',
      properties: { InstanceName: name, Tags: tags },
    }).overrideLogicalId('SupplyChain');

    this.addPartnership(name, tags);
    this.addComponentTypes(name, phase);
    this.addFeatureGroup(name, phase);
  }

  /** One action per update, which the handler of a group with a TTL reports as failed. */
  private addFeatureGroup(name: string, phase: string): void {
    const features = phase === 'before' ? ['id', 'ts'] : ['id', 'ts', 'added'];
    new cdk.CfnResource(this, 'FeatureGroup', {
      type: 'AWS::SageMaker::FeatureGroup',
      properties: {
        FeatureGroupName: name,
        RecordIdentifierFeatureName: 'id',
        EventTimeFeatureName: 'ts',
        FeatureDefinitions: features.map((feature) => ({ FeatureName: feature, FeatureType: 'String' })),
        OnlineStoreConfig: { EnableOnlineStore: true, TtlDuration: { Unit: 'Days', Value: 1 } },
        ...(phase === 'untagged' && {
          ThroughputConfig: {
            ThroughputMode: 'Provisioned',
            ProvisionedReadCapacityUnits: 1,
            ProvisionedWriteCapacityUnits: 1,
          },
        }),
      },
    }).overrideLogicalId('FeatureGroup');
  }

  /** Only inbound options are declared; the read model adds an outbound half its update refuses. */
  private addPartnership(name: string, tags: cdk.CfnTag[] | undefined): void {
    const bucket = new s3.Bucket(this, 'EdiBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      eventBridgeEnabled: true,
    });
    bucket.grantReadWrite(new iam.ServicePrincipal('b2bi.amazonaws.com'));
    bucket.addToResourcePolicy(
      new iam.PolicyStatement({
        principals: [new iam.ServicePrincipal('b2bi.amazonaws.com')],
        actions: ['s3:GetBucketNotification', 's3:PutBucketNotification'],
        resources: [bucket.bucketArn],
      })
    );
    const x12 = { TransactionSet: 'X12_856', Version: 'VERSION_4010' };
    const transformer = new cdk.CfnResource(this, 'EdiTransformer', {
      type: 'AWS::B2BI::Transformer',
      properties: {
        Name: name,
        Status: 'active',
        InputConversion: { FromFormat: 'X12', FormatOptions: { X12: x12 } },
        Mapping: { TemplateLanguage: 'JSONATA', Template: '$' },
      },
    });
    const capability = new cdk.CfnResource(this, 'EdiCapability', {
      type: 'AWS::B2BI::Capability',
      properties: {
        Name: name,
        Type: 'edi',
        Configuration: {
          Edi: {
            Type: { X12Details: x12 },
            InputLocation: { BucketName: bucket.bucketName, Key: 'in/' },
            OutputLocation: { BucketName: bucket.bucketName, Key: 'out/' },
            TransformerId: transformer.getAtt('TransformerId'),
          },
        },
      },
    });
    capability.node.addDependency(bucket.policy!);
    const profile = new cdk.CfnResource(this, 'EdiProfile', {
      type: 'AWS::B2BI::Profile',
      properties: {
        Name: name,
        BusinessName: 'cdkd integ',
        Phone: '+15555550100',
        Logging: 'DISABLED',
      },
    });
    const all = 'GENERATE_ALL_SEGMENTS';
    new cdk.CfnResource(this, 'Partnership', {
      type: 'AWS::B2BI::Partnership',
      properties: {
        Name: name,
        ProfileId: profile.getAtt('ProfileId'),
        Email: 'nobody@example.com',
        Capabilities: [capability.getAtt('CapabilityId')],
        CapabilityOptions: {
          InboundEdi: {
            X12: {
              AcknowledgmentOptions: { FunctionalAcknowledgment: all, TechnicalAcknowledgment: all },
            },
          },
        },
        Tags: tags,
      },
    }).overrideLogicalId('Partnership');
  }

  /** The child's read model repeats every definition it inherits, and an update may not. */
  private addComponentTypes(name: string, phase: string): void {
    const bucket = new s3.Bucket(this, 'TwinBucket', { removalPolicy: cdk.RemovalPolicy.DESTROY });
    const role = new iam.Role(this, 'TwinRole', {
      assumedBy: new iam.ServicePrincipal('iottwinmaker.amazonaws.com'),
    });
    bucket.grantReadWrite(role);
    const workspace = new cdk.CfnResource(this, 'TwinWorkspace', {
      type: 'AWS::IoTTwinMaker::Workspace',
      properties: { WorkspaceId: name, Role: role.roleArn, S3Location: bucket.bucketArn },
    });
    workspace.overrideLogicalId('TwinWorkspace');
    workspace.node.addDependency(role);
    const text = { DataType: { Type: 'STRING' } };
    const parent = new cdk.CfnResource(this, 'TwinParent', {
      type: 'AWS::IoTTwinMaker::ComponentType',
      properties: {
        WorkspaceId: workspace.ref,
        ComponentTypeId: 'cdkd.parent',
        PropertyDefinitions: { inherited: text },
        PropertyGroups: { inheritedGroup: { GroupType: 'TABULAR', PropertyNames: ['inherited'] } },
      },
    });
    const child = new cdk.CfnResource(this, 'TwinChild', {
      type: 'AWS::IoTTwinMaker::ComponentType',
      properties: {
        WorkspaceId: workspace.ref,
        ComponentTypeId: 'cdkd.child',
        Description: phase,
        PropertyDefinitions: { own: text },
        ExtendsFrom: phase === 'untagged' ? undefined : ['cdkd.parent'],
      },
    });
    child.addDependency(parent);
    // Only its tags change, while an entity uses it.
    const used = new cdk.CfnResource(this, 'TwinUsed', {
      type: 'AWS::IoTTwinMaker::ComponentType',
      properties: {
        WorkspaceId: workspace.ref,
        ComponentTypeId: 'cdkd.used',
        PropertyDefinitions: { own: { ...text, DefaultValue: { StringValue: 'x' } } },
        Tags: phase === 'untagged' ? undefined : { Probe: phase },
      },
    });
    used.overrideLogicalId('TwinUsed');
    const entity = new cdk.CfnResource(this, 'TwinEntity', {
      type: 'AWS::IoTTwinMaker::Entity',
      properties: {
        WorkspaceId: workspace.ref,
        EntityName: 'uses-cdkd-used',
        Components: { c: { ComponentTypeId: 'cdkd.used' } },
      },
    });
    entity.addDependency(used);
  }
}
