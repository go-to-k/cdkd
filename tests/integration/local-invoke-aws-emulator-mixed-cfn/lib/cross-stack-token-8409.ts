import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';

/**
 * go-to-k/cdkd#8409: a cross-stack `{{resolve:...}}` token under
 * `cdkd local run-task` mixed mode follows each container's OWN `--env-vars`
 * section.
 *
 * The producer holds a secret named `secretName` whose `password` is
 * `secretValue`, and exports the `{{resolve:secretsmanager:...}}` reference to
 * it. `cdkd deploy` resolves that output and persists it as the token, so the
 * consumer's `--from-state` run reads the token out of the exports index.
 * verify.sh deploys the producer to real AWS and into AWS Emulator with a
 * different `secretValue` on each side, so which side answered a lookup shows
 * in the value.
 *
 * The consumer is never deployed: `local run-task` runs its task definition
 * from the template. Two containers print the imported value; verify.sh
 * excepts Secrets Manager for `app` only.
 *
 * covers: AWS::SecretsManager::Secret
 */
export class CrossStackTokenProducer8409 extends cdk.Stack {
  constructor(
    scope: Construct,
    id: string,
    props: cdk.StackProps & { secretName: string; secretValue: string; exportName: string }
  ) {
    super(scope, id, { ...props, synthesizer: new cdk.BootstraplessSynthesizer() });
    new secretsmanager.Secret(this, 'TokenSecret', {
      secretName: props.secretName,
      secretStringValue: cdk.SecretValue.unsafePlainText(JSON.stringify({ password: props.secretValue })),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    new cdk.CfnOutput(this, 'TokenOutput', {
      value: `{{resolve:secretsmanager:${props.secretName}:SecretString:password}}`,
      exportName: props.exportName,
    });
  }
}

export class CrossStackTokenConsumer8409 extends cdk.Stack {
  constructor(scope: Construct, id: string, props: cdk.StackProps & { exportName: string; family: string }) {
    super(scope, id, { ...props, synthesizer: new cdk.BootstraplessSynthesizer() });
    const printer = (name: string): ecs.CfnTaskDefinition.ContainerDefinitionProperty => ({
      name,
      image: 'public.ecr.aws/docker/library/busybox:1.36',
      essential: true,
      memory: 64,
      // shellcheck disable=SC2016
      command: ['sh', '-c', `echo "${name.toUpperCase()}_IMPORTED=$IMPORTED"`],
      environment: [{ name: 'IMPORTED', value: cdk.Fn.importValue(props.exportName) }],
    });
    new ecs.CfnTaskDefinition(this, 'Task', {
      family: props.family,
      requiresCompatibilities: ['EC2'],
      networkMode: 'bridge',
      containerDefinitions: [printer('app'), printer('side')],
    }).overrideLogicalId('Task');
  }
}
