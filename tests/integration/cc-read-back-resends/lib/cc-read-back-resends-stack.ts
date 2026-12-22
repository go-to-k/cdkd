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
  }
}
