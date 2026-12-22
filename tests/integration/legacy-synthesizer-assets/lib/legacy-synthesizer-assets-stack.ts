import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** covers: AWS::Lambda::Function */
export class LegacySynthesizerAssetsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const v = process.env.CDKD_TEST_UPDATE === 'true' ? 'v2' : 'v1';

    const data = new s3assets.Asset(this, 'Data', {
      path: path.join(__dirname, `../data/data-${v}.txt`),
    });

    const fn = new lambda.Function(this, 'Handler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, `../lambda-${v}`)),
      timeout: cdk.Duration.seconds(30),
      environment: { DATA_URL: data.s3ObjectUrl },
    });
    data.grantRead(fn);

    new cdk.CfnOutput(this, 'FunctionName', { value: fn.functionName });
  }
}
