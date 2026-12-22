import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as imagebuilder from 'aws-cdk-lib/aws-imagebuilder';
import type { Construct } from 'constructs';

/**
 * covers: AWS::ImageBuilder::InfrastructureConfiguration
 * covers: AWS::ImageBuilder::DistributionConfiguration
 * covers: AWS::ImageBuilder::ImagePipeline
 * covers: AWS::ImageBuilder::ImageRecipe
 * covers: AWS::IAM::InstanceProfile
 */
export class ImageBuilderInfraUpdateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const updating = process.env.CDKD_TEST_UPDATE === 'true';

    const role = new iam.Role(this, 'InstanceRole', {
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('EC2InstanceProfileForImageBuilder'),
        iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'),
      ],
    });
    const profile = new iam.CfnInstanceProfile(this, 'InstanceProfile', {
      roles: [role.roleName],
    });

    // Deliberately no `resourceTags`: the case under test.
    const infra = new imagebuilder.CfnInfrastructureConfiguration(this, 'Infra', {
      name: `${this.stackName}-infra`,
      instanceProfileName: profile.ref,
      instanceTypes: updating ? ['t3.small', 't3.medium'] : ['t3.micro'],
      terminateInstanceOnFailure: !updating,
      ...(updating ? {} : { description: 'cdkd integ #6569' }),
    });

    const recipe = new imagebuilder.CfnImageRecipe(this, 'Recipe', {
      name: `${this.stackName}-recipe`,
      version: '1.0.0',
      parentImage: `arn:${this.partition}:imagebuilder:${this.region}:aws:image/amazon-linux-2023-x86/x.x.x`,
      components: [{ componentArn: `arn:${this.partition}:imagebuilder:${this.region}:aws:component/update-linux/x.x.x` }],
    });
    // Leave ImageTags undeclared: the empty map Cloud Control reads back, which
    // UpdateImagePipeline rejects, is the case under test.
    new imagebuilder.CfnImagePipeline(this, 'Pipeline', {
      name: `${this.stackName}-pipeline`,
      imageRecipeArn: recipe.attrArn,
      infrastructureConfigurationArn: infra.attrArn,
      status: 'DISABLED',
      description: process.env.CDKD_TEST_REMOVAL === 'true' ? undefined : updating ? 'updated pipeline' : 'initial pipeline',
    });

    // Only one distribution has AMI tags: the other's read-back `AmiTags: {}` is the case under
    // test.
    new imagebuilder.CfnDistributionConfiguration(this, 'Distribution', {
      name: `${this.stackName}-distribution`,
      ...(updating ? {} : { description: 'cdkd distribution update' }),
      distributions: [
        { region: 'us-east-1', amiDistributionConfiguration: { Name: 'east-{{ imagebuilder:buildDate }}' } },
        {
          region: 'us-west-2',
          amiDistributionConfiguration: { Name: 'west-{{ imagebuilder:buildDate }}', AmiTags: { Project: 'keep' } },
        },
      ],
    });

    new cdk.CfnOutput(this, 'InfraArn', { value: infra.attrArn });
    new cdk.CfnOutput(this, 'InstanceProfileName', { value: profile.ref });
    new cdk.CfnOutput(this, 'RoleName', { value: role.roleName });
  }
}
