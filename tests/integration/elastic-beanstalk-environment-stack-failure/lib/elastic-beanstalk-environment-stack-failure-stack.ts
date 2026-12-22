import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import * as elasticbeanstalk from 'aws-cdk-lib/aws-elasticbeanstalk';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';
import type { Construct } from 'constructs';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Phase 1's operations role lacks ec2:CreateTags on purpose: EB's own stack fails while Cloud
 * Control reports SUCCESS.
 * covers: AWS::ElasticBeanstalk::Application
 * covers: AWS::ElasticBeanstalk::ApplicationVersion
 * covers: AWS::ElasticBeanstalk::Environment
 */
export class ElasticBeanstalkEnvironmentStackFailureStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const healthy = process.env.CDKD_TEST_HEALTHY === 'true';

    const bundle = new s3assets.Asset(this, 'Bundle', { path: path.join(here, '..', 'app') });

    const instanceRole = new iam.Role(this, 'InstanceRole', {
      roleName: 'cdkd-eb8173-inst',
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AWSElasticBeanstalkWebTier')],
    });
    const instanceProfile = new iam.CfnInstanceProfile(this, 'InstanceProfile', {
      instanceProfileName: 'cdkd-eb8173-prof',
      roles: [instanceRole.roleName],
    });

    const opsPolicies = [
      iam.ManagedPolicy.fromAwsManagedPolicyName('AWSElasticBeanstalkManagedUpdatesCustomerRolePolicy'),
      iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSElasticBeanstalkService'),
    ];
    if (healthy) {
      opsPolicies.push(iam.ManagedPolicy.fromAwsManagedPolicyName('AdministratorAccess-AWSElasticBeanstalk'));
    }
    const opsRole = new iam.Role(this, 'OpsRole', {
      roleName: 'cdkd-eb8173-ops',
      assumedBy: new iam.ServicePrincipal('elasticbeanstalk.amazonaws.com'),
      managedPolicies: opsPolicies,
    });

    const application = new elasticbeanstalk.CfnApplication(this, 'App', {
      applicationName: 'cdkd-eb8173-app',
    });
    const version = new elasticbeanstalk.CfnApplicationVersion(this, 'Version', {
      applicationName: application.ref,
      sourceBundle: { s3Bucket: bundle.s3BucketName, s3Key: bundle.s3ObjectKey },
    });

    new elasticbeanstalk.CfnEnvironment(this, 'Env', {
      environmentName: 'cdkd-eb8173-env',
      applicationName: application.ref,
      // AWS retires pinned platform versions, so verify.sh passes the newest Node.js one.
      solutionStackName:
        process.env.CDKD_EB_SOLUTION_STACK ?? '64bit Amazon Linux 2023 v6.12.7 running Node.js 22',
      versionLabel: version.ref,
      operationsRole: opsRole.roleArn,
      optionSettings: [
        {
          namespace: 'aws:autoscaling:launchconfiguration',
          optionName: 'IamInstanceProfile',
          value: instanceProfile.ref,
        },
        {
          namespace: 'aws:elasticbeanstalk:environment',
          optionName: 'EnvironmentType',
          value: 'SingleInstance',
        },
        { namespace: 'aws:ec2:instances', optionName: 'InstanceTypes', value: 't3.micro' },
      ],
    });
  }
}
