import * as cdk from 'aws-cdk-lib';
import * as batch from 'aws-cdk-lib/aws-batch';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/** covers: AWS::Batch::JobDefinition */
export class BatchJobDefinitionRefStack extends cdk.Stack {
  public readonly jobDefinition: batch.EcsJobDefinition;

  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const update = process.env.CDKD_TEST_UPDATE === 'true';

    const jobDefinition = new batch.EcsJobDefinition(this, 'Jd', {
      jobDefinitionName: `${this.stackName}-jd`,
      container: new batch.EcsFargateContainerDefinition(this, 'Container', {
        image: ecs.ContainerImage.fromRegistry('public.ecr.aws/amazonlinux/amazonlinux:2023'),
        cpu: 0.25,
        memory: cdk.Size.mebibytes(512),
        command: ['echo', update ? 'v2' : 'v1'],
      }),
    });

    const submitter = new iam.Role(this, 'Submitter', {
      assumedBy: new iam.ServicePrincipal('states.amazonaws.com'),
    });
    submitter.addToPolicy(
      new iam.PolicyStatement({
        actions: ['batch:SubmitJob'],
        resources: [jobDefinition.jobDefinitionArn],
      })
    );

    const arnParam = new ssm.StringParameter(this, 'ArnParam', {
      parameterName: `/${this.stackName}/jd-arn`,
      stringValue: jobDefinition.jobDefinitionArn,
    });
    new ssm.StringParameter(this, 'NameParam', {
      parameterName: `/${this.stackName}/jd-name`,
      stringValue: jobDefinition.jobDefinitionName,
    });

    if (process.env.CDKD_TEST_FAIL === 'true') {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: `${this.stackName}-failing-queue`,
        messageRetentionPeriod: 9999999,
      });
      // The role's subtree includes its default policy (a reader), so the failing queue is ordered
      // after it.
      failing.node.addDependency(arnParam, submitter);
    }

    new cdk.CfnOutput(this, 'JobDefinitionArn', { value: jobDefinition.jobDefinitionArn });
    new cdk.CfnOutput(this, 'SubmitterRoleName', { value: submitter.roleName });
    this.jobDefinition = jobDefinition;
  }
}

export class BatchJobDefinitionRefConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, producer: BatchJobDefinitionRefStack, props?: cdk.StackProps) {
    super(scope, id, props);
    new ssm.StringParameter(this, 'ImportedArn', {
      parameterName: `/${this.stackName}/imported-jd-arn`,
      stringValue: producer.jobDefinition.jobDefinitionArn,
    });
  }
}
