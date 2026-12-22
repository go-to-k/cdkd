import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';

export class CrossRegionStateBucketStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const marker = new ssm.CfnParameter(this, 'CrossRegionMarker', {
      type: 'String',
      value: 'cdkd cross-region-state-bucket fixture',
      name: `${this.stackName}-marker`,
      description: 'Marker parameter for the cross-region state-bucket integration test',
    });

    // The export is required: without one cdkd skips the exports index write this test exercises.
    new cdk.CfnOutput(this, 'CrossRegionMarkerName', {
      value: marker.ref,
      description: 'The marker parameter name, exported so the exports index store runs',
      exportName: `${this.stackName}-marker-name`,
    });
  }
}
