import * as cdk from 'aws-cdk-lib';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import {
  CONDITIONAL_EXPORT_NAME,
  CONDITIONAL_PLAIN_VALUE,
  EXPORT_NAME,
  PROMO_QUEUE_ARN_EXPORT_NAME,
  QUEUE_URL_EXPORT_NAME,
  SECRET_JSON_FIELD,
  SECRET_NAME,
  SECRET_PROMO_QUEUE_FIELD,
  SECRET_QUEUE_FIELD,
  TAKEN_CONDITIONAL_DECOY_VALUE,
  TAKEN_CONDITIONAL_EXPORT_NAME,
  integQueueName,
  integSecretPlaintext,
} from './shared.ts';

export class ProducerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const secret = new secretsmanager.Secret(this, 'CrossStackSecret', {
      secretName: SECRET_NAME,
      secretStringValue: cdk.SecretValue.unsafePlainText(
        JSON.stringify({
          [SECRET_JSON_FIELD]: integSecretPlaintext(),
          [SECRET_QUEUE_FIELD]: integQueueName(),
        })
      ),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const queue = new sqs.CfnQueue(this, 'SecretNamedQueue', {
      queueName: cdk.SecretValue.secretsManager(SECRET_NAME, {
        jsonField: SECRET_QUEUE_FIELD,
      }).unsafeUnwrap(),
    });
    queue.overrideLogicalId('SecretNamedQueue');
    queue.addDependency(secret.node.defaultChild as cdk.CfnResource);
    new cdk.CfnOutput(this, 'SecretNamedQueueUrlOutput', {
      value: queue.ref,
      exportName: QUEUE_URL_EXPORT_NAME,
      description: 'The secret-named queue URL, read by the consumer (issue 4819).',
    });

    if (process.env.CSSI_PROMO === 'true') {
      const promoQueue = new sqs.CfnQueue(this, 'PromoQueue', {
        queueName: cdk.SecretValue.secretsManager(SECRET_NAME, {
          jsonField: SECRET_PROMO_QUEUE_FIELD,
        }).unsafeUnwrap(),
        ...(process.env.CSSI_PROMO_FIFO === 'true' && { fifoQueue: true }),
      });
      promoQueue.overrideLogicalId('PromoQueue');
      promoQueue.addDependency(secret.node.defaultChild as cdk.CfnResource);
      new cdk.CfnOutput(this, 'PromoQueueArnOutput', {
        value: promoQueue.attrArn,
        exportName: PROMO_QUEUE_ARN_EXPORT_NAME,
        description: 'The pqueue-named queue ARN, read by the consumer (issue 4852).',
      });
    }

    new cdk.CfnOutput(this, 'CrossStackSecretArnOutput', {
      value: secret.secretArn,
      description: 'ARN of the fixture secret. Non-secret control for the redaction premise.',
    });

    // Literal-false on purpose: the untaken TRUE arm holds a secret expression; the deployed value
    // is plain.
    const useSecretBranch = new cdk.CfnCondition(this, 'CrossStackUseSecretBranch', {
      expression: cdk.Fn.conditionEquals('crossstack-branch-a', 'crossstack-branch-b'),
    });

    new cdk.CfnOutput(this, 'CrossStackConditionalSecretOutput', {
      value: cdk.Fn.conditionIf(
        useSecretBranch.logicalId,
        cdk.SecretValue.secretsManager(SECRET_NAME, {
          jsonField: SECRET_JSON_FIELD,
        }).unsafeUnwrap(),
        CONDITIONAL_PLAIN_VALUE
      ).toString(),
      exportName: CONDITIONAL_EXPORT_NAME,
      description:
        'An Fn::If whose UNTAKEN arm carries a secret expression. The deployed ' +
        'value is the plain branch, so a scan that sees both arms verdicts this ' +
        'export secret-bearing and then refuses over a stored value nothing can ' +
        'turn into an expression (issue 2150).',
    });

    // The secret sits in the SELECTED false arm on purpose: once verify.sh seeds the stored value
    // back to plaintext, scrub of the consumer must refuse.
    new cdk.CfnOutput(this, 'CrossStackConditionalTakenSecretOutput', {
      value: cdk.Fn.conditionIf(
        useSecretBranch.logicalId,
        TAKEN_CONDITIONAL_DECOY_VALUE,
        cdk.SecretValue.secretsManager(SECRET_NAME, {
          jsonField: SECRET_JSON_FIELD,
        }).unsafeUnwrap()
      ).toString(),
      exportName: TAKEN_CONDITIONAL_EXPORT_NAME,
      description:
        'An Fn::If whose TAKEN (false) arm carries a secret expression. The ' +
        'deployed value is the resolved secret, so seeding its stored value ' +
        'back to plaintext must make scrub refuse (issue 2163).',
    });

    new cdk.CfnOutput(this, 'CrossStackSecretPasswordOutput', {
      value: cdk.SecretValue.secretsManager(SECRET_NAME, {
        jsonField: SECRET_JSON_FIELD,
      }).unsafeUnwrap(),
      exportName: EXPORT_NAME,
      description:
        'Secret-bearing export. cdkd persists this REDACTED (as the unresolved ' +
        'dynamic-reference expression) in state and in the exports index, which is ' +
        'what the consumer stack reads back through Fn::ImportValue.',
    });
  }
}
