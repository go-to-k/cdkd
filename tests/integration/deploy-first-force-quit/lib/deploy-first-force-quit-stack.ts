import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * Fixture for go-to-k/cdkd#7421: a stack's FIRST deploy must save state.json
 * after each resource, so a force-quit (two SIGINTs, as a cancelled CI job
 * sends) mid-deploy leaves a state `cdkd rollback` can read.
 *
 *   1. `Marker` (SSM parameter) and `Queue` (SQS queue) have no dependencies.
 *   2. `Gate`, a Lambda-backed custom resource depending on both, sleeps 90 s
 *      on `Create`, which is the window verify.sh interrupts in.
 *   3. `After` (SSM parameter) depends on `Gate`, so the interrupted deploy
 *      never reaches it.
 *
 * The handler PUTs its own response to `ResponseURL` (no `cfn-response`
 * module). Every function is auto-named, so its log group falls under the
 * shared `/aws/lambda/<stack>-` sweep.
 */
const GATE_HANDLER = `
const https = require('https');
exports.handler = async (event) => {
  if (event.RequestType === 'Create') {
    // verify.sh waits for this line before it interrupts the deploy.
    console.log('GATE_CREATE_START');
    await new Promise((resolve) => setTimeout(resolve, 90000));
  }
  const body = JSON.stringify({
    Status: 'SUCCESS',
    Reason: 'ok',
    PhysicalResourceId: event.PhysicalResourceId || 'first-force-quit-gate',
    StackId: event.StackId,
    RequestId: event.RequestId,
    LogicalResourceId: event.LogicalResourceId,
    Data: {},
  });
  const url = new URL(event.ResponseURL);
  await new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: url.hostname,
        path: url.pathname + url.search,
        method: 'PUT',
        headers: { 'content-type': '', 'content-length': Buffer.byteLength(body) },
      },
      (res) => {
        res.resume();
        res.on('end', resolve);
      }
    );
    req.on('error', reject);
    req.end(body);
  });
};
`;

export class DeployFirstForceQuitStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add('cdkd:integ-fixture', 'deploy-first-force-quit');

    const marker = new ssm.StringParameter(this, 'Marker', {
      parameterName: `${this.stackName}-marker`,
      stringValue: 'marker',
    });

    const queue = new sqs.Queue(this, 'Queue', {
      queueName: `${this.stackName}-queue`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const gateHandler = new lambda.Function(this, 'GateHandler', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(GATE_HANDLER),
      timeout: cdk.Duration.seconds(150),
    });

    const gate = new cdk.CustomResource(this, 'Gate', {
      serviceToken: gateHandler.functionArn,
      properties: {
        MarkerName: marker.parameterName,
        QueueUrl: queue.queueUrl,
      },
    });
    gate.node.addDependency(marker, queue);

    const after = new ssm.StringParameter(this, 'After', {
      parameterName: `${this.stackName}-after`,
      stringValue: 'after',
    });
    after.node.addDependency(gate);
  }
}
