import * as cdk from 'aws-cdk-lib';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/**
 * Three SSM parameters whose changes cover each class `cdkd diff
 * --fail-on=destructive` and `cdkd deploy --require-approval=destructive`
 * tell apart (issue #4429). `CDKD_TEST_UPDATE` selects the phase:
 *
 * - unset: the baseline.
 * - `inplace`: `InPlace`'s value changes, an in-place update (not destructive).
 * - `destructive`: the same, plus `Renamed`'s `Name` changes (create-only, so a
 *   replacement) and the RETAIN parameter `Kept` leaves the template (an
 *   orphaning).
 *
 * - `queues*`: keep the destructive SSM result and exercise --allow-change
 *   over a queue update, a physical name replacement and a real deletion.
 *
 * covers: AWS::SSM::Parameter, AWS::SQS::Queue
 */
export class DiffFailOnDestructiveStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const mode = process.env.CDKD_TEST_UPDATE ?? '';
    const queues = mode.startsWith('queues');
    const destructive = mode === 'destructive' || queues;
    const updated = mode === 'inplace' || destructive;

    new ssm.StringParameter(this, 'InPlace', {
      parameterName: '/cdkd-integ/fail-on/inplace',
      stringValue: updated ? 'v2' : 'v1',
    });

    new ssm.StringParameter(this, 'Renamed', {
      parameterName: destructive ? '/cdkd-integ/fail-on/renamed-b' : '/cdkd-integ/fail-on/renamed-a',
      stringValue: 'renamed',
    });

    if (!destructive) {
      const kept = new ssm.StringParameter(this, 'Kept', {
        parameterName: '/cdkd-integ/fail-on/kept',
        stringValue: 'kept',
      });
      // RETAIN as a decision: removing it from the template must orphan it.
      kept.applyRemovalPolicy(cdk.RemovalPolicy.RETAIN);
    }

    if (queues) {
      const prefix = `cdkd-8311-${process.env.CDKD_INTEG_RUN_ID ?? 'local'}`;
      const replace = mode === 'queues-mixed' || mode === 'queues-destructive';
      new sqs.Queue(this, 'UpdatedQueue', {
        queueName: `${prefix}-updated`,
        visibilityTimeout: mode === 'queues' ? undefined : cdk.Duration.seconds(mode === 'queues-mixed' ? 180 : 120),
      });
      new sqs.Queue(this, 'ReplacedQueue', {
        queueName: `${prefix}-${replace ? 'replaced' : 'original'}`,
      });
      if (mode !== 'queues-destructive' && mode !== 'queues-remove') {
        new sqs.Queue(this, mode === 'queues-move' ? 'MovedQueue' : 'RemovedQueue', {
          queueName: `${prefix}-removed`,
        });
      }
    }
  }
}
