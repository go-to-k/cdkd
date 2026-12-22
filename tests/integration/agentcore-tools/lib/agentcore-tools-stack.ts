import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';

/**
 * covers: AWS::BedrockAgentCore::Browser
 * covers: AWS::BedrockAgentCore::CodeInterpreter
 * covers: AWS::BedrockAgentCore::Evaluator
 */
/** Keep equal to SIBLING_COUNT in verify.sh. */
const SIBLING_EVALUATORS = 6;

export class AgentcoreToolsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const isRemoval = process.env.CDKD_TEST_REMOVAL === 'true';

    const browser = new cdk.CfnResource(this, 'DefaultBrowser', {
      type: 'AWS::BedrockAgentCore::Browser',
    });

    const codeInterpreter = new cdk.CfnResource(this, 'DefaultCodeInterpreter', {
      type: 'AWS::BedrockAgentCore::CodeInterpreter',
    });

    const evalFnRole = new iam.Role(this, 'EvalFnRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
    });

    const evalFn = new lambda.Function(this, 'EvalFn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      role: evalFnRole,
      code: lambda.Code.fromInline(
        'exports.handler = async () => ({ score: 1, explanation: "cdkd integ evaluator" });'
      ),
    });

    const evaluator = new cdk.CfnResource(this, 'CodeEvaluator', {
      type: 'AWS::BedrockAgentCore::Evaluator',
      properties: {
        EvaluatorName: 'cdkd_integ_agentcore_evaluator',
        Description: isRemoval
          ? undefined
          : isUpdate
            ? 'cdkd integ evaluator (updated)'
            : 'cdkd integ evaluator',
        Level: isUpdate && !isRemoval ? 'SESSION' : 'TRACE',
        EvaluatorConfig: {
          CodeBased: {
            LambdaConfig: {
              LambdaArn: evalFn.functionArn,
              LambdaTimeoutInSeconds: 60,
            },
          },
        },
        Tags:
          isUpdate || isRemoval
            ? [
              { Key: 'cdkd-integ', Value: 'agentcore-tools' },
              { Key: 'phase', Value: 'update' },
            ]
          : [{ Key: 'cdkd-integ', Value: 'agentcore-tools' }],
      },
    });

    // aws-cdk-lib's schema predates MultiDimensional, so synth warns (F3002 / F3018); the live
    // registry schema has it.
    const dimensions: Record<string, unknown>[] = [
      {
        DimensionName: 'accuracy',
        DimensionInstruction: 'Is the answer factually correct?',
        DimensionRatingScale: {
          Numerical: [
            { Value: 0, Label: 'wrong', Definition: 'The answer is incorrect.' },
            { Value: 1, Label: 'right', Definition: 'The answer is correct.' },
          ],
        },
      },
      {
        DimensionName: 'tone',
        DimensionInstruction: 'Is the answer polite?',
        DimensionRatingScale: {
          Categorical: [
            { Label: 'polite', Definition: 'The answer is courteous.' },
            { Label: 'rude', Definition: 'The answer is not courteous.' },
          ],
        },
      },
    ];
    if (isUpdate || isRemoval) {
      dimensions.push({
        DimensionName: 'brevity',
        DimensionInstruction: 'Is the answer concise?',
        DimensionRatingScale: {
          Categorical: [
            { Label: 'concise', Definition: 'No needless words.' },
            { Label: 'verbose', Definition: 'Needless words.' },
          ],
        },
      });
    }
    new cdk.CfnResource(this, 'JudgeEvaluator', {
      type: 'AWS::BedrockAgentCore::Evaluator',
      properties: {
        EvaluatorName: 'cdkd_integ_agentcore_judge',
        Level: 'TRACE',
        EvaluatorConfig: {
          LlmAsAJudge: {
            // Bedrock requires at least one placeholder; these two are TRACE-level ones.
            Instructions: 'Given {context}, rate the agent response {assistant_turn} on each dimension.',
            RatingScale: { MultiDimensional: dimensions },
            ModelConfig: {
              BedrockEvaluatorModelConfig: {
                ModelId: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
              },
            },
          },
        },
        Tags: [{ Key: 'cdkd-integ', Value: 'agentcore-tools' }],
      },
    });

    // Keep siblings independent so destroy deletes them in parallel: AWS refuses concurrent
    // DeleteEvaluator calls, and the re-send is under test.
    for (let i = 0; i < SIBLING_EVALUATORS; i++) {
      new cdk.CfnResource(this, `SiblingEvaluator${i}`, {
        type: 'AWS::BedrockAgentCore::Evaluator',
        properties: {
          EvaluatorName: `cdkd_integ_agentcore_sibling_${i}`,
          Level: 'TRACE',
          EvaluatorConfig: {
            LlmAsAJudge: {
              Instructions: 'Given {context}, rate the agent response {assistant_turn}.',
              RatingScale: {
                Categorical: [
                  { Label: 'good', Definition: 'Good.' },
                  { Label: 'bad', Definition: 'Bad.' },
                ],
              },
              ModelConfig: {
                BedrockEvaluatorModelConfig: {
                  ModelId: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
                },
              },
            },
          },
          Tags: [{ Key: 'cdkd-integ', Value: 'agentcore-tools' }],
        },
      });
    }

    new cdk.CfnOutput(this, 'BrowserArn', {
      value: browser.getAtt('BrowserArn').toString(),
    });
    new cdk.CfnOutput(this, 'BrowserId', {
      value: browser.getAtt('BrowserId').toString(),
    });
    new cdk.CfnOutput(this, 'CodeInterpreterArn', {
      value: codeInterpreter.getAtt('CodeInterpreterArn').toString(),
    });
    new cdk.CfnOutput(this, 'EvaluatorArn', {
      value: evaluator.getAtt('EvaluatorArn').toString(),
    });
    new cdk.CfnOutput(this, 'EvaluatorId', {
      value: evaluator.getAtt('EvaluatorId').toString(),
    });
  }
}
