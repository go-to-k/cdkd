import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';

/**
 * covers: AWS::DynamoDB::Table
 * covers: AWS::ApplicationAutoScaling::ScalableTarget
 * covers: AWS::ApplicationAutoScaling::ScalingPolicy
 */
export class AppAutoscalingRecreateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const table = new dynamodb.Table(this, 'Table', {
      tableName: `${this.stackName}-table`,
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PROVISIONED,
      readCapacity: 1,
      writeCapacity: 1,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    table
      .autoScaleReadCapacity({ minCapacity: 1, maxCapacity: 2 })
      .scaleOnUtilization({ targetUtilizationPercent: 70 });
  }
}
