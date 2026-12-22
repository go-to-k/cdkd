import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export class S3AssetDeployStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const configAsset = new s3assets.Asset(this, 'ConfigAsset', {
      path: path.join(__dirname, '../asset-data'),
    });

    const mode = process.env['CDKD_TEST_UPDATE'];
    const masked = mode === 'masked' || mode === 'masked-update';
    const rotate = mode === 'masked-update';
    const probe = masked ? new cdk.CfnParameter(this, rotate ? 'ProbeB' : 'ProbeA', {
      type: 'String', noEcho: true, default: rotate ? 'probe-value-b' : 'probe-value-a',
    }) : undefined;

    const fn = new lambda.Function(this, 'AssetHandler', {
      runtime: lambda.Runtime.PYTHON_3_12,
      code: lambda.Code.fromAsset(
        path.join(__dirname, mode === 'code' || masked ? '../lambda-v2' : '../lambda')
      ),
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(30),
      environment: {
        CONFIG_BUCKET: configAsset.s3BucketName,
        CONFIG_KEY: configAsset.s3ObjectKey,
        ...(probe && { MODE: rotate ? 'next' : 'initial', TOKEN: probe.valueAsString }),
      },
    });

    configAsset.grantRead(fn);

    new cdk.CfnOutput(this, 'FunctionName', {
      value: fn.functionName,
    });
    new cdk.CfnOutput(this, 'ConfigBucket', {
      value: configAsset.s3BucketName,
    });
    new cdk.CfnOutput(this, 'ConfigKey', {
      value: configAsset.s3ObjectKey,
    });
  }
}
