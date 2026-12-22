import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as eventschemas from 'aws-cdk-lib/aws-eventschemas';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * Discoverer must have no SDK Provider; unhandled properties are no stable way to force Cloud
 * Control.
 */
export class SdkCcApiCrossrefStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const rawPhase = process.env['CDKD_INTEG_PHASE'] ?? 'base';
    if (!['base', 'seed'].includes(rawPhase)) {
      throw new Error(`Unknown CDKD_INTEG_PHASE '${rawPhase}' (expected base | seed)`);
    }
    const seed = rawPhase === 'seed';

    const execRole = new iam.CfnRole(this, 'ExecRole', {
      roleName: 'cdkd-crossref-exec-role',
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'lambda.amazonaws.com' },
            Action: 'sts:AssumeRole',
          },
        ],
      },
      managedPolicyArns: [
        'arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole',
      ],
    });

    const bus = new events.CfnEventBus(this, 'Bus', {
      name: 'cdkd-crossref-bus',
    });

    const discoverer = new eventschemas.CfnDiscoverer(this, 'Discoverer', {
      sourceArn: bus.attrArn,
      description: cdk.Fn.join('', ['discoverer of ', bus.ref]),
    });

    new ssm.CfnParameter(this, 'DiscovererIdParam', {
      name: '/cdkd/crossref/discoverer-id',
      type: 'String',
      value: discoverer.attrDiscovererId,
    });
    new ssm.CfnParameter(this, 'DiscovererArnParam', {
      name: '/cdkd/crossref/discoverer-arn',
      type: 'String',
      value: discoverer.ref,
    });

    const fn = new lambda.CfnFunction(this, 'CcLambda', {
      functionName: 'cdkd-crossref-fn',
      runtime: 'python3.12',
      handler: 'index.handler',
      role: execRole.attrArn,
      code: {
        zipFile: [
          'def handler(event, context):',
          '    return {"statusCode": 200, "body": "cdkd crossref probe"}',
        ].join('\n'),
      },
      // Not a routing trigger: this property witnesses the `--recreate-via-cc-api` recreate on
      // AWS.
      ...(seed && { runtimeManagementConfig: { updateRuntimeOn: 'FunctionUpdate' } }),
    });

    fn.addDependency(execRole);

    if (seed) {
      new ssm.CfnParameter(this, 'FnArnParam', {
        name: '/cdkd/crossref/fn-arn',
        type: 'String',
        value: fn.attrArn,
      });
    }
  }
}
