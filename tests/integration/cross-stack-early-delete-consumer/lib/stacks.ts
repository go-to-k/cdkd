import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

/**
 * covers: AWS::Lambda::Alias
 * covers: AWS::Lambda::Version
 */
export class ProducerStack extends cdk.Stack {
  readonly alias: lambda.Alias;
  constructor(scope: Construct, id: string, props: cdk.StackProps & { updated: boolean }) {
    super(scope, id, props);
    const fn = new lambda.Function(this, 'Fn', {
      functionName: `cdkd-integ-xs-early-del-${props.updated ? 'v2' : 'v1'}`,
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => "ok";'),
    });
    this.alias = new lambda.Alias(this, 'Live', { aliasName: 'live', version: fn.currentVersion });
  }
}

/**
 * The queue's over-14-day MessageRetentionPeriod is deliberate: AWS refuses it, forcing a
 * rollback.
 * covers: AWS::Lambda::Function
 * covers: AWS::CloudFormation::Stack
 */
export class ConsumerStack extends cdk.Stack {
  constructor(
    scope: Construct,
    id: string,
    props: cdk.StackProps & { alias: lambda.Alias; fail: boolean; nested: boolean }
  ) {
    super(scope, id, props);
    // Nested, only the child's template names the import.
    const scoped = props.nested ? new cdk.NestedStack(this, 'Kid') : this;
    const fn = new lambda.Function(scoped, 'Fn', {
      functionName: 'cdkd-integ-xs-early-del-cons',
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => ({});'),
      environment: { ALIAS_ARN: props.alias.functionArn },
    });
    if (props.fail) {
      new sqs.CfnQueue(this, 'Boom', {
        queueName: 'cdkd-integ-xs-early-del-boom',
        messageRetentionPeriod: 9999999,
      }).node.addDependency(props.nested ? scoped : fn);
    }
  }
}
