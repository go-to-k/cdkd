import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as ssm from 'aws-cdk-lib/aws-ssm';

/** Inert literals; verify.sh spells the same values. `short` stays 3 characters. */
export const SECRET_ECHO = {
  echo: 'offtpl-echo-secret-7182',
  named: 'offtpl-named-secret-7182',
  short: 'q~7',
} as const;

export class CrGetAttDataStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const namePrefix = `/cdkd-integ/cr-getatt-data/${id}`;

    const handler = new lambda.Function(this, 'CrHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(30),
      code: lambda.Code.fromInline(`
exports.handler = async (event) => {
  const requestType = event.RequestType;
  const props = event.ResourceProperties || {};
  // The secret-echo resource's event carries its NoEcho inputs in the clear:
  // never logged, so they reach no CloudWatch log group.
  if (props.Mode !== 'secret-echo') console.log('CR event:', JSON.stringify(event));
  // Delete must succeed (return SUCCESS) so destroy is clean.
  if (requestType === 'Delete') {
    return {
      Status: 'SUCCESS',
      PhysicalResourceId: event.PhysicalResourceId || 'cr-getatt-data',
    };
  }
  if (props.Mode === 'secret-echo') {
    const data = { Echo: props.Echo, Other: props.Short, Public: 'public-secret-echo-value' };
    data['Key-' + props.Echo] = 'k-echo';
    data['Named-' + props.Named] = 'k-named';
    data[props.Short] = 'k-short';
    data['X' + props.Short + 'x'] = 'k-contains-short';
    return { PhysicalResourceId: 'cr-secret-echo', Data: data };
  }
  const seed = props.Seed || 'noseed';
  const region = props.Region || 'noregion';
  // The Data map consumed via Fn::GetAtt by the SSM parameters below.
  return {
    PhysicalResourceId: 'cr-getatt-data-' + seed,
    Data: {
      ComputedValue: 'computed-' + seed,
      Another: 'another-' + region,
      NumericValue: '42',
    },
  };
};
`),
    });

    const cr = new cdk.CustomResource(this, 'MyCustomResource', {
      serviceToken: handler.functionArn,
      properties: {
        Seed: 'integ',
        Region: this.region,
      },
    });

    const computedParam = new ssm.StringParameter(this, 'ComputedParam', {
      parameterName: `${namePrefix}/computed`,
      stringValue: cr.getAttString('ComputedValue'),
    });

    new ssm.StringParameter(this, 'AnotherParam', {
      parameterName: `${namePrefix}/another`,
      stringValue: cr.getAttString('Another'),
    });

    new ssm.StringParameter(this, 'NumericParam', {
      parameterName: `${namePrefix}/numeric`,
      stringValue: cr.getAttString('NumericValue'),
    });

    computedParam.node.addDependency(cr);

    new cdk.CfnOutput(this, 'ComputedParamName', {
      value: computedParam.parameterName,
      description: 'SSM parameter name whose Value is Fn::GetAtt(CR, ComputedValue)',
    });
    new cdk.CfnOutput(this, 'ComputedValueResolved', {
      value: cr.getAttString('ComputedValue'),
      description: 'The CR ComputedValue Data attr resolved at synth/deploy time',
    });

    // allow-mode-gated-drop: verify.sh runs this arm last, then destroys the stack.
    if (process.env.CDKD_TEST_SECRET_ECHO === 'true') {
      const param = (name: string, value: string): string => {
        const p = new cdk.CfnParameter(this, name, { type: 'String', noEcho: true, default: value });
        p.overrideLogicalId(name);
        return p.valueAsString;
      };
      const secretEcho = new cdk.CustomResource(this, 'SecretEchoResource', {
        serviceToken: handler.functionArn,
        resourceType: 'Custom::CdkdSecretEcho',
        properties: {
          Mode: 'secret-echo',
          Echo: param('EchoSecret', SECRET_ECHO.echo),
          Named: param('NamedSecret', SECRET_ECHO.named),
          Short: param('ShortSecret', SECRET_ECHO.short),
        },
      });
      new cdk.CfnOutput(this, 'SecretEchoNamedValue', {
        value: secretEcho.getAttString(`Named-${SECRET_ECHO.named}`),
      }).overrideLogicalId('SecretEchoNamedValue');
      new cdk.CfnOutput(this, 'SecretEchoPublicValue', {
        value: secretEcho.getAttString('Public'),
      }).overrideLogicalId('SecretEchoPublicValue');
    }

    // Keep the response without `Status`: this arm needs the simple-handler shape, whose envelope
    // cdkd re-synthesizes.
    const noEchoHandler = new lambda.Function(this, 'NoEchoCrHandler', {
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'index.handler',
      timeout: cdk.Duration.seconds(30),
      code: lambda.Code.fromInline(`
exports.handler = async (event) => {
  console.log('NoEcho CR event:', JSON.stringify(event));
  if (event.RequestType === 'Delete') {
    return {
      Status: 'SUCCESS',
      PhysicalResourceId: event.PhysicalResourceId || 'cr-noecho',
    };
  }
  const seed = (event.ResourceProperties || {}).Seed || 'noseed';
  return {
    PhysicalResourceId: 'cr-noecho-' + seed,
    // NOT a real credential: a fixed, inert literal, so a regression that
    // leaks it into a state version discloses nothing. It is distinctive so
    // verify.sh can grep the whole state blob for it.
    Data: {
      Token: 'noecho-token-' + seed,
      // The ECHO the review round asked for: a handler returning its own
      // input inside a NoEcho response is the shape the CDK \`Provider\`
      // samples encourage, and it makes \`Data.ServiceTokenEcho\` equal this
      // resource's own \`ServiceToken\` property. Registering THAT as a
      // redaction needle would rewrite \`properties.ServiceToken\` to '***'
      // in the very state record \`CustomResourceProvider.delete\` reads it
      // back from -- where '***' is a truthy string that passes both of that
      // method's guards. verify.sh asserts the ServiceToken survives.
      ServiceTokenEcho: (event.ResourceProperties || {}).ServiceToken,
    },
    NoEcho: true,
  };
};
`),
    });

    const noEchoCr = new cdk.CustomResource(this, 'NoEchoCustomResource', {
      serviceToken: noEchoHandler.functionArn,
      properties: { Seed: process.env.CDKD_TEST_NOECHO_SEED ?? 'integ' },
    });

    new ssm.StringParameter(this, 'NoEchoParam', {
      parameterName: `${namePrefix}/noecho`,
      stringValue: noEchoCr.getAttString('Token'),
    });

    new cdk.CfnOutput(this, 'NoEchoValueResolved', {
      value: noEchoCr.getAttString('Token'),
      description: 'The NoEcho CR Token Data attr — masked in cdkd state, real on AWS',
    });

    new ssm.StringParameter(this, 'NoEchoEmbeddedParam', {
      parameterName: `${namePrefix}/noecho-embedded`,
      stringValue: `postgres://integ-user:${noEchoCr.getAttString('Token')}@db.example.invalid/app`,
    });

    new cdk.CfnOutput(this, 'NoEchoEmbeddedResolved', {
      value: `token=${noEchoCr.getAttString('Token')};`,
      description: 'The NoEcho CR Token embedded in a longer output — masked whole in cdkd state',
    });
  }
}
