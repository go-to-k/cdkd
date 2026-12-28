import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as cr from 'aws-cdk-lib/custom-resources';
import type { Construct } from 'constructs';

/**
 * go-to-k/cdkd#8605: resources another cdkd stack writes into.
 *
 * `CDKD_TEST_UPDATE` tokens (monotonic): `prod` changes the producer's own
 * role and group, so its deploy re-captures their drift baselines with the
 * consumer's members in them; `cons` makes the consumer change its grant's
 * document and drop its CIDR ingress rule. go-to-k/cdkd#8941: `secret` adds a
 * consumer rule whose address is the secret `CDKD_TEST_RULE_SECRET` names, and
 * `prod2` then changes the producer's group so its deploy captures it again.
 * go-to-k/cdkd#9522, #9523: the consumer's custom resource sets two attributes of a queue
 * in a stack holding no type a sibling resource writes into. go-to-k/cdkd#9569: another one
 * lists queues by a longer name that starts with the plain queue's.
 */
const modes = (): string[] => (process.env.CDKD_TEST_UPDATE ?? '').split(',');

export class DriftCrossStackWritersProdStack extends cdk.Stack {
  readonly role: iam.Role;
  readonly vpc: ec2.Vpc;
  readonly appSg: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const v2 = modes().includes('prod');
    this.role = new iam.Role(this, 'SharedRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      maxSessionDuration: cdk.Duration.hours(v2 ? 2 : 1),
    });
    this.role.addToPolicy(new iam.PolicyStatement({ actions: ['sqs:ListQueues'], resources: ['*'] }));
    this.vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ name: 'pub', subnetType: ec2.SubnetType.PUBLIC }],
    });
    const ownPort = modes().includes('prod2') ? 8081 : v2 ? 8080 : 80;
    this.appSg = new ec2.SecurityGroup(this, 'AppSg', { vpc: this.vpc, description: 'producer group' });
    this.appSg.addIngressRule(ec2.Peer.ipv4('10.0.0.0/16'), ec2.Port.tcp(ownPort), 'producer own');
  }
}

export class DriftCrossStackWritersQueueStack extends cdk.Stack {
  readonly queue: sqs.Queue;
  readonly plainQueue: sqs.Queue;

  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    this.queue = new sqs.Queue(this, 'SharedQueue', {
      visibilityTimeout: cdk.Duration.seconds(30),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    this.plainQueue = new sqs.Queue(this, 'PlainQueue', { removalPolicy: cdk.RemovalPolicy.DESTROY });
  }
}

export interface ConsProps extends cdk.StackProps {
  sharedQueue: sqs.IQueue;
  plainQueue: sqs.IQueue;
  role: iam.IRole;
  vpc: ec2.IVpc;
  appSg: ec2.ISecurityGroup;
}

export class DriftCrossStackWritersConsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ConsProps) {
    super(scope, id, props);
    const v2 = modes().includes('cons');
    const queue = new sqs.Queue(this, 'WorkQueue', { removalPolicy: cdk.RemovalPolicy.DESTROY });
    // The role imported by ARN: its grant is an AWS::IAM::Policy in THIS stack.
    const imported = iam.Role.fromRoleArn(this, 'ImportedRole', props.role.roleArn);
    queue.grantConsumeMessages(imported);
    if (v2) queue.grantSendMessages(imported);
    new iam.ManagedPolicy(this, 'ConsManaged', {
      roles: [imported],
      statements: [new iam.PolicyStatement({ actions: ['sqs:GetQueueUrl'], resources: [queue.queueArn] })],
    });
    const clientSg = new ec2.SecurityGroup(this, 'ClientSg', { vpc: props.vpc, description: 'consumer group' });
    new ec2.CfnSecurityGroupIngress(this, 'PeerIngress', {
      groupId: props.appSg.securityGroupId,
      ipProtocol: 'tcp',
      fromPort: 443,
      toPort: 443,
      sourceSecurityGroupId: clientSg.securityGroupId,
      description: 'from consumer',
    });
    if (modes().includes('secret')) {
      new ec2.CfnSecurityGroupIngress(this, 'SecretIngress', {
        groupId: props.appSg.securityGroupId,
        ipProtocol: 'tcp',
        fromPort: 8443,
        toPort: 8443,
        cidrIp: `{{resolve:secretsmanager:${process.env.CDKD_TEST_RULE_SECRET ?? 'unset'}:SecretString}}`,
      });
    }
    const setAttributes = {
      service: 'SQS',
      action: 'setQueueAttributes',
      parameters: {
        QueueUrl: props.sharedQueue.queueUrl,
        Attributes: {
          ReceiveMessageWaitTimeSeconds: '10',
          RedriveAllowPolicy: '{"redrivePermission":"denyAll"}',
        },
      },
      physicalResourceId: cr.PhysicalResourceId.of('shared-queue-attributes'),
    };
    new cr.AwsCustomResource(this, 'SetQueueAttributes', {
      onCreate: setAttributes,
      onUpdate: setAttributes,
      policy: cr.AwsCustomResourcePolicy.fromSdkCalls({ resources: [props.sharedQueue.queueArn] }),
      installLatestAwsSdk: false,
    });
    new cr.AwsCustomResource(this, 'ListArchives', {
      onUpdate: {
        service: 'SQS',
        action: 'listQueues',
        parameters: { QueueNamePrefix: `${props.plainQueue.queueName}-archive` },
        physicalResourceId: cr.PhysicalResourceId.of('list-archives'),
        outputPaths: ['NextToken'],
      },
      policy: cr.AwsCustomResourcePolicy.fromSdkCalls({ resources: ['*'] }),
      installLatestAwsSdk: false,
    });
    if (!v2) {
      new ec2.CfnSecurityGroupIngress(this, 'CidrIngress', {
        groupId: props.appSg.securityGroupId,
        ipProtocol: 'tcp',
        fromPort: 5432,
        toPort: 5432,
        cidrIp: '10.1.0.0/16',
        description: 'consumer cidr',
      });
    }
  }
}
