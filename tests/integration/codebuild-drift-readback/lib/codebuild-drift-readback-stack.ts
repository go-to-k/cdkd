import * as cdk from 'aws-cdk-lib';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import type { Construct } from 'constructs';

export class CodeBuildDriftReadbackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const authSecret = new secretsmanager.Secret(this, 'AuthSecret', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const otherSecret = new secretsmanager.Secret(this, 'OtherAuthSecret', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const project = new codebuild.Project(this, 'Project', {
      projectName: `${this.stackName}-project`,
      source: codebuild.Source.gitHub({
        owner: 'go-to-k',
        repo: 'cdkd-integ-nonexistent-8510',
        reportBuildStatus: false,
      }),
      environment: { buildImage: codebuild.LinuxBuildImage.STANDARD_7_0 },
      buildSpec: codebuild.BuildSpec.fromObject({
        version: '0.2',
        phases: { build: { commands: ['echo never run'] } },
      }),
    });
    // CreateProject reads the secret with this role, so grant first in a separate policy
    // (DefaultPolicy refs the project).
    const authPolicy = new iam.Policy(this, 'AuthPolicy', {
      roles: [project.role!],
      statements: [
        new iam.PolicyStatement({
          actions: ['secretsmanager:GetSecretValue'],
          resources: [authSecret.secretArn, otherSecret.secretArn],
        }),
      ],
    });
    const cfnProject = project.node.defaultChild as codebuild.CfnProject;
    cfnProject.addResourceDependency(authPolicy.node.defaultChild as cdk.CfnResource);
    cfnProject.addPropertyOverride('Source.Auth', {
      Type: 'SECRETS_MANAGER',
      Resource: authSecret.secretArn,
    });

    new cdk.CfnOutput(this, 'ProjectName', { value: project.projectName });
  }
}
