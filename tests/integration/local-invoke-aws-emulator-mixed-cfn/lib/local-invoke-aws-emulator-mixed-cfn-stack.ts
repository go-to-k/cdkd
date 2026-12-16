import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';

/**
 * Writes one item to TABLE_NAME and reads SECRET_ARN, then reports what it
 * saw. The secret's value itself never leaves the handler.
 */
const HANDLER = `const { DynamoDBClient, PutItemCommand } = require('@aws-sdk/client-dynamodb');
const { SecretsManagerClient, GetSecretValueCommand } = require('@aws-sdk/client-secrets-manager');
exports.handler = async () => {
  const tableName = process.env.TABLE_NAME ?? 'unset';
  const secretArn = process.env.SECRET_ARN ?? 'unset';
  const errors = [];
  let wrote = false;
  let secretRead = false;
  try {
    await new DynamoDBClient({}).send(new PutItemCommand({ TableName: tableName, Item: { pk: { S: 'cdkd-8374' } } }));
    wrote = true;
  } catch (e) {
    errors.push('dynamodb:' + e.name);
  }
  try {
    const r = await new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId: secretArn }));
    secretRead = typeof r.SecretString === 'string' && r.SecretString.length > 0;
  } catch (e) {
    errors.push('secretsmanager:' + e.name);
  }
  return { tableName, secretArn, wrote, secretRead, errors: errors.join(',') };
};`;

/**
 * Deployed under ONE name to real AWS (the shared stack) and into AWS Emulator
 * (the test copy), each by `cdk deploy` or `cdkd deploy`: verify.sh runs the
 * four combinations go-to-k/cdkd#8374 supports. No assets and no bootstrap
 * (the emulator has no CDK bootstrap stack). Fixed logical IDs, so verify.sh
 * reads each copy's names by them.
 *
 * covers: AWS::DynamoDB::Table
 * covers: AWS::SecretsManager::Secret
 * covers: AWS::Lambda::Function
 * covers: AWS::IAM::Role
 */
export class LocalInvokeAwsEmulatorMixedCfnStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, { ...props, synthesizer: new cdk.BootstraplessSynthesizer() });
    const fixed = (c: Construct, logicalId: string): void =>
      (c.node.defaultChild as cdk.CfnResource).overrideLogicalId(logicalId);

    const table = new dynamodb.Table(this, 'Table', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    fixed(table, 'Table');
    const secret = new secretsmanager.Secret(this, 'Secret', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    fixed(secret, 'Secret');
    const handler = new lambda.Function(this, 'Handler', {
      runtime: lambda.Runtime.NODEJS_22_X,
      // The host's architecture: the local container runs it natively.
      architecture: process.arch === 'arm64' ? lambda.Architecture.ARM_64 : lambda.Architecture.X86_64,
      handler: 'index.handler',
      code: lambda.Code.fromInline(HANDLER),
      environment: { SECRET_ARN: secret.secretArn, TABLE_NAME: table.tableName },
    });
    fixed(handler, 'Handler');
    table.grantWriteData(handler);
    secret.grantRead(handler);
  }
}
