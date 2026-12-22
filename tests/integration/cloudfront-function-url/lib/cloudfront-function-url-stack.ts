import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';

export class CloudFrontFunctionUrlStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isRemoval = process.env.CDKD_TEST_REMOVAL === 'true';

    const fn = new lambda.Function(this, 'Handler', {
      runtime: lambda.Runtime.PYTHON_3_12,
      code: lambda.Code.fromInline(`
def handler(event, context):
    return {
        "statusCode": 200,
        "headers": {
            "Content-Type": "application/json"
        },
        "body": '{"message": "Hello from Lambda Function URL behind CloudFront!"}'
    }
`),
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(10),
    });

    const fnUrl = fn.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.NONE,
      ...(isRemoval
        ? {}
        : {
            invokeMode: lambda.InvokeMode.RESPONSE_STREAM,
            cors: {
              allowedOrigins: ['https://example.com'],
              maxAge: cdk.Duration.seconds(5),
            },
          }),
    });

    // lambda:InvokeFunction takes InvokedViaFunctionUrl and rejects FunctionUrlAuthType;
    // lambda:InvokeFunctionUrl is the reverse.
    new lambda.CfnPermission(this, 'ExplicitFnUrlPermission', {
      action: 'lambda:InvokeFunction',
      principal: '*',
      functionName: fn.functionName,
      invokedViaFunctionUrl: true,
    });

    const distribution = new cloudfront.Distribution(this, 'Distribution', {
      defaultBehavior: {
        origin: new origins.FunctionUrlOrigin(fnUrl),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      },
    });

    new cdk.CfnOutput(this, 'DistributionDomainName', {
      value: distribution.distributionDomainName,
      description: 'CloudFront Distribution domain name',
    });

    new cdk.CfnOutput(this, 'FunctionUrl', {
      value: fnUrl.url,
      description: 'Lambda Function URL',
    });

    new cdk.CfnOutput(this, 'FunctionName', {
      value: fn.functionName,
      description: 'Lambda function name',
    });
  }
}
