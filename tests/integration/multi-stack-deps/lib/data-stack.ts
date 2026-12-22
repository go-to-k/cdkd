import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as s3 from 'aws-cdk-lib/aws-s3';

export class DataStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const table = new dynamodb.Table(this, 'AppTable', {
      partitionKey: {
        name: 'pk',
        type: dynamodb.AttributeType.STRING,
      },
      sortKey: {
        name: 'sk',
        type: dynamodb.AttributeType.STRING,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const bucket = new s3.Bucket(this, 'DataBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: false,
    });

    new cdk.CfnOutput(this, 'TableNameExport', {
      value: table.tableName,
      description: 'DynamoDB table name',
      exportName: 'MultiStackDeps-TableName',
    });

    new cdk.CfnOutput(this, 'TableArnExport', {
      value: table.tableArn,
      description: 'DynamoDB table ARN',
      exportName: 'MultiStackDeps-TableArn',
    });

    new cdk.CfnOutput(this, 'BucketNameExport', {
      value: bucket.bucketName,
      description: 'S3 bucket name',
      exportName: 'MultiStackDeps-BucketName',
    });
  }
}
