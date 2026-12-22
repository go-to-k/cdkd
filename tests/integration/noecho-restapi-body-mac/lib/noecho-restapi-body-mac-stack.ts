import * as cdk from 'aws-cdk-lib';
import * as apigw from 'aws-cdk-lib/aws-apigateway';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/** covers: AWS::ApiGateway::RestApi */
export class NoechoRestapiBodyMacStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const token = new cdk.CfnParameter(this, 'Token', {
      type: 'String',
      noEcho: true,
      default: process.env['CDKD_TEST_NOECHO_MAC_TOKEN'] ?? 'cdkd-noecho-mac-unset',
    });
    token.overrideLogicalId('Token');
    const queue = new sqs.Queue(this, 'Queue', {
      // Unique per run: SQS refuses a name deleted under 60 s ago.
      queueName: process.env['CDKD_TEST_NOECHO_MAC_QUEUE'] ?? `${this.stackName}-q`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    (queue.node.defaultChild as sqs.CfnQueue).overrideLogicalId('Queue');
    const api = new apigw.CfnRestApi(this, 'Api', {
      name: `${this.stackName}-api`,
      description: process.env['CDKD_TEST_UPDATE'] === 'true' ? 'phase-2' : 'phase-1',
      body: {
        openapi: '3.0.1',
        info: { title: `${this.stackName}-api`, version: '1' },
        paths: {
          '/spec': {
            get: {
              // The NoEcho value and GetAtt must share one masked leaf, so only the input
              // fingerprints can show the Arn moving.
              summary: cdk.Fn.join('|', [token.valueAsString, queue.queueArn]),
              responses: { '200': { description: 'ok' } },
              'x-amazon-apigateway-integration': {
                type: 'mock',
                requestTemplates: { 'application/json': '{"statusCode": 200}' },
                responses: { default: { statusCode: '200' } },
              },
            },
          },
        },
      },
    });
    api.overrideLogicalId('Api');
    new cdk.CfnOutput(this, 'ApiId', { value: api.ref });
  }
}
