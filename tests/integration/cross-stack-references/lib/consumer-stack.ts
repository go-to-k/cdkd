import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/** `cdk.Fn.getStackOutput` only ships in newer aws-cdk-lib, hence addPropertyOverride. */
export class ConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const importedBucketName = cdk.Fn.importValue('SharedBucketName');
    const importedBucketArn = cdk.Fn.importValue('SharedBucketArn');

    new cdk.CfnOutput(this, 'ImportedBucketName', {
      value: importedBucketName,
      description: 'Bucket name imported via Fn::ImportValue',
    });

    new cdk.CfnOutput(this, 'ImportedBucketArn', {
      value: importedBucketArn,
      description: 'Bucket ARN imported via Fn::ImportValue',
    });

    new cdk.CfnParameter(this, 'VerifyImport', {
      type: 'String',
      default: importedBucketName,
      description: 'Parameter using imported bucket name to verify resolution',
    });

    const bucketNameParam = new ssm.CfnParameter(this, 'BucketNameViaGetStackOutput', {
      type: 'String',
      value: 'placeholder-replaced-at-deploy-time',
      description: 'Bucket name resolved via Fn::GetStackOutput',
    });
    bucketNameParam.addPropertyOverride('Value', {
      'Fn::GetStackOutput': {
        StackName: 'CdkdExporterStack',
        OutputName: 'BucketNameExport',
      },
    });

    new cdk.CfnOutput(this, 'BucketNameViaGetStackOutputName', {
      value: bucketNameParam.ref,
      description: 'SSM Parameter name holding the Fn::GetStackOutput-resolved bucket name',
    });
  }
}
