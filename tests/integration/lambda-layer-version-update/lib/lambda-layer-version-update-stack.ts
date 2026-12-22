import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export class LambdaLayerVersionUpdateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const version = process.env.CDKD_TEST_UPDATE === 'true' ? 'v2' : 'v1';
    const assetRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cdkd-integ-layer-'));
    const layerDir = path.join(assetRoot, 'layer');
    fs.mkdirSync(path.join(layerDir, 'nodejs'), { recursive: true });
    fs.writeFileSync(
      path.join(layerDir, 'nodejs', 'shared.js'),
      `module.exports = { version: '${version}' };\n`
    );

    const layer = new lambda.LayerVersion(this, 'Layer', {
      layerVersionName: 'cdkd-layer-version-update-test',
      code: lambda.Code.fromAsset(layerDir),
      compatibleRuntimes: [lambda.Runtime.NODEJS_20_X],
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    layer.addPermission('Acct', { accountId: cdk.Aws.ACCOUNT_ID });

    const fn = new lambda.Function(this, 'Fn', {
      functionName: 'cdkd-layer-version-update-test-fn',
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      layers: [layer],
      code: lambda.Code.fromInline(
        "const s = require('/opt/nodejs/shared.js'); exports.handler = async () => ({ v: s.version });"
      ),
    });

    const refBucketName = process.env.CDKD_TEST_REF_BUCKET;
    if (!refBucketName) {
      throw new Error('CDKD_TEST_REF_BUCKET is required; verify.sh creates the bucket and sets it');
    }
    const refBucket = s3.Bucket.fromBucketName(this, 'RefBucket', refBucketName);
    const refLayer = new lambda.LayerVersion(this, 'RefLayer', {
      layerVersionName: 'cdkd-layer-version-update-test-ref',
      code: lambda.Code.fromBucket(refBucket, `layer-${version}.zip`),
      compatibleRuntimes: [lambda.Runtime.NODEJS_20_X],
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    (refLayer.node.defaultChild as lambda.CfnLayerVersion).addPropertyOverride(
      'Content.S3ObjectStorageMode',
      'REFERENCE'
    );

    const fnDir = path.join(assetRoot, 'fn');
    fs.mkdirSync(fnDir);
    fs.writeFileSync(
      path.join(fnDir, 'index.js'),
      `exports.handler = async () => ({ v: '${version}' });\n`
    );
    const refFnRemoval = process.env.CDKD_TEST_REMOVAL === 'true';
    const refFn = new lambda.Function(this, 'RefFn', {
      functionName: 'cdkd-layer-version-update-test-ref-fn',
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromBucket(refBucket, refFnRemoval ? 'fn-v3.zip' : `fn-${version}.zip`),
    });
    if (!refFnRemoval) {
      (refFn.node.defaultChild as lambda.CfnFunction).addPropertyOverride(
        'Code.S3ObjectStorageMode',
        'REFERENCE'
      );
    }
    new lambda.Function(this, 'CopyFn', {
      functionName: 'cdkd-layer-version-update-test-copy-fn',
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(fnDir),
    });

    new lambda.Function(this, 'OrderFn', {
      functionName: 'cdkd-layer-version-update-test-order-fn',
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      layers: [layer, refLayer],
      code: lambda.Code.fromInline('exports.handler = async () => ({});'),
    });

    new cdk.CfnOutput(this, 'FnName', { value: fn.functionName });
    new cdk.CfnOutput(this, 'LayerArn', { value: layer.layerVersionArn });
  }
}
