import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

export const PRODUCER_STACK_NAME = 'CdkdGsoProducer';
export const PRODUCER_REGION = 'us-west-2';
export const CONSUMER_REGION = 'us-east-1';
export const PRODUCER_OUTPUT_NAME = 'ProducerArn';
const PRODUCER_PARAM_NAME = '/cdkd/getstackoutput-crossregion/producer';
const CONSUMER_PARAM_NAME = '/cdkd/getstackoutput-crossregion/consumer';

/**
 * verify.sh seeds these secrets before any deploy: same name in both regions, different values;
 * the suffix keeps each run's queue names unique.
 */
export function gso4847SecretNames(scope: Construct): {
  main: string;
  pre: string;
  rot: string;
  iam: string;
} {
  const suffix = (scope.node.tryGetContext('gso4847Suffix') as string | undefined) ?? 'local';
  return {
    main: `cdkd-gso-4847-${suffix}`,
    pre: `cdkd-gso-4847-pre-${suffix}`,
    rot: `cdkd-gso-4847-rot-${suffix}`,
    iam: `cdkd-gso-4847-iam-${suffix}`,
  };
}

export const GSO_4879_POLICY_NAME = 'cdkd-gso-4879-inline';
const queueNameRef = (secretName: string): string =>
  `{{resolve:secretsmanager:${secretName}:SecretString:queue}}`;

function queueNamedFromProducer(scope: Construct, id: string, outputName: string): sqs.CfnQueue {
  const queue = new sqs.CfnQueue(scope, id);
  queue.addPropertyOverride('QueueName', {
    'Fn::GetStackOutput': {
      StackName: PRODUCER_STACK_NAME,
      OutputName: outputName,
      Region: PRODUCER_REGION,
    },
  });
  return queue;
}

export class GsoProducerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const producer = new ssm.StringParameter(this, 'ProducerProbe', {
      parameterName: PRODUCER_PARAM_NAME,
      stringValue: 'producer-value (cross-region gso fixture)',
      description: 'Created by tests/integration/getstackoutput-crossregion (producer, us-west-2)',
    });

    new cdk.CfnOutput(this, PRODUCER_OUTPUT_NAME, {
      value: producer.parameterArn,
      description: 'ARN of the producer SSM parameter — consumed cross-region via Fn::GetStackOutput',
    });

    const names = gso4847SecretNames(this);
    new cdk.CfnOutput(this, 'QueueName', { value: queueNameRef(names.main) });
    new cdk.CfnOutput(this, 'QueueNamePre', { value: queueNameRef(names.pre) });
    new cdk.CfnOutput(this, 'QueueNameRot', { value: queueNameRef(names.rot) });
    new cdk.CfnOutput(this, 'RoleName4879', {
      value: `{{resolve:secretsmanager:${names.iam}:SecretString:role}}`,
    });
  }
}

export class GsoConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const consumer = new ssm.CfnParameter(this, 'ConsumerProbe', {
      type: 'String',
      name: CONSUMER_PARAM_NAME,
      value: 'placeholder-replaced-at-deploy-time',
      description: "Consumer probe — reads producer's ARN cross-region via Fn::GetStackOutput",
    });

    consumer.addPropertyOverride('Value', {
      'Fn::GetStackOutput': {
        StackName: PRODUCER_STACK_NAME,
        OutputName: PRODUCER_OUTPUT_NAME,
        Region: PRODUCER_REGION,
      },
    });

    // The reader of `Queue.Arn` must arrive in a later deploy, so it reads the recorded attribute
    // while the queue is NO_CHANGE.
    const queue = queueNamedFromProducer(this, 'Queue', 'QueueName');
    const revision = this.node.tryGetContext('gso4847Reader') as string | undefined;
    if (revision !== undefined) {
      const reader = new ssm.CfnParameter(this, 'QueueArnReader', {
        type: 'String',
        name: '/cdkd/getstackoutput-crossregion/reader',
        value: queue.attrArn,
        description: `reader rev ${revision}`,
      });
      if (this.node.tryGetContext('gso4847Fail') === '1') {
        const failing = new ssm.CfnParameter(this, 'FailProbe', {
          type: 'String',
          name: '/cdkd/getstackoutput-crossregion/fail-probe',
          value: 'does-not-match',
          allowedPattern: '^never$',
        });
        failing.addDependency(reader);
      }
    }
  }
}

export class GsoConsumerPreStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const still = queueNamedFromProducer(this, 'QueueStill', 'QueueNamePre');
    const rotated = queueNamedFromProducer(this, 'QueueRotated', 'QueueNameRot');
    if (this.node.tryGetContext('gso4847PreReaders') === '1') {
      new ssm.CfnParameter(this, 'QueueStillReader', {
        type: 'String',
        name: '/cdkd/getstackoutput-crossregion/reader-pre',
        value: still.attrArn,
      });
      new cdk.CfnOutput(this, 'RotatedArn', { value: rotated.attrArn });
    }
  }
}

/** Kept in its own stack so the main consumer's drift and scrub phases are unaffected. */
export class GsoConsumer4879Stack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const policy = new iam.CfnPolicy(this, 'Policy4879', {
      policyName: GSO_4879_POLICY_NAME,
      policyDocument: {
        Version: '2012-10-17',
        Statement: [{ Effect: 'Allow', Action: 'logs:DescribeLogGroups', Resource: '*' }],
      },
    });
    policy.addPropertyOverride('Roles', [
      {
        'Fn::GetStackOutput': {
          StackName: PRODUCER_STACK_NAME,
          OutputName: 'RoleName4879',
          Region: PRODUCER_REGION,
        },
      },
    ]);
  }
}

export const GSO_4887_POLICY_NAME = 'cdkd-gso-4887-inline';

/**
 * The role name must arrive through a parameter, so the child's own state records no cross-region
 * read.
 */
class Gso4887Child extends cdk.NestedStack {
  constructor(scope: Construct, id: string, props?: cdk.NestedStackProps) {
    super(scope, id, props);
    // verify.sh destroys the `<parent>~Child` state key, so the logical id must stay `Child`.
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('Child');
    const roleName = new cdk.CfnParameter(this, 'RoleName', { type: 'String' });
    roleName.overrideLogicalId('RoleName');
    new iam.CfnPolicy(this, 'Policy4887', {
      policyName: GSO_4887_POLICY_NAME,
      policyDocument: {
        Version: '2012-10-17',
        Statement: [{ Effect: 'Allow', Action: 'logs:DescribeLogGroups', Resource: '*' }],
      },
      roles: [roleName.valueAsString],
    }).overrideLogicalId('Policy4887');
  }
}

export class GsoNested4887Stack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const child = new Gso4887Child(this, 'Child');
    (child.nestedStackResource as cdk.CfnResource).addPropertyOverride('Parameters.RoleName', {
      'Fn::GetStackOutput': {
        StackName: PRODUCER_STACK_NAME,
        OutputName: 'RoleName4879',
        Region: PRODUCER_REGION,
      },
    });
  }
}
