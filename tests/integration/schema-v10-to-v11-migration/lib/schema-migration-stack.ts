import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/**
 * Inputs are env vars so v10 and v11 synthesize the same template; L1s keep the property bags that
 * verify.sh asserts by path.
 */
export class SchemaV10ToV11MigrationStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const required = (name: string): string => {
      const value = process.env[name];
      if (value === undefined || value === '') {
        throw new Error(`${name} must be set (verify.sh sets it for every phase)`);
      }
      return value;
    };

    const token = new cdk.CfnParameter(this, 'TokenParam', {
      type: 'String',
      noEcho: true,
      default: required('CDKD_V11_TOKEN'),
    });
    const short = new cdk.CfnParameter(this, 'ShortParam', {
      type: 'String',
      noEcho: true,
      default: required('CDKD_V11_SHORT'),
    });
    const topicName = new cdk.CfnParameter(this, 'TopicParam', {
      type: 'String',
      noEcho: true,
      default: required('CDKD_V11_TOPIC_NAME'),
    });
    const groupName = new cdk.CfnParameter(this, 'GroupParam', {
      type: 'String',
      noEcho: true,
      default: required('CDKD_V11_GROUP_NAME'),
    });
    const plain = new cdk.CfnParameter(this, 'PlainParam', {
      type: 'String',
      default: 'schema-v11-plain-control',
    });

    const prefix = '/cdkd-integ/schema-v10-to-v11';

    new ssm.CfnParameter(this, 'TokenProbe', {
      name: `${prefix}/token`,
      type: 'String',
      value: token.valueAsString,
    });
    // 3 characters on purpose: it can only be masked by position.
    new ssm.CfnParameter(this, 'ShortProbe', {
      name: `${prefix}/short`,
      type: 'String',
      value: short.valueAsString,
    });
    new ssm.CfnParameter(this, 'PlainProbe', {
      name: `${prefix}/plain`,
      type: 'String',
      value: plain.valueAsString,
    });

    new sns.CfnTopic(this, 'NamedTopic', { topicName: topicName.valueAsString });

    new rds.CfnDBParameterGroup(this, 'NormalizedGroup', {
      dbParameterGroupName: groupName.valueAsString,
      family: 'postgres16',
      description: 'cdkd schema v11 echo-fidelity control',
    });

    new cdk.CfnOutput(this, 'TokenOut', { value: token.valueAsString });

    const handler = new lambda.Function(this, 'NoEchoCrHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(30),
      code: lambda.Code.fromInline(`
exports.handler = async (event) => {
  if (event.RequestType === 'Delete') {
    // ParamCr only: a Delete that reaches the handler writes this marker. Its
    // value is a DIGEST of the Token it received, never the Token, so
    // verify.sh can tell the real value (#4682) from the mask.
    const props = event.ResourceProperties || {};
    const marker = props.MarkerName;
    if (marker) {
      const digest = require('crypto').createHash('sha256').update(String(props.Token)).digest('hex');
      const { SSMClient, PutParameterCommand } = require('@aws-sdk/client-ssm');
      await new SSMClient({}).send(
        new PutParameterCommand({ Name: marker, Value: 'delete-reached-handler:' + digest.slice(0, 16), Type: 'String', Overwrite: true })
      );
    }
    return { Status: 'SUCCESS', PhysicalResourceId: event.PhysicalResourceId || 'cr-v11' };
  }
  const seed = (event.ResourceProperties || {}).Seed || 'noseed';
  return {
    PhysicalResourceId: 'cr-v11-' + seed,
    // An inert literal, distinctive per seed so verify.sh can grep for it.
    Data: { Secret: 'cdkdv11crsecret' + seed },
    NoEcho: true,
  };
};
`),
    });
    const markerName = `${prefix}/param-cr-delete-marker`;
    handler.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ssm:PutParameter'],
        resources: [
          cdk.Stack.of(this).formatArn({
            service: 'ssm',
            resource: 'parameter',
            resourceName: markerName.slice(1),
          }),
        ],
      })
    );
    const cr = new cdk.CustomResource(this, 'NoEchoCr', {
      serviceToken: handler.functionArn,
      properties: { Seed: required('CDKD_V11_CR_SEED') },
    });

    if (process.env.CDKD_V11_ADD_DEPENDENT === '1') {
      new ssm.CfnParameter(this, 'CrDependent', {
        name: `${prefix}/cr-dependent`,
        type: 'String',
        value: cr.getAttString('Secret'),
      });
    }

    if (process.env.CDKD_V11_PARAM_CR === '1') {
      new cdk.CustomResource(this, 'ParamCr', {
        serviceToken: handler.functionArn,
        properties: { Token: token.valueAsString, MarkerName: markerName },
      });
    }
  }
}
