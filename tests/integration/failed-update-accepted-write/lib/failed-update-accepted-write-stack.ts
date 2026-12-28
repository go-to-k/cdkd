import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';

/** Records what it was asked, then fails in version 2. Without log permissions it leaves no log group. */
const handlerCode = (version: number): string => `import boto3
import cfnresponse
def handler(event, context):
    try:
        ssm, s3, props = boto3.client('ssm'), boto3.client('s3'), event['ResourceProperties']
        before = event.get('OldResourceProperties', {})
        if event['RequestType'] == 'Delete':
            try:
                ssm.delete_parameter(Name=props['Parameter'])
            except ssm.exceptions.ParameterNotFound:
                pass
        else:
            old = before.get('Value', 'none')
            value = 'value=%s old=%s handler=v${version}' % (props['Value'], old)
            if 'Bucket' in props:
                s3.put_object(Bucket=props['Bucket'], Key='cdkd-9329', Body=b'x')
            elif 'Bucket' in before:
                s3.delete_object(Bucket=before['Bucket'], Key='cdkd-9329')
            ssm.put_parameter(Name=props['Parameter'], Value=value, Type='String', Overwrite=True)
            if ${version} == 2:
                raise Exception('cdkd-9329 handler v2 always fails')
        cfnresponse.send(event, context, cfnresponse.SUCCESS, {}, 'cdkd-9329')
    except Exception as e:
        cfnresponse.send(event, context, cfnresponse.FAILED, {}, 'cdkd-9329', reason=str(e))
`;

const awsManaged = (name: string): string => `arn:aws:iam::aws:policy/${name}`;

/**
 * `fail` and `failAgain` attach one policy and then fail on one that does not exist. Two sibling
 * resources attach policies of their own to the same role, which no revert may touch. `rules` opens
 * one port and then fails on a rule AWS cannot parse, so AWS also refuses to undo that rule. `handler`
 * changes a custom resource together with its handler, whose new code puts an object in a bucket the
 * same deploy creates and then fails: only the handler empties that bucket again. `masked` moves two
 * encoded secrets of a second role: AWS takes the description and then refuses the tag's length, and
 * state and the rollback journal hold `***` for every one of those values. `refused` moves an
 * endpoint to a route table that does not exist, and gives a stream a retention AWS refuses beside
 * an encryption: AWS takes none of it, nor the undo of the route table or the encryption.
 */
export class FailedUpdateAcceptedWriteStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const extra: Record<string, string[]> = {
      base: [],
      fail: ['AmazonSQSReadOnlyAccess', 'CdkdNoSuchPolicy'],
      failAgain: ['AmazonSNSReadOnlyAccess', 'CdkdNoSuchPolicy'],
      rules: [],
      handler: [],
      third: ['AmazonSNSReadOnlyAccess'],
      masked: [],
      refused: [],
    };
    const mode = process.env.CDKD_TEST_MODE ?? 'base';
    const role = new iam.CfnRole(this, 'Role', {
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'lambda.amazonaws.com' },
            Action: 'sts:AssumeRole',
          },
        ],
      },
      managedPolicyArns: ['AmazonS3ReadOnlyAccess', ...extra[mode]!].map(awsManaged),
    });
    const vpc = new ec2.CfnVPC(this, 'Vpc', { cidrBlock: '10.0.0.0/16' });
    const ports = mode === 'rules' ? { 443: '10.0.0.0/8', 22: '10.9.0.0/16', 23: '10.0.0.0/33' } : { 443: '10.0.0.0/8' };
    const group = new ec2.CfnSecurityGroup(this, 'Group', {
      groupDescription: 'cdkd failed-update-accepted-write',
      vpcId: vpc.ref,
      securityGroupIngress: Object.entries(ports)
        .sort(([, a], [, b]) => Number(a.endsWith('/33')) - Number(b.endsWith('/33')))
        .map(([port, cidrIp]) => ({
          ipProtocol: 'tcp',
          fromPort: Number(port),
          toPort: Number(port),
          cidrIp,
        })),
    });
    const tables = ['TableA', 'TableB'].map(
      (id) => new ec2.CfnRouteTable(this, id, { vpcId: vpc.ref }).ref
    );
    new ec2.CfnVPCEndpoint(this, 'Endpoint', {
      vpcId: vpc.ref,
      serviceName: `com.amazonaws.${this.region}.s3`,
      routeTableIds: mode === 'refused' ? [tables[1]!, 'rtb-0123456789abcdef0'] : [tables[0]!],
    });
    new kinesis.CfnStream(this, 'Stream', {
      shardCount: 1,
      ...(mode === 'refused' && {
        // Past the maximum, which AWS refuses before cdkd asks for the encryption.
        retentionPeriodHours: 8761,
        streamEncryption: { encryptionType: 'KMS', keyId: 'alias/cdkd-9599-no-such-key' },
      }),
    });
    new cdk.CfnOutput(this, 'GroupId', { value: group.attrGroupId });
    const document = {
      Version: '2012-10-17',
      Statement: [{ Effect: 'Allow', Action: 'sqs:ListQueues', Resource: '*' }],
    };
    new iam.CfnManagedPolicy(this, 'SiblingManaged', {
      roles: [role.ref],
      policyDocument: document,
    });
    new iam.CfnPolicy(this, 'SiblingInline', {
      policyName: 'SiblingInline',
      roles: [role.ref],
      policyDocument: document,
    });
    const bucketName = `cdkd-9329-${this.account}-${this.region}`;
    const bucket =
      mode === 'handler'
        ? new s3.CfnBucket(this, 'Bucket', { bucketName })
        : undefined;
    const parameter = `/cdkd/${this.stackName}/handler`;
    const handlerRole = new iam.CfnRole(this, 'HandlerRole', {
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          { Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' },
        ],
      },
      policies: [
        {
          policyName: 'Parameter',
          policyDocument: {
            Version: '2012-10-17',
            Statement: [
              {
                Effect: 'Allow',
                Action: ['ssm:PutParameter', 'ssm:DeleteParameter'],
                Resource: `arn:aws:ssm:${this.region}:${this.account}:parameter${parameter}`,
              },
              {
                Effect: 'Allow',
                Action: ['s3:PutObject', 's3:DeleteObject'],
                Resource: `arn:aws:s3:::${bucketName}/*`,
              },
            ],
          },
        },
      ],
    });
    const handler = new lambda.CfnFunction(this, 'Handler', {
      runtime: 'python3.13',
      handler: 'index.handler',
      role: handlerRole.attrArn,
      timeout: 30,
      code: { zipFile: handlerCode(mode === 'handler' ? 2 : 1) },
    });
    new cdk.CfnResource(this, 'Thing', {
      type: 'Custom::Thing',
      properties: {
        ServiceToken: handler.attrArn,
        Parameter: parameter,
        Value: mode === 'handler' ? 'two' : 'one',
        ...(bucket && { Bucket: bucket.ref }),
      },
    });
    const secret = (key: string): string =>
      `{{resolve:secretsmanager:${process.env.CDKD_TEST_SECRET}:SecretString:${mode === 'masked' ? 'new' : 'old'}${key}::}}`;
    const held = new cdk.CfnParameter(this, 'Held', { default: secret('Text') });
    const masked = new iam.CfnRole(this, 'Masked', {
      assumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          { Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' },
        ],
      },
      description: cdk.Fn.base64(held.valueAsString),
      tags: [{ key: 'cdkd-9209', value: cdk.Fn.base64(secret('Tag')) }],
    });
    new cdk.CfnOutput(this, 'MaskedName', { value: masked.ref });
    new cdk.CfnOutput(this, 'RoleName', { value: role.ref });
  }
}
