import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';
import * as stepfunctions from 'aws-cdk-lib/aws-stepfunctions';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** L1 on purpose: an L2 StateMachine inlines the definition and never sets DefinitionS3Location. */
export class StepFunctionsS3Stack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const definitionAsset = new s3assets.Asset(this, 'DefinitionAsset', {
      path: path.join(__dirname, '../definition.asl.json'),
    });
    const yamlDefinitionAsset = new s3assets.Asset(this, 'YamlDefinitionAsset', {
      path: path.join(__dirname, '../definition.asl.yaml'),
    });

    const role = new iam.Role(this, 'SfnRole', {
      assumedBy: new iam.ServicePrincipal('states.amazonaws.com'),
    });

    const phase = String(this.node.tryGetContext('phase') ?? '1');

    const stateMachine = new stepfunctions.CfnStateMachine(this, 'StateMachine', {
      roleArn: role.roleArn,
      stateMachineType: 'STANDARD',
      definitionS3Location: {
        bucket: definitionAsset.s3BucketName,
        key: definitionAsset.s3ObjectKey,
      },
      definitionSubstitutions: {
        Greeting: 'hello-from-cdkd',
      },
    });

    new stepfunctions.CfnStateMachine(this, 'YamlMachine', {
      roleArn: role.roleArn,
      stateMachineType: 'STANDARD',
      definitionS3Location: {
        bucket: yamlDefinitionAsset.s3BucketName,
        key: yamlDefinitionAsset.s3ObjectKey,
      },
      definitionSubstitutions: { Greeting: 'yaml-hello', Count: '1' },
    });

    // Phase 2 moves this one from the JSON file to the YAML one, in place.
    const movedAsset = phase === '1' ? definitionAsset : yamlDefinitionAsset;
    new stepfunctions.CfnStateMachine(this, 'MovedMachine', {
      roleArn: role.roleArn,
      stateMachineType: 'STANDARD',
      definitionS3Location: { bucket: movedAsset.s3BucketName, key: movedAsset.s3ObjectKey },
      definitionSubstitutions: { Greeting: 'moved-hello', Count: '2' },
    });

    const chainMachine = new stepfunctions.CfnStateMachine(this, 'ChainMachine', {
      roleArn: role.roleArn,
      stateMachineType: 'STANDARD',
      definitionString:
        '{"StartAt":"InlineGreet","States":{"InlineGreet":{"Type":"Pass","Result":"${InlineGreeting}","ResultPath":"$.greeting","End":true}}}',
      definitionSubstitutions: {
        InlineGreeting: `inline-hello-v${phase}`,
      },
    });

    const objectMachine = new stepfunctions.CfnStateMachine(this, 'ObjectMachine', {
      roleArn: role.roleArn,
      stateMachineType: 'STANDARD',
      definition: {
        StartAt: 'ObjectGreet',
        States: {
          ObjectGreet: {
            Type: 'Pass',
            Result: '${ObjectGreeting}',
            ResultPath: '$.greeting',
            End: true,
          },
        },
      },
      definitionSubstitutions: {
        ObjectGreeting: `object-hello-v${phase}`,
      },
    });

    new cdk.CfnOutput(this, 'StateMachineArn', {
      value: stateMachine.attrArn,
    });
    new cdk.CfnOutput(this, 'ChainMachineArn', {
      value: chainMachine.attrArn,
    });
    new cdk.CfnOutput(this, 'ObjectMachineArn', {
      value: objectMachine.attrArn,
    });
  }
}
