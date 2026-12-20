import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as events from 'aws-cdk-lib/aws-events';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * Integ probe for `AWS::Events::Archive` — the "keep events for replay"
 * pattern on a custom event bus.
 *
 * Phase 1 (no env): custom bus + archive with 3-day retention filtering a
 * single source.
 * Phase 2 (CDKD_TEST_UPDATE=true): retention grows to 7 days and the event
 * pattern gains a second source — both in-place updatable per CFn; the
 * archive must keep its identity (CreationTime unchanged).
 *
 * Phase 3 (CDKD_TEST_UPDATE=true CDKD_TEST_REMOVAL=true): a second, L1
 * archive drops its Description and EventPattern, which leaves none of
 * EventPattern / RetentionDays / Description declared. The SDK provider
 * skips that empty request (#7538). Phase 4 uses Cloud Control to check
 * CloudFormation's last-setting refusal and rollback (#8040).
 *
 * Phase 4c (CDKD_ARCHIVE_BUS_8687=renamed): the bus is renamed; the
 * archives' replacement is refused before any resource changes (#8687).
 *
 * Destroy exercises the archive-before-bus deletion ordering (the archive
 * references the bus via SourceArn).
 *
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

    // go-to-k/cdkd#8687 (verify.sh Phase 4c): renaming the bus replaces it,
    // which moves the ARN both named archives read in their create-only
    // SourceArn; cdkd must refuse at the plan, before the bus is touched.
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
      // AWS rejects a one-second retention period after the archive update.
      new sqs.CfnQueue(this, 'Bad', { messageRetentionPeriod: 1 }).addDependency(archive);
    }

    // go-to-k/cdkd#8667 (verify.sh Phase 4b): a second bus, moved onto Cloud
    // Control while nothing holds it, then given an archive, so the destroy
    // meets the archive's managed rule on a Cloud Control bus.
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
