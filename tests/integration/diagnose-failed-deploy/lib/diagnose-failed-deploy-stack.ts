import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as cr from 'aws-cdk-lib/custom-resources';

/** CDKD_TEST_FAIL picks what fails: `custom-resource`, `ecs`, or nothing. */
export class DiagnoseFailedDeployStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const fail = process.env.CDKD_TEST_FAIL ?? '';

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ name: 'Public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 }],
    });
    const cluster = new ecs.Cluster(this, 'Cluster', {
      vpc,
      clusterName: 'cdkd-diagnose-test',
    });
    const logGroup = new logs.LogGroup(this, 'AppLogs', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      retention: logs.RetentionDays.ONE_DAY,
    });

    if (fail === 'ecs') {
      const taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDef', {
        cpu: 256,
        memoryLimitMiB: 512,
      });
      const image = ecs.ContainerImage.fromRegistry('public.ecr.aws/docker/library/busybox:latest');
      // The task never reaches RUNNING, so the service cannot look steady for a moment.
      const init = taskDefinition.addContainer('Init', {
        image,
        essential: false,
        command: ['sh', '-c', 'echo CDKD_ECS_CAUSE_MARKER; exit 3'],
        logging: ecs.LogDrivers.awsLogs({ streamPrefix: 'app', logGroup }),
      });
      const app = taskDefinition.addContainer('App', { image, command: ['sleep', '3600'] });
      app.addContainerDependencies({
        container: init,
        condition: ecs.ContainerDependencyCondition.SUCCESS,
      });
      new ecs.FargateService(this, 'Svc', {
        cluster,
        taskDefinition,
        desiredCount: 1,
        assignPublicIp: true,
        vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
        minHealthyPercent: 0,
        circuitBreaker: { enable: true, rollback: false },
      });
    }

    if (fail === 'custom-resource') {
      // The denied call is what CloudTrail must attribute to this function.
      const onEventHandler = new lambda.Function(this, 'OnEvent', {
        runtime: lambda.Runtime.PYTHON_3_12,
        handler: 'index.handler',
        timeout: cdk.Duration.seconds(30),
        // A custom group names the function in its streams.
        ...(process.env.CDKD_TEST_CUSTOM_LOG_GROUP === 'true' && { logGroup }),
        code: lambda.Code.fromInline(`
import boto3

def handler(event, context):
    if event['RequestType'] == 'Delete':
        return {}
    print('CDKD_HANDLER_CAUSE_MARKER')
    try:
        boto3.client('ssm').describe_parameters(MaxResults=1)
    except Exception as e:
        print(type(e).__name__)
    raise Exception('handler failed on purpose')
`),
      });
      const provider = new cr.Provider(this, 'Provider', { onEventHandler });
      new cdk.CustomResource(this, 'Failing', { serviceToken: provider.serviceToken });
    }
  }
}
