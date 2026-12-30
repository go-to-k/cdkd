import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as appsync from 'aws-cdk-lib/aws-appsync';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as glue from 'aws-cdk-lib/aws-glue';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as xray from 'aws-cdk-lib/aws-xray';

export class DriftRevertReadbackPlaceholdersStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const api = new appsync.CfnGraphQLApi(this, 'Api', {
      name: `${this.stackName}-api`,
      authenticationType: 'API_KEY',
    });
    new appsync.CfnGraphQLSchema(this, 'Schema', {
      apiId: api.attrApiId,
      definition: 'type Query { hello: String }\nschema { query: Query }',
    });

    const modes = (process.env.CDKD_TEST_UPDATE ?? '').split(',');
    const size = modes.find((mode) => mode.startsWith('size-'))?.slice('size-'.length) ?? 's';
    const scripts = new s3.Bucket(this, 'Scripts', {
      metrics: [
        { id: 'kept', prefix: 'a/' },
        { id: 'sized', prefix: `${size}/` },
      ],
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });
    const role = new iam.Role(this, 'GlueRole', {
      assumedBy: new iam.ServicePrincipal('glue.amazonaws.com'),
    });
    scripts.grantRead(role);
    const job = new glue.CfnJob(this, 'Job', {
      name: `${this.stackName}-job`,
      role: role.roleArn,
      description: 'integ job',
      command: { name: 'glueetl', scriptLocation: `s3://${scripts.bucketName}/x.py`, pythonVersion: '3' },
      glueVersion: '4.0',
      workerType: 'G.1X',
      numberOfWorkers: 2,
    });
    const trigger = new glue.CfnTrigger(this, 'Trigger', {
      name: `${this.stackName}-trigger`,
      type: 'ON_DEMAND',
      description: 'integ trigger',
      actions: [{ jobName: `${this.stackName}-job` }],
    });
    trigger.addDependency(job);

    const color = modes.find((mode) => mode.startsWith('color-'))?.slice('color-'.length) ?? 'red';
    // An update of these sends the changed stage variable and the changed metrics configuration only.
    const rest = new apigateway.RestApi(this, 'Rest', {
      cloudWatchRole: false,
      deployOptions: { variables: { color: 'blue', size } },
    });
    rest.root.addMethod('GET', new apigateway.MockIntegration());
    if (modes.includes('refused')) {
      // AWS refuses the value, after both updates.
      const refused = new ssm.CfnParameter(this, 'Refused', { type: 'String', value: 'b', allowedPattern: '^a$' });
      refused.node.addDependency(rest.deploymentStage, scripts);
    }
    // No GlueVersion, capacity or PythonVersion: only such a job is filled in by an UpdateJob.
    new glue.CfnJob(this, 'PlainJob', {
      name: `${this.stackName}-plain-job`,
      role: role.roleArn,
      description: modes.includes('setting') ? 'plain two' : 'plain one',
      command: { name: 'glueetl', scriptLocation: `s3://${scripts.bucketName}/x.py` },
      tags: { team: 'core', color },
    });
    const tags = [
      { key: 'team', value: 'core' },
      { key: 'color', value: color },
      ...(modes.includes('untag') ? [] : [{ key: 'extra', value: 'x' }]),
    ];
    new ec2.CfnInternetGateway(this, 'Gateway', { tags });
    new iam.CfnUser(this, 'TaggedUser', { tags });

    // Updated through Cloud Control, whose patch holds every declared tag.
    new xray.CfnGroup(this, 'TaggedGroup', {
      groupName: 'cdkd-drift-revert-tags',
      filterExpression: 'service("cdkd-drift-revert")',
      tags,
    });

    // Its tags are inside `Replicas`.
    new dynamodb.TableV2(this, 'TaggedGlobalTable', {
      partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      tags,
    });

    // Their providers read the tags back. S3 replaces the whole set with every write.
    const readBack = [
      role,
      scripts,
      new sqs.Queue(this, 'TaggedQueue'),
      new dynamodb.Table(this, 'TaggedTable', {
        partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      }),
      new lambda.Function(this, 'TaggedFunction', {
        runtime: lambda.Runtime.NODEJS_22_X,
        handler: 'index.handler',
        code: lambda.Code.fromInline('exports.handler = async () => {};'),
      }),
    ];
    for (const construct of readBack) {
      for (const { key, value } of tags) cdk.Tags.of(construct).add(key, value);
    }
  }
}
