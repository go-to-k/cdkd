import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as mediapackage from 'aws-cdk-lib/aws-mediapackage';
import * as sagemaker from 'aws-cdk-lib/aws-sagemaker';
import type { Construct } from 'constructs';

/**
 * Issue #8106: two Cloud Control creates that fail, with text naming nothing,
 * when the role they reference was created seconds earlier in the SAME deploy:
 *
 *   - `AWS::MediaPackage::PackagingConfiguration` (`SpekeKeyProvider.RoleArn`):
 *     `Error occurred during operation 'AWS::MediaPackage::PackagingConfiguration'.`
 *   - `AWS::SageMaker::Image` (`ImageRoleArn`): `Error occurred during
 *     operation 'AWS::SageMaker::Image [<arn>] failed to create.'`
 *
 * Measured 3/3 fresh failures each before the fix; a role about a minute
 * old succeeded. cdkd now retries an opaque handler failure only when the
 * create references a principal this deploy wrote within two minutes.
 * CloudFormation deploys this stack.
 */
export class OpaqueFreshRoleStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // A SPEKE key provider role: MediaPackage reads it on create. The URL is
    // never called by a create (no asset is packaged), as measured.
    const spekeRole = new iam.CfnRole(this, 'SpekeRole', {
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          { Effect: 'Allow', Principal: { Service: 'mediapackage.amazonaws.com' }, Action: 'sts:AssumeRole' },
        ],
      },
      policies: [
        {
          policyName: 'speke',
          policyDocument: {
            Version: '2012-10-17',
            Statement: [
              { Effect: 'Allow', Action: 'execute-api:Invoke', Resource: '*' },
              { Effect: 'Allow', Action: ['iam:GetRole', 'iam:PassRole'], Resource: '*' },
            ],
          },
        },
      ],
    });
    const group = new mediapackage.CfnPackagingGroup(this, 'Group', {
      id: `${this.stackName.toLowerCase()}-pg`,
    });
    new mediapackage.CfnPackagingConfiguration(this, 'Config', {
      id: `${this.stackName.toLowerCase()}-pc`,
      packagingGroupId: group.ref,
      hlsPackage: {
        hlsManifests: [{}],
        encryption: {
          spekeKeyProvider: {
            roleArn: spekeRole.attrArn,
            systemIds: ['81376844-f976-481e-a84e-cc25d39b0b33'],
            url: 'https://abcdefghij.execute-api.us-east-1.amazonaws.com/speke/v1.0/copyProtection',
          },
        },
      },
    });

    const imageRole = new iam.CfnRole(this, 'ImageRole', {
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          { Effect: 'Allow', Principal: { Service: 'sagemaker.amazonaws.com' }, Action: 'sts:AssumeRole' },
        ],
      },
    });
    new sagemaker.CfnImage(this, 'Image', {
      imageName: `${this.stackName.toLowerCase()}-img`,
      imageRoleArn: imageRole.attrArn,
    });
  }
}
