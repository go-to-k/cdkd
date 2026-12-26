import * as cdk from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as events from 'aws-cdk-lib/aws-events';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';

/**
 * Nothing here creates the secret or SecureString parameter: verify.sh creates and deletes both
 * out of band.
 * covers: AWS::CloudFormation::Stack
 * covers: AWS::SSM::Parameter
 * covers: AWS::Events::Rule
 */
class SecretBearingChild extends cdk.NestedStack {
  public readonly stageOutput: string;

  constructor(
    scope: Construct,
    id: string,
    names: {
      stageParamName: string;
      secureParamName: string;
      unrelatedParamName: string;
      handoffParamName: string;
      handoffSubParamName: string;
      handoffMixedParamName: string;
      handoffSpansParamName: string;
      handoffSpansIfParamName: string;
      fallthroughParamName: string;
      fallthroughReversedParamName: string;
      fallthroughEmbedReversedParamName: string;
      fallthroughSelectReversedParamName: string;
      fallthroughMixedReversedParamName: string;
      fallthroughColonReversedParamName: string;
      fallthroughIfReversedParamName: string;
      fallthroughSubSelectReversedParamName: string;
      fallthroughShrinkRuleName: string;
      fallthroughIfTwoWaysParamName: string;
      fallthroughIfAttributeParamName: string;
      fallthroughShrinkTwoRuleName: string;
      fallthroughPseudoSubParamName: string;
      pinParamName: string;
      pinParamDescription: string;
      pinTwinParamName: string;
      pinJoinParamName: string;
      pinJoinParamDescription: string;
      colonTouchParamName: string;
      colonTouchDescription: string;
      listRuleName: string;
      unrelatedLiteral: string;
      handoffAllowedPattern?: string;
      listRuleDescription: string;
      plainOutputValue: string;
      sharedReferenceA: string;
      sharedReferenceB: string;
      embedReferenceA: string;
      embedReferenceB: string;
      multiReferenceA: string;
      multiReferenceB: string;
      stageParamDescription: string;
    },
    props?: cdk.NestedStackProps
  ) {
    super(scope, id, props);

    // Pinned so the child's state key is `<parent>~Child`, which verify.sh relies on.
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('Child');

    // Logical ids are pinned because the parent's Parameters block and verify.sh use these exact
    // names.
    const stage = new cdk.CfnParameter(this, 'SecretStage', { type: 'String' });
    stage.overrideLogicalId('SecretStage');
    const securePassword = new cdk.CfnParameter(this, 'SecurePassword', { type: 'String' });
    securePassword.overrideLogicalId('SecurePassword');

    const handoffA = new cdk.CfnParameter(this, 'HandoffSecretA', { type: 'String' });
    handoffA.overrideLogicalId('HandoffSecretA');
    const handoffB = new cdk.CfnParameter(this, 'HandoffSecretB', { type: 'String' });
    handoffB.overrideLogicalId('HandoffSecretB');
    const mixedA = new cdk.CfnParameter(this, 'MixedSecretA', { type: 'String' });
    mixedA.overrideLogicalId('MixedSecretA');
    const mixedB = new cdk.CfnParameter(this, 'MixedSecretB', { type: 'String' });
    mixedB.overrideLogicalId('MixedSecretB');
    const spanA = new cdk.CfnParameter(this, 'SpanSecretA', { type: 'String' });
    spanA.overrideLogicalId('SpanSecretA');
    const spanB = new cdk.CfnParameter(this, 'SpanSecretB', { type: 'String' });
    spanB.overrideLogicalId('SpanSecretB');
    const fallConn = new cdk.CfnParameter(this, 'FallConnA', { type: 'String' });
    fallConn.overrideLogicalId('FallConnA');
    const fallSecret = new cdk.CfnParameter(this, 'FallSecretB', { type: 'String' });
    fallSecret.overrideLogicalId('FallSecretB');
    const fallConn2 = new cdk.CfnParameter(this, 'FallConnA2', { type: 'String' });
    fallConn2.overrideLogicalId('FallConnA2');
    const fallSecret2 = new cdk.CfnParameter(this, 'FallSecretB2', { type: 'String' });
    fallSecret2.overrideLogicalId('FallSecretB2');

    // The list plaintext must be comma-free: cdkd refuses a secret that the CommaDelimitedList
    // split would shred.
    const listA = new cdk.CfnParameter(this, 'ListSecretA', { type: 'CommaDelimitedList' });
    listA.overrideLogicalId('ListSecretA');
    const listB = new cdk.CfnParameter(this, 'ListSecretB', { type: 'CommaDelimitedList' });
    listB.overrideLogicalId('ListSecretB');

    const listPublic = new cdk.CfnParameter(this, 'ListPublic', { type: 'CommaDelimitedList' });
    listPublic.overrideLogicalId('ListPublic');

    const subFloorPin = new cdk.CfnParameter(this, 'SubFloorPin', { type: 'String' });
    subFloorPin.overrideLogicalId('SubFloorPin');
    const subFloorPinTwin = new cdk.CfnParameter(this, 'SubFloorPinTwin', { type: 'String' });
    subFloorPinTwin.overrideLogicalId('SubFloorPinTwin');
    const subFloorPinJoin = new cdk.CfnParameter(this, 'SubFloorPinJoin', { type: 'String' });
    subFloorPinJoin.overrideLogicalId('SubFloorPinJoin');
    // Consume only from the condition, never a resource property: this arm reads debug lines and
    // must persist nothing.
    const subFloorPinSsm = new cdk.CfnParameter(this, 'SubFloorPinSsm', { type: 'String' });
    subFloorPinSsm.overrideLogicalId('SubFloorPinSsm');
    const pinSsmCondition = new cdk.CfnCondition(this, 'PinSsmNeverMatches', {
      expression: cdk.Fn.conditionEquals(cdk.Fn.join('', ['x-', subFloorPinSsm.valueAsString]), 'never'),
    });
    pinSsmCondition.overrideLogicalId('PinSsmNeverMatches');
    const mixed7077 = new cdk.CfnParameter(this, 'Mixed7077', { type: 'String' });
    mixed7077.overrideLogicalId('Mixed7077');
    const piece7077Condition = new cdk.CfnCondition(this, 'Piece7077NeverMatches', {
      expression: cdk.Fn.conditionEquals(
        cdk.Fn.select(0, cdk.Fn.split('/', mixed7077.valueAsString)),
        'never'
      ),
    });
    piece7077Condition.overrideLogicalId('Piece7077NeverMatches');

    const stageParam = new ssm.StringParameter(this, 'StageParam', {
      parameterName: names.stageParamName,
      stringValue: stage.valueAsString,
      description: names.stageParamDescription,
    });
    ((stageParam.node.defaultChild as ssm.CfnParameter)).overrideLogicalId('StageParam');

    const secureParam = new ssm.StringParameter(this, 'SecureParam', {
      parameterName: names.secureParamName,
      stringValue: securePassword.valueAsString,
      description: 'cdkd nested-stack-secret integ - child consumer of the SecureString parameter',
    });
    ((secureParam.node.defaultChild as ssm.CfnParameter)).overrideLogicalId('SecureParam');

    const unrelatedParam = new ssm.StringParameter(this, 'UnrelatedParam', {
      parameterName: names.unrelatedParamName,
      // Must stay a plain literal (no intrinsic) that contains the stage secret plaintext as a
      // substring.
      stringValue: names.unrelatedLiteral,
      description:
        'cdkd nested-stack-secret integ - #2087 discriminator: an unrelated literal containing the secret plaintext',
    });
    ((unrelatedParam.node.defaultChild as ssm.CfnParameter)).overrideLogicalId('UnrelatedParam');

    // Keep both leaves in ONE resource: secret bags are per logical id, so splitting them makes
    // this arm vacuous.
    const handoffPair = new ssm.StringParameter(this, 'HandoffPair', {
      parameterName: names.handoffParamName,
      stringValue: handoffA.valueAsString,
      description: handoffB.valueAsString,
      // A third property so phase 2c makes this a real UPDATE; without it the child never
      // re-resolves the two leaves.
      ...(names.handoffAllowedPattern !== undefined && {
        allowedPattern: names.handoffAllowedPattern,
      }),
    });
    ((handoffPair.node.defaultChild as ssm.CfnParameter)).overrideLogicalId('HandoffPair');

    // Keep as its own resource: beside the pair, the result depends on resolve order. Keep it over
    // HandoffSecretA: HandoffSecretB passes even with the collapse.
    const handoffSub = new ssm.StringParameter(this, 'HandoffSub', {
      parameterName: names.handoffSubParamName,
      stringValue: cdk.Fn.sub('postgres://u:${HandoffSecretA}@host'),
      description:
        'cdkd nested-stack-secret integ - #2291 round 2: an EMBEDDING leaf over the losing parameter',
    });
    ((handoffSub.node.defaultChild as ssm.CfnParameter)).overrideLogicalId('HandoffSub');

    // Description must resolve before Value (CDK renders SSM properties alphabetically), or this
    // arm is vacuous.
    const handoffMixed = new ssm.StringParameter(this, 'HandoffMixed', {
      parameterName: names.handoffMixedParamName,
      stringValue: mixedB.valueAsString,
      description: cdk.Fn.sub('x-${MixedSecretA}'),
      ...(names.handoffAllowedPattern !== undefined && {
        allowedPattern: names.handoffAllowedPattern,
      }),
    });
    ((handoffMixed.node.defaultChild as ssm.CfnParameter)).overrideLogicalId('HandoffMixed');

    const fallthroughPair = new ssm.StringParameter(this, 'FallthroughPair', {
      parameterName: names.fallthroughParamName,
      stringValue: fallSecret.valueAsString,
      description: fallConn.valueAsString,
    });
    ((fallthroughPair.node.defaultChild as ssm.CfnParameter)).overrideLogicalId('FallthroughPair');

    const fallthroughPairReversed = new ssm.StringParameter(this, 'FallthroughPairReversed', {
      parameterName: names.fallthroughReversedParamName,
      stringValue: fallSecret2.valueAsString,
      description: fallConn2.valueAsString,
    });
    ((fallthroughPairReversed.node.defaultChild as ssm.CfnParameter)).overrideLogicalId(
      'FallthroughPairReversed'
    );
    const fallthroughEmbedReversed = new ssm.StringParameter(this, 'FallthroughEmbedReversed', {
      parameterName: names.fallthroughEmbedReversedParamName,
      stringValue: fallSecret2.valueAsString,
      description: `x-${fallConn2.valueAsString}`,
    });
    ((fallthroughEmbedReversed.node.defaultChild as ssm.CfnParameter)).overrideLogicalId(
      'FallthroughEmbedReversed'
    );
    const fallthroughSelectReversed = new ssm.StringParameter(this, 'FallthroughSelectReversed', {
      parameterName: names.fallthroughSelectReversedParamName,
      stringValue: 'fallselect4644',
      description: cdk.Fn.select(0, cdk.Fn.split('@', fallConn2.valueAsString)),
    });
    ((fallthroughSelectReversed.node.defaultChild as ssm.CfnParameter)).overrideLogicalId(
      'FallthroughSelectReversed'
    );
    const fallthroughMixedReversed = new ssm.StringParameter(this, 'FallthroughMixedReversed', {
      parameterName: names.fallthroughMixedReversedParamName,
      stringValue: fallSecret2.valueAsString,
      description: cdk.Fn.select(0, cdk.Fn.split('@', fallConn2.valueAsString)),
    });
    ((fallthroughMixedReversed.node.defaultChild as ssm.CfnParameter)).overrideLogicalId(
      'FallthroughMixedReversed'
    );
    const colonPieces = cdk.Fn.split(':', fallConn2.valueAsString);
    const fallthroughColonReversed = new ssm.StringParameter(this, 'FallthroughColonReversed', {
      parameterName: names.fallthroughColonReversedParamName,
      stringValue: cdk.Fn.join('|', colonPieces),
      description: cdk.Fn.select(1, colonPieces),
    });
    ((fallthroughColonReversed.node.defaultChild as ssm.CfnParameter)).overrideLogicalId(
      'FallthroughColonReversed'
    );
    const colonTouch = new ssm.StringParameter(this, 'ColonTouch', {
      parameterName: names.colonTouchParamName,
      stringValue: 'colontouch4914',
      description: names.colonTouchDescription,
    });
    ((colonTouch.node.defaultChild as ssm.CfnParameter)).overrideLogicalId('ColonTouch');

    const fall4919On = new cdk.CfnCondition(this, 'Fall4919On', {
      expression: cdk.Fn.conditionEquals('on', 'on'),
    });
    fall4919On.overrideLogicalId('Fall4919On');
    const fall4919Off = new cdk.CfnCondition(this, 'Fall4919Off', {
      expression: cdk.Fn.conditionEquals('on', 'off'),
    });
    fall4919Off.overrideLogicalId('Fall4919Off');
    const fallthroughIfReversed = new ssm.StringParameter(this, 'FallthroughIfReversed', {
      parameterName: names.fallthroughIfReversedParamName,
      stringValue: fallSecret2.valueAsString,
      description: cdk.Fn.conditionIf(
        fall4919On.logicalId,
        cdk.Fn.select(0, cdk.Fn.split('@', fallConn2.valueAsString)),
        'none'
      ).toString(),
    });
    ((fallthroughIfReversed.node.defaultChild as ssm.CfnParameter)).overrideLogicalId(
      'FallthroughIfReversed'
    );
    // Overridden because CDK folds `Fn.select` over a literal list to its element.
    const fallthroughSubSelectReversed = new ssm.StringParameter(
      this,
      'FallthroughSubSelectReversed',
      {
        parameterName: names.fallthroughSubSelectReversedParamName,
        stringValue: fallSecret2.valueAsString,
        description: 'replaced by the override below',
      }
    );
    const subSelectCfn = fallthroughSubSelectReversed.node.defaultChild as ssm.CfnParameter;
    subSelectCfn.overrideLogicalId('FallthroughSubSelectReversed');
    subSelectCfn.addPropertyOverride('Description', {
      'Fn::Select': [0, [{ 'Fn::Sub': '${FallConnA2}' }]],
    });
    const fallthroughShrinkRule = new events.CfnRule(this, 'FallthroughShrinkRule', {
      name: names.fallthroughShrinkRuleName,
      description: fallSecret2.valueAsString,
      eventPattern: {
        source: ['cdkd.integ.nested-stack-secret'],
        detail: {
          dropped: [
            cdk.Fn.conditionIf(fall4919Off.logicalId, 'never', cdk.Aws.NO_VALUE),
            fallConn2.valueAsString,
          ],
          kept: [cdk.Fn.conditionIf(fall4919On.logicalId, fallConn2.valueAsString, cdk.Aws.NO_VALUE)],
        },
      },
    });
    fallthroughShrinkRule.overrideLogicalId('FallthroughShrinkRule');

    const fallthroughIfTwoWays = new ssm.StringParameter(this, 'FallthroughIfTwoWays', {
      parameterName: names.fallthroughIfTwoWaysParamName,
      stringValue: fallSecret2.valueAsString,
      description: 'replaced by the override below',
    });
    const ifTwoWaysCfn = fallthroughIfTwoWays.node.defaultChild as ssm.CfnParameter;
    ifTwoWaysCfn.overrideLogicalId('FallthroughIfTwoWays');
    ifTwoWaysCfn.addPropertyOverride('Description', {
      'Fn::If': [
        'Fall4919Off',
        { Ref: 'FallSecretB2' },
        {
          'Fn::Select': [
            0,
            { 'Fn::Split': ['@', { 'Fn::Select': [2, { 'Fn::Split': [':', { Ref: 'FallConnA2' }] }] }] },
          ],
        },
      ],
    });
    const fallthroughShrinkTwo = new events.CfnRule(this, 'FallthroughShrinkTwo', {
      name: names.fallthroughShrinkTwoRuleName,
      description: fallSecret2.valueAsString,
      eventPattern: {
        source: ['cdkd.integ.nested-stack-secret'],
        detail: {
          twoIfs: [
            cdk.Fn.conditionIf(fall4919On.logicalId, 'kept4954', cdk.Aws.NO_VALUE),
            cdk.Fn.conditionIf(fall4919Off.logicalId, 'never', cdk.Aws.NO_VALUE),
            fallConn2.valueAsString,
          ],
          unclassified: [
            cdk.Fn.conditionIf(fall4919Off.logicalId, 'never', cdk.Aws.NO_VALUE),
            cdk.Fn.base64('x4954'),
            fallConn2.valueAsString,
          ],
        },
      },
    });
    fallthroughShrinkTwo.overrideLogicalId('FallthroughShrinkTwo');
    const fallthroughIfAttribute = new ssm.StringParameter(this, 'FallthroughIfAttribute', {
      parameterName: names.fallthroughIfAttributeParamName,
      stringValue: fallSecret2.valueAsString,
      description: 'replaced by the override below',
    });
    const ifAttributeCfn = fallthroughIfAttribute.node.defaultChild as ssm.CfnParameter;
    ifAttributeCfn.overrideLogicalId('FallthroughIfAttribute');
    ifAttributeCfn.addPropertyOverride('Description', {
      'Fn::If': [
        'Fall4919On',
        { 'Fn::Select': [0, { 'Fn::Split': ['@', { Ref: 'FallConnA2' }] }] },
        { 'Fn::GetAtt': ['FallthroughShrinkTwo', 'Arn'] },
      ],
    });

    const fallthroughPseudoSub = new ssm.StringParameter(this, 'FallthroughPseudoSub', {
      parameterName: names.fallthroughPseudoSubParamName,
      stringValue: fallSecret2.valueAsString,
      description: 'replaced by the override below',
    });
    const pseudoSubCfn = fallthroughPseudoSub.node.defaultChild as ssm.CfnParameter;
    pseudoSubCfn.overrideLogicalId('FallthroughPseudoSub');
    pseudoSubCfn.addPropertyOverride('Description', {
      'Fn::Select': [
        0,
        {
          'Fn::Split': [
            '@',
            { 'Fn::Sub': '${AWS::Region}.${AWS::Partition}.${AWS::AccountId}.${FallConnA2}' },
          ],
        },
      ],
    });

    const spansOn = new cdk.CfnCondition(this, 'SpansOn', {
      expression: cdk.Fn.conditionEquals('on', 'on'),
    });
    spansOn.overrideLogicalId('SpansOn');
    const handoffSpans = new ssm.StringParameter(this, 'HandoffSpans', {
      parameterName: names.handoffSpansParamName,
      stringValue: spanB.valueAsString,
      description: cdk.Fn.join('', [
        'postgres://',
        cdk.Aws.REGION,
        ':',
        spanA.valueAsString,
        cdk.Fn.conditionIf(spansOn.logicalId, '-prod', '').toString(),
        '@',
        cdk.Aws.STACK_NAME,
      ]),
      ...(names.handoffAllowedPattern !== undefined && {
        allowedPattern: names.handoffAllowedPattern,
      }),
    });
    ((handoffSpans.node.defaultChild as ssm.CfnParameter)).overrideLogicalId('HandoffSpans');
    const handoffSpansIf = new ssm.StringParameter(this, 'HandoffSpansIf', {
      parameterName: names.handoffSpansIfParamName,
      stringValue: spanB.valueAsString,
      description: cdk.Fn.conditionIf(
        spansOn.logicalId,
        cdk.Fn.sub('x-${SpanSecretA}'),
        'none'
      ).toString(),
      ...(names.handoffAllowedPattern !== undefined && {
        allowedPattern: names.handoffAllowedPattern,
      }),
    });
    ((handoffSpansIf.node.defaultChild as ssm.CfnParameter)).overrideLogicalId('HandoffSpansIf');

    const listPair = new events.CfnRule(this, 'ListPair', {
      name: names.listRuleName,
      description: names.listRuleDescription,
      eventPattern: {
        source: ['cdkd.integ.nested-stack-secret'],
        detail: {
          listA: listA.valueAsList,
          listB: listB.valueAsList,
          listPublic: listPublic.valueAsList,
        },
      },
    });
    listPair.overrideLogicalId('ListPair');

    const pinParam = new ssm.StringParameter(this, 'PinParam', {
      parameterName: names.pinParamName,
      stringValue: subFloorPin.valueAsString,
      description: names.pinParamDescription,
    });
    ((pinParam.node.defaultChild as ssm.CfnParameter)).overrideLogicalId('PinParam');

    const pinTwinParam = new ssm.StringParameter(this, 'PinTwinParam', {
      parameterName: names.pinTwinParamName,
      stringValue: subFloorPinTwin.valueAsString,
      description: 'cdkd nested-stack-secret integ - #3079 sub-floor framed twin parameter',
    });
    ((pinTwinParam.node.defaultChild as ssm.CfnParameter)).overrideLogicalId('PinTwinParam');

    const pinJoinParam = new ssm.StringParameter(this, 'PinJoinParam', {
      parameterName: names.pinJoinParamName,
      stringValue: subFloorPinJoin.valueAsString,
      description: names.pinJoinParamDescription,
    });
    ((pinJoinParam.node.defaultChild as ssm.CfnParameter)).overrideLogicalId('PinJoinParam');

    // Deliberately not consumed by the parent: a parent `Fn::GetAtt` over it would persist the
    // plaintext.
    const pinOutput = new cdk.CfnOutput(this, 'ChildPinOutput', {
      value: subFloorPin.valueAsString,
      description: 'cdkd nested-stack-secret integ - sub-floor framed child output (issue #2745)',
    });
    pinOutput.overrideLogicalId('ChildPinOutput');

    const fallConnOutput = new cdk.CfnOutput(this, 'ChildFallConnOutput', {
      value: fallConn2.valueAsString,
      description: 'cdkd nested-stack-secret integ - literal parameter read by an output (issue #4913)',
    });
    fallConnOutput.overrideLogicalId('ChildFallConnOutput');
    const fallSelectOutput = new cdk.CfnOutput(this, 'ChildFallSelectOutput', {
      value: cdk.Fn.select(0, cdk.Fn.split('@', fallConn2.valueAsString)),
      description: 'cdkd nested-stack-secret integ - Select/Split of the literal in an output (issue #4913)',
    });
    fallSelectOutput.overrideLogicalId('ChildFallSelectOutput');
    const fallSecretOutput = new cdk.CfnOutput(this, 'ChildFallSecretOutput', {
      value: fallSecret2.valueAsString,
      description: 'cdkd nested-stack-secret integ - the same-plaintext sibling in an output (issue #4913)',
    });
    fallSecretOutput.overrideLogicalId('ChildFallSecretOutput');
    const fallPseudoOutput = new cdk.CfnOutput(this, 'ChildFallPseudoOutput', {
      value: `${cdk.Aws.REGION}.${cdk.Aws.ACCOUNT_ID}.${fallSecret2.valueAsString}`,
      description: 'cdkd nested-stack-secret integ - the sibling beside two pseudo parameters in an output (issue #4973)',
    });
    fallPseudoOutput.overrideLogicalId('ChildFallPseudoOutput');

    const output = new cdk.CfnOutput(this, 'ChildSecretOutput', {
      value: stage.valueAsString,
      description: 'cdkd nested-stack-secret integ - secret-derived child output (issue #2055)',
    });
    output.overrideLogicalId('ChildSecretOutput');

    const pieceSource = new cdk.CfnParameter(this, 'PieceSource', { type: 'String' });
    pieceSource.overrideLogicalId('PieceSource');
    const pieceOutput = new cdk.CfnOutput(this, 'ChildPieceOutput', {
      value: cdk.Fn.select(1, cdk.Fn.split(':', pieceSource.valueAsString)),
      description: 'cdkd nested-stack-secret integ - a piece the child cuts, stored masked (issue #9160)',
    });
    pieceOutput.overrideLogicalId('ChildPieceOutput');

    // This literal must not overlap any secret value or parameter name in this fixture.
    const plainOutput = new cdk.CfnOutput(this, 'ChildPlainOutput', {
      value: names.plainOutputValue,
      description:
        'cdkd nested-stack-secret integ - non-secret child output read back through Fn::Sub (issue #2270)',
    });
    plainOutput.overrideLogicalId('ChildPlainOutput');

    const sharedOutputA = new cdk.CfnOutput(this, 'ChildSharedOutputA', {
      value: names.sharedReferenceA,
      description:
        'cdkd nested-stack-secret integ - shared-plaintext secret output, default stage (issue #2270)',
    });
    sharedOutputA.overrideLogicalId('ChildSharedOutputA');

    const sharedOutputB = new cdk.CfnOutput(this, 'ChildSharedOutputB', {
      value: names.sharedReferenceB,
      description:
        'cdkd nested-stack-secret integ - the SIBLING, same plaintext, different expression (issue #2270)',
    });
    sharedOutputB.overrideLogicalId('ChildSharedOutputB');

    const embedOutputA = new cdk.CfnOutput(this, 'ChildEmbedOutputA', {
      value: names.embedReferenceA,
      description:
        'cdkd nested-stack-secret integ - embedded-read secret output, default stage (issue #2298)',
    });
    embedOutputA.overrideLogicalId('ChildEmbedOutputA');

    const embedOutputB = new cdk.CfnOutput(this, 'ChildEmbedOutputB', {
      value: names.embedReferenceB,
      description:
        'cdkd nested-stack-secret integ - the SIBLING, same plaintext, different expression (issue #2298)',
    });
    embedOutputB.overrideLogicalId('ChildEmbedOutputB');

    const multiOutputA = new cdk.CfnOutput(this, 'ChildMultiOutputA', {
      value: names.multiReferenceA,
      description:
        'cdkd nested-stack-secret integ - read embedded beside two unknown parts, default stage (issue #4527)',
    });
    multiOutputA.overrideLogicalId('ChildMultiOutputA');

    const multiOutputB = new cdk.CfnOutput(this, 'ChildMultiOutputB', {
      value: names.multiReferenceB,
      description:
        'cdkd nested-stack-secret integ - the SIBLING, same plaintext, different expression (issue #4527)',
    });
    multiOutputB.overrideLogicalId('ChildMultiOutputB');

    this.stageOutput = cdk.Token.asString(
      (this.nestedStackResource as cdk.CfnResource).getAtt('Outputs.ChildSecretOutput')
    );
  }
}

export class NestedStackSecretStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const account = cdk.Stack.of(this).account;

    // `child-property` changes child properties so the parent's `Child` row takes
    // NestedStackProvider.update.
    const updateMode = process.env['CDKD_TEST_UPDATE'] ?? '';
    const handoffAllowedPattern = updateMode.includes('child-property') ? '^.*$' : undefined;
    const listRuleDescription = updateMode.includes('child-property')
      ? 'cdkd nested-stack-secret integ - #2327 list-typed inherited parameter pair (updated)'
      : 'cdkd nested-stack-secret integ - #2327 list-typed inherited parameter pair';
    const stageParamDescription = updateMode.includes('child-property')
      ? 'cdkd nested-stack-secret integ - child consumer of the secretsmanager parameter (updated)'
      : 'cdkd nested-stack-secret integ - child consumer of the secretsmanager parameter';
    const pinParamDescription = updateMode.includes('child-property')
      ? 'cdkd nested-stack-secret integ - #2745 sub-floor framed parameter (updated)'
      : 'cdkd nested-stack-secret integ - #2745 sub-floor framed parameter';
    const pinJoinParamDescription = updateMode.includes('child-property')
      ? 'cdkd nested-stack-secret integ - #3062 sub-floor Fn::Join framed parameter (updated)'
      : 'cdkd nested-stack-secret integ - #3062 sub-floor Fn::Join framed parameter';
    const colonTouchDescription = updateMode.includes('colon-touch')
      ? 'cdkd nested-stack-secret integ - #4914 touch (updated)'
      : 'cdkd nested-stack-secret integ - #4914 touch';

    // Use non-hierarchical names: a leading-slash SSM name with an unresolved account token breaks
    // CDK's ARN derivation.
    const secretName = `cdkd-nested-secret-${account}`;
    const secureParamName = `cdkd-nested-secure-${account}`;

    const stageReference = `{{resolve:secretsmanager:${secretName}:SecretString:stage::}}`;
    // Each secret pair needs its own JSON key so arms do not collapse together; keys must match
    // verify.sh's secret JSON.
    const sharedReferenceA = `{{resolve:secretsmanager:${secretName}:SecretString:shared::}}`;
    const sharedReferenceB = `{{resolve:secretsmanager:${secretName}:SecretString:shared:AWSCURRENT:}}`;
    const embedReferenceA = `{{resolve:secretsmanager:${secretName}:SecretString:embed::}}`;
    const embedReferenceB = `{{resolve:secretsmanager:${secretName}:SecretString:embed:AWSCURRENT:}}`;
    const multiReferenceA = `{{resolve:secretsmanager:${secretName}:SecretString:multi::}}`;
    const multiReferenceB = `{{resolve:secretsmanager:${secretName}:SecretString:multi:AWSCURRENT:}}`;
    const handoffReferenceA = `{{resolve:secretsmanager:${secretName}:SecretString:handoff::}}`;
    const handoffReferenceB = `{{resolve:secretsmanager:${secretName}:SecretString:handoff:AWSCURRENT:}}`;
    const mixedReferenceA = `{{resolve:secretsmanager:${secretName}:SecretString:mixed::}}`;
    const mixedReferenceB = `{{resolve:secretsmanager:${secretName}:SecretString:mixed:AWSCURRENT:}}`;
    const spanReferenceA = `{{resolve:secretsmanager:${secretName}:SecretString:spans::}}`;
    const spanReferenceB = `{{resolve:secretsmanager:${secretName}:SecretString:spans:AWSCURRENT:}}`;
    const fallReferenceA = `{{resolve:secretsmanager:${secretName}:SecretString:fall::}}`;
    const fallReferenceB = `{{resolve:secretsmanager:${secretName}:SecretString:fall:AWSCURRENT:}}`;
    const fallUserReference = `{{resolve:secretsmanager:${secretName}:SecretString:falluser::}}`;
    const fall2ReferenceA = `{{resolve:secretsmanager:${secretName}:SecretString:fall2::}}`;
    const fall2ReferenceB = `{{resolve:secretsmanager:${secretName}:SecretString:fall2:AWSCURRENT:}}`;
    const fall2UserReference = `{{resolve:secretsmanager:${secretName}:SecretString:fall2user::}}`;
    const listReferenceA = `{{resolve:secretsmanager:${secretName}:SecretString:list::}}`;
    const listReferenceB = `{{resolve:secretsmanager:${secretName}:SecretString:list:AWSCURRENT:}}`;
    const pinReference = `port:{{resolve:secretsmanager:${secretName}:SecretString:pin::}}`;
    // Keep `cdk.Aws.ACCOUNT_ID`: concrete `account` would fold the join to a literal. `pinjoin`
    // needs its own value, not `pin`'s.
    const pinJoinReference = cdk.Fn.join('', [
      'port:{{resolve:secretsmanager:cdkd-nested-secret-',
      cdk.Aws.ACCOUNT_ID,
      ':SecretString:pinjoin::}}',
    ]);
    // Keep in sync with verify.sh's PIN_SSM_PARAM_NAME.
    const pinSsmReference = cdk.Fn.join('', [
      'port:{{resolve:ssm:cdkd-nested-pinssm-',
      cdk.Aws.ACCOUNT_ID,
      '}}',
    ]);
    // The default must equal verify.sh's PIN_SSM_VALUE, another secret's plaintext.
    const sep7077 = new cdk.CfnParameter(this, 'Sep7077', { type: 'String', default: 'm8' });
    sep7077.overrideLogicalId('Sep7077');
    const mixed7077Reference = cdk.Fn.join('', [
      sep7077.valueAsString,
      '/{{resolve:ssm-secure:cdkd-nested-pinssm-',
      cdk.Aws.ACCOUNT_ID,
      '}}',
    ]);
    // `pintwin` must hold the same two characters as `pin`; keep in sync with verify.sh's secret
    // JSON.
    const pinTwinReference = `port:{{resolve:secretsmanager:${secretName}:SecretString:pintwin::}}`;
    const secureReference = `{{resolve:ssm:${secureParamName}}}`;

    const child = new SecretBearingChild(
      this,
      'Child',
      {
        stageParamName: `cdkd-nested-child-stage-${account}`,
        secureParamName: `cdkd-nested-child-secure-${account}`,
        unrelatedParamName: `cdkd-nested-child-unrelated-${account}`,
        handoffParamName: `cdkd-nested-child-handoff-${account}`,
        handoffSubParamName: `cdkd-nested-child-handoffsub-${account}`,
        handoffMixedParamName: `cdkd-nested-child-handoffmixed-${account}`,
        handoffSpansParamName: `cdkd-nested-child-handoffspans-${account}`,
        handoffSpansIfParamName: `cdkd-nested-child-handoffspansif-${account}`,
        fallthroughParamName: `cdkd-nested-child-fallthrough-${account}`,
        fallthroughReversedParamName: `cdkd-nested-child-fallthroughrev-${account}`,
        fallthroughEmbedReversedParamName: `cdkd-nested-child-fallthroughembedrev-${account}`,
        fallthroughSelectReversedParamName: `cdkd-nested-child-fallthroughselectrev-${account}`,
        fallthroughMixedReversedParamName: `cdkd-nested-child-fallthroughmixedrev-${account}`,
        fallthroughColonReversedParamName: `cdkd-nested-child-fallthroughcolonrev-${account}`,
        fallthroughIfReversedParamName: `cdkd-nested-child-fallthroughifrev-${account}`,
        fallthroughSubSelectReversedParamName: `cdkd-nested-child-fallthroughsubselrev-${account}`,
        fallthroughShrinkRuleName: `cdkd-nested-child-fallshrink-${account}`,
        fallthroughIfTwoWaysParamName: `cdkd-nested-child-fallthroughiftwoways-${account}`,
        fallthroughIfAttributeParamName: `cdkd-nested-child-fallthroughifattr-${account}`,
        fallthroughShrinkTwoRuleName: `cdkd-nested-child-fallshrinktwo-${account}`,
        fallthroughPseudoSubParamName: `cdkd-nested-child-fallthroughpseudosub-${account}`,
        pinParamName: `cdkd-nested-child-pin-${account}`,
        pinParamDescription,
        pinTwinParamName: `cdkd-nested-child-pintwin-${account}`,
        pinJoinParamName: `cdkd-nested-child-pinjoin-${account}`,
        pinJoinParamDescription,
        colonTouchParamName: `cdkd-nested-child-colontouch-${account}`,
        colonTouchDescription,
        listRuleName: `cdkd-nested-child-listpair-${account}`,
        listRuleDescription,
        ...(handoffAllowedPattern !== undefined && { handoffAllowedPattern }),
        // Must contain the stage secret plaintext; keep in sync with verify.sh's
        // SECRET_STAGE_VALUE.
        unrelatedLiteral: 'cdkd-bucket-prodstage2087-logs',
        // Keep in sync with verify.sh's CHILD_PLAIN_OUTPUT_VALUE.
        plainOutputValue: 'plainout2270',
        sharedReferenceA,
        sharedReferenceB,
        embedReferenceA,
        embedReferenceB,
        multiReferenceA,
        multiReferenceB,
        stageParamDescription,
      },
      {
        parameters: {
          SecretStage: stageReference,
          SecurePassword: secureReference,
          HandoffSecretA: handoffReferenceA,
          HandoffSecretB: handoffReferenceB,
          MixedSecretA: mixedReferenceA,
          MixedSecretB: mixedReferenceB,
          SpanSecretA: spanReferenceA,
          SpanSecretB: spanReferenceB,
          // Keep `FallSecretB` before `FallConnA`, so the password's surviving expression is
          // `FallConnA`'s.
          FallSecretB: fallReferenceB,
          FallConnA: `postgres://${fallUserReference}:${fallReferenceA}@host`,
          // Reverse order on purpose: `FallConnA2` before `FallSecretB2`, so the survivor is
          // `FallSecretB2`'s expression.
          FallConnA2: `postgres://${fall2UserReference}:${fall2ReferenceA}@host`,
          FallSecretB2: fall2ReferenceB,
          ListSecretA: listReferenceA,
          ListSecretB: listReferenceB,
          // Keep in sync with verify.sh's LIST_PUBLIC_VALUE.
          ListPublic: 'listpublic2327',
          SubFloorPin: pinReference,
          SubFloorPinTwin: pinTwinReference,
          SubFloorPinJoin: pinJoinReference,
          SubFloorPinSsm: pinSsmReference,
          Mixed7077: mixed7077Reference,
          PieceSource: `{{resolve:secretsmanager:${secretName}:SecretString:piece::}}`,
        },
      }
    );

    // Use an override, not `cdk.Tags.of`, to tag only the row. Values are unique; keep in sync
    // with verify.sh's PIN_TAG_*.
    (child.nestedStackResource as cdk.CfnResource).addPropertyOverride('Tags', [
      {
        Key: 'cdkd-pintag',
        Value: `tag:{{resolve:secretsmanager:${secretName}:SecretString:pintag::}}`,
      },
      {
        Key: 'cdkd-pintagjoin',
        Value: cdk.Fn.join('', [
          'tagj:{{resolve:secretsmanager:cdkd-nested-secret-',
          cdk.Aws.ACCOUNT_ID,
          ':SecretString:pintagjoin::}}',
        ]),
      },
    ]);

    const parentConsumer = new ssm.StringParameter(this, 'ParentConsumer', {
      parameterName: `cdkd-nested-parent-consumer-${account}`,
      stringValue: child.stageOutput,
      description:
        'cdkd nested-stack-secret integ - parent consumer of the child output (issue #2055)',
    });
    ((parentConsumer.node.defaultChild as ssm.CfnParameter)).overrideLogicalId('ParentConsumer');

    // Keep the raw `Fn.sub` string so the template carries this spelling; verify.sh must check the
    // live parameter.
    const subConsumer = new ssm.StringParameter(this, 'SubConsumer', {
      parameterName: `cdkd-nested-parent-sub-${account}`,
      stringValue: cdk.Fn.sub('sub-${Child.Outputs.ChildPlainOutput}-end'),
      description:
        'cdkd nested-stack-secret integ - parent consumer of a child output via Fn::Sub (issue #2270)',
    });
    ((subConsumer.node.defaultChild as ssm.CfnParameter)).overrideLogicalId('SubConsumer');

    // Each leaf must be exactly one bare placeholder, so its resolved value is the producer's
    // whole token.
    const subSecretPair = new ssm.StringParameter(this, 'SubSecretPair', {
      parameterName: `cdkd-nested-parent-subpair-${account}`,
      stringValue: cdk.Fn.sub('${Child.Outputs.ChildSharedOutputA}'),
      description: cdk.Fn.sub('${Child.Outputs.ChildSharedOutputB}'),
    });
    ((subSecretPair.node.defaultChild as ssm.CfnParameter)).overrideLogicalId('SubSecretPair');

    const embedSecretPair = new ssm.StringParameter(this, 'EmbedSecretPair', {
      parameterName: `cdkd-nested-parent-embedpair-${account}`,
      stringValue: cdk.Fn.sub('jdbc:mysql://db:3306/app?password=${Child.Outputs.ChildEmbedOutputA}'),
      description: cdk.Fn.join('', [
        'pw=',
        cdk.Fn.getAtt('Child', 'Outputs.ChildEmbedOutputB').toString(),
      ]),
    });
    ((embedSecretPair.node.defaultChild as ssm.CfnParameter)).overrideLogicalId('EmbedSecretPair');

    // Only the description changes, so the parent builds the output's value again and the child does not run.
    const pieceDescription = updateMode.includes('piece-fail')
      ? 'failed'
      : updateMode.includes('piece-edit')
        ? 'edited'
        : 'steady';
    const pieceReader = new ssm.CfnParameter(this, 'PieceReader', {
      name: `cdkd-nested-parent-piece-${account}`,
      type: 'String',
      value: updateMode.includes('piece-moved')
        ? cdk.Fn.sub('moved/${Child.Outputs.ChildPieceOutput}')
        : cdk.Fn.getAtt('Child', 'Outputs.ChildPieceOutput').toString(),
      description: pieceDescription,
    });
    if (updateMode.includes('piece-fail')) {
      // allow-mode-gated-drop: failure-injection queue that never succeeds at CREATE; the rollback and every later phase correctly omit it.
      const failing = new sqs.CfnQueue(this, 'PieceFailQueue', { messageRetentionPeriod: 30 });
      failing.addDependency(pieceReader);
    }

    const multiOn = new cdk.CfnCondition(this, 'MultiOn', {
      expression: cdk.Fn.conditionEquals('on', 'on'),
    });
    multiOn.overrideLogicalId('MultiOn');
    const multiUnknownSecretPair = new ssm.StringParameter(this, 'MultiUnknownSecretPair', {
      parameterName: `cdkd-nested-parent-multipair-${account}`,
      stringValue: cdk.Fn.sub(
        'jdbc:mysql://${AWS::Region}.${AWS::AccountId}.host/?pw=${Child.Outputs.ChildMultiOutputA}'
      ),
      description: cdk.Fn.conditionIf(
        multiOn.logicalId,
        cdk.Fn.join('/', [
          cdk.Aws.REGION,
          cdk.Aws.ACCOUNT_ID,
          cdk.Fn.getAtt('Child', 'Outputs.ChildMultiOutputB').toString(),
        ]),
        'none'
      ).toString(),
    });
    const multiPairCfn = multiUnknownSecretPair.node.defaultChild as ssm.CfnParameter;
    multiPairCfn.overrideLogicalId('MultiUnknownSecretPair');
    // Keep B in the `Fn::Sub` and A under the `Fn::If`, swapped from the leaves above, so each
    // spelling carries each expression. Use tag-legal characters only.
    multiPairCfn.addPropertyOverride('Tags', {
      MultiSwapSub: {
        'Fn::Sub': '${AWS::Region}.${AWS::AccountId}:pw=${Child.Outputs.ChildMultiOutputB}',
      },
      MultiSwapIf: {
        'Fn::If': [
          'MultiOn',
          {
            'Fn::Join': [
              '/',
              [
                { Ref: 'AWS::Region' },
                { Ref: 'AWS::AccountId' },
                { 'Fn::GetAtt': ['Child', 'Outputs.ChildMultiOutputA'] },
              ],
            ],
          },
          'none',
        ],
      },
    });
  }
}
