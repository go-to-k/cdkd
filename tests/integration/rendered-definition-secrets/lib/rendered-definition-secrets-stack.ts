import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as bedrock from 'aws-cdk-lib/aws-bedrock';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as stepfunctions from 'aws-cdk-lib/aws-stepfunctions';

/**
 * verify.sh creates the two secrets, so that no resource of this stack declares their values.
 * covers: AWS::StepFunctions::StateMachine, AWS::Bedrock::Flow, AWS::IAM::Role
 */
export class RenderedDefinitionSecretsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const prefix = process.env.RDS_SECRET_PREFIX ?? 'cdkd-integ-rds-local';
    const pin = cdk.SecretValue.secretsManager(`${prefix}-pin`).unsafeUnwrap();
    const long = cdk.SecretValue.secretsManager(`${prefix}-long`).unsafeUnwrap();
    const piece = cdk.Fn.select(1, cdk.Fn.split('-', long));

    const machineRole = new iam.Role(this, 'MachineRole', {
      assumedBy: new iam.ServicePrincipal('states.amazonaws.com'),
    });
    const body = (result: Record<string, string>): string =>
      JSON.stringify({
        StartAt: 'A',
        States: { A: { Type: 'Pass', Result: { ...result, plain: 'as-is' }, End: true } },
      });
    // The CDK folds the join into one literal text that spells the references.
    new stepfunctions.CfnStateMachine(this, 'TextMachine', {
      roleArn: machineRole.roleArn,
      definitionString: body({
        pin: cdk.Fn.join('', ['x-', pin, '-y']),
        long: cdk.Fn.join('', ['x-', long, '-y']),
      }),
    });
    new stepfunctions.CfnStateMachine(this, 'FilledMachine', {
      roleArn: machineRole.roleArn,
      definitionString: body({ piece: 'x-${Piece}-y', pin: 'x-${Pin}-y' }),
      definitionSubstitutions: { Piece: piece, Pin: pin },
    });

    const flowRole = new iam.Role(this, 'FlowRole', {
      assumedBy: new iam.ServicePrincipal('bedrock.amazonaws.com'),
    });
    new bedrock.CfnFlow(this, 'FilledFlow', {
      name: `${prefix}-flow`,
      executionRoleArn: flowRole.roleArn,
      definitionString: JSON.stringify({
        Nodes: [
          {
            Name: 'In',
            Type: 'Input',
            Configuration: { Input: {} },
            Outputs: [{ Name: 'document', Type: 'String' }],
          },
          {
            Name: 'Pr',
            Type: 'Prompt',
            Configuration: {
              Prompt: {
                SourceConfiguration: {
                  Inline: {
                    ModelId: 'amazon.nova-lite-v1:0',
                    TemplateType: 'TEXT',
                    TemplateConfiguration: {
                      Text: {
                        Text: 'x-${Piece}-y {{topic}}',
                        InputVariables: [{ Name: 'topic' }],
                      },
                    },
                  },
                },
              },
            },
            Inputs: [{ Name: 'topic', Type: 'String', Expression: '$.data' }],
            Outputs: [{ Name: 'modelCompletion', Type: 'String' }],
          },
          {
            Name: 'Out',
            Type: 'Output',
            Configuration: { Output: {} },
            Inputs: [{ Name: 'document', Type: 'String', Expression: '$.data' }],
          },
        ],
        Connections: [
          {
            Name: 'connone',
            Type: 'Data',
            Source: 'In',
            Target: 'Pr',
            Configuration: { Data: { SourceOutput: 'document', TargetInput: 'topic' } },
          },
          {
            Name: 'conntwo',
            Type: 'Data',
            Source: 'Pr',
            Target: 'Out',
            Configuration: { Data: { SourceOutput: 'modelCompletion', TargetInput: 'document' } },
          },
        ],
      }),
      definitionSubstitutions: { Piece: piece },
    });
  }
}
