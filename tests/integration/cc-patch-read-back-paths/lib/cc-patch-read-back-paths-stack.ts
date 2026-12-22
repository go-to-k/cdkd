import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as appsync from 'aws-cdk-lib/aws-appsync';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as events from 'aws-cdk-lib/aws-events';
import * as lightsail from 'aws-cdk-lib/aws-lightsail';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';

/**
 * The EventBusPolicy principal `*` is required beside a condition; the placeholder org id scopes
 * it.
 * covers: AWS::Events::EventBus
 * covers: AWS::Events::EventBusPolicy
 * covers: AWS::AppSync::GraphQLApi
 * covers: AWS::AppSync::DataSource
 * covers: AWS::AppSync::FunctionConfiguration
 * covers: AWS::CloudFront::Function
 * covers: AWS::Lightsail::Disk
 * covers: AWS::Lightsail::Instance
 */
export class CcPatchReadBackPathsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const update = process.env.CDKD_TEST_UPDATE === 'true';
    const version = update ? 'ccpatch-v2' : 'ccpatch-v1';

    const bus = new events.CfnEventBus(this, 'Bus', { name: 'cdkd-integ-ccpatch-bus' });
    const policy = new events.CfnEventBusPolicy(this, 'ApcPolicy', {
      eventBusName: bus.ref,
      statementId: 'cdkd-integ-ccpatch-apc',
      action: 'events:PutEvents',
      principal: '*',
      condition: {
        type: 'StringEquals',
        key: 'aws:PrincipalOrgID',
        value: update ? 'o-bcdefghijk' : 'o-abcdefghij',
      },
    });
    policy.addDependency(bus);

    const api = new appsync.CfnGraphQLApi(this, 'Api', {
      name: 'cdkd-integ-ccpatch-api',
      authenticationType: 'AWS_IAM',
    });
    const dataSource = new appsync.CfnDataSource(this, 'NoneSource', {
      apiId: api.attrApiId,
      name: 'ccpatchnone',
      type: 'NONE',
    });
    // `*.js` is not committed under tests/integration, so the code is written at synth time into
    // the gitignored cdk.out.
    const codeDir = join(
      process.env.CDK_OUTDIR ?? fileURLToPath(new URL('../cdk.out', import.meta.url)),
      'ccpatch-code'
    );
    mkdirSync(codeDir, { recursive: true });
    writeFileSync(
      join(codeDir, 'fn.js'),
      `// ${version}\nexport function request(ctx) { return {}; }\nexport function response(ctx) { return ctx.result; }\n`
    );
    const code = new s3assets.Asset(this, 'FnCode', { path: join(codeDir, 'fn.js') });
    const fn = new appsync.CfnFunctionConfiguration(this, 'Fn', {
      apiId: api.attrApiId,
      name: 'ccpatchfn',
      // Declared so drift's baseline holds it for the description revert.
      description: 'cdkd-ccpatch',
      dataSourceName: dataSource.attrName,
      runtime: { name: 'APPSYNC_JS', runtimeVersion: '1.0.0' },
      codeS3Location: code.s3ObjectUrl,
    });
    fn.addDependency(dataSource);

    const cfFnName = 'cdkd-integ-ccpatch-cffn';
    new cloudfront.CfnFunction(this, 'CfFn', {
      name: cfFnName,
      autoPublish: false,
      functionCode: 'function handler(event) { return event.request; }',
      functionConfig: { comment: 'cdkd integ', runtime: 'cloudfront-js-2.0' },
      ...(update
        ? {}
        : {
            functionMetadata: {
              functionArn: `arn:${this.partition}:cloudfront::${this.account}:function/${cfFnName}`,
            },
          }),
    });

    const az = `${this.region}a`;
    const disk = new lightsail.CfnDisk(this, 'LsDisk', {
      diskName: 'cdkd-integ-ccpatch-ls-d',
      sizeInGb: 8,
      availabilityZone: az,
    });
    const instance = new lightsail.CfnInstance(this, 'LsInstance', {
      instanceName: 'cdkd-integ-ccpatch-ls-i',
      blueprintId: 'amazon_linux_2023',
      bundleId: 'nano_ipv6_3_0',
      availabilityZone: az,
      networking: { ports: [{ fromPort: 22, toPort: 22, protocol: 'tcp' }] },
      hardware: {
        disks: [
          {
            diskName: disk.diskName,
            path: '/dev/xvdf',
            ...(update ? { sizeInGb: '16' } : {}),
          },
        ],
      },
    });
    instance.addDependency(disk);

    new cdk.CfnOutput(this, 'ApiId', { value: api.attrApiId });
    new cdk.CfnOutput(this, 'FunctionId', { value: fn.attrFunctionId });
  }
}
