import * as cdk from 'aws-cdk-lib';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import type { Construct } from 'constructs';

/**
 * cdkd integration fixture: `cdkd drift` on an `AWS::CodeBuild::Project`'s
 * webhook (`Triggers`) and `Source.Auth` (go-to-k/cdkd#8510), with no real
 * repository and no account-level connection.
 *
 * The project's GITHUB source names a repository that does not exist and
 * authenticates through a Secrets Manager secret made here (`CreateProject`
 * accepts it; measured). The template declares no `Triggers`; verify.sh adds a
 * webhook out of band with `create-webhook --manual-creation`, which never
 * calls GitHub, and swaps `Source.Auth` to the second secret. The project
 * never builds, and neither secret holds a usable token (generated values).
 */
export class CodeBuildDriftReadbackStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const authSecret = new secretsmanager.Secret(this, 'AuthSecret', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    // The out-of-band swap target: same grant, so only the ARN differs.
    const otherSecret = new secretsmanager.Secret(this, 'OtherAuthSecret', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const project = new codebuild.Project(this, 'Project', {
      projectName: `${this.stackName}-project`,
      // The measured shape: no build-status reporting (nothing to report to).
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
    // `CreateProject` reads the secret with this role, so the grant comes
    // first, in its own policy (the role's DefaultPolicy references the project).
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
