import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as ecs from 'aws-cdk-lib/aws-ecs';

const IMAGE = 'public.ecr.aws/aws-cli/aws-cli:2.31.0';
// The Lambda Node.js base image carries the AWS SDK for JavaScript v3.
const NODE_IMAGE = 'public.ecr.aws/lambda/nodejs:22';

/**
 * `fromIni({ profile })` from the AWS SDK for JavaScript v3, the #8420 case,
 * with the env keys removed first so only the mounted file can answer.
 */
const JS_FROM_INI = [
  "const { STSClient, GetCallerIdentityCommand } = require('@aws-sdk/client-sts');",
  'let fromIni;',
  "try { ({ fromIni } = require('@aws-sdk/credential-providers')); }",
  "catch { ({ fromIni } = require('@aws-sdk/credential-provider-ini')); }",
  "for (const k of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN']) delete process.env[k];",
  "new STSClient({ credentials: fromIni({ profile: 'cdkd-8420' }) })",
  '  .send(new GetCallerIdentityCommand({}))',
  "  .then((r) => console.log('CDKD8420_JS_ACCOUNT=' + r.Account + ' '),",
  "    (e) => { console.log('CDKD8420_JS_ERROR=' + e.name + ': ' + e.message); process.exit(1); });",
].join('\n');

/**
 * `cdkd local run-task --profile` in AWS Emulator mixed mode
 * (go-to-k/cdkd#8420). Never deployed: run-task reads the synthesized template.
 *
 * - `check` (no `"real-aws"` exception) must get no credentials file and no
 *   `AWS_PROFILE`; it exits non-zero if it sees either, which keeps `app`
 *   from starting (`SUCCESS` dependency).
 * - `js` and `app` (verify.sh excepts STS for both) must get the `--profile`
 *   file through `AWS_SHARED_CREDENTIALS_FILE` (no `AWS_PROFILE` in mixed
 *   mode) and resolve the real account through the file alone, the env keys
 *   dropped first: `js` with the AWS SDK for JavaScript v3's
 *   `fromIni({ profile })`, then `app` with the AWS CLI's `--profile`.
 *   Each starts only when the one before it succeeded.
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
    const js = task.addContainer('js', {
      image: ecs.ContainerImage.fromRegistry(NODE_IMAGE),
      essential: false,
      memoryReservationMiB: 128,
      environment: { NODE_PATH: '/var/runtime/node_modules' },
      entryPoint: ['/var/lang/bin/node', '-e'],
      command: [JS_FROM_INI],
    });
    js.addContainerDependencies({
      container: check,
      condition: ecs.ContainerDependencyCondition.SUCCESS,
    });
    const app = task.addContainer('app', {
      image: ecs.ContainerImage.fromRegistry(IMAGE),
      essential: true,
      memoryReservationMiB: 64,
      entryPoint: ['/bin/sh', '-c'],
      command: [
        'echo "CDKD8420_PROFILE=[$AWS_PROFILE]"; ' +
          'test -r "$AWS_SHARED_CREDENTIALS_FILE" || { echo CDKD8420_FILE=MISSING; exit 1; }; ' +
          'echo CDKD8420_FILE=PRESENT; ' +
          'echo "CDKD8420_ACCOUNT=$(env -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u AWS_SESSION_TOKEN ' +
          'aws sts get-caller-identity --profile cdkd-8420 --query Account --output text 2>&1 | tr "\\n" " ")"',
      ],
    });
    app.addContainerDependencies({
      container: js,
      condition: ecs.ContainerDependencyCondition.SUCCESS,
    });
  }
}
