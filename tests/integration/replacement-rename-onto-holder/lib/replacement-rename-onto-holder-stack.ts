import * as cdk from 'aws-cdk-lib';
import * as backup from 'aws-cdk-lib/aws-backup';
import { Construct } from 'constructs';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * covers: AWS::SQS::Queue, AWS::SNS::Topic, AWS::ECS::Cluster, AWS::ECR::Repository,
 * AWS::ElasticLoadBalancingV2::TargetGroup, AWS::ElasticLoadBalancingV2::LoadBalancer,
 * AWS::EC2::VPC, AWS::EC2::Subnet, AWS::Backup::BackupVault
 */
export class ReplacementRenameOntoHolderStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const queueName = process.env.QUEUE_NAME;
    const topicName = process.env.TOPIC_NAME;
    const clusterName = process.env.CLUSTER_NAME;
    const repoName = process.env.REPO_NAME;
    const targetGroupName = process.env.TG_NAME;
    const loadBalancerName = process.env.LB_NAME;
    if (
      !queueName ||
      !topicName ||
      !clusterName ||
      !repoName ||
      !targetGroupName ||
      !loadBalancerName
    ) {
      throw new Error(
        'QUEUE_NAME, TOPIC_NAME, CLUSTER_NAME, REPO_NAME, TG_NAME and LB_NAME must all be set (verify.sh sets them per phase)'
      );
    }

    const queue = new sqs.CfnQueue(this, 'Queue', { queueName });
    queue.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const topic = new sns.CfnTopic(this, 'Topic', { topicName });
    topic.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const cluster = new ecs.CfnCluster(this, 'Cluster', { clusterName });
    cluster.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const targetGroup = new elbv2.CfnTargetGroup(this, 'TargetGroup', {
      name: targetGroupName,
      targetType: 'lambda',
    });
    targetGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const vpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.88.0.0/24' });
    const subnet = new ec2.CfnSubnet(this, 'Subnet', {
      vpcId: vpc.ref,
      cidrBlock: '10.88.0.0/26',
      availabilityZone: cdk.Fn.select(0, cdk.Fn.getAzs()),
    });
    const loadBalancer = new elbv2.CfnLoadBalancer(this, 'LoadBalancer', {
      name: loadBalancerName,
      type: 'network',
      scheme: 'internal',
      subnets: [subnet.ref],
    });
    loadBalancer.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    const flagTargetGroupName = process.env.FLAG_TG_NAME;
    const flagTargetGroupPort = process.env.FLAG_TG_PORT;
    if (flagTargetGroupName && flagTargetGroupPort) {
      const flagTargetGroup = new elbv2.CfnTargetGroup(this, 'FlagTargetGroup', {
        name: flagTargetGroupName,
        targetType: 'ip',
        protocol: 'TCP',
        port: Number(flagTargetGroupPort),
        vpcId: vpc.ref,
      });
      flagTargetGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    }

    const newTargetGroupName = process.env.NEW_TG_NAME;
    if (newTargetGroupName) {
      const newTargetGroup = new elbv2.CfnTargetGroup(this, 'NewTargetGroup', {
        name: newTargetGroupName,
        targetType: 'lambda',
      });
      newTargetGroup.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    }

    const newQueueName = process.env.NEW_QUEUE_NAME;
    if (newQueueName) {
      const newQueue = new sqs.CfnQueue(this, 'NewQueue', { queueName: newQueueName });
      newQueue.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    }

    const repo = new ecr.CfnRepository(this, 'Repo', {
      repositoryName: repoName,
      emptyOnDelete: true,
    });
    repo.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    cdk.Tags.of(repo).add('cdkd:integ-fixture', 'replacement-rename-onto-holder');

    const vaultName = process.env.VAULT_NAME;
    if (vaultName) {
      const vaultKeyArn = process.env.VAULT_KEY_ARN;
      const vault = new backup.CfnBackupVault(this, 'Vault', {
        backupVaultName: vaultName,
        ...(vaultKeyArn ? { encryptionKeyArn: vaultKeyArn } : {}),
      });
      vault.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    }
  }
}
