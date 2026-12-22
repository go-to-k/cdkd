import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';

/**
 * verify.sh gives each side a different secretValue, so the value shows which side answered a
 * lookup.
 * covers: AWS::SecretsManager::Secret
 */
export class CrossStackTokenProducer8409 extends cdk.Stack {
  constructor(
    scope: Construct,
    id: string,
    props: cdk.StackProps & {
      secretName: string;
      secretValue: string;
      exportName: string;
      plainExportName: string;
      plainValue: string;
    }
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
    new cdk.CfnOutput(this, 'PlainOutput', { value: props.plainValue, exportName: props.plainExportName });
  }
}

/**
 * Deployed to both sides without the task definition: the emulator runs no ECS.
 * covers: AWS::SecretsManager::Secret
 */
export class CrossStackTokenConsumer8409 extends cdk.Stack {
  constructor(
    scope: Construct,
    id: string,
    props: cdk.StackProps & { exportName: string; plainExportName: string; family: string; includeTask: boolean }
  ) {
    super(scope, id, { ...props, synthesizer: new cdk.BootstraplessSynthesizer() });
    const secret = new secretsmanager.Secret(this, 'ConsumerSecret', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    (secret.node.defaultChild as cdk.CfnResource).overrideLogicalId('ConsumerSecret');
    if (!props.includeTask) return;
    const printer = (name: string): ecs.CfnTaskDefinition.ContainerDefinitionProperty => {
      const tag = name.toUpperCase();
      return {
        name,
        image: 'public.ecr.aws/docker/library/busybox:1.36',
        essential: true,
        memory: 64,
        command: ['sh', '-c', `echo "${tag}_IMPORTED=$IMPORTED"; echo "${tag}_JOINED=$JOINED"`],
        environment: [
          { name: 'IMPORTED', value: cdk.Fn.importValue(props.exportName) },
          { name: 'JOINED', value: cdk.Fn.join('|', [cdk.Fn.importValue(props.plainExportName), secret.secretArn]) },
        ],
      };
    };
    new ecs.CfnTaskDefinition(this, 'Task', {
      family: props.family,
      requiresCompatibilities: ['EC2'],
      networkMode: 'bridge',
      containerDefinitions: [printer('app'), printer('side')],
    }).overrideLogicalId('Task');
  }
}
