import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

export class ConsumerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const importedBucketArn = cdk.Fn.importValue('CdkdOutputsOnlyBucketArn');

    new ssm.StringParameter(this, 'ImportedArnParam', {
      parameterName: '/cdkd-integ/outputs-only-export/imported-bucket-arn',
      stringValue: importedBucketArn,
      description: 'Stores the bucket ARN imported from the Producer via Fn::ImportValue.',
    });
  }
}
