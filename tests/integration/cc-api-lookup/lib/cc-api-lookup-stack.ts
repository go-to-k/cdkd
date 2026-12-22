import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

/** covers: AWS::SSM::Parameter */
export class CcApiLookupStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const roleName = process.env.CDKD_CC_LOOKUP_ROLE_NAME;
    if (!roleName) {
      throw new Error(
        'CDKD_CC_LOOKUP_ROLE_NAME must be set to the name of an existing IAM role (verify.sh creates it)'
      );
    }

    const prefixList = ec2.PrefixList.fromLookup(this, 'S3PrefixList', {
      prefixListName: `com.amazonaws.${this.region}.s3`,
    });

    const role = iam.Role.fromLookup(this, 'LookedUpRole', { roleName });

    new ssm.StringParameter(this, 'PrefixListIdParam', {
      parameterName: `/cdkd-test/cc-api-lookup/${this.stackName}/prefix-list-id`,
      stringValue: prefixList.prefixListId,
    });

    new ssm.StringParameter(this, 'RoleArnParam', {
      parameterName: `/cdkd-test/cc-api-lookup/${this.stackName}/role-arn`,
      stringValue: role.roleArn,
    });
  }
}
