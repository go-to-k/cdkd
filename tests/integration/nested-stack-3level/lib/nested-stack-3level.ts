import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as sns from 'aws-cdk-lib/aws-sns';

// covers: AWS::CloudFormation::Stack
class GreatGrandchildNestedStack extends cdk.NestedStack {
  public readonly param: ssm.StringParameter;

  constructor(
    scope: Construct,
    id: string,
    downwardValue: string,
    props?: cdk.NestedStackProps
  ) {
    super(scope, id, props);

    // Pinned so the state key `<parent>~<logicalId>` stays predictable for verify.sh.
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('GreatGrandchild');

    this.param = new ssm.StringParameter(this, 'Param', {
      // Env-overridable so verify.sh can re-synth a changed value for `cdkd diff --recursive`.
      stringValue:
        process.env['CDKD_INTEG_GGC_VALUE'] ??
        `cdkd-3level-ggc-uses-root-topic:${downwardValue}`,
      description:
        'cdkd nested-stack-3level integ - great-grandchild (depth=3) SSM parameter; value carries the root topic name passed DOWN three nested-stack boundaries',
    });
  }
}

class GrandchildNestedStack extends cdk.NestedStack {
  public readonly param: ssm.StringParameter;

  constructor(
    scope: Construct,
    id: string,
    downwardValue: string,
    props?: cdk.NestedStackProps
  ) {
    super(scope, id, props);

    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('Grandchild');

    // HandoffSecretA/B are two spellings of one secret on purpose: each leaf must persist its own
    // expression.
    const secretA = new cdk.CfnParameter(this, 'HandoffSecretA', { type: 'String' });
    secretA.overrideLogicalId('HandoffSecretA');
    const secretB = new cdk.CfnParameter(this, 'HandoffSecretB', { type: 'String' });
    secretB.overrideLogicalId('HandoffSecretB');
    const secretParamA = new ssm.StringParameter(this, 'SecretA', {
      stringValue: secretA.valueAsString,
      description:
        'cdkd nested-stack-3level integ - grandchild (depth=2) SSM parameter fed by the secret handed down two nested-stack boundaries (spelling A, issue #3094)',
    });
    (secretParamA.node.defaultChild as ssm.CfnParameter).overrideLogicalId('SecretA');
    const secretParamB = new ssm.StringParameter(this, 'SecretB', {
      stringValue: secretB.valueAsString,
      description:
        'cdkd nested-stack-3level integ - grandchild (depth=2) SSM parameter fed by the secret handed down two nested-stack boundaries (spelling B, issue #3094)',
    });
    (secretParamB.node.defaultChild as ssm.CfnParameter).overrideLogicalId('SecretB');

    const topic = new sns.Topic(this, 'Topic', {
      displayName: 'cdkd nested-stack-3level grandchild topic',
    });

    const greatGrandchild = new GreatGrandchildNestedStack(this, 'GreatGrandchild', downwardValue);

    this.param = new ssm.StringParameter(this, 'Param', {
      stringValue: `${greatGrandchild.param.parameterName}|${topic.topicName}`,
      description:
        'cdkd nested-stack-3level integ - grandchild (depth=2) SSM parameter; references the great-grandchild param name (Fn::GetAtt UP) and the sibling topic name',
    });
  }
}

class ChildNestedStack extends cdk.NestedStack {
  public readonly param: ssm.StringParameter;
  public readonly target4565Name: string;

  constructor(
    scope: Construct,
    id: string,
    downwardValue: string,
    stage: string,
    w1: { secretName: string; paramName: string },
    target4565Name: string,
    props?: cdk.NestedStackProps
  ) {
    super(scope, id, props);

    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('Child');

    // Use the L1 `ref`, never `parameterName`: a literal name folds into the root's text, and the
    // root would read no child output.
    const target4565 = new ssm.CfnParameter(this, 'Target4565', {
      name: target4565Name,
      type: 'String',
      value: 'cdkd-3level-4565-target',
      description: 'cdkd nested-stack-3level integ - #4565 child resource behind a clean output',
    });
    target4565.overrideLogicalId('Target4565');
    this.target4565Name = target4565.ref;

    // The secretsmanager reference is deliberate (value records as `***`). The fixed name is swept
    // by verify.sh's cleanup.
    const input4543 = new cdk.CfnParameter(this, 'Input4543', { type: 'String' });
    input4543.overrideLogicalId('Input4543');
    const w1Param = new ssm.CfnParameter(this, 'W1Script', {
      name: w1.paramName,
      type: 'String',
      description:
        'cdkd nested-stack-3level integ - #4543 masked script reading a root-passed parameter',
      value: cdk.Fn.base64(
        `#!/bin/bash\nINPUT=${input4543.valueAsString}\nPW={{resolve:secretsmanager:${w1.secretName}:SecretString:w1::}}\n`
      ),
    });
    w1Param.overrideLogicalId('W1Script');

    const secretA = new cdk.CfnParameter(this, 'HandoffSecretA', { type: 'String' });
    secretA.overrideLogicalId('HandoffSecretA');
    const secretB = new cdk.CfnParameter(this, 'HandoffSecretB', { type: 'String' });
    secretB.overrideLogicalId('HandoffSecretB');

    const grandchild = new GrandchildNestedStack(this, 'Grandchild', downwardValue, {
      parameters: {
        HandoffSecretA: secretA.valueAsString,
        HandoffSecretB: secretB.valueAsString,
      },
    });

    this.param = new ssm.StringParameter(this, 'Param', {
      stringValue: grandchild.param.parameterName,
      description: `cdkd nested-stack-3level integ - child (depth=1) SSM parameter that references the grandchild param name via Fn::GetAtt across the boundary (stage ${stage})`,
    });
  }
}

/**
 * The `gc-` prefix is deliberate: it makes the value an Fn::Join, so all three debug lines per
 * parameter appear.
 */
class FramedGrandchildNestedStack extends cdk.NestedStack {
  constructor(scope: Construct, id: string, props?: cdk.NestedStackProps) {
    super(scope, id, props);

    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('FramedGrandchild');

    for (const name of ['SsmPass', 'SsmWrap', 'OutPass', 'OutWrap', 'NestPass', 'VarPass', 'IfPass'] as const) {
      const parameter = new cdk.CfnParameter(this, `Gc${name}`, { type: 'String' });
      parameter.overrideLogicalId(`Gc${name}`);
      const consumer = new ssm.StringParameter(this, `Framed${name}`, {
        stringValue: `gc-${parameter.valueAsString}`,
        description: `cdkd nested-stack-3level integ - #3156 / #3306 grandchild consumer of Gc${name}`,
      });
      (consumer.node.defaultChild as ssm.CfnParameter).overrideLogicalId(`Framed${name}`);
    }
  }
}

/**
 * Must own nothing but the grandchild nested stack, so that row's bag holds only what the root
 * hands down.
 */
class FramedNestedStack extends cdk.NestedStack {
  constructor(scope: Construct, id: string, props?: cdk.NestedStackProps) {
    super(scope, id, props);

    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('Framed');

    const pinSsm = new cdk.CfnParameter(this, 'MidPinSsm', { type: 'String' });
    pinSsm.overrideLogicalId('MidPinSsm');
    const pinOut = new cdk.CfnParameter(this, 'MidPinOut', { type: 'String' });
    pinOut.overrideLogicalId('MidPinOut');
    const pinNest = new cdk.CfnParameter(this, 'MidPinNest', { type: 'String' });
    pinNest.overrideLogicalId('MidPinNest');
    const pinVar = new cdk.CfnParameter(this, 'MidPinVar', { type: 'String' });
    pinVar.overrideLogicalId('MidPinVar');
    const pinIf = new cdk.CfnParameter(this, 'MidPinIf', { type: 'String' });
    pinIf.overrideLogicalId('MidPinIf');

    new FramedGrandchildNestedStack(this, 'FramedGrandchild', {
      parameters: {
        GcSsmPass: pinSsm.valueAsString,
        GcSsmWrap: cdk.Fn.join('', ['m-', pinSsm.valueAsString]),
        GcOutPass: pinOut.valueAsString,
        GcOutWrap: cdk.Fn.join('', ['m-', pinOut.valueAsString]),
        GcNestPass: pinNest.valueAsString,
        GcVarPass: pinVar.valueAsString,
        GcIfPass: pinIf.valueAsString,
      },
    });
  }
}

export class NestedStack3Level extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const rootTopic = new sns.Topic(this, 'RootTopic', {
      displayName: 'cdkd nested-stack-3level root topic',
    });

    // Two spellings of one secret, as literal strings on purpose. verify.sh creates the secret:
    // keep the name in sync.
    const account = cdk.Stack.of(this).account;
    const secretName = `cdkd-3level-secret-${account}`;
    const stage = new cdk.CfnParameter(this, 'Stage4094', {
      type: 'String',
      default: 'stage-4094',
    });
    stage.overrideLogicalId('Stage4094');
    const input4543 = new cdk.CfnParameter(this, 'Input4543', {
      type: 'String',
      default: process.env['CDKD_TEST_4543_INPUT'] ?? 'one',
    });
    input4543.overrideLogicalId('Input4543');
    const child = new ChildNestedStack(
      this,
      'Child',
      rootTopic.topicName,
      stage.valueAsString,
      // Keep in sync with verify.sh's W1_PARAM_NAME.
      { secretName, paramName: `cdkd-3level-w1-${account}` },
      // Keep in sync with verify.sh's T4565_NAME_ONE / T4565_NAME_TWO.
      `cdkd-3level-t4565-${account}-${process.env['CDKD_TEST_4565_TARGET'] ?? 'one'}`,
      {
        parameters: {
          HandoffSecretA: `{{resolve:secretsmanager:${secretName}:SecretString:handoff::}}`,
          HandoffSecretB: `{{resolve:secretsmanager:${secretName}:SecretString:handoff:AWSCURRENT:}}`,
          Input4543: input4543.valueAsString,
        },
      }
    );

    // Use cdk.Aws pseudo params, not Stack.of(this): a resolved value folds into literal text.
    // Keep names in sync with verify.sh.
    const always = new cdk.CfnCondition(this, 'Always3306', {
      expression: cdk.Fn.conditionNot(cdk.Fn.conditionEquals(cdk.Aws.REGION, 'none')),
    });
    always.overrideLogicalId('Always3306');
    new FramedNestedStack(this, 'Framed', {
      parameters: {
        MidPinNest: cdk.Fn.join('', [
          'pin3306n:',
          cdk.Fn.sub('{{resolve:ssm:cdkd-3level-pinssm-${AWS::AccountId}}}'),
        ]),
        MidPinVar: cdk.Fn.sub('pin3306v:${V}', {
          V: `{{resolve:ssm:cdkd-3level-pinssm-${account}}}`,
        }),
        MidPinIf: cdk.Fn.conditionIf(
          'Always3306',
          cdk.Fn.join('', ['pin3306i:{{resolve:ssm:cdkd-3level-pinssm-', cdk.Aws.ACCOUNT_ID, '}}']),
          'none'
        ).toString(),
        MidPinSsm: cdk.Fn.join('', [
          'pin3156s:{{resolve:ssm:cdkd-3level-pinssm-',
          cdk.Aws.ACCOUNT_ID,
          '}}',
        ]),
        MidPinOut: cdk.Fn.join('', [
          'pin3156o:{{resolve:secretsmanager:cdkd-3level-secret-',
          cdk.Aws.ACCOUNT_ID,
          ':SecretString:pin}}@',
          cdk.Aws.REGION,
        ]),
      },
    });

    // CDKD_TEST_4565_TARGET must change only the child, never this template. The fixed name is
    // swept by verify.sh's cleanup.
    const root4565 = new ssm.CfnParameter(this, 'Root4565Script', {
      name: `cdkd-3level-r4565-${account}`,
      type: 'String',
      description:
        'cdkd nested-stack-3level integ - #4565 masked script reading a clean nested-stack output',
      value: cdk.Fn.base64(
        `#!/bin/bash\nTARGET=${child.target4565Name}\nPW={{resolve:secretsmanager:${secretName}:SecretString:w1::}}\n`
      ),
    });
    root4565.overrideLogicalId('Root4565Script');

    new ssm.StringParameter(this, 'RootRef', {
      stringValue: child.param.parameterName,
      description:
        'cdkd nested-stack-3level integ - root SSM parameter that references the child param name via Fn::GetAtt (transitively pulls the full 4-level chain)',
    });
  }
}
