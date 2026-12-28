import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as apigatewayv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as bedrock from 'aws-cdk-lib/aws-bedrock';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as stepfunctions from 'aws-cdk-lib/aws-stepfunctions';

/**
 * verify.sh creates the two secrets, so that no resource of this stack declares their values.
 * covers: AWS::StepFunctions::StateMachine, AWS::Bedrock::Flow, AWS::IAM::Role, AWS::SSM::Document,
 * AWS::ApiGatewayV2::Api, AWS::ApiGatewayV2::Stage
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

    // cdkd reads this text back parsed. The L1 refuses a text that needs no intrinsic.
    const doc = new ssm.CfnDocument(this, 'Doc', {
      documentType: 'Command',
      documentFormat: 'YAML',
      content: {},
      tags: [{ key: 'cdkd-integ-rds', value: process.env.CDKD_TEST_DOC_TAG ?? 'v1' }],
    });
    doc.addPropertyOverride(
      'Content',
      cdk.Fn.join('', [
        'schemaVersion: "2.2"\ndescription: as-is\nmainSteps:\n- action: aws:runShellScript\n' +
          '  name: s\n  inputs:\n    runCommand: ["echo x-',
        pin,
        '-y"]\n',
      ])
    );

    // API Gateway keeps the variables of a stage whose template drops them.
    const api = new apigatewayv2.CfnApi(this, 'Api', { name: `${prefix}-api`, protocolType: 'HTTP' });
    new apigatewayv2.CfnStage(this, 'Stage', {
      apiId: api.ref,
      stageName: 'kept',
      description: 'as-is',
      ...(process.env.CDKD_TEST_DROP_STAGE_VARIABLES !== 'true' && {
        stageVariables: { db: cdk.Fn.join('', ['x-', long, '-y']), mode: 'as-is' },
      }),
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
                    // AWS adds an empty StopSequences to it.
                    InferenceConfiguration: { Text: {} },
                    TemplateConfiguration: {
                      // Without its InputVariables, which AWS adds empty.
                      Text: { Text: 'x-${Piece}-y {{topic}}' },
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
