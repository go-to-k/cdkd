import * as cdk from 'aws-cdk-lib';
import * as elasticache from 'aws-cdk-lib/aws-elasticache';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

/**
 * covers: AWS::SSM::Parameter, AWS::SNS::Topic, AWS::CloudFormation::Stack,
 * AWS::ElastiCache::ReplicationGroup, AWS::SQS::Queue
 */
class SplitChild extends cdk.NestedStack {
  constructor(scope: Construct, id: string, props: cdk.NestedStackProps) {
    super(scope, id, props);
    // Pinned so the child's cdkd state key is `<parent>~SplitChild`.
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('SplitChild');
    const listIn = new cdk.CfnParameter(this, 'ListIn', { type: 'CommaDelimitedList' });
    listIn.overrideLogicalId('ListIn');
    new ssm.CfnParameter(this, 'SplitChildConsumer', {
      name: `cdkd-test-noecho-splitchild-${cdk.Stack.of(this).account}`,
      type: 'String',
      value: cdk.Fn.select(0, listIn.valueAsList),
    });
    // go-to-k/cdkd#9408: one character of a NoEcho value, handed down by the parent.
    const charIn = new cdk.CfnParameter(this, 'CharIn', { type: 'String' });
    charIn.overrideLogicalId('CharIn');
    new ssm.CfnParameter(this, 'CharChildConsumer', {
      name: `cdkd-test-noecho-charchild-${cdk.Stack.of(this).account}`,
      type: 'String',
      value: charIn.valueAsString,
    });
    // go-to-k/cdkd#9418: the child hands that character on to a nested stack of its own, and cuts
    // the whole value it was handed for it too.
    const wholeIn = new cdk.CfnParameter(this, 'WholeIn', { type: 'String' });
    wholeIn.overrideLogicalId('WholeIn');
    // go-to-k/cdkd#9462: a short NoEcho value the parent embeds in a longer string.
    const embedIn = new cdk.CfnParameter(this, 'EmbedIn', { type: 'String' });
    embedIn.overrideLogicalId('EmbedIn');
    new ssm.CfnParameter(this, 'EmbedChildConsumer', {
      name: `cdkd-test-noecho-embedchild-${cdk.Stack.of(this).account}`,
      type: 'String',
      value: embedIn.valueAsString,
    });
    new CharGrandchild(this, 'CharGrandchild', {
      parameters: {
        GrandIn: charIn.valueAsString,
        GrandCut: cdk.Fn.select(1, cdk.Fn.split('', wholeIn.valueAsString)),
        GrandEmbed: embedIn.valueAsString,
      },
    });
  }
}

class CharGrandchild extends cdk.NestedStack {
  constructor(scope: Construct, id: string, props: cdk.NestedStackProps) {
    super(scope, id, props);
    // Pinned so the grandchild's cdkd state key is `<parent>~SplitChild~CharGrandchild`.
    (this.nestedStackResource as cdk.CfnResource).overrideLogicalId('CharGrandchild');
    const grandIn = new cdk.CfnParameter(this, 'GrandIn', { type: 'String' });
    grandIn.overrideLogicalId('GrandIn');
    const grandCut = new cdk.CfnParameter(this, 'GrandCut', { type: 'String' });
    grandCut.overrideLogicalId('GrandCut');
    const grandEmbed = new cdk.CfnParameter(this, 'GrandEmbed', { type: 'String' });
    grandEmbed.overrideLogicalId('GrandEmbed');
    new ssm.CfnParameter(this, 'GrandEmbedConsumer', {
      name: `cdkd-test-noecho-grandembed-${cdk.Stack.of(this).account}`,
      type: 'String',
      value: grandEmbed.valueAsString,
    });
    new ssm.CfnParameter(this, 'CharGrandCutConsumer', {
      name: `cdkd-test-noecho-chargrandcut-${cdk.Stack.of(this).account}`,
      type: 'String',
      value: grandCut.valueAsString,
    });
    const cut = new cdk.CfnCondition(this, 'GrandInCut', {
      expression: cdk.Fn.conditionEquals(grandIn.valueAsString, 'none'),
    });
    cut.overrideLogicalId('GrandInCut');
    new ssm.CfnParameter(this, 'CharGrandConsumer', {
      name: `cdkd-test-noecho-chargrand-${cdk.Stack.of(this).account}`,
      type: 'String',
      value: grandIn.valueAsString,
    });
  }
}

// `cdkd deploy` takes no `--parameters`, so values arrive as Defaults. A `Tier` rejection quotes
// the value; `AllowedPattern` does not.
export class NoechoParameterMaskingStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const account = cdk.Stack.of(this).account;

    const token = new cdk.CfnParameter(this, 'NoEchoToken', {
      type: 'String',
      noEcho: true,
      default: process.env['CDKD_TEST_NOECHO_TOKEN'] ?? 'cdkd-noecho-unset-token',
    });

    // CDK emits only boolean `NoEcho`, so the declaration is rewritten to the string `"true"` on
    // purpose.
    const stringToken = new cdk.CfnParameter(this, 'NoEchoStringToken', {
      type: 'String',
      default: process.env['CDKD_TEST_NOECHO_STRING_TOKEN'] ?? 'cdkd-noecho-string-unset',
    });
    const declaration = stringToken as unknown as { _toCloudFormation(): unknown };
    const synthesize = declaration._toCloudFormation.bind(stringToken);
    declaration._toCloudFormation = () => {
      const out = synthesize() as { Parameters: Record<string, Record<string, unknown>> };
      for (const body of Object.values(out.Parameters)) body['NoEcho'] = 'true';
      return out;
    };
    new ssm.CfnParameter(this, 'NoEchoStringConsumer', {
      name: `cdkd-test-noecho-string-${account}`,
      type: 'String',
      value: cdk.Fn.sub('str-${NoEchoStringToken}'),
    });

    const consumer = new ssm.CfnParameter(this, 'NoEchoConsumer', {
      name: `cdkd-test-noecho-consumer-${account}`,
      type: 'String',
      // Keep `token-`, not `token=`: `--verbose` does not print assignment words, so the mask
      // could not be checked.
      value: cdk.Fn.sub('token-${NoEchoToken}'),
      // The failing mode also changes this non-NoEcho field, so a restoring rollback proves the
      // revert's update ran.
      description:
        process.env['CDKD_TEST_NOECHO_FAIL'] === 'true'
          ? 'noecho-consumer-failing'
          : 'noecho-consumer',
    });

    const renamed = new sns.CfnTopic(this, 'NoEchoRenamed', {
      topicName:
        process.env['CDKD_TEST_NOECHO_RENAME'] === 'true'
          ? cdk.Fn.sub('cdkd-test-noecho-rename-${AWS::AccountId}-${NoEchoToken}')
          : `cdkd-test-noecho-rename-${account}-a`,
    });

    const aliasToken = new cdk.CfnParameter(this, 'NoEchoAliasToken', {
      type: 'String',
      noEcho: true,
      default: process.env['CDKD_TEST_NOECHO_ALIAS_TOKEN'] ?? 'CdkdNoEchoAliasUnset',
    });
    new cdk.CfnOutput(this, 'NoEchoAliasProbe', {
      value: 'alias-probe-value',
      exportName: aliasToken.valueAsString,
    });
    // Deliberately a literal name spelling the resource-only value; no output may read
    // `NoEchoToken`.
    new cdk.CfnOutput(this, 'NoEchoLiteralAliasProbe', {
      value: 'literal-alias-probe-value',
      exportName: `literal-${process.env['CDKD_TEST_NOECHO_TOKEN'] ?? 'cdkd-noecho-unset-token'}`,
    });
    // Must be declared before NoEchoLateEncodedProbe: it spells the `Fn::Base64` encoding only
    // that later name records.
    const aliasEncoding = Buffer.from(
      process.env['CDKD_TEST_NOECHO_ALIAS_TOKEN'] ?? 'CdkdNoEchoAliasUnset'
    ).toString('base64');
    new cdk.CfnOutput(this, 'NoEchoEarlyAliasProbe', {
      value: 'early-alias-probe-value',
      // `Lazy` gets `=`, `+`, `/` past CDK's export-name check, which reads only literals.
      exportName: cdk.Lazy.string({ produce: () => `early-${aliasEncoding}` }),
    });
    new cdk.CfnOutput(this, 'NoEchoLateEncodedProbe', {
      value: 'late-encoded-probe-value',
      exportName: cdk.Fn.base64(aliasToken.valueAsString),
    });

    // The value must stay 3 characters (under the containment floor) and be embedded through an
    // intrinsic.
    const shortToken = new cdk.CfnParameter(this, 'NoEchoShortToken', {
      type: 'String',
      noEcho: true,
      default: process.env['CDKD_TEST_NOECHO_SHORT_TOKEN'] ?? 'qzz',
    });
    new cdk.CfnOutput(this, 'NoEchoShortAliasProbe', {
      value: 'short-alias-probe-value',
      exportName: cdk.Fn.join('-', ['short', shortToken.valueAsString, 'probe']),
    });

    // `DisplayName` reads a boolean NoEcho parameter so the record is marked before the witness
    // flips to NoEcho.
    const witnessName = new cdk.CfnParameter(this, 'NoEchoWitnessName', {
      type: 'String',
      noEcho: process.env['CDKD_TEST_NOECHO_WITNESS'] === 'true',
      default: process.env['CDKD_TEST_NOECHO_WITNESS_NAME'] ?? `cdkd-test-noecho-witness-${account}`,
    });
    new sns.CfnTopic(this, 'NoEchoWitnessTopic', {
      topicName: witnessName.valueAsString,
      displayName: shortToken.valueAsString,
    });

    const splitToken = new cdk.CfnParameter(this, 'NoEchoSplitToken', {
      type: 'String',
      noEcho: true,
      default: process.env['CDKD_TEST_NOECHO_SPLIT_TOKEN'] ?? 'CdkdSplitUnsetA,CdkdSplitUnsetB',
    });
    const pieces = cdk.Fn.split(',', splitToken.valueAsString);
    new ssm.CfnParameter(this, 'NoEchoSplitConsumer', {
      name: `cdkd-test-noecho-split-${account}`,
      type: 'String',
      value: cdk.Fn.select(1, pieces),
    });
    new cdk.CfnOutput(this, 'NoEchoSplitAliasProbe', {
      value: 'split-alias-probe-value',
      exportName: cdk.Fn.select(0, pieces),
    });
    // go-to-k/cdkd#9408: `Fn::Split ""` cuts the value into characters no value scan can mask.
    const charToken = new cdk.CfnParameter(this, 'NoEchoCharToken', {
      type: 'String',
      noEcho: true,
      default: process.env['CDKD_TEST_NOECHO_CHAR_TOKEN'] ?? 'qzx7',
    });
    const firstChar = cdk.Fn.select(0, cdk.Fn.split('', charToken.valueAsString));
    const charCut = new cdk.CfnCondition(this, 'NoEchoCharCut', {
      expression: cdk.Fn.conditionEquals(firstChar, 'none'),
    });
    charCut.overrideLogicalId('NoEchoCharCut');
    const gated = new ssm.CfnParameter(this, 'NoEchoCharGated', {
      name: `cdkd-test-noecho-chargated-${account}`,
      type: 'String',
      value: 'gated',
    });
    gated.cfnOptions.condition = charCut;
    // A lookup keyed by a NoEcho value, or a computation over a piece of one
    // cut by `-`, yields text no needle or twin masks. Each spelling here is one CloudFormation
    // accepts.
    const lookupKey = new cdk.CfnParameter(this, 'NoEchoLookupKey', {
      type: 'String',
      noEcho: true,
      default: process.env['CDKD_TEST_NOECHO_LOOKUP_KEY'] ?? 'lookupkey17',
    });
    const countToken = new cdk.CfnParameter(this, 'NoEchoCountToken', {
      type: 'String',
      noEcho: true,
      default: process.env['CDKD_TEST_NOECHO_COUNT_TOKEN'] ?? '07-23',
    });
    const lookupKeys: Record<string, Record<string, string>> = {};
    for (let n = 10; n < 30; n++) lookupKeys[`lookupkey${n}`] = { k: `lkv${n}`, i: String(n) };
    const lookupMap = new cdk.CfnMapping(this, 'NoEchoLookupMap', { mapping: lookupKeys });
    lookupMap.overrideLogicalId('NoEchoLookupMap');
    const items = Array.from({ length: 30 }, (_, n) => `item${n}`);
    new ssm.CfnParameter(this, 'NoEchoLookupConsumer', {
      name: `cdkd-test-noecho-lookup-${account}`,
      type: 'String',
      value: cdk.Fn.join('+', [
        lookupMap.findInMap(lookupKey.valueAsString, 'k'),
        cdk.Token.asString({
          'Fn::Select': [lookupMap.findInMap(lookupKey.valueAsString, 'i'), items],
        }),
        // CDK refuses a token `count` at synth, so spell the Cidr raw.
        cdk.Token.asString({
          'Fn::Select': [
            0,
            {
              'Fn::Cidr': [
                '10.0.0.0/8',
                cdk.Fn.select(0, cdk.Fn.split('-', countToken.valueAsString)),
                '4',
              ],
            },
          ],
        }),
      ]),
    });
    // go-to-k/cdkd#9473: a Fn::GetAtt attribute named by a NoEcho value; CloudFormation accepts
    // only a Ref there.
    const attrPick = new cdk.CfnParameter(this, 'NoEchoAttrPick', {
      type: 'String',
      noEcho: true,
      default: process.env['CDKD_TEST_NOECHO_ATTR_PICK'] ?? 'QueueName',
    });
    const attrQueue = new sqs.CfnQueue(this, 'NoEchoAttrQueue', {
      queueName: `cdkd-test-noecho-attrpick-${account}`,
    });
    attrQueue.overrideLogicalId('NoEchoAttrQueue');
    new ssm.CfnParameter(this, 'NoEchoAttrConsumer', {
      name: `cdkd-test-noecho-attrconsumer-${account}`,
      type: 'String',
      value: cdk.Fn.join('+', [
        cdk.Token.asString(cdk.Fn.getAtt('NoEchoAttrQueue', attrPick.valueAsString)),
        'z',
      ]),
    });
    new SplitChild(this, 'SplitChild', {
      parameters: {
        ListIn: splitToken.valueAsString,
        CharIn: firstChar,
        WholeIn: charToken.valueAsString,
        EmbedIn: cdk.Fn.join('-', ['emb', shortToken.valueAsString, 'x']),
      },
    });

    if (process.env['CDKD_TEST_NOECHO_SNAPSHOT'] === 'true') {
      const group = new elasticache.CfnReplicationGroup(this, 'NoEchoSnapshotGroup', {
        replicationGroupId: cdk.Fn.sub('rg-${NoEchoToken}'),
        replicationGroupDescription: 'cdkd noecho-parameter-masking integ (go-to-k/cdkd#3869)',
        engine: 'redis',
        cacheNodeType: 'cache.t3.micro',
        numCacheClusters: 1,
        automaticFailoverEnabled: false,
        tags: [{ key: 'cdkd-integ', value: 'noecho-parameter-masking-snapshot' }],
      });
      group.cfnOptions.deletionPolicy = cdk.CfnDeletionPolicy.SNAPSHOT;
    }

    if (process.env['CDKD_TEST_NOECHO_FAIL'] === 'true') {
      // Must fail after NoEchoConsumer's update so `--no-rollback` journals it; SQS rejects this
      // retention value.
      const failing = new sqs.CfnQueue(this, 'NoEchoFailingQueue', {
        queueName: `cdkd-test-noecho-failing-${account}`,
        messageRetentionPeriod: 9999999,
      });
      failing.addDependency(consumer);
      // With the rename too, the replacement must have completed before the failure.
      if (process.env['CDKD_TEST_NOECHO_RENAME'] === 'true') failing.addDependency(renamed);
    }

    if (process.env['CDKD_TEST_NOECHO_REJECT'] === 'true') {
      new ssm.CfnParameter(this, 'NoEchoReject', {
        name: `cdkd-test-noecho-reject-${account}`,
        type: 'String',
        value: 'noecho-reject-probe',
        tier: token.valueAsString,
      });
    }
  }
}
