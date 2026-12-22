import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

/**
 * covers: AWS::IAM::Role
 * covers: AWS::IAM::Policy
 * covers: AWS::SSM::Parameter
 */

const QUALIFIER = 'hnb659fds';

export const PRODUCER_STACK = 'CdkdXaccLookupProducer';
export const CONSUMER_STACK = 'CdkdXaccLookupConsumer';
export const SECRET_CONSUMER_STACK = 'CdkdXaccLookupSecretConsumer';
export const DENIED_PRODUCER_STACK = 'CdkdXaccDeniedProducer';
export const DENIED_CONSUMER_STACK = 'CdkdXaccDeniedConsumer';
export const NO_LOOKUP_PRODUCER_STACK = 'CdkdXaccNoLookupProducer';
export const NO_LOOKUP_CONSUMER_STACK = 'CdkdXaccNoLookupConsumer';

/** Must match the role name aws-cdk-lib generates. */
export const READER_ROLE_NAME = `${PRODUCER_STACK}PublishGetStackOutputRole`;
export const PRODUCER_OUTPUT = 'ProducerValue';
export const SECRET_OUTPUT = 'SecretValue';

const PARAM_PREFIX = '/cdkd/cdk-cross-account-lookup-role';
export const PRODUCER_PARAM = `${PARAM_PREFIX}/producer`;
export const SEED_PARAM = `${PARAM_PREFIX}/seed`;
export const CONSUMER_PARAM = `${PARAM_PREFIX}/consumer`;
export const SECRET_CONSUMER_PARAM = `${PARAM_PREFIX}/secret-consumer`;
export const DENIED_PRODUCER_PARAM = `${PARAM_PREFIX}/denied-producer`;
export const DENIED_CONSUMER_PARAM = `${PARAM_PREFIX}/denied-consumer`;
export const NO_LOOKUP_PRODUCER_PARAM = `${PARAM_PREFIX}/no-lookup-producer`;
export const NO_LOOKUP_CONSUMER_PARAM = `${PARAM_PREFIX}/no-lookup-consumer`;

export interface ProducerProps extends cdk.StackProps {
  readonly runToken: string;
}

export class LookupProducerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ProducerProps) {
    super(scope, id, props);
    const account = this.account;
    const region = this.region;

    const value = new ssm.CfnParameter(this, 'ProducerParam', {
      type: 'String',
      name: PRODUCER_PARAM,
      value: `cdk-cross-account-lookup-role ${props.runToken}`,
    });
    // Mirror aws-cdk-lib's role (explicit RoleName, `Fn::Sub` cfn-exec-role trust).
    const role = new iam.CfnRole(this, 'PublishGetStackOutputRole', {
      roleName: READER_ROLE_NAME,
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: {
              AWS: {
                'Fn::Sub': `arn:\${AWS::Partition}:iam::${account}:role/cdk-${QUALIFIER}-cfn-exec-role-${account}-${region}`,
              },
            },
            Action: ['sts:AssumeRole'],
          },
        ],
      },
    });
    new iam.CfnPolicy(this, 'PublishGetStackOutputPolicy', {
      policyName: `${PRODUCER_STACK}PublishGetStackOutputPolicy`,
      roles: [role.ref],
      policyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Action: 'cloudformation:DescribeStacks',
            Resource: cdk.Fn.join('', [
              'arn:',
              cdk.Aws.PARTITION,
              `:cloudformation:${region}:${account}:stack/${PRODUCER_STACK}/*`,
            ]),
          },
        ],
      },
    });

    new cdk.CfnOutput(this, PRODUCER_OUTPUT, { value: value.attrValue });
    // Must be `ssm-secure:` so state keeps the expression; a plain `ssm:` reference is stored as a
    // resolved literal.
    new cdk.CfnOutput(this, SECRET_OUTPUT, { value: `{{resolve:ssm-secure:${SEED_PARAM}}}` });
  }
}

/** Must match the RoleArn aws-cdk-lib writes without `@aws-cdk/core:enablePartitionLiterals`. */
function generatedRoleArn(account: string): string {
  return cdk.Fn.join('', ['arn:', cdk.Aws.PARTITION, `:iam::${account}:role/${READER_ROLE_NAME}`]);
}

export interface ConsumerProps extends cdk.StackProps {
  readonly paramName: string;
  readonly outputName: string;
}

export class LookupConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ConsumerProps) {
    super(scope, id, props);
    new ssm.CfnParameter(this, 'ConsumerParam', {
      type: 'String',
      name: props.paramName,
      value: cdk.Fn.getStackOutput(
        PRODUCER_STACK,
        props.outputName,
        this.region,
        generatedRoleArn(this.account)
      ),
    });
  }
}

export interface RealPairProps {
  readonly producerId: string;
  readonly consumerId: string;
  readonly producerParam: string;
  readonly consumerParam: string;
  readonly producerEnv: cdk.Environment;
  readonly consumerEnv: cdk.Environment;
  readonly producerSynthesizer?: cdk.IStackSynthesizer;
}

export function addRealGeneratedPair(app: cdk.App, props: RealPairProps): void {
  const producer = new cdk.Stack(app, props.producerId, {
    env: props.producerEnv,
    ...(props.producerSynthesizer ? { synthesizer: props.producerSynthesizer } : {}),
  });
  const value = new ssm.CfnParameter(producer, 'ProducerParam', {
    type: 'String',
    name: props.producerParam,
    value: 'never-deployed',
  });
  const consumer = new cdk.Stack(app, props.consumerId, { env: props.consumerEnv });
  new ssm.CfnParameter(consumer, 'ConsumerParam', {
    type: 'String',
    name: props.consumerParam,
    value: value.attrValue,
  });
}
