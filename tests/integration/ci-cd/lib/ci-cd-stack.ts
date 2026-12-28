import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as codepipeline from 'aws-cdk-lib/aws-codepipeline';
import * as codepipeline_actions from 'aws-cdk-lib/aws-codepipeline-actions';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3 from 'aws-cdk-lib/aws-s3';

export class CiCdStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const artifactBucket = new s3.Bucket(this, 'ArtifactBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: false,
    });

    const buildProject = new codebuild.Project(this, 'BuildProject', {
      buildSpec: codebuild.BuildSpec.fromObject({
        version: '0.2',
        phases: {
          build: {
            commands: ['echo "Build completed"'],
          },
        },
        artifacts: {
          files: ['**/*'],
        },
      }),
      environment: {
        buildImage: codebuild.LinuxBuildImage.STANDARD_7_0,
      },
      autoRetryLimit: 2,
    });

    // Standalone project: a CODEPIPELINE source rejects GitSubmodulesConfig and BuildStatusConfig.
    const subKeysRole = new iam.Role(this, 'SubKeysProjectRole', {
      assumedBy: new iam.ServicePrincipal('codebuild.amazonaws.com'),
    });
    artifactBucket.grantReadWrite(subKeysRole);

    const subKeysProject = new codebuild.CfnProject(this, 'SubKeysProject', {
      name: `${this.stackName}-subkeys`,
      serviceRole: subKeysRole.roleArn,
      artifacts: { type: 'NO_ARTIFACTS' },
      environment: {
        type: 'LINUX_CONTAINER',
        computeType: 'BUILD_GENERAL1_SMALL',
        image: 'aws/codebuild/standard:7.0',
      },
      source: {
        type: 'GITHUB',
        location: 'https://github.com/aws-samples/aws-codebuild-samples.git',
        sourceIdentifier: 'primary',
        buildSpec: 'version: 0.2\nphases:\n  build:\n    commands:\n      - echo "sub-keys"\n',
        reportBuildStatus: false,
        gitSubmodulesConfig: { fetchSubmodules: true },
        buildStatusConfig: {
          context: 'cdkd-integ-context',
          targetUrl: 'https://example.com/cdkd-integ-build',
        },
      },
      cache: {
        type: 'S3',
        location: `${artifactBucket.bucketName}/subkeys-cache`,
        cacheNamespace: 'cdkd-integ-namespace',
      },
    });
    subKeysProject.node.addDependency(subKeysRole);

    const sourceOutput = new codepipeline.Artifact('SourceOutput');
    const buildOutput = new codepipeline.Artifact('BuildOutput');

    const pipeline = new codepipeline.Pipeline(this, 'Pipeline', {
      pipelineName: `${this.stackName}-pipeline`,
      artifactBucket,
      stages: [
        {
          stageName: 'Source',
          actions: [
            new codepipeline_actions.S3SourceAction({
              actionName: 'S3Source',
              bucket: artifactBucket,
              bucketKey: 'source.zip',
              output: sourceOutput,
              trigger: codepipeline_actions.S3Trigger.NONE,
            }),
          ],
        },
        {
          stageName: 'Build',
          actions: [
            new codepipeline_actions.CodeBuildAction({
              actionName: 'Build',
              project: buildProject,
              input: sourceOutput,
              outputs: [buildOutput],
              environmentVariables: {
                STAGE_MARK: { value: process.env.CDKD_TEST_UPDATE === 'true' ? 'v2' : 'v1' },
              },
            }),
          ],
        },
      ],
    });

    new cdk.CfnOutput(this, 'BuildProjectName', {
      value: buildProject.projectName,
      description: 'CodeBuild project name',
    });

    new cdk.CfnOutput(this, 'SubKeysProjectName', {
      value: subKeysProject.ref,
      description: 'CodeBuild project carrying the issue #1386 nested sub-keys',
    });

    new cdk.CfnOutput(this, 'PipelineName', {
      value: pipeline.pipelineName,
      description: 'CodePipeline name',
    });

    new cdk.CfnOutput(this, 'ArtifactBucketName', {
      value: artifactBucket.bucketName,
      description: 'Artifact bucket name',
    });
  }
}
