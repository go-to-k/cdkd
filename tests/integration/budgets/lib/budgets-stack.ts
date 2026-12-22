import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/** covers: AWS::Budgets::Budget */
export class BudgetsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';

    const budgetName = 'cdkd-budgets-integ-budget';
    const threshold = isUpdate ? 90 : 80;
    const subscribers = isUpdate
      ? [
          { subscriptionType: 'EMAIL', address: 'cdkd-integ@example.com' },
          { subscriptionType: 'EMAIL', address: 'cdkd-integ-2@example.com' },
        ]
      : [{ subscriptionType: 'EMAIL', address: 'cdkd-integ@example.com' }];

    const budget = new budgets.CfnBudget(this, 'CostBudget', {
      budget: {
        budgetName,
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: {
          amount: isUpdate ? 2 : 1,
          unit: 'USD',
        },
        // Keep the filter: `drift --revert` sends the readback, so a filter missing from it would
        // be cleared on AWS.
        filterExpression: {
          dimensions: { key: 'SERVICE', values: ['Amazon Simple Queue Service'] },
        },
      },
      notificationsWithSubscribers: [
        {
          notification: {
            notificationType: 'ACTUAL',
            comparisonOperator: 'GREATER_THAN',
            threshold,
          },
          subscribers,
        },
      ],
      resourceTags: isUpdate
        ? [{ key: 'env', value: 'prod' }]
        : [
            { key: 'env', value: 'dev' },
            { key: 'team', value: 'platform' },
          ],
    });

    new sqs.Queue(this, 'DriftSibling', {
      queueName: 'cdkd-budgets-drift-sibling',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    new cdk.CfnOutput(this, 'BudgetName', {
      value: budget.ref,
      description: 'Budget name (physical id)',
    });
  }
}
