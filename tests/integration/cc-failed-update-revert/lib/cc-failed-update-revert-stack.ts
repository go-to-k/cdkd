import * as cdk from 'aws-cdk-lib';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * go-to-k/cdkd#8642: a Cloud Control update whose handler fails part-way.
 *
 * Both triggers are VALUE changes, never removals, so no top-level removal
 * ledger row can refuse them before the send.
 *
 * - `S` (`AWS::SNS::Subscription`): v1 declares `FilterPolicy: {a: [b]}` and
 *   `FilterPolicyScope: MessageBody`; `sub-v2` changes the policy to a nested
 *   one (valid under MessageBody) and the scope to `MessageAttributes`, which
 *   rejects a nested policy. The handler applies the policy and fails on the
 *   scope (measured, us-east-1), so the automatic rollback must put the v1
 *   filter back.
 * - `M` (`AWS::ApiGateway::Method`): v1 is a Cognito-authorized `GET /`;
 *   `meth-v2` changes `AuthorizationType` to `CUSTOM` beside the Cognito
 *   authorizer. The handler deletes the method and fails to put it back with
 *   `InvalidRequest` (measured, us-east-1), so the rollback must re-create it
 *   from the record.
 *
 * `CDKD_TEST_PHASE`: unset (v1) | `sub-v2` | `meth-v2`. L1 constructs, so the
 * template carries exactly these keys. Fixed logical ids: verify.sh reads the
 * records and greps the lines by them.
 */
export class CcFailedUpdateRevertStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const phase = process.env['CDKD_TEST_PHASE'] ?? '';

    const topic = new sns.CfnTopic(this, 'Topic', {});
    topic.overrideLogicalId('Topic');
    const queue = new sqs.CfnQueue(this, 'Queue', {});
    queue.overrideLogicalId('Queue');
    const sub = new sns.CfnSubscription(this, 'S', {
      topicArn: topic.ref,
      protocol: 'sqs',
      endpoint: queue.attrArn,
      ...(phase === 'sub-v2'
        ? { filterPolicy: { a: { b: ['c'] } }, filterPolicyScope: 'MessageAttributes' }
        : { filterPolicy: { a: ['b'] }, filterPolicyScope: 'MessageBody' }),
    });
    sub.overrideLogicalId('S');

    const api = new apigateway.CfnRestApi(this, 'Api', { name: `${this.stackName}-api` });
    api.overrideLogicalId('Api');
    const pool = new cognito.CfnUserPool(this, 'Pool', {});
    pool.overrideLogicalId('Pool');
    const auth = new apigateway.CfnAuthorizer(this, 'Auth', {
      restApiId: api.ref,
      name: 'cdkd-8642-cognito',
      type: 'COGNITO_USER_POOLS',
      identitySource: 'method.request.header.Authorization',
      providerArns: [pool.attrArn],
    });
    auth.overrideLogicalId('Auth');
    const method = new apigateway.CfnMethod(this, 'M', {
      restApiId: api.ref,
      resourceId: api.attrRootResourceId,
      httpMethod: 'GET',
      authorizationType: phase === 'meth-v2' ? 'CUSTOM' : 'COGNITO_USER_POOLS',
      authorizerId: auth.ref,
      integration: {
        type: 'MOCK',
        requestTemplates: { 'application/json': '{"statusCode":200}' },
      },
      methodResponses: [{ statusCode: '200' }],
    });
    method.overrideLogicalId('M');
  }
}
