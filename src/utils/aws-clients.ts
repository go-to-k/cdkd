import { S3Client } from '@aws-sdk/client-s3';
import { CloudControlClient } from '@aws-sdk/client-cloudcontrol';
import { IAMClient } from '@aws-sdk/client-iam';
import { SQSClient } from '@aws-sdk/client-sqs';
import { SNSClient } from '@aws-sdk/client-sns';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { STSClient } from '@aws-sdk/client-sts';
import { EC2Client } from '@aws-sdk/client-ec2';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { APIGatewayClient } from '@aws-sdk/client-api-gateway';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SSMClient } from '@aws-sdk/client-ssm';
import { CloudFrontClient } from '@aws-sdk/client-cloudfront';
import { CloudWatchClient } from '@aws-sdk/client-cloudwatch';
import { CloudWatchLogsClient } from '@aws-sdk/client-cloudwatch-logs';
import { BedrockAgentCoreControlClient } from '@aws-sdk/client-bedrock-agentcore-control';
import { RedshiftClient } from '@aws-sdk/client-redshift';
import { ElastiCacheClient } from '@aws-sdk/client-elasticache';
import { ACMClient } from '@aws-sdk/client-acm';
import { Route53Client } from '@aws-sdk/client-route-53';
import { LambdaMicrovmsClient } from '@aws-sdk/client-lambda-microvms';
import { LambdaWebClient } from '@aws-sdk/client-lambda-web';
import { LambdaCoreClient } from '@aws-sdk/client-lambda-core';
import { awsClientDefaults, type AwsClientDefaults } from './aws-client-defaults.ts';
import { currentStackAwsScope, runInStackAwsScope } from './stack-aws-scope.ts';
import { quietS3Logger } from './sdk-call-log.ts';
import { notingAcceptedCalls } from './accepted-writes.ts';
import { API_GATEWAY_MAX_ATTEMPTS, withApiGatewayPacing } from './apigateway-pacing.ts';
import { IAM_MAX_ATTEMPTS } from './iam-max-attempts.ts';
import { s3ClientDefaults } from './s3-client-defaults.ts';

export interface AwsClientConfig {
  region?: string;
  profile?: string;
  credentials?: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
  };
}

function foldRegion(region: string): string {
  return region.toLowerCase();
}

export class AwsClients {
  private s3Client?: S3Client;
  private cloudControlClient?: CloudControlClient;
  private iamClient?: IAMClient;
  private sqsClient?: SQSClient;
  private snsClient?: SNSClient;
  private lambdaClient?: LambdaClient;
  private stsClient?: STSClient;
  private ec2Client?: EC2Client;
  private ec2SingleSendClient?: EC2Client;
  private dynamoDBClient?: DynamoDBClient;
  private cloudFormationClient?: CloudFormationClient;
  private apiGatewayClient?: APIGatewayClient;
  private eventBridgeClient?: EventBridgeClient;
  private secretsManagerClient?: SecretsManagerClient;
  private ssmClient?: SSMClient;
  private cloudFrontClient?: CloudFrontClient;
  private cloudWatchClient?: CloudWatchClient;
  private cloudWatchLogsClient?: CloudWatchLogsClient;
  private bedrockAgentCoreControlClient?: BedrockAgentCoreControlClient;
  private redshiftClient?: RedshiftClient;
  private elastiCacheClient?: ElastiCacheClient;
  private acmClient?: ACMClient;
  private route53Client?: Route53Client;
  private lambdaMicrovmsClient?: LambdaMicrovmsClient;
  private lambdaWebClient?: LambdaWebClient;
  private lambdaCoreClient?: LambdaCoreClient;
  private config: AwsClientConfig;

  constructor(config: AwsClientConfig = {}) {
    this.config = {
      ...config,
      ...(config.region !== undefined && { region: foldRegion(config.region) }),
    };
  }

  private get clientOptions(): {
    region?: string;
    profile?: string;
    credentials?:
      | NonNullable<AwsClientConfig['credentials']>
      | NonNullable<AwsClientDefaults['credentials']>;
    requestHandler?: NonNullable<AwsClientDefaults['requestHandler']>;
  } {
    return {
      ...awsClientDefaults({ profile: this.config.profile }),
      ...(this.config.region && { region: this.config.region }),
      ...(this.config.profile && { profile: this.config.profile }),
      ...(this.config.credentials && { credentials: this.config.credentials }),
    };
  }

  /**
   * No env fallback: the SDK memoizes each client's region at first use, so an unconfigured bag's
   * clients may disagree.
   */
  get configuredRegion(): string | undefined {
    return this.config.region || undefined;
  }

  /** Excludes region. Cloned so callers cannot mutate this instance's credentials. */
  get credentialConfig(): Omit<AwsClientConfig, 'region'> {
    return {
      ...(this.config.profile && { profile: this.config.profile }),
      ...(this.config.credentials && { credentials: { ...this.config.credentials } }),
    };
  }

  withRegion(region: string): AwsClients {
    return new AwsClients({ ...this.credentialConfig, region });
  }

  getS3Client(): S3Client {
    if (!this.s3Client) {
      this.s3Client = new S3Client({
        ...this.clientOptions,
        ...s3ClientDefaults(),
        logger: notingAcceptedCalls(quietS3Logger()),
      });
    }
    return this.s3Client;
  }

  getCloudControlClient(): CloudControlClient {
    if (!this.cloudControlClient) {
      this.cloudControlClient = new CloudControlClient({
        ...this.clientOptions,
      });
    }
    return this.cloudControlClient;
  }

  getIAMClient(): IAMClient {
    if (!this.iamClient) {
      this.iamClient = new IAMClient({
        ...this.clientOptions,
        maxAttempts: IAM_MAX_ATTEMPTS,
        region: this.config.region || 'us-east-1',
      });
    }
    return this.iamClient;
  }

  get s3(): S3Client {
    return this.getS3Client();
  }

  get cloudControl(): CloudControlClient {
    return this.getCloudControlClient();
  }

  get iam(): IAMClient {
    return this.getIAMClient();
  }

  getSQSClient(): SQSClient {
    if (!this.sqsClient) {
      this.sqsClient = new SQSClient({
        ...this.clientOptions,
      });
    }
    return this.sqsClient;
  }

  get sqs(): SQSClient {
    return this.getSQSClient();
  }

  getSNSClient(): SNSClient {
    if (!this.snsClient) {
      this.snsClient = new SNSClient({
        ...this.clientOptions,
      });
    }
    return this.snsClient;
  }

  get sns(): SNSClient {
    return this.getSNSClient();
  }

  getLambdaClient(): LambdaClient {
    if (!this.lambdaClient) {
      this.lambdaClient = new LambdaClient({
        ...this.clientOptions,
      });
    }
    return this.lambdaClient;
  }

  get lambda(): LambdaClient {
    return this.getLambdaClient();
  }

  getEC2Client(): EC2Client {
    if (!this.ec2Client) {
      this.ec2Client = new EC2Client({
        ...this.clientOptions,
      });
    }
    return this.ec2Client;
  }

  get ec2(): EC2Client {
    return this.getEC2Client();
  }

  /**
   * maxAttempts 1: for writes whose failures must be classified per send; SDK retries would hide
   * them.
   */
  getEC2SingleSendClient(): EC2Client {
    if (!this.ec2SingleSendClient) {
      this.ec2SingleSendClient = new EC2Client({
        ...this.clientOptions,
        maxAttempts: 1,
      });
    }
    return this.ec2SingleSendClient;
  }

  get ec2SingleSend(): EC2Client {
    return this.getEC2SingleSendClient();
  }

  getSTSClient(): STSClient {
    if (!this.stsClient) {
      this.stsClient = new STSClient({
        ...this.clientOptions,
      });
    }
    return this.stsClient;
  }

  get sts(): STSClient {
    return this.getSTSClient();
  }

  getDynamoDBClient(): DynamoDBClient {
    if (!this.dynamoDBClient) {
      this.dynamoDBClient = new DynamoDBClient({
        ...this.clientOptions,
      });
    }
    return this.dynamoDBClient;
  }

  get dynamoDB(): DynamoDBClient {
    return this.getDynamoDBClient();
  }

  getCloudFormationClient(): CloudFormationClient {
    if (!this.cloudFormationClient) {
      this.cloudFormationClient = new CloudFormationClient({
        ...this.clientOptions,
      });
    }
    return this.cloudFormationClient;
  }

  get cloudFormation(): CloudFormationClient {
    return this.getCloudFormationClient();
  }

  getAPIGatewayClient(): APIGatewayClient {
    if (!this.apiGatewayClient) {
      this.apiGatewayClient = withApiGatewayPacing(
        new APIGatewayClient({
          ...this.clientOptions,
          maxAttempts: API_GATEWAY_MAX_ATTEMPTS,
        })
      );
    }
    return this.apiGatewayClient;
  }

  get apiGateway(): APIGatewayClient {
    return this.getAPIGatewayClient();
  }

  getEventBridgeClient(): EventBridgeClient {
    if (!this.eventBridgeClient) {
      this.eventBridgeClient = new EventBridgeClient({
        ...this.clientOptions,
      });
    }
    return this.eventBridgeClient;
  }

  get eventBridge(): EventBridgeClient {
    return this.getEventBridgeClient();
  }

  getSecretsManagerClient(): SecretsManagerClient {
    if (!this.secretsManagerClient) {
      this.secretsManagerClient = new SecretsManagerClient({
        ...this.clientOptions,
      });
    }
    return this.secretsManagerClient;
  }

  get secretsManager(): SecretsManagerClient {
    return this.getSecretsManagerClient();
  }

  getSSMClient(): SSMClient {
    if (!this.ssmClient) {
      this.ssmClient = new SSMClient({
        ...this.clientOptions,
      });
    }
    return this.ssmClient;
  }

  get ssm(): SSMClient {
    return this.getSSMClient();
  }

  getCloudFrontClient(): CloudFrontClient {
    if (!this.cloudFrontClient) {
      this.cloudFrontClient = new CloudFrontClient({
        ...this.clientOptions,
      });
    }
    return this.cloudFrontClient;
  }

  get cloudFront(): CloudFrontClient {
    return this.getCloudFrontClient();
  }

  getACMClient(): ACMClient {
    if (!this.acmClient) {
      this.acmClient = new ACMClient({
        ...this.clientOptions,
      });
    }
    return this.acmClient;
  }

  get acm(): ACMClient {
    return this.getACMClient();
  }

  getRoute53Client(): Route53Client {
    if (!this.route53Client) {
      this.route53Client = new Route53Client({
        ...this.clientOptions,
      });
    }
    return this.route53Client;
  }

  get route53(): Route53Client {
    return this.getRoute53Client();
  }

  getLambdaMicrovmsClient(): LambdaMicrovmsClient {
    if (!this.lambdaMicrovmsClient) {
      this.lambdaMicrovmsClient = new LambdaMicrovmsClient({
        ...this.clientOptions,
      });
    }
    return this.lambdaMicrovmsClient;
  }

  get lambdaMicrovms(): LambdaMicrovmsClient {
    return this.getLambdaMicrovmsClient();
  }

  getLambdaWebClient(): LambdaWebClient {
    if (!this.lambdaWebClient) {
      this.lambdaWebClient = new LambdaWebClient({
        ...this.clientOptions,
      });
    }
    return this.lambdaWebClient;
  }

  get lambdaWeb(): LambdaWebClient {
    return this.getLambdaWebClient();
  }

  getLambdaCoreClient(): LambdaCoreClient {
    if (!this.lambdaCoreClient) {
      this.lambdaCoreClient = new LambdaCoreClient({
        ...this.clientOptions,
      });
    }
    return this.lambdaCoreClient;
  }

  get lambdaCore(): LambdaCoreClient {
    return this.getLambdaCoreClient();
  }

  getCloudWatchClient(): CloudWatchClient {
    if (!this.cloudWatchClient) {
      this.cloudWatchClient = new CloudWatchClient({
        ...this.clientOptions,
      });
    }
    return this.cloudWatchClient;
  }

  get cloudWatch(): CloudWatchClient {
    return this.getCloudWatchClient();
  }

  getCloudWatchLogsClient(): CloudWatchLogsClient {
    if (!this.cloudWatchLogsClient) {
      this.cloudWatchLogsClient = new CloudWatchLogsClient({
        ...this.clientOptions,
      });
    }
    return this.cloudWatchLogsClient;
  }

  get cloudWatchLogs(): CloudWatchLogsClient {
    return this.getCloudWatchLogsClient();
  }

  getBedrockAgentCoreControlClient(): BedrockAgentCoreControlClient {
    if (!this.bedrockAgentCoreControlClient) {
      this.bedrockAgentCoreControlClient = new BedrockAgentCoreControlClient({
        ...this.clientOptions,
      });
    }
    return this.bedrockAgentCoreControlClient;
  }

  get bedrockAgentCoreControl(): BedrockAgentCoreControlClient {
    return this.getBedrockAgentCoreControlClient();
  }

  getRedshiftClient(): RedshiftClient {
    if (!this.redshiftClient) {
      this.redshiftClient = new RedshiftClient({
        ...this.clientOptions,
      });
    }
    return this.redshiftClient;
  }

  get redshift(): RedshiftClient {
    return this.getRedshiftClient();
  }

  getElastiCacheClient(): ElastiCacheClient {
    if (!this.elastiCacheClient) {
      this.elastiCacheClient = new ElastiCacheClient({
        ...this.clientOptions,
      });
    }
    return this.elastiCacheClient;
  }

  get elastiCache(): ElastiCacheClient {
    return this.getElastiCacheClient();
  }

  destroy(): void {
    this.s3Client?.destroy();
    this.cloudControlClient?.destroy();
    this.iamClient?.destroy();
    this.sqsClient?.destroy();
    this.snsClient?.destroy();
    this.lambdaClient?.destroy();
    this.stsClient?.destroy();
    this.ec2Client?.destroy();
    this.ec2SingleSendClient?.destroy();
    this.dynamoDBClient?.destroy();
    this.cloudFormationClient?.destroy();
    this.apiGatewayClient?.destroy();
    this.eventBridgeClient?.destroy();
    this.secretsManagerClient?.destroy();
    this.ssmClient?.destroy();
    this.cloudFrontClient?.destroy();
    this.cloudWatchClient?.destroy();
    this.cloudWatchLogsClient?.destroy();
    this.bedrockAgentCoreControlClient?.destroy();
    this.redshiftClient?.destroy();
    this.elastiCacheClient?.destroy();
    this.acmClient?.destroy();
    this.route53Client?.destroy();
    this.lambdaMicrovmsClient?.destroy();
    this.lambdaWebClient?.destroy();
    this.lambdaCoreClient?.destroy();
  }
}

let globalClients: AwsClients | null = null;

export function getAwsClients(config?: AwsClientConfig): AwsClients {
  const scoped = currentStackAwsScope();
  if (scoped) return scoped.clients;
  if (!globalClients) {
    globalClients = new AwsClients(config);
  }
  return globalClients;
}

export function runWithStackAwsClients<T>(clients: AwsClients, fn: () => T): T {
  const region = clients.configuredRegion;
  if (region === undefined) {
    throw new Error('runWithStackAwsClients requires AwsClients configured with a region');
  }
  return runInStackAwsScope({ region, clients }, fn);
}

export function setAwsClients(clients: AwsClients): void {
  globalClients = clients;
}

export function resetAwsClients(): void {
  globalClients?.destroy();
  globalClients = null;
}
