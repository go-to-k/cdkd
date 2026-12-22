import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import * as iam from 'aws-cdk-lib/aws-iam';

/** covers: AWS::Budgets::BudgetsAction */
export class BudgetsActionStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const budget = new budgets.CfnBudget(this, 'ActionBudget', {
      budget: {
        budgetName: 'cdkd-budgets-action-integ-budget',
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: { amount: 1000, unit: 'USD' },
        filterExpression: {
          dimensions: { key: 'SERVICE', values: ['Amazon Simple Queue Service'] },
        },
      },
    });

    const targetRole = new iam.Role(this, 'TargetRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    });

    const guardPolicy = new iam.ManagedPolicy(this, 'GuardPolicy', {
      statements: [
        new iam.PolicyStatement({
          effect: iam.Effect.DENY,
          actions: ['sqs:SendMessage'],
          resources: ['*'],
        }),
      ],
    });

    const executionRole = new iam.Role(this, 'BudgetActionRole', {
      assumedBy: new iam.ServicePrincipal('budgets.amazonaws.com'),
    });
    executionRole.addToPolicy(
      new iam.PolicyStatement({
        actions: ['iam:AttachRolePolicy', 'iam:DetachRolePolicy'],
        resources: [targetRole.roleArn],
      }),
    );

    const action = new budgets.CfnBudgetsAction(this, 'BudgetStopAction', {
      budgetName: budget.ref,
      notificationType: 'ACTUAL',
      actionType: 'APPLY_IAM_POLICY',
      actionThreshold: { type: 'PERCENTAGE', value: 100 },
      approvalModel: 'MANUAL',
      definition: {
        iamActionDefinition: {
          policyArn: guardPolicy.managedPolicyArn,
          roles: [targetRole.roleName],
        },
      },
      executionRoleArn: executionRole.roleArn,
      subscribers: [{ type: 'EMAIL', address: 'cdkd-integ@example.com' }],
    });
    action.node.addDependency(executionRole);

    new cdk.CfnOutput(this, 'BudgetName', { value: budget.ref });
    new cdk.CfnOutput(this, 'ExecutionRoleArn', { value: executionRole.roleArn });
  }
}
