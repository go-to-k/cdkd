import * as cdk from 'aws-cdk-lib';
import * as frauddetector from 'aws-cdk-lib/aws-frauddetector';
import type { Construct } from 'constructs';

/** verify.sh gives every run its own. */
const P = process.env.CDKD_TEST_PREFIX ?? 'cdkdfraud_local';

/**
 * CDKD_TEST_PHASE: `initial`, `update` (more entries, another rule), `broken` (the
 * update plus a label and a rule AWS refuses), `removal` (the update template without the
 * detector's optional properties, and more entries on the third event type) or `activate` (that,
 * with the draft activated beside a detector whose create is refused).
 *
 * verify.sh makes `<prefix>_ext_*` before the first deploy: this stack uses them and must leave
 * them in AWS.
 */
export class FraudDetectorStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = process.env.CDKD_TEST_PHASE ?? 'initial';
    if (!['initial', 'update', 'broken', 'removal', 'activate'].includes(phase)) {
      throw new Error(`unknown CDKD_TEST_PHASE: ${phase}`);
    }
    const updated = phase !== 'initial';
    const removed = ['removal', 'activate'].includes(phase);
    const arn = (kind: string, name: string): string =>
      this.formatArn({ service: 'frauddetector', resource: kind, resourceName: name });

    const variable = (name: string) => ({
      name: `${P}_${name}`,
      inline: true,
      dataSource: 'EVENT',
      dataType: 'STRING',
      defaultValue: 'none',
      variableType: 'FREE_FORM_TEXT',
    });
    const inline = (name: string) => ({ name: `${P}_${name}`, inline: true });
    const rule = (name: string, on: string, outcomes: string[]) => ({
      ruleId: `${P}_${name}`,
      detectorId: `${P}_detector`,
      language: 'DETECTORPL',
      expression: `$${P}_${on} == "${updated ? 'updated' : 'initial'}"`,
      outcomes: outcomes.map(inline),
    });

    const detector = new frauddetector.CfnDetector(this, 'Detector', {
      detectorId: `${P}_detector`,
      ...(phase === 'activate' && { detectorVersionStatus: 'ACTIVE' }),
      ...(!removed && {
        description: updated ? 'updated' : 'initial',
        detectorVersionStatus: 'ACTIVE',
        ruleExecutionMode: 'ALL_MATCHED',
        tags: updated
          ? [
              { key: 'stage', value: 'updated' },
              { key: 'added', value: 'yes' },
            ]
          : [
              { key: 'stage', value: 'initial' },
              { key: 'dropped', value: 'yes' },
            ],
      }),
      eventType: {
        name: `${P}_event`,
        inline: true,
        eventVariables: [variable('var1'), ...(updated ? [variable('var2')] : [])],
        entityTypes: [inline('entity')],
        labels: [
          inline('label1'),
          inline('label2'),
          ...(updated ? [inline('label3')] : []),
          ...(phase === 'broken' ? [inline('label4')] : []),
        ],
      },
      rules: [
        // `ext_outcome` exists before the stack: Fraud Detector takes it over without a refusal.
        rule('rule1', 'var1', ['outcome1', 'ext_outcome']),
        ...(updated ? [rule('rule2', phase === 'broken' ? 'undefined' : 'var2', ['outcome2'])] : []),
      ],
    });

    // An event type that references entities of others beside one inline label of its own.
    new frauddetector.CfnEventType(this, 'EventType', {
      name: `${P}_refs`,
      eventVariables: [
        { arn: arn('variable', `${P}_ext_var`), inline: false },
      ],
      entityTypes: [{ arn: arn('entity-type', `${P}_ext_entity`), inline: false }],
      labels: [
        { arn: arn('label', `${P}_ext_label`), inline: false },
        inline('refs_label'),
        
      ],
    });

    // A later update lists another variable and another label.
    new frauddetector.CfnEventType(this, 'GrowingEventType', {
      name: `${P}_grow`,
      eventVariables: [variable('grow_var'), ...(removed ? [variable('grow_var2')] : [])],
      entityTypes: [inline('grow_entity')],
      labels: [
        inline('grow_label'),
        inline('grow_label1'),
        ...(removed ? [inline('grow_label2')] : []),
      ],
    });

    if (phase === 'activate') {
      // The create refuses an inline label that exists: verify.sh made it.
      const refused = new frauddetector.CfnDetector(this, 'Refused', {
        detectorId: `${P}_refused`,
        eventType: {
          name: `${P}_refused`,
          inline: true,
          eventVariables: [{ arn: arn('variable', `${P}_ext_var`), inline: false }],
          entityTypes: [{ arn: arn('entity-type', `${P}_ext_entity`), inline: false }],
          labels: [inline('ext_label'), { arn: arn('label', `${P}_label1`), inline: false }],
        },
        rules: [{ ...rule('rule1', 'ext_var', ['ext_outcome']), detectorId: `${P}_refused` }],
      });
      refused.addDependency(detector);
    }

    new cdk.CfnOutput(this, 'DetectorArn', { value: detector.attrArn });
    new cdk.CfnOutput(this, 'DetectorVersionId', { value: detector.attrDetectorVersionId });
    new cdk.CfnOutput(this, 'EventTypeArn', { value: detector.attrEventTypeArn });
  }
}
