import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as sqs from 'aws-cdk-lib/aws-sqs';

export class ConditionsUpdate2Stack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phaseFromContext = (this.node.tryGetContext('phase') as string) ?? 'a';

    const phaseParam = new cdk.CfnParameter(this, 'Phase', {
      type: 'String',
      default: phaseFromContext,
      allowedValues: ['a', 'b'],
      description: 'Deploy phase — drives every condition in this stack',
    });

    const isPhaseA = new cdk.CfnCondition(this, 'IsPhaseA', {
      expression: cdk.Fn.conditionEquals(phaseParam.valueAsString, 'a'),
    });
    const isPhaseB = new cdk.CfnCondition(this, 'IsPhaseB', {
      expression: cdk.Fn.conditionNot(isPhaseA),
    });

    const moverParam = new ssm.CfnParameter(this, 'MoverParam', {
      type: 'String',
      name: `/cdkd-conditions-update-2/${this.account}/mover`,
      value: 'present-in-phase-a',
      description: 'Gated on IsPhaseA; DELETED when phase flips to b',
    });
    moverParam.cfnOptions.condition = isPhaseA;

    const appearParam = new ssm.CfnParameter(this, 'AppearParam', {
      type: 'String',
      name: `/cdkd-conditions-update-2/${this.account}/appear`,
      value: 'appears-in-phase-b',
      description: 'Gated on IsPhaseB; CREATED when phase flips to b',
    });
    appearParam.cfnOptions.condition = isPhaseB;

    const keeperParam = new ssm.CfnParameter(this, 'KeeperParam', {
      type: 'String',
      name: `/cdkd-conditions-update-2/${this.account}/keeper`,
      // Phase-dependent value forces an in-place UPDATE in phase b, after the DependsOn target is
      // gone.
      value: cdk.Fn.conditionIf(isPhaseA.logicalId, 'keeper-phase-a', 'keeper-phase-b').toString(),
      description: 'Always present; DependsOn the condition-gated MoverParam',
    });
    keeperParam.addDependency(moverParam);

    const refHolderParam = new ssm.CfnParameter(this, 'RefHolderParam', {
      type: 'String',
      name: `/cdkd-conditions-update-2/${this.account}/ref-holder`,
      value: moverParam.ref,
      description: 'Gated on IsPhaseA; Refs the also-gated MoverParam',
    });
    refHolderParam.cfnOptions.condition = isPhaseA;

    const deadLetterQueue = new sqs.CfnQueue(this, 'DeadLetterQueue', {
      queueName: `cdkd-conditions-update-2-dlq-${this.account}`,
      messageRetentionPeriod: 1209600,
    });

    const workQueue = new sqs.CfnQueue(this, 'WorkQueue', {
      queueName: `cdkd-conditions-update-2-work-${this.account}`,
      redrivePolicy: cdk.Fn.conditionIf(
        isPhaseA.logicalId,
        {
          deadLetterTargetArn: deadLetterQueue.attrArn,
          maxReceiveCount: 3,
        },
        cdk.Aws.NO_VALUE
      ),
    });

    const moverOutput = new cdk.CfnOutput(this, 'MoverParamName', {
      value: cdk.Fn.conditionIf(
        isPhaseA.logicalId,
        moverParam.ref,
        cdk.Aws.NO_VALUE
      ).toString(),
      description: 'Name of MoverParam (output gated on IsPhaseA)',
    });
    moverOutput.condition = isPhaseA;

    new cdk.CfnOutput(this, 'WorkQueueUrl', {
      value: workQueue.ref,
      description: 'URL of the always-present work queue',
    });

    new cdk.CfnOutput(this, 'KeeperParamName', {
      value: keeperParam.ref,
      description: 'Name of the always-present keeper SSM parameter',
    });
  }
}
