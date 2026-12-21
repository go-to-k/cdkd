import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as imagebuilder from 'aws-cdk-lib/aws-imagebuilder';
import type { Construct } from 'constructs';

/**
 * An EC2 Image Builder infrastructure configuration WITHOUT `resourceTags`
 * (issue #6569).
 *
 * `AWS::ImageBuilder::InfrastructureConfiguration` has no SDK provider, so it
 * goes through Cloud Control, whose read model for such a configuration
 * carries `"ResourceTags": {}`. Cloud Control applies an update patch on top
 * of that model, so every update sent the empty map and
 * `UpdateInfrastructureConfiguration` refused it (`resourceTags length must
 * satisfy min_items 1`). cdkd now removes the read-back empty key.
 *
 * `CDKD_TEST_UPDATE=true` changes `instanceTypes` and
 * `terminateInstanceOnFailure` and removes `description`: all mutable, so the
 * configuration must update in place.
 *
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

    // #8779: UpdateImagePipeline rejects the empty ImageTags map that
    // Cloud Control reads for this pipeline. No build is scheduled or run.
    const recipe = new imagebuilder.CfnImageRecipe(this, 'Recipe', {
      name: `${this.stackName}-recipe`,
      version: '1.0.0',
      parentImage: `arn:${this.partition}:imagebuilder:${this.region}:aws:image/amazon-linux-2023-x86/x.x.x`,
      components: [{ componentArn: `arn:${this.partition}:imagebuilder:${this.region}:aws:component/update-linux/x.x.x` }],
    });
    new imagebuilder.CfnImagePipeline(this, 'Pipeline', {
      name: `${this.stackName}-pipeline`,
      imageRecipeArn: recipe.attrArn,
      infrastructureConfigurationArn: infra.attrArn,
      status: 'DISABLED',
      description: process.env.CDKD_TEST_REMOVAL === 'true' ? undefined : updating ? 'updated pipeline' : 'initial pipeline',
    });

    // #8219: only one distribution has AMI tags. The other reads back
    // AmiTags: {}, which Image Builder refuses on a description removal.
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
