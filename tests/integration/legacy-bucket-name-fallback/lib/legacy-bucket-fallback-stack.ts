import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

export class LegacyBucketFallbackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    new ssm.StringParameter(this, 'TestParam', {
      parameterName: '/cdkd/legacy-bucket-fallback/test',
      stringValue: 'fallback-test-marker',
      description: 'Marker for the legacy-bucket-name fallback integ test',
    });
  }
}
