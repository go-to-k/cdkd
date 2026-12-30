import * as cdk from 'aws-cdk-lib';
import * as amplify from 'aws-cdk-lib/aws-amplify';
import * as cloudformation from 'aws-cdk-lib/aws-cloudformation';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as ram from 'aws-cdk-lib/aws-ram';
import type { Construct } from 'constructs';

const NAME = 'cdkd-integ-9761';

/**
 * The stack set is created with its two roles, which StackSets cannot assume for some seconds.
 * covers: AWS::RAM::ResourceShare
 * covers: AWS::PaymentCryptography::Key
 * covers: AWS::CloudFormation::StackSet
 * covers: AWS::Amplify::App
 */
export class CcWriteOnlyListRemovalsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const phase = process.env.CDKD_TEST_PHASE ?? 'full';
    const shrunk = phase !== 'full';
    const home = this.region;

    const lists = ['one', 'two'].map(
      (name, i) =>
        new ec2.CfnPrefixList(this, `List${i + 1}`, {
          prefixListName: `${NAME}-${name}`,
          addressFamily: 'IPv4',
          maxEntries: 1,
          entries: [{ cidr: `10.${i + 1}.0.0/16` }],
        })
    );
    new ram.CfnResourceShare(this, 'Share', {
      name: `${NAME}-share`,
      allowExternalPrincipals: false,
      ...(phase !== 'dropped' && phase !== 'again' && {
        resourceArns: (shrunk ? lists.slice(0, 1) : lists).map((list) => list.attrArn),
      }),
    });

    new cdk.CfnResource(this, 'Key', {
      type: 'AWS::PaymentCryptography::Key',
      properties: {
        Exportable: true,
        Enabled: true,
        KeyAttributes: {
          KeyAlgorithm: 'TDES_2KEY',
          KeyClass: 'SYMMETRIC_KEY',
          KeyUsage: 'TR31_C0_CARD_VERIFICATION_KEY',
          KeyModesOfUse: { Generate: true, Verify: true },
        },
        ReplicationRegions: shrunk ? ['us-east-2'] : ['us-east-2', 'us-west-2'],
      },
    });

    // A list inside a write-only object: the shorter one replaces what AWS holds, with no step.
    const variables = ['ONE', 'TWO'].slice(0, shrunk ? 1 : 2);
    new amplify.CfnApp(this, 'App', {
      name: `${NAME}-app`,
      autoBranchCreationConfig: {
        enableAutoBranchCreation: true,
        autoBranchCreationPatterns: shrunk ? ['one/*'] : ['one/*', 'two/*'],
        environmentVariables: variables.map((name) => ({ name, value: 'v' })),
      },
    });

    if (phase === 'dropped') return;
    const admin = new iam.Role(this, 'Admin', {
      assumedBy: new iam.ServicePrincipal('cloudformation.amazonaws.com'),
    });
    const exec = new iam.Role(this, 'Exec', {
      roleName: `${NAME}-exec`,
      assumedBy: new iam.ArnPrincipal(admin.roleArn),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('PowerUserAccess')],
    });
    const assume = new iam.Policy(this, 'Assume', {
      roles: [admin],
      statements: [new iam.PolicyStatement({ actions: ['sts:AssumeRole'], resources: [exec.roleArn] })],
    });
    const set = new cloudformation.CfnStackSet(this, 'Set', {
      stackSetName: `${NAME}-set`,
      description: 'from the template',
      permissionModel: 'SELF_MANAGED',
      administrationRoleArn: admin.roleArn,
      executionRoleName: exec.roleName,
      templateBody: JSON.stringify({
        Resources: { P: { Type: 'AWS::SSM::Parameter', Properties: { Type: 'String', Value: 'v' } } },
      }),
      stackInstancesGroup: [
        {
          deploymentTargets: { accounts: [this.account] },
          regions: shrunk ? [home] : [home, 'us-west-2'],
        },
      ],
    });
    set.node.addDependency(assume);
  }
}
