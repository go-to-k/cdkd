import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as cxschema from 'aws-cdk-lib/cloud-assembly-schema';
import { Construct } from 'constructs';

export class VpcLookupStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = ec2.Vpc.fromLookup(this, 'DefaultVpc', {
      isDefault: true,
    });

    new ssm.StringParameter(this, 'VpcIdParam', {
      parameterName: `/cdkd-test/vpc-lookup/${this.stackName}/vpc-id`,
      stringValue: vpc.vpcId,
    });

    new cdk.CfnOutput(this, 'VpcId', {
      value: vpc.vpcId,
    });

    const parameterName = '/cdkd-test/vpc-lookup/never-created/latest-image-tag';
    const { key } = cdk.ContextProvider.getKey(this, {
      provider: cxschema.ContextProvider.SSM_PARAMETER_PROVIDER,
      props: { parameterName },
    });
    const query: cxschema.SSMParameterContextQuery = {
      account: this.account,
      region: this.region,
      parameterName,
    };
    this.reportMissingContextKey({
      key,
      provider: cxschema.ContextProvider.SSM_PARAMETER_PROVIDER,
      // The schema type omits `dummyValue` and `ignoreErrorOnMissingContext`, which
      // `ContextProvider.getValue` also adds.
      props: {
        ...query,
        dummyValue: 'latest',
        ignoreErrorOnMissingContext: true,
      } as cxschema.SSMParameterContextQuery,
    });
    new cdk.CfnOutput(this, 'AlwaysMissingLookup', {
      value: ssm.StringParameter.valueFromLookup(this, parameterName, 'latest'),
    });

    new cdk.CfnOutput(this, 'AvailabilityZones', {
      value: vpc.availabilityZones.join(','),
    });
  }
}
