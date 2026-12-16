import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as ecs from 'aws-cdk-lib/aws-ecs';

const IMAGE = 'public.ecr.aws/aws-cli/aws-cli:2.31.0';

/**
 * `cdkd local run-task --profile` in AWS Emulator mixed mode
 * (go-to-k/cdkd#8420). Never deployed: run-task reads the synthesized template.
 *
 * - `check` (no `"real-aws"` exception) must get no credentials file and no
 *   `AWS_PROFILE`; it exits non-zero if it sees either, which keeps `app`
 *   from starting (`SUCCESS` dependency).
 * - `app` (verify.sh excepts STS for it) must get the `--profile` file and
 *   `AWS_PROFILE`, and resolve the real account through the file alone: the
 *   env keys are dropped before the STS call.
 *
 * `$VAR` without braces throughout: cfn-lint reads `${...}` as a Fn::Sub
 * parameter.
 */
export class LocalRunTaskMixedProfileStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, { ...props, synthesizer: new cdk.BootstraplessSynthesizer() });
    const task = new ecs.TaskDefinition(this, 'ProfileTask', {
      compatibility: ecs.Compatibility.EC2,
      networkMode: ecs.NetworkMode.BRIDGE,
    });
    const check = task.addContainer('check', {
      image: ecs.ContainerImage.fromRegistry(IMAGE),
      essential: false,
      memoryReservationMiB: 64,
      entryPoint: ['/bin/sh', '-c'],
      command: [
        'if [ -n "$AWS_PROFILE" ] || [ -n "$AWS_SHARED_CREDENTIALS_FILE" ] || [ -e /cdkd-aws/credentials ]; ' +
          'then echo CDKD8420_NO_EXCEPTION=LEAK; exit 1; fi; echo CDKD8420_NO_EXCEPTION=CLEAN',
      ],
    });
    const app = task.addContainer('app', {
      image: ecs.ContainerImage.fromRegistry(IMAGE),
      essential: true,
      memoryReservationMiB: 64,
      entryPoint: ['/bin/sh', '-c'],
      command: [
        'echo "CDKD8420_PROFILE=$AWS_PROFILE"; ' +
          'test -r "$AWS_SHARED_CREDENTIALS_FILE" || { echo CDKD8420_FILE=MISSING; exit 1; }; ' +
          'echo CDKD8420_FILE=PRESENT; ' +
          'echo "CDKD8420_ACCOUNT=$(env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u AWS_SESSION_TOKEN ' +
          'aws sts get-caller-identity --query Account --output text 2>&1 | tr "\\n" " ")"',
      ],
    });
    app.addContainerDependencies({
      container: check,
      condition: ecs.ContainerDependencyCondition.SUCCESS,
    });
  }
}
