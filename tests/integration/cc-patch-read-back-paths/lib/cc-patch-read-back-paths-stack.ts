import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as appsync from 'aws-cdk-lib/aws-appsync';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as events from 'aws-cdk-lib/aws-events';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';

/**
 * Integ probe for Cloud Control update patches that must not reach a path AWS
 * refuses to see touched (go-to-k/cdkd#8046, go-to-k/cdkd#8048). All three
 * types have no SDK provider, so every update goes through Cloud Control.
 *
 * - `ApcPolicy` (#8046): an `AWS::Events::EventBusPolicy` in the
 *   Action / Principal / Condition form. Cloud Control's read model spells it
 *   as `Statement`, so every update of this form failed with "A Statement
 *   parameter can't be combined with Action, Principal, and Condition
 *   parameters". Phase 2 changes the condition's value. The principal is `*`
 *   (AWS requires it beside a condition), scoped by a placeholder org id
 *   (well-formed, so not provably unused). The bus has no rules, so an event
 *   put on it during the run reaches nothing, and destroy removes the grant.
 * - `Fn` (#8046): an `AWS::AppSync::FunctionConfiguration` whose code is an
 *   S3 asset (`CodeS3Location`, CDK's `Code.fromAsset` shape). The read model
 *   holds the inline `Code`, so every update failed with "Cannot set both the
 *   Code and the CodeS3Location.". Phase 2 changes the code.
 * - `CfFn` (#8048): an `AWS::CloudFront::Function` declaring the read-only
 *   `FunctionMetadata.FunctionARN`. Phase 2 removes it, which Cloud Control
 *   refused ("readOnlyProperties [/properties/FunctionMetadata/FunctionARN]
 *   cannot be updated") where CloudFormation ignores it.
 *
 * covers: AWS::Events::EventBus
 * covers: AWS::Events::EventBusPolicy
 * covers: AWS::AppSync::GraphQLApi
 * covers: AWS::AppSync::DataSource
 * covers: AWS::AppSync::FunctionConfiguration
 * covers: AWS::CloudFront::Function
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
    // The code file is written at synth time: `*.js` is not committed under
    // tests/integration. Its content (and so the asset hash) moves with the phase.
    // It lives in the (gitignored) cloud assembly dir, so no temp dir is left behind.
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

    new cdk.CfnOutput(this, 'ApiId', { value: api.attrApiId });
    new cdk.CfnOutput(this, 'FunctionId', { value: fn.attrFunctionId });
  }
}
