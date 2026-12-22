import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as events from 'aws-cdk-lib/aws-events';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * covers: AWS::Events::EventBus
 * covers: AWS::Events::Archive
 * covers: AWS::SQS::Queue
 * Confirmed CLEAN by a /hunt-bugs sweep (2026-07-17); this fixture is the
 * regression guard.
 */
export class EventbridgeArchiveStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const update = process.env.CDKD_TEST_UPDATE === 'true';
    const removal = process.env.CDKD_TEST_REMOVAL === 'true';

    const bus = new events.EventBus(this, 'Bus', {
      eventBusName:
        process.env.CDKD_ARCHIVE_BUS_8687 === 'renamed'
          ? 'cdkd-integ-archive-bus-renamed'
          : 'cdkd-integ-archive-bus',
    });

    new events.Archive(this, 'Archive', {
      sourceEventBus: bus,
      archiveName: 'cdkd-integ-archive',
      retention: update ? cdk.Duration.days(7) : cdk.Duration.days(3),
      eventPattern: {
        source: update ? ['integ.app', 'integ.worker'] : ['integ.app'],
      },
      description: 'cdkd integ archive',
    });

    // L1, so the removal phase declares nothing an L2 would re-emit.
    const phase = process.env.CDKD_ARCHIVE_CC;
    const archive = new events.CfnArchive(this, 'RemovalArchive', {
      sourceArn: bus.eventBusArn,
      archiveName: 'cdkd-integ-archive-removal',
      description: !removal ? 'cdkd integ removal arm' :
        phase === 'fail' || phase === 'both' || phase === 'one' ? 'cc retained' : undefined,
      eventPattern: !removal || phase === 'both' ? { source: ['integ.removal'] } : undefined,
    });
    if (phase === 'null') archive.addPropertyOverride('Description', null);
    if (phase === 'fail') {
      // AWS rejects a one-second retention: forces a failure after the archive update.
      new sqs.CfnQueue(this, 'Bad', { messageRetentionPeriod: 1 }).addDependency(archive);
    }

    const ccBusMode = process.env.CDKD_CC_BUS_8667;
    if (ccBusMode === 'bus' || ccBusMode === 'archive') {
      const ccBus = new events.CfnEventBus(this, 'CcBus', { name: 'cdkd-integ-archive-cc-bus' });
      if (ccBusMode === 'archive') {
        new events.CfnArchive(this, 'CcBusArchive', {
          sourceArn: ccBus.attrArn,
          archiveName: 'cdkd-integ-archive-cc-bus',
        });
      }
    }

    new cdk.CfnOutput(this, 'BusName', { value: bus.eventBusName });
  }
}
