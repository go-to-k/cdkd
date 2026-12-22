import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as sns from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';

export class UpdatePolicyMutationsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = (this.node.tryGetContext('phase') as string | undefined) ?? 'a';
    const isPhaseB = phase === 'b';

    const bucketSuffix = isPhaseB ? 'phase-b' : 'phase-a';
    // covers: AWS::S3::Bucket
    const retainReplaceBucket = new s3.Bucket(this, 'RetainReplaceBucket', {
      bucketName: `cdkd-updpolicy-${this.account}-${this.region}-${bucketSuffix}`,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      autoDeleteObjects: false,
    });

    // Keep stringValue identical across phases: the only diff must be the DeletionPolicy.
    // covers: AWS::SSM::Parameter
    const policyFlipParam = new ssm.StringParameter(this, 'PolicyFlipParam', {
      parameterName: '/cdkd-integ/update-policy-mutations/policy-flip',
      stringValue: 'value-does-not-change-only-the-deletion-policy-flips',
      description: 'DeletionPolicy flips DESTROY (phase a) -> RETAIN (phase b) between deploys.',
    });
    policyFlipParam.applyRemovalPolicy(
      isPhaseB ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY
    );

    // covers: AWS::SNS::Topic
    const dependsOnAddA = new sns.Topic(this, 'DependsOnAddA', {
      displayName: 'cdkd updpolicy DependsOn-add A',
    });
    const dependsOnAddB = new sns.Topic(this, 'DependsOnAddB', {
      displayName: 'cdkd updpolicy DependsOn-add B',
    });
    if (isPhaseB) {
      dependsOnAddB.node.addDependency(dependsOnAddA);
    }

    const dependsOnRemoveA = new sns.Topic(this, 'DependsOnRemoveA', {
      displayName: 'cdkd updpolicy DependsOn-remove A',
    });
    const dependsOnRemoveB = new sns.Topic(this, 'DependsOnRemoveB', {
      displayName: 'cdkd updpolicy DependsOn-remove B',
    });
    if (!isPhaseB) {
      dependsOnRemoveB.node.addDependency(dependsOnRemoveA);
    }

    // covers: AWS::SSM::Parameter
    const stableParam = new ssm.StringParameter(this, 'StableParam', {
      parameterName: '/cdkd-integ/update-policy-mutations/stable',
      stringValue: 'this-value-never-changes-between-phases',
      description: 'Unchanged across phases; anchors the no-op redeploy assertion.',
    });
    stableParam.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new cdk.CfnOutput(this, 'RetainReplaceBucketName', {
      value: retainReplaceBucket.bucketName,
      description: 'S3 bucket physical name (changes phase a -> b; old must be retained).',
    });
    new cdk.CfnOutput(this, 'PolicyFlipParamName', {
      value: policyFlipParam.parameterName,
      description: 'SSM parameter whose DeletionPolicy flips; final destroy must retain it.',
    });
    new cdk.CfnOutput(this, 'DependsOnAddBArn', {
      value: dependsOnAddB.topicArn,
      description: 'SNS topic that gains a DependsOn in phase b.',
    });
    new cdk.CfnOutput(this, 'DependsOnRemoveBArn', {
      value: dependsOnRemoveB.topicArn,
      description: 'SNS topic that loses a DependsOn in phase b.',
    });
    new cdk.CfnOutput(this, 'StableParamName', {
      value: stableParam.parameterName,
      description: 'Unchanged SSM parameter anchoring the no-op assertion.',
    });
  }
}
