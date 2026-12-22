import * as cdk from 'aws-cdk-lib';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as codecommit from 'aws-cdk-lib/aws-codecommit';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import type { Construct } from 'constructs';

export class CodeBuildProjectStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const removalPhase = process.env['CDKD_TEST_REMOVAL'] === 'true';

    // Kept in both phases so Phase 2 drops only references. CreateProject refuses a nonexistent
    // artifact bucket.
    const cfnVpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.92.0.0/16' });
    const cfnSubnet = new ec2.CfnSubnet(this, 'Subnet', {
      vpcId: cfnVpc.ref,
      cidrBlock: '10.92.0.0/24',
      availabilityZone: cdk.Fn.select(0, cdk.Fn.getAzs()),
    });
    const cfnSg = new ec2.CfnSecurityGroup(this, 'Sg', {
      vpcId: cfnVpc.ref,
      groupDescription: 'cdkd-integ codebuild-project (go-to-k/cdkd#5492)',
    });
    const artifactBucket = new s3.Bucket(this, 'SecondaryArtifactBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    // Repos are never created. CreateProject refuses a secondary source with the primary's
    // location.
    const primaryRepo = codecommit.Repository.fromRepositoryName(this, 'PrimaryRepo', 'cdkd-integ-none');
    const secondaryRepo = codecommit.Repository.fromRepositoryName(this, 'SecondaryRepo', 'cdkd-integ-none-2');

    const project = new codebuild.Project(this, 'BatchProject', {
      projectName: `${cdk.Stack.of(this).stackName}-batch`,
      source: codebuild.Source.codeCommit({ repository: primaryRepo }),
      buildSpec: codebuild.BuildSpec.fromObject({
        version: '0.2',
        phases: { build: { commands: ['echo cdkd-integ'] } },
      }),
      environment: {
        buildImage: codebuild.LinuxBuildImage.AMAZON_LINUX_2_5,
        computeType: codebuild.ComputeType.SMALL,
        // CreateProject requires privileged mode with file system locations.
        privileged: true,
      },
      ...(removalPhase
        ? {}
        : {
            vpc: ec2.Vpc.fromVpcAttributes(this, 'VpcRef', {
              vpcId: cfnVpc.ref,
              availabilityZones: [cfnSubnet.attrAvailabilityZone],
              privateSubnetIds: [cfnSubnet.ref],
            }),
            securityGroups: [ec2.SecurityGroup.fromSecurityGroupId(this, 'SgRef', cfnSg.attrGroupId)],
            fileSystemLocations: [
              codebuild.FileSystemLocation.efs({
                identifier: 'efs1',
                location: `fs-0123456789abcdef0.efs.${cdk.Aws.REGION}.amazonaws.com:/`,
                mountPoint: '/mnt/efs',
              }),
            ],
            secondarySources: [
              codebuild.Source.codeCommit({
                repository: secondaryRepo,
                identifier: 'src2',
                branchOrRef: 'refs/heads/main',
              }),
            ],
            secondaryArtifacts: [
              codebuild.Artifacts.s3({
                bucket: artifactBucket,
                identifier: 'art2',
                name: 'out',
                packageZip: false,
              }),
            ],
            badge: true,
          }),
      ...(removalPhase
        ? {}
        : {
            description: 'cdkd-integ-description',
            timeout: cdk.Duration.minutes(25),
            queuedTimeout: cdk.Duration.minutes(100),
            concurrentBuildLimit: 2,
            cache: codebuild.Cache.local(codebuild.LocalCacheMode.CUSTOM),
            logging: { cloudWatch: { enabled: false } },
          }),
    });

    const cfnProject = project.node.defaultChild as codebuild.CfnProject;

    // VPC reads stay on the role in both phases: the kept VPC config needs them after `vpc`'s
    // policy is deleted.
    project.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          'ec2:DescribeSecurityGroups',
          'ec2:DescribeSubnets',
          'ec2:DescribeVpcs',
          'ec2:DescribeNetworkInterfaces',
          'ec2:DescribeDhcpOptions',
        ],
        resources: ['*'],
      })
    );

    if (!removalPhase) {
      cfnProject.visibility = 'PUBLIC_READ';
      cfnProject.resourceAccessRole = project.role!.roleArn;
      cfnProject.autoRetryLimit = 3;
      // Pass the aws/s3 key as a key ARN: only that spelling reads back differently from the reset
      // value.
      const keyArn = process.env['CDKD_INTEG_CB_KEY_ARN'];
      if (keyArn) cfnProject.encryptionKey = keyArn;
      cfnProject.tags.setTag('cdkd-integ-tag', 'phase1');
      cfnProject.buildBatchConfig = {
        serviceRole: project.role!.roleArn,
        timeoutInMins: 120,
        combineArtifacts: true,
        // CodeBuild refuses this with a CODECOMMIT source and CloudFormation drops it; create must
        // still succeed.
        batchReportMode: 'REPORT_AGGREGATED_BATCH',
      };
    } else {
      // L2 always emits Cache NO_CACHE, so omitting `cache` is a change; delete the property for a
      // true removal.
      cfnProject.addPropertyDeletionOverride('Cache');
      // L2 emits `alias/aws/s3` when no key is given, so delete the property for a true removal.
      cfnProject.addPropertyDeletionOverride('EncryptionKey');
    }

    const registrySecret = new secretsmanager.Secret(this, 'RegistrySecret', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    new codebuild.Project(this, 'RegistryProject', {
      projectName: `${cdk.Stack.of(this).stackName}-registry`,
      buildSpec: codebuild.BuildSpec.fromObject({
        version: '0.2',
        phases: { build: { commands: ['echo cdkd-integ'] } },
      }),
      environment: {
        buildImage: codebuild.LinuxBuildImage.fromDockerRegistry('public.ecr.aws/docker/library/alpine:3.20', {
          secretsManagerCredentials: registrySecret,
        }),
        computeType: codebuild.ComputeType.SMALL,
      },
    });

    new cdk.CfnOutput(this, 'ProjectName', { value: project.projectName });
  }
}
