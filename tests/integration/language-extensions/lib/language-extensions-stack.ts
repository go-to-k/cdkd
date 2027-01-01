import * as cdk from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

// covers: AWS::SQS::Queue
// covers: AWS::SSM::Parameter
// covers: AWS::SecretsManager::Secret
// covers: AWS::Lambda::Function
// covers: AWS::Events::Rule
// covers: AWS::Cognito::UserPool
// covers: AWS::ApiGateway::RestApi
// covers: AWS::ApiGateway::Deployment
// covers: AWS::ApiGateway::Stage
// Fn::ForEach cannot be written through constructs: it is a key under Resources.
class ChildStack extends cdk.NestedStack {
  _toCloudFormation(): unknown {
    const t = super._toCloudFormation() as {
      Resources: Record<string, unknown>;
      Outputs?: Record<string, unknown>;
    };
    const decided = { 'Fn::If': ['IsProd', { 'Fn::Join': ['-', [{ Ref: 'Z' }, { Ref: 'ProdOnly' }]] }, 'dev'] };
    const prefix = this.nestedStackParent!.stackName;
    t.Resources['ProdOnly'] = {
      Type: 'AWS::SSM::Parameter',
      Condition: 'IsProd',
      Properties: { Type: 'String', Name: `/${prefix}/prod-only`, Value: 'x' },
    };
    // The list and its length come from the parent; each item's value from a condition on it.
    t.Resources['Fn::ForEach::ZoneItems'] = [
      'Z',
      { Ref: 'Zones' },
      {
        'Zone${Z}': {
          Type: 'AWS::SSM::Parameter',
          Properties: { Type: 'String', Name: { 'Fn::Sub': `/${prefix}/zone-\${Z}` }, Value: decided },
          UpdateReplacePolicy: { 'Fn::If': ['IsProd', 'Retain', 'Delete'] },
        },
      },
    ];
    // The branch not taken names an SSM parameter that does not exist: CloudFormation never reads it.
    t.Resources['Looked'] = {
      Type: 'AWS::SSM::Parameter',
      Properties: {
        Type: 'String',
        Name: `/${prefix}/looked`,
        Value: {
          'Fn::Join': [
            '|',
            [
              { 'Fn::If': ['IsProd', 'looked', `{{resolve:ssm:/${prefix}/absent}}`] },
              { 'Fn::Select': [0, { 'Fn::Split': ['-', { Ref: 'AWS::StackName' }] }] },
            ],
          ],
        },
      },
    };
    t.Resources['Document'] = {
      Type: 'AWS::SSM::Parameter',
      Properties: {
        Type: 'String',
        Name: `/${prefix}/document`,
        Value: {
          'Fn::ToJsonString': {
            zones: { 'Fn::Length': { Ref: 'Zones' } },
            level: { 'Fn::If': ['IsProd', 'high', 'low'] },
            other: { 'Fn::If': ['IsProd', { Ref: 'ProdOnly' }, 'none'] },
            stack: { Ref: 'AWS::Region' },
          },
        },
      },
    };
    t.Outputs = {
      ...t.Outputs,
      'Fn::ForEach::ZoneOutputs': ['Z', { Ref: 'Zones' }, { 'Out${Z}': { Value: decided } }],
    };
    return t;
  }
}

export class LanguageExtensionsStack extends cdk.Stack {
  private readonly names: string[];

  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    this.addTransform('AWS::LanguageExtensions');
    this.names =
      process.env.CDKD_TEST_UPDATE === 'true' ? ['Alpha', 'Gamma'] : ['Alpha', 'Beta', 'Gamma'];

    const token = new cdk.CfnParameter(this, 'Token', {
      type: 'String',
      noEcho: true,
      default: 'cdkd-integ-langext-token-value',
    });
    new ssm.CfnParameter(this, 'TokenParam', {
      type: 'String',
      name: cdk.Fn.sub('/${AWS::StackName}/token'),
      value: cdk.Fn.sub('token=${T}', { T: token.valueAsString }),
    });

    // CloudFormation escapes no NoEcho value.
    const raw = new cdk.CfnParameter(this, 'Raw', { type: 'String', noEcho: true, default: 'integ "raw" value' });
    const rawDocument = new ssm.CfnParameter(this, 'RawDocument', {
      type: 'String',
      name: `/${this.stackName}/raw`,
      value: 'overridden',
    });
    rawDocument.addPropertyOverride('Value', { 'Fn::ToJsonString': { raw: raw.valueAsString } });

    const anchor = new sqs.CfnQueue(this, 'Anchor', {
      queueName: cdk.Fn.sub('${AWS::StackName}-anchor'),
    });
    const child = new ChildStack(this, 'Child', {
      parameters: {
        Stage: 'prod',
        Extra: anchor.attrQueueName,
        Zones: 'a,b',
        Password: `{{resolve:secretsmanager:${process.env.CDKD_INTEG_LANGEXT_SECRET ?? 'unset'}:SecretString:password::}}`,
        Quoted: 'say "hi" \\o/',
      },
    });
    child.templateOptions.transforms = ['AWS::LanguageExtensions'];
    new ssm.CfnParameter(child, 'FromParent', {
      type: 'String',
      name: cdk.Fn.sub('/${Q}/from-parent', { Q: anchor.attrQueueName }),
      value: cdk.Fn.sub('${AWS::StackName}|${Q}', { Q: anchor.attrQueueName }),
    });
    // Each Default would pick the other branch: the transform must not settle these with it.
    const stage = new cdk.CfnParameter(child, 'Stage', { type: 'String', default: 'dev' });
    new cdk.CfnParameter(child, 'Zones', { type: 'CommaDelimitedList', default: 'q' });
    const extra = new cdk.CfnParameter(child, 'Extra', { type: 'String', default: '' });
    const password = new cdk.CfnParameter(child, 'Password', { type: 'String' });
    const quoted = new cdk.CfnParameter(child, 'Quoted', { type: 'String' });
    const login = new secretsmanager.CfnSecret(child, 'Login', { description: 'cdkd integ' });
    login.addPropertyOverride('SecretString', {
      'Fn::ToJsonString': {
        user: 'admin',
        password: password.valueAsString,
        inner: { 'Fn::ToJsonString': { quoted: quoted.valueAsString, password: password.valueAsString } },
      },
    });
    const isProd = new cdk.CfnCondition(child, 'IsProd', {
      expression: cdk.Fn.conditionEquals(stage.valueAsString, 'prod'),
    });
    const hasExtra = new cdk.CfnCondition(child, 'HasExtra', {
      expression: cdk.Fn.conditionNot(cdk.Fn.conditionEquals(extra.valueAsString, '')),
    });
    const childKept = new ssm.CfnParameter(child, 'Kept', {
      type: 'String',
      name: `/${this.stackName}/child-kept`,
      value: cdk.Fn.join('|', [
        cdk.Fn.conditionIf(isProd.logicalId, 'prod', 'dev').toString(),
        cdk.Fn.conditionIf(hasExtra.logicalId, 'extra', 'none').toString(),
      ]),
    });
    childKept.addOverride('DeletionPolicy', { 'Fn::If': ['IsProd', 'Retain', 'Delete'] });

    const isMe = new cdk.CfnCondition(this, 'IsMe', {
      expression: cdk.Fn.conditionEquals(cdk.Aws.STACK_NAME, this.stackName),
    });
    const kept = new ssm.CfnParameter(this, 'Kept', {
      type: 'String',
      name: `/${this.stackName}/kept`,
      value: cdk.Fn.conditionIf(isMe.logicalId, 'mine', 'other').toString(),
    });
    kept.addOverride('DeletionPolicy', { 'Fn::If': ['IsMe', 'Retain', 'Delete'] });
    // Named from the child's own stack name, which CloudFormation spells <Parent>-<Row>-<SUFFIX>.
    const childName = cdk.Stack.of(child).stackName;
    new ssm.CfnParameter(child, 'OwnName', {
      type: 'String',
      name: `/${childName}/own-name`,
      value: cdk.Fn.join('|', [childName, cdk.Stack.of(child).stackId]),
    });
  }

  _toCloudFormation(): unknown {
    const t = super._toCloudFormation() as { Resources: Record<string, unknown> };
    t.Resources['Fn::ForEach::Queues'] = [
      'Q',
      this.names,
      {
        'Queue${Q}': {
          Type: 'AWS::SQS::Queue',
          Properties: { QueueName: { 'Fn::Sub': '${AWS::StackName}-${Q}' } },
        },
      },
    ];
    t.Resources['Summary'] = {
      Type: 'AWS::SSM::Parameter',
      Properties: {
        Type: 'String',
        Name: { 'Fn::Sub': '/${AWS::StackName}/summary' },
        Value: {
          'Fn::ToJsonString': {
            count: { 'Fn::Length': this.names },
            stack: { Ref: 'AWS::StackName' },
            id: { Ref: 'AWS::StackId' },
            region: { Ref: 'AWS::Region' },
          },
        },
      },
    };
    return t;
  }
}

function tick(scope: Construct, name: string, enabled: unknown): void {
  new cdk.CfnResource(scope, 'Tick', {
    type: 'AWS::Serverless::Function',
    properties: {
      FunctionName: `${name}-tick`,
      Runtime: 'nodejs22.x',
      Handler: 'index.handler',
      InlineCode: 'exports.handler = async () => {};',
      Events: {
        Hourly: {
          Type: 'Schedule',
          // An invocation during the run would leave a log group no stack owns.
          Properties: {
            Name: `${name}-hourly`,
            Schedule: 'cron(0 0 1 1 ? 2099)',
            Enabled: enabled,
          },
        },
      },
    },
  });
}

/** The transform settles the condition before `AWS::Serverless` reads the schedule's state. */
export class LanguageExtensionsSamStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    this.addTransform('AWS::LanguageExtensions');
    this.addTransform('AWS::Serverless-2016-10-31');
    const isMe = new cdk.CfnCondition(this, 'IsMe', {
      expression: cdk.Fn.conditionEquals(cdk.Aws.STACK_NAME, this.stackName),
    });
    tick(this, this.stackName, cdk.Fn.conditionIf(isMe.logicalId, false, true));
  }
}

/** What each transform reads of a parameter the parent stack passes. */
export class LanguageExtensionsNestedStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const name = this.stackName;
    // Created by this deploy, so its name cannot be looked up while the child's macros expand.
    const source = new ssm.CfnParameter(this, 'Source', {
      type: 'String',
      name: `/${name}/source`,
      value: 'from-source',
    });
    const typed = new cdk.NestedStack(this, 'Typed', { parameters: { SourceName: source.ref } });
    typed.templateOptions.transforms = ['AWS::LanguageExtensions'];
    const sourceName = new cdk.CfnParameter(typed, 'SourceName', {
      type: 'AWS::SSM::Parameter::Value<String>',
      default: `/${name}/no-such-default`,
    });
    new ssm.CfnParameter(typed, 'FromSource', {
      type: 'String',
      name: `/${name}/from-source`,
      value: cdk.Fn.join('', ['got ', sourceName.valueAsString]),
    });

    // SAM writes the alias name into the template, so the constrained Default must not reach it.
    const aliased = new cdk.NestedStack(this, 'Aliased', { parameters: { AliasName: 'prod' } });
    aliased.templateOptions.transforms = ['AWS::Serverless-2016-10-31'];
    const aliasName = new cdk.CfnParameter(aliased, 'AliasName', {
      type: 'String',
      default: 'dev',
      allowedValues: ['dev', 'prod'],
    });
    new cdk.CfnResource(aliased, 'Aliasing', {
      type: 'AWS::Serverless::Function',
      properties: {
        FunctionName: `${name}-aliased`,
        Runtime: 'nodejs22.x',
        Handler: 'index.handler',
        InlineCode: 'exports.handler = async () => {};',
        AutoPublishAlias: aliasName.valueAsString,
      },
    });

    // SAM runs first here and takes the unsettled condition for true, whatever it settles to.
    const samFirst = new cdk.NestedStack(this, 'SamFirst', { parameters: { Stage: source.ref } });
    samFirst.templateOptions.transforms = ['AWS::Serverless-2016-10-31', 'AWS::LanguageExtensions'];
    const stage = new cdk.CfnParameter(samFirst, 'Stage', { type: 'String', default: 'dev' });
    const never = new cdk.CfnCondition(samFirst, 'Never', {
      expression: cdk.Fn.conditionEquals(stage.valueAsString, 'never'),
    });
    tick(samFirst, name, cdk.Fn.conditionIf(never.logicalId, true, false));

    // Created by this deploy too: SAM writes the authorizer from a stand-in for the pool's ARN.
    const pool = new cognito.UserPool(this, 'Pool', {
      userPoolName: `${name}-pool`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    (pool.node.defaultChild as cognito.CfnUserPool).overrideLogicalId('Pool');
    const guarded = new cdk.NestedStack(this, 'Guarded', { parameters: { PoolArn: pool.userPoolArn } });
    guarded.templateOptions.transforms = ['AWS::Serverless-2016-10-31'];
    const poolArn = new cdk.CfnParameter(guarded, 'PoolArn', { type: 'String' });
    const integration = {
      type: 'mock',
      requestTemplates: { 'application/json': '{"statusCode": 200}' },
      responses: { default: { statusCode: '200' } },
    };
    new cdk.CfnResource(guarded, 'GuardedApi', {
      type: 'AWS::Serverless::Api',
      properties: {
        Name: `${name}-guarded`,
        StageName: 'test',
        DefinitionBody: {
          swagger: '2.0',
          info: { title: `${name}-guarded`, version: '1.0' },
          paths: {
            '/guarded': {
              get: {
                responses: { '200': { description: 'ok' } },
                'x-amazon-apigateway-integration': integration,
              },
            },
          },
        },
        Auth: {
          DefaultAuthorizer: 'Pool',
          Authorizers: { Pool: { UserPoolArn: poolArn.valueAsString } },
        },
      },
    });
  }
}
