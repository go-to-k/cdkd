import * as cdk from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as ssm from 'aws-cdk-lib/aws-ssm';

export class FailedCreateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const secret = new cdk.CfnParameter(this, 'Token', { noEcho: true, default: 'not-a-secret' });

    // Every Create makes the same parameter, then answers as `Answer` says.
    // `cdkd rollback` and a deploy without the resource cannot resolve a NoEcho value again.
    const plain = process.env['CDKD_INTEG_PLAIN_TOKEN'] === 'true';
    new ssm.StringParameter(this, 'Keep', { parameterName: `/${id}/keep`, stringValue: 'keep' });
    if (process.env['CDKD_INTEG_NO_HANDLER'] === 'true') return;

    const handler = new lambda.Function(this, 'Handler', {
      runtime: lambda.Runtime.PYTHON_3_13,
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(30),
      environment: { PREFIX: `/${id}` },
      code: lambda.Code.fromInline(`
import hashlib, json, os, urllib.request
import boto3
ssm = boto3.client('ssm')
PREFIX = os.environ['PREFIX']

def put(name, value):
    ssm.put_parameter(Name=PREFIX + name, Value=value, Type='String', Overwrite=True)

def log(line):
    try:
        before = ssm.get_parameter(Name=PREFIX + '/events')['Parameter']['Value'] + ' '
    except ssm.exceptions.ParameterNotFound:
        before = ''
    put('/events', before + line)

def fingerprint(event):
    carried = [event['StackId'], event['ResourceProperties']['Items'], event['ResourceProperties']['Token']]
    return hashlib.sha256(json.dumps(carried).encode()).hexdigest()[:8]

def answer(event, status, physical_id):
    body = {'Status': status, 'Reason': 'asked to', 'StackId': event['StackId'],
            'RequestId': event['RequestId'], 'LogicalResourceId': event['LogicalResourceId']}
    if physical_id:
        body['PhysicalResourceId'] = physical_id
    req = urllib.request.Request(event['ResponseURL'], data=json.dumps(body).encode(), method='PUT')
    req.add_header('content-type', '')
    urllib.request.urlopen(req).read()

def handler(event, context):
    kind = event['ResourceProperties']['Answer']
    if event['RequestType'] == 'Delete':
        log('Delete:' + event['PhysicalResourceId'] + ':' + fingerprint(event))
        try:
            ssm.delete_parameter(Name=PREFIX + '/thing')
        except ssm.exceptions.ParameterNotFound:
            pass
        answer(event, 'SUCCESS', event['PhysicalResourceId'])
        return
    log(event['RequestType'] + ':' + kind + ':' + fingerprint(event))
    put('/thing', kind)
    if kind == 'throw':
        raise Exception('asked to')
    answer(event, 'SUCCESS' if kind == 'success' else 'FAILED', None if kind == 'failed-no-id' else 'thing')
`),
    });
    handler.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ssm:PutParameter', 'ssm:GetParameter', 'ssm:DeleteParameter'],
        resources: [
          this.formatArn({ service: 'ssm', resource: 'parameter', resourceName: `${id}/*` }),
        ],
      })
    );

    const answer = process.env['CDKD_INTEG_ANSWER'];
    if (answer !== undefined && answer !== '') {
      new cdk.CustomResource(this, 'Thing', {
        serviceToken: handler.functionArn,
        resourceType: 'Custom::CdkdIntegThing',
        properties: { Answer: answer, Items: [false, 1], Token: plain ? 'plain' : secret.valueAsString },
      });
    }
  }
}
