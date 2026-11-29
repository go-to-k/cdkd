import * as cdk from 'aws-cdk-lib';
import * as batch from 'aws-cdk-lib/aws-batch';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/**
 * Issue #7285: `Ref` of a Batch job definition is its revision ARN, which
 * `aws-cdk-lib` exposes as `jobDefinitionArn` and splits for
 * `jobDefinitionName`. Cloud Control names the job definition by its name, so
 * cdkd used to resolve the `Ref` to the bare name: the ARN-scoped IAM
 * statement below failed with `MalformedPolicyDocumentException`.
 *
 * `CDKD_TEST_UPDATE=true` changes the container command, which registers a new
 * revision in place; the policy, the parameter and the output must move to it.
 *
 * `CDKD_TEST_FAIL=true` also declares a queue AWS rejects (retention out of
 * range), ordered after the readers, so the job definition and its readers
 * update first and the automatic rollback reverts them (issue #7292).
 *
 * covers: AWS::Batch::JobDefinition
 */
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
      // The role's subtree includes its default policy, the policy reader.
      failing.node.addDependency(arnParam, submitter);
    }

    new cdk.CfnOutput(this, 'JobDefinitionArn', { value: jobDefinition.jobDefinitionArn });
    new cdk.CfnOutput(this, 'SubmitterRoleName', { value: submitter.roleName });
    this.jobDefinition = jobDefinition;
  }
}

/**
 * Imports the producer's `jobDefinitionArn` (CDK turns the reference into an
 * `Export` and an `Fn::ImportValue`), so the producer's export is in use.
 */
export class BatchJobDefinitionRefConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, producer: BatchJobDefinitionRefStack, props?: cdk.StackProps) {
    super(scope, id, props);
    new ssm.StringParameter(this, 'ImportedArn', {
      parameterName: `/${this.stackName}/imported-jd-arn`,
      stringValue: producer.jobDefinition.jobDefinitionArn,
    });
  }
}
