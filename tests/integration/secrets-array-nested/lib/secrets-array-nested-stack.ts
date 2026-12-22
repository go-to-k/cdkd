import * as cdk from 'aws-cdk-lib';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';

/**
 * Env-gated arms must leave the template unchanged when off. `sidecar` and `MODE` keep both array
 * levels multi-element so index matching fails visibly.
 * covers: AWS::SecretsManager::Secret
 * covers: AWS::ECS::TaskDefinition
 * covers: AWS::CodeBuild::Project (drift arm)
 * covers: AWS::IAM::Role (drift arm)
 */
export class SecretsArrayNestedStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const account = cdk.Stack.of(this).account;

    const secretName = `cdkd-test-array-secret-${account}`;
    const tokenSecretName = `cdkd-test-array-token-${account}`;

    const anchorArm = process.env['CDKD_INTEG_ANCHOR_ARM'] === '1';
    const driftArm = process.env['CDKD_INTEG_DRIFT_ARM'] === '1';

    // Keep these plaintexts from being substrings of each other or of other needles, or leak
    // checks report falsely.
    const anchorCorroboratedPw = 'cdkd-anchor-corroborated-pw-741';
    const anchorAmbiguousAlpha = 'cdkd-anchor-ambiguous-alpha-742';
    const anchorAmbiguousBravo = 'cdkd-anchor-ambiguous-bravo-743';

    const secretPayload: Record<string, string> = {
      username: 'cdkd-user',
      password: 'cdkd-array-nested-pw-789',
    };
    if (anchorArm) {
      secretPayload['anchorPw'] = anchorCorroboratedPw;
      secretPayload['ambigAlpha'] = anchorAmbiguousAlpha;
      secretPayload['ambigBravo'] = anchorAmbiguousBravo;
    }
    if (driftArm) {
      secretPayload['driftPw'] = 'cdkd-drift-array-pw-744';
    }
    const secret = new secretsmanager.Secret(this, 'ArraySecret', {
      secretName,
      secretStringValue: cdk.SecretValue.unsafePlainText(JSON.stringify(secretPayload)),
    });
    secret.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    // The token-shaped secret is created out of band by verify.sh. Keep its reference a LITERAL:
    // Fn::Join/Sub re-scan resolved values and would look up the decoy.

    const containerDefinitions: ecs.CfnTaskDefinition.ContainerDefinitionProperty[] = [
      {
        name: 'app',
        image: 'public.ecr.aws/docker/library/busybox:latest',
        memory: 128,
        essential: true,
        environment: [
          {
            name: 'DB_PASSWORD',
            value: `{{resolve:secretsmanager:${secretName}:SecretString:password}}`,
          },
          {
            name: 'TOKEN_SHAPED',
            value: `{{resolve:secretsmanager:${tokenSecretName}:SecretString:ref}}`,
          },
          { name: 'MODE', value: 'production' },
        ],
      },
      {
        name: 'sidecar',
        image: 'public.ecr.aws/docker/library/busybox:latest',
        memory: 64,
        essential: false,
        environment: [{ name: 'ROLE', value: 'sidecar' }],
      },
    ];

    if (anchorArm) {
      containerDefinitions.push({
        name: 'anchorprobe',
        image: 'public.ecr.aws/docker/library/busybox:latest',
        memory: 64,
        essential: false,
        // The two literal flags must differ from each other: they anchor the pairing of the single
        // reference.
        command: [
          '-c',
          `{{resolve:secretsmanager:${secretName}:SecretString:anchorPw}}`,
          '-v',
        ],
        // Negative control: the repeated `-p` makes the two references indistinguishable, so
        // pairing must be refused.
        entryPoint: [
          '-p',
          `{{resolve:secretsmanager:${secretName}:SecretString:ambigAlpha}}`,
          '-p',
          `{{resolve:secretsmanager:${secretName}:SecretString:ambigBravo}}`,
        ],
      });
    }

    const taskDef = new ecs.CfnTaskDefinition(this, 'ArraySecretTaskDef', {
      family: `cdkd-test-array-secret-${account}`,
      requiresCompatibilities: ['EC2'],
      networkMode: 'bridge',
      containerDefinitions,
    });
    taskDef.node.addDependency(secret);

    if (driftArm) {
      const role = new iam.Role(this, 'ArrayDriftProjectRole', {
        roleName: `cdkd-test-array-drift-${account}`,
        assumedBy: new iam.ServicePrincipal('codebuild.amazonaws.com'),
      });
      const project = new codebuild.CfnProject(this, 'ArrayDriftProject', {
        name: `cdkd-test-array-drift-${account}`,
        serviceRole: role.roleArn,
        source: {
          type: 'NO_SOURCE',
          buildSpec: JSON.stringify({ version: '0.2', phases: { build: { commands: ['true'] } } }),
        },
        artifacts: { type: 'NO_ARTIFACTS' },
        environment: {
          type: 'LINUX_CONTAINER',
          image: 'aws/codebuild/amazonlinux2-x86_64-standard:5.0',
          computeType: 'BUILD_GENERAL1_SMALL',
          environmentVariables: [
            {
              name: 'DB_PASSWORD',
              type: 'PLAINTEXT',
              value: `{{resolve:secretsmanager:${secretName}:SecretString:driftPw}}`,
            },
            { name: 'MODE', type: 'PLAINTEXT', value: 'production' },
          ],
        },
      });
      project.node.addDependency(secret);
      new cdk.CfnOutput(this, 'DriftProjectName', { value: project.name! });
    }

    new cdk.CfnOutput(this, 'TaskDefinitionFamily', { value: taskDef.family! });
    new cdk.CfnOutput(this, 'SecretName', { value: secretName });
    new cdk.CfnOutput(this, 'TokenSecretName', { value: tokenSecretName });
  }
}
