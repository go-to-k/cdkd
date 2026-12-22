import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as events from 'aws-cdk-lib/aws-events';
import * as logs from 'aws-cdk-lib/aws-logs';

/** Consecutive deploys must differ or nothing flips; `announce` is only read by `cdkd diff`. */
const VALUE_BY_PHASE: Record<string, 'a' | 'b'> = {
  base: 'a',
  seed: 'b',
  announce: 'a',
  pinned: 'a',
  flip: 'b',
};

/**
 * Each generation needs its own bus and log group: Logs allows one delivery source per resource.
 * covers: AWS::Events::Archive
 * covers: AWS::Logs::DeliverySource
 * covers: AWS::Logs::DeliveryDestination
 * covers: AWS::Logs::Delivery
 */
export class CcToSdkRerouteCommonTypes12Stack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phaseName = process.env.CDKD_TEST_PHASE ?? 'base';
    const value = VALUE_BY_PHASE[phaseName];
    if (value === undefined) throw new Error(`unknown CDKD_TEST_PHASE '${phaseName}'`);
    const generation = phaseName === 'base' ? '1' : '2';
    const tags = [{ key: 'cdkd-reroute', value }];

    const buses: Record<string, events.EventBus> = {};
    const groups: Record<string, logs.LogGroup> = {};
    for (const gen of ['1', '2']) {
      buses[gen] = new events.EventBus(this, `Bus${gen}`, {
        eventBusName: `cdkd-reroute-ct12-bus-${gen}`,
        logConfig: { includeDetail: events.IncludeDetail.FULL, level: events.Level.INFO },
      });
      groups[gen] = new logs.LogGroup(this, `Group${gen}`, {
        logGroupName: `/aws/vendedlogs/cdkd-reroute-ct12-${gen}`,
        retention: logs.RetentionDays.ONE_DAY,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
    }
    const bus = buses[generation]!;
    const group = groups[generation]!;

    const archive = new events.CfnArchive(this, 'RerouteArchive', {
      archiveName: `cdkd-reroute-ct12-archive-${generation}`,
      sourceArn: bus.eventBusArn,
      description: `cdkd reroute ct12 ${value}`,
      retentionDays: 1,
    });
    archive.overrideLogicalId('RerouteArchive');

    const source = new logs.CfnDeliverySource(this, 'RerouteDeliverySource', {
      name: `cdkd-reroute-ct12-src-${generation}`,
      logType: 'INFO_LOGS',
      resourceArn: bus.eventBusArn,
      tags,
    });
    source.overrideLogicalId('RerouteDeliverySource');

    const destination = new logs.CfnDeliveryDestination(this, 'RerouteDeliveryDestination', {
      name: `cdkd-reroute-ct12-dst-${generation}`,
      destinationResourceArn: group.logGroupArn,
      tags,
    });
    destination.overrideLogicalId('RerouteDeliveryDestination');

    new cdk.CfnOutput(this, 'ArchiveRef', { value: archive.ref });
    new cdk.CfnOutput(this, 'ArchiveArn', { value: archive.attrArn });
    new cdk.CfnOutput(this, 'SourceRef', { value: source.ref });
    new cdk.CfnOutput(this, 'SourceArn', { value: source.attrArn });
    new cdk.CfnOutput(this, 'DestinationRef', { value: destination.ref });
    new cdk.CfnOutput(this, 'DestinationArn', { value: destination.attrArn });

    const delivery = new logs.CfnDelivery(this, 'RerouteDelivery', {
      deliverySourceName: source.ref,
      deliveryDestinationArn: destination.attrArn,
      tags,
    });
    delivery.overrideLogicalId('RerouteDelivery');
    new cdk.CfnOutput(this, 'DeliveryRef', { value: delivery.ref });
    new cdk.CfnOutput(this, 'DeliveryArn', { value: delivery.attrArn });
  }
}
