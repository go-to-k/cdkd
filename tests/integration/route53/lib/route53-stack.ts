import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sqs from 'aws-cdk-lib/aws-sqs';

/**
 * Route53 example stack
 *
 * Demonstrates:
 * - HostedZone creation
 * - A Record with static IP target
 * - AWS::Route53::HealthCheck (HTTP health check)
 * - AWS::Route53::RecordSet with GeoProximityLocation (#609 backfill)
 * - AWS::Route53::CidrCollection (CC-API) + RecordSet with CidrRoutingConfig (#609 backfill)
 * - AWS::Route53::RecordSet with AZAffinity, changed in place by the REMOVAL phase (#6719)
 * - Resource dependencies (RecordSet depends on HostedZone)
 * - Fn::GetAtt for outputs (HostedZoneId, HostedZone NameServers, HealthCheckId)
 * - The NameServers list read BOTH ways: through Fn::Join, and bare so the
 *   Output persists a JSON array whose element count is observable (#1873)
 * - HostedZoneTags + QueryLoggingConfig REMOVAL resets (#1160 route53 batch)
 * - HostedZoneFeatures.EnableAcceleratedRecovery enable on create, disable on
 *   removal, each waited for (#5465)
 * - RecordSet renames (Name / Type / SetIdentifier) under CDKD_TEST_RENAME (#3741)
 * - A Cloud Control-routed record dropping its SetIdentifier under CDKD_TEST_CC_RECORD (#8695)
 * - A RecordSet whose name contains `|`, its `Ref`, and an in-place update (#3890)
 * - AWS::Route53::RecordSetGroup: create, add / change / remove / type-swap
 *   updates, `Ref` and drift (#6530)
 * - HostedZoneName -> the same zone's HostedZoneId updates a RecordSet and a
 *   RecordSetGroup in place (#6537)
 * - HostedZone `DelegationSetId` on a reusable delegation set verify.sh makes (#2762)
 *
 * The REMOVAL phase (gated on CDKD_TEST_REMOVAL, issue #1160 route53 batch)
 * drops the `Dropped` hosted-zone tag and the whole `QueryLoggingConfig`
 * block, so the redeploy exercises the two removal paths the provider could
 * not previously express: `applyHostedZoneTags` only ever sent `AddTags`, and
 * `applyQueryLoggingConfig` returned early on an absent block, leaving a live
 * query-logging config writing to CloudWatch forever. Real CloudFormation
 * removes both (live A/B, 2026-08-10).
 *
 * Note: Creates a real hosted zone ($0.50/month if left running).
 * Always destroy after testing.
 */
export class Route53Stack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const removal = process.env.CDKD_TEST_REMOVAL === 'true';
    // The RENAME phases (issue #3741) change each part of a record's Route 53
    // identity -- Name, Type, SetIdentifier -- so the redeploy must delete the
    // old record rather than UPSERT the new one beside it. Modes are
    // cumulative: `name` (a Name change, which pre-fix LEAKED the old record),
    // then `name,swap` (a SetIdentifier and a Type change, which pre-fix Route
    // 53 REFUSED because the new record conflicts with the old one).
    // `unswap,inject-fail` then swaps the CNAME back to an A and fails the
    // deploy after it, so the rollback must re-create the CNAME beside the
    // live A -- a collision Route 53 words without "already exists".
    const renameModes = (process.env.CDKD_TEST_RENAME ?? '').split(',');
    const renameName = renameModes.includes('name');
    const renameUnswap = renameModes.includes('unswap');
    const renameSwap = renameModes.includes('swap') && !renameUnswap;
    // The geo SetIdentifier keys on `swap` alone, so `unswap` changes only
    // TypeSwapRecord and the RecordSetGroup's grp-a: 2.7c then reverts exactly
    // the two records it asserts.
    const renameGeo = renameModes.includes('swap');
    // Issue #7851, DIFF ONLY (never deployed): `zone` renames the hosted zone,
    // a replacement, so every record's HostedZoneId is a propagated ceiling.
    // A record renamed beside it must still preview as a certain replacement.
    const renameZone = renameModes.includes('zone');

    // Query logging requires a log group in us-east-1 whose name starts with
    // `/aws/route53/`, plus an ACCOUNT-WIDE resource policy letting Route 53
    // write to it. Both stay in the template across the removal phase — only
    // the zone's reference to them is dropped, so the redeploy isolates the
    // QueryLoggingConfig removal rather than confounding it with a log-group
    // delete. `AWS::Logs::ResourcePolicy` has no SDK provider and routes via
    // Cloud Control API.
    const queryLogGroup = new logs.LogGroup(this, 'QueryLogGroup', {
      logGroupName: `/aws/route53/cdkd-test-${this.account}.internal`,
      retention: logs.RetentionDays.ONE_DAY,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const queryLogPolicy = new logs.CfnResourcePolicy(this, 'QueryLogPolicy', {
      policyName: `cdkd-test-route53-query-logging-${this.account}`,
      policyDocument: JSON.stringify({
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'Route53QueryLogging',
            Effect: 'Allow',
            Principal: { Service: ['route53.amazonaws.com'] },
            Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
            Resource: `arn:aws:logs:${this.region}:${this.account}:log-group:/aws/route53/*`,
          },
        ],
      }),
    });

    // Create a hosted zone for testing
    const zone = new route53.HostedZone(this, 'TestZone', {
      zoneName: renameZone
        ? `cdkd-test-renamed-${this.account}.internal`
        : `cdkd-test-${this.account}.internal`,
    });

    // #1160 route53 batch, entry 1: HostedZoneTags had no untag diff, so a tag
    // dropped from the template stayed on the zone forever. `Keep` survives
    // both phases; `Dropped` is the removal signal.
    const zoneL1 = zone.node.defaultChild as route53.CfnHostedZone;
    zoneL1.addPropertyOverride(
      'HostedZoneTags',
      removal
        ? [{ Key: 'Keep', Value: 'yes' }]
        : [
            { Key: 'Keep', Value: 'yes' },
            { Key: 'Dropped', Value: 'gone' },
          ]
    );

    // #1160 route53 batch, entry 2: removing QueryLoggingConfig never deleted
    // the live config. Present in the baseline, absent in the removal phase.
    if (!removal) {
      zoneL1.addPropertyOverride(
        'QueryLoggingConfig.CloudWatchLogsLogGroupArn',
        queryLogGroup.logGroupArn
      );
      // The account-wide policy must exist before Route 53 will accept the
      // config; the log group reference alone does not order the policy.
      zoneL1.addDependency(queryLogPolicy);
    }

    // Exercise the #609 HostedZoneFeatures backfill: the AcceleratedRecovery
    // feature (free; targets a 60-minute RTO for DNS operations during
    // us-east-1 service disruptions) is set via a post-create
    // UpdateHostedZoneFeatures control-plane call. CDK L2's `HostedZone`
    // does not expose the `hostedZoneFeatures` property, so set it on the
    // L1 — through the typed `hostedZoneFeatures` prop, so the template
    // carries the CloudFormation member `EnableAcceleratedRecovery` and not
    // the read-side `AcceleratedRecoveryStatus` (issue #5465). The removal
    // phase drops it, which disables the feature as CloudFormation does.
    if (!removal) {
      zoneL1.hostedZoneFeatures = { enableAcceleratedRecovery: true };
    }

    // Issue #2762: create-only `DelegationSetId`, which used to route the zone
    // through Cloud Control (the SDK provider did not handle it). CloudFormation has no resource
    // type for a reusable delegation set, so verify.sh creates one before the
    // first deploy, passes its id here, and deletes it after destroy. The same
    // value in every phase: a change would replace the zone.
    const delegationSetId = process.env.CDKD_TEST_DELEGATION_SET_ID;
    if (delegationSetId) {
      zoneL1.addPropertyOverride('DelegationSetId', delegationSetId);
    }

    // A Record
    new route53.ARecord(this, 'TestARecord', {
      zone,
      recordName: renameName ? 'test-renamed' : 'test',
      target: route53.RecordTarget.fromIpAddresses('192.0.2.1'),
      ttl: cdk.Duration.minutes(5),
    });

    // Route53 Health Check (HTTP check against a public endpoint)
    const healthCheck = new route53.CfnHealthCheck(this, 'TestHealthCheck', {
      healthCheckConfig: {
        type: 'HTTP',
        fullyQualifiedDomainName: 'example.com',
        port: 80,
        resourcePath: '/',
        requestInterval: 30,
        failureThreshold: 3,
      },
    });

    // Exercises the #609 GeoProximityLocation backfill: a geoproximity
    // routing-policy RecordSet (requires a setIdentifier + an anchor — here
    // awsRegion, the simplest anchor needing no extra resource — plus a bias).
    //
    // Written as a RAW property override, not the L1 `geoProximityLocation`
    // prop (issue #3578). AWS removed `GeoProximityLocation` from the
    // AWS::Route53::RecordSet CloudFormation schema, and aws-cdk-lib regenerates
    // `CfnRecordSetProps` from that schema, so newer releases (2.270.0 here) no
    // longer have the prop. This fixture runs through Node's type stripping, so
    // nothing type-checks the props object: the unknown key was silently
    // DROPPED from the synthesized template, and Route 53 then refused a
    // routing-policy record carrying a SetIdentifier but no policy. cdkd's
    // provider still forwards the field (the SDK's ResourceRecordSet keeps it).
    const geoRecord = new route53.CfnRecordSet(this, 'GeoProximityRecord', {
      hostedZoneId: zone.hostedZoneId,
      name: `geo.cdkd-test-${this.account}.internal`,
      type: 'A',
      ttl: '300',
      resourceRecords: ['198.51.100.1'],
      setIdentifier: renameGeo ? 'geo-use1-renamed' : 'geo-use1',
    });
    geoRecord.addPropertyOverride('GeoProximityLocation', { AWSRegion: 'us-east-1', Bias: 10 });

    // go-to-k/cdkd#8695, Phase 2.8 only: a weighted record verify.sh moves onto
    // Cloud Control, then turns into a simple record by dropping SetIdentifier
    // and Weight. Cloud Control's identifier carries the SetIdentifier, so the
    // update moves it; the record must follow it (read-back, drift, destroy).
    const ccRecordMode = process.env.CDKD_TEST_CC_RECORD;
    if (ccRecordMode === 'weighted' || ccRecordMode === 'simple') {
      new route53.CfnRecordSet(this, 'CcWeightedRecord', {
        hostedZoneId: zone.hostedZoneId,
        name: `ccw.cdkd-test-${this.account}.internal.`,
        type: 'A',
        ttl: '60',
        resourceRecords: ['192.0.2.1'],
        ...(ccRecordMode === 'weighted' && { setIdentifier: 'ccw-1', weight: 10 }),
      });
    }

    // Issue #3741: a TYPE change on one name. Route 53 refuses a CNAME beside
    // any other record of the same name, so this swap only succeeds when the
    // old A record is deleted in the same atomic batch that creates the CNAME.
    const typeSwapRecord = new route53.CfnRecordSet(this, 'TypeSwapRecord', {
      hostedZoneId: zone.hostedZoneId,
      name: `swap.cdkd-test-${this.account}.internal`,
      type: renameSwap ? 'CNAME' : 'A',
      ttl: '300',
      resourceRecords: renameSwap ? ['target.example.com'] : ['198.51.100.7'],
    });
    // allow-mode-gated-drop: failure-injection queue that never succeeds at CREATE; the rollback and every later step correctly omit it.
    if (renameModes.includes('inject-fail')) {
      const failing = new sqs.CfnQueue(this, 'FailingQueue', {
        queueName: `${cdk.Stack.of(this).stackName}-failing-queue`,
        messageRetentionPeriod: 9999999,
      });
      // After the swap, so the rollback has a completed CNAME -> A to reverse.
      failing.addDependency(typeSwapRecord);
    }

    // A CIDR collection backing the CidrRoutingConfig record below.
    // AWS::Route53::CidrCollection has NO cdkd SDK provider — it routes via
    // Cloud Control API (supported), so the integ provisions it via CC-API.
    const cidrCollection = new route53.CfnCidrCollection(this, 'TestCidrCollection', {
      name: `cdkd-test-cidr-${this.account}`,
      locations: [{ locationName: 'office', cidrList: ['10.0.0.0/8'] }],
    });

    // Exercises the #609 CidrRoutingConfig backfill: a CIDR routing-policy
    // RecordSet (a routing policy, so it REQUIRES a setIdentifier). The
    // locationName must match a location in the CIDR collection above.
    const cidrRecord = new route53.CfnRecordSet(this, 'CidrRecord', {
      hostedZoneId: zone.hostedZoneId,
      name: `cidr.cdkd-test-${this.account}.internal`,
      type: 'A',
      ttl: '300',
      resourceRecords: ['198.51.100.4'],
      setIdentifier: 'cidr-office',
      cidrRoutingConfig: { collectionId: cidrCollection.attrId, locationName: 'office' },
    });
    cidrRecord.addDependency(cidrCollection);

    // Issue #6719: an AZ-affinity routing-policy RecordSet (a routing policy,
    // so it needs a setIdentifier). A raw override, as GeoProximityLocation
    // above: an aws-cdk-lib without the L1 prop drops an unknown key silently.
    // The REMOVAL phase changes LocationType in place, so the redeploy UPSERTs
    // a changed AZAffinity on the same SetIdentifier.
    const azAffinityRecord = new route53.CfnRecordSet(this, 'AzAffinityRecord', {
      hostedZoneId: zone.hostedZoneId,
      name: `aza.cdkd-test-${this.account}.internal`,
      type: 'A',
      ttl: '300',
      resourceRecords: ['198.51.100.9'],
      setIdentifier: 'aza-1',
    });
    azAffinityRecord.addPropertyOverride(
      'AZAffinity',
      removal
        ? { LocationType: 'Global', LocationId: 'global' }
        : { LocationType: 'Region', LocationId: this.region }
    );

    // Issue #3890: Route 53 accepts `|` in a record name (it stores it as
    // `\174`), and cdkd uses `|` to join its `<zoneId>|<name>|<type>` physical
    // id. Pre-fix the deploy REFUSED this record. The TTL changes under the
    // `name` rename mode, so Phase 2.7a also updates it in place.
    const pipeRecord = new route53.CfnRecordSet(this, 'PipeRecord', {
      hostedZoneId: zone.hostedZoneId,
      name: `sep|pipe.cdkd-test-${this.account}.internal`,
      type: 'A',
      ttl: renameName ? '600' : '300',
      // go-to-k/cdkd#7132 (verify.sh Phases 2.7d-2.7e): `insync` changes the
      // value under --full-wait, `insync2` again under the default wait.
      resourceRecords: [
        renameModes.includes('insync2')
          ? '198.51.100.11'
          : renameModes.includes('insync')
            ? '198.51.100.10'
            : '198.51.100.9',
      ],
    });

    // Issue #6530: a RecordSetGroup is one ChangeResourceRecordSets batch per
    // write. Addressed by HostedZoneName so the create resolves the zone by
    // name. Under `name`, grp-b's value changes (UPSERT), grp-c leaves (DELETE)
    // and grp-d arrives (CREATE); under `swap`, grp-a turns from an A into a
    // CNAME on the same name, valid only with the DELETE ahead of the CREATE.
    const groupZoneName = `cdkd-test-${this.account}.internal`;
    // Under `name` the group switches to the same zone's HostedZoneId, which
    // updates in place, as in CloudFormation (#6537).
    const recordGroup = new route53.CfnRecordSetGroup(this, 'RecordGroup', {
      ...(renameName
        ? { hostedZoneId: zone.hostedZoneId }
        : { hostedZoneName: `${groupZoneName}.` }),
      comment: 'cdkd integ record set group',
      recordSets: [
        renameSwap
          ? {
              name: `grp-a.${groupZoneName}`,
              type: 'CNAME',
              ttl: '300',
              resourceRecords: ['target.example.com'],
            }
          : {
              name: `grp-a.${groupZoneName}`,
              type: 'A',
              ttl: '300',
              resourceRecords: ['198.51.100.10'],
            },
        {
          name: `grp-b.${groupZoneName}`,
          type: 'TXT',
          ttl: '300',
          resourceRecords: [renameName ? '"v2"' : '"v1"'],
        },
        ...(renameName
          ? [
              {
                name: `grp-d.${groupZoneName}`,
                type: 'A',
                ttl: '300',
                resourceRecords: ['198.51.100.13'],
              },
            ]
          : [
              {
                name: `grp-c.${groupZoneName}`,
                type: 'A',
                ttl: '300',
                resourceRecords: ['198.51.100.12'],
              },
            ]),
      ],
    });
    // The name lookup needs the zone to exist first.
    recordGroup.node.addDependency(zone);
    // go-to-k/cdkd#7944 (verify.sh Phase 2.7f, never deployed): `azgroup`
    // prepends an AZ-affinity record to the group. `AZAffinity` is a member
    // of AWS::Route53::RecordSet only, so CloudFormation refuses the group
    // ("Encountered unsupported property AZAffinity") and cdkd must refuse it
    // before writing anything. A raw override: the L1 prop does not exist.
    // grp-b's value changes too, an ordinary change a pre-fix run applies.
    if (renameModes.includes('azgroup')) {
      recordGroup.addPropertyOverride('RecordSets', [
        {
          Name: `aza-grp.${groupZoneName}`,
          Type: 'A',
          TTL: '300',
          ResourceRecords: ['198.51.100.15'],
          SetIdentifier: 'aza-grp-1',
          AZAffinity: { LocationType: 'Region', LocationId: this.region },
        },
        ...(recordGroup.recordSets as route53.CfnRecordSetGroup.RecordSetProperty[]).map((r) => ({
          Name: r.name,
          Type: r.type,
          TTL: r.ttl,
          ResourceRecords: r.name.startsWith('grp-b.') ? ['"v3"'] : r.resourceRecords,
        })),
      ]);
    }

    // Issue #6537: a RecordSet switching from HostedZoneName to the same
    // zone's HostedZoneId under `name` updates in place instead of replacing
    // (a create-first replacement collides with the live record).
    const zoneKeyRecord = new route53.CfnRecordSet(this, 'ZoneKeyRecord', {
      ...(renameName
        ? { hostedZoneId: zone.hostedZoneId }
        : { hostedZoneName: `${groupZoneName}.` }),
      name: `zonekey.${groupZoneName}`,
      type: 'A',
      ttl: '300',
      resourceRecords: ['198.51.100.14'],
    });
    zoneKeyRecord.node.addDependency(zone);
    // Phase 2.7c fails the deploy only after the group's CNAME -> A update has
    // landed, so the rollback it asserts must really undo the group.
    if (renameModes.includes('inject-fail')) {
      const failingQueue = this.node.tryFindChild('FailingQueue') as sqs.CfnQueue | undefined;
      if (!failingQueue) throw new Error('inject-fail mode declares no FailingQueue');
      failingQueue.addDependency(recordGroup);
    }

    // Outputs
    new cdk.CfnOutput(this, 'HostedZoneId', {
      value: zone.hostedZoneId,
    });

    new cdk.CfnOutput(this, 'ZoneName', {
      value: zone.zoneName,
    });

    // Route 53 HostedZone NameServers is a list-valued CloudFormation
    // attribute. Joining it exercises the complete Output resolution path:
    // provider attribute capture -> Fn::GetAtt -> Fn::Join -> state output.
    new cdk.CfnOutput(this, 'HostedZoneNameServers', {
      value: cdk.Fn.join(',', zone.hostedZoneNameServers ?? []),
    });

    // Issue #1873: the SAME attribute with NO Fn::Join, so the Output value is
    // the bare Fn::GetAtt over a list-valued attribute. This is the shape the
    // joined Output above structurally cannot check: Fn::Join with ',' renders
    // `['a','b']` and `['a,b']` to the identical string, so a single-element
    // collapse is invisible to any post-join comparison. Here cdkd stores the
    // resolved value verbatim, so `state.outputs` carries a JSON ARRAY and
    // verify.sh can assert the element COUNT and the members directly.
    //
    // `CfnOutput.value` is typed `string` because CloudFormation Outputs must
    // be strings; the cast is deliberate. cdkd resolves Outputs itself and
    // persists whatever the resolver returned (`outputs` is
    // `Record<string, unknown>`), which is exactly the user-visible shape
    // under test. This Output is therefore cdkd-specific by construction and
    // is not claimed to round-trip through real CloudFormation.
    const cfnZone = zone.node.defaultChild as route53.CfnHostedZone;
    new cdk.CfnOutput(this, 'HostedZoneNameServersList', {
      value: cdk.Fn.getAtt(cfnZone.logicalId, 'NameServers') as unknown as string,
      description: 'Bare Fn::GetAtt over the NameServers LIST (no Fn::Join) — issue #1873',
    });

    new cdk.CfnOutput(this, 'HealthCheckId', {
      value: healthCheck.attrHealthCheckId,
      description: 'Route53 Health Check ID',
    });

    // Issue #1681: `Ref` to an AWS::Route53::RecordSet returns "the name of the
    // record" (docs-verified), but cdkd stores the composite physicalId
    // `<hostedZoneId>|<name>|<type>` — of which the record name is the MIDDLE
    // segment, so neither the after-LAST-pipe nor the before-FIRST-pipe
    // extraction yields it. Pre-fix this output resolved to the whole
    // `Z...|cidr.cdkd-test-<acct>.internal|A`.
    //
    // `CfnRecordSet.ref` is the shape a real consumer takes (an L1 template, or
    // `CfnOutput(value: record.ref)`); `record.domainName` would NOT exercise
    // the resolver at all, so it has to be `.ref` here.
    new cdk.CfnOutput(this, 'CidrRecordRef', {
      value: cidrRecord.ref,
      description: 'Ref of the CIDR RecordSet — must be the record NAME, not the composite id',
    });

    // Issue #3890: the `Ref` of a record whose name carries `|` is that whole
    // name, not a segment of the longer id.
    new cdk.CfnOutput(this, 'PipeRecordRef', {
      value: pipeRecord.ref,
      description: 'Ref of the RecordSet whose name contains | — must be the whole record NAME',
    });

    // Issue #6530: the group's `Ref` is its logical id, never the zone id.
    new cdk.CfnOutput(this, 'RecordGroupRef', {
      value: recordGroup.ref,
      description: 'Ref of the RecordSetGroup — must be the group logical id',
    });

    cdk.Tags.of(this).add('Project', 'cdkd');
    cdk.Tags.of(this).add('Example', 'route53');
  }
}
