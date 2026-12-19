import * as cdk from 'aws-cdk-lib';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * go-to-k/cdkd#8642: a Cloud Control update whose handler fails part-way.
 *
 * - `S` (`AWS::SNS::Subscription`): v1 declares `FilterPolicy` and
 *   `FilterPolicyScope: MessageBody`; `sub-v2` removes both. The handler
 *   applies the `FilterPolicy` removal and fails on `FilterPolicyScope`
 *   (measured), so the automatic rollback must put the filter back.
 * - `M` (`AWS::ApiGateway::Method`): v1 is a Cognito-authorized `GET /`;
 *   `meth-v2` removes `AuthorizerId` and keeps `AuthorizationType`. The
 *   handler deletes the method and fails to put it back (measured), so the
 *   automatic rollback must re-create it from the record.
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
      ...(phase !== 'sub-v2' && {
        filterPolicy: { a: ['b'] },
        filterPolicyScope: 'MessageBody',
      }),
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
      authorizationType: 'COGNITO_USER_POOLS',
      ...(phase !== 'meth-v2' && { authorizerId: auth.ref }),
      integration: {
        type: 'MOCK',
        requestTemplates: { 'application/json': '{"statusCode":200}' },
      },
      methodResponses: [{ statusCode: '200' }],
    });
    method.overrideLogicalId('M');
  }
}
