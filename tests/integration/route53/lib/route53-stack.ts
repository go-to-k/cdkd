import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sqs from 'aws-cdk-lib/aws-sqs';

export class Route53Stack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const removal = process.env.CDKD_TEST_REMOVAL === 'true';
    const renameModes = (process.env.CDKD_TEST_RENAME ?? '').split(',');
    const renameName = renameModes.includes('name');
    const renameUnswap = renameModes.includes('unswap');
    const renameSwap = renameModes.includes('swap') && !renameUnswap;
    // Geo SetIdentifier keys on `swap` alone so `unswap` changes only TypeSwapRecord and grp-a, as
    // 2.7c asserts.
    const renameGeo = renameModes.includes('swap');
    // `zone` mode is for diff only and is never deployed.
    const renameZone = renameModes.includes('zone');

    // Query logging needs a us-east-1 `/aws/route53/` log group and an account-wide resource
    // policy.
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

    const zone = new route53.HostedZone(this, 'TestZone', {
      zoneName: renameZone
        ? `cdkd-test-renamed-${this.account}.internal`
        : `cdkd-test-${this.account}.internal`,
    });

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

    if (!removal) {
      zoneL1.addPropertyOverride(
        'QueryLoggingConfig.CloudWatchLogsLogGroupArn',
        queryLogGroup.logGroupArn
      );
      // The log group reference alone does not order the resource policy before the zone that
      // needs it.
      zoneL1.addDependency(queryLogPolicy);
    }

    if (!removal) {
      zoneL1.hostedZoneFeatures = { enableAcceleratedRecovery: true };
    }

    // DelegationSetId is create-only: pass the same value in every phase or the zone is replaced.
    const delegationSetId = process.env.CDKD_TEST_DELEGATION_SET_ID;
    if (delegationSetId) {
      zoneL1.addPropertyOverride('DelegationSetId', delegationSetId);
    }

    new route53.ARecord(this, 'TestARecord', {
      zone,
      recordName: renameName ? 'test-renamed' : 'test',
      target: route53.RecordTarget.fromIpAddresses('192.0.2.1'),
      ttl: cdk.Duration.minutes(5),
    });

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

    // Raw override: newer aws-cdk-lib lacks GeoProximityLocation on the L1 and silently drops the
    // unknown prop.
    const geoRecord = new route53.CfnRecordSet(this, 'GeoProximityRecord', {
      hostedZoneId: zone.hostedZoneId,
      name: `geo.cdkd-test-${this.account}.internal`,
      type: 'A',
      ttl: '300',
      resourceRecords: ['198.51.100.1'],
      setIdentifier: renameGeo ? 'geo-use1-renamed' : 'geo-use1',
    });
    geoRecord.addPropertyOverride('GeoProximityLocation', { AWSRegion: 'us-east-1', Bias: 10 });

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
      // Must run after the swap, so the rollback has a completed CNAME -> A to reverse.
      failing.addDependency(typeSwapRecord);
    }

    const cidrCollection = new route53.CfnCidrCollection(this, 'TestCidrCollection', {
      name: `cdkd-test-cidr-${this.account}`,
      locations: [{ locationName: 'office', cidrList: ['10.0.0.0/8'] }],
    });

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

    const pipeRecord = new route53.CfnRecordSet(this, 'PipeRecord', {
      hostedZoneId: zone.hostedZoneId,
      name: `sep|pipe.cdkd-test-${this.account}.internal`,
      type: 'A',
      ttl: renameName ? '600' : '300',
      resourceRecords: [
        renameModes.includes('insync2')
          ? '198.51.100.11'
          : renameModes.includes('insync')
            ? '198.51.100.10'
            : '198.51.100.9',
      ],
    });

    const groupZoneName = `cdkd-test-${this.account}.internal`;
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
    // The HostedZoneName lookup needs the zone to exist first.
    recordGroup.node.addDependency(zone);
    // `azgroup` is deliberately invalid: AZAffinity is a RecordSet-only member, so cdkd must
    // refuse the group.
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

    // UpdateReplacePolicy: Retain alone: the rename keeps the old record, and destroy deletes the
    // renamed one. verify.sh deletes the kept record itself before the zone's delete.
    const retainRenameRecord = new route53.CfnRecordSet(this, 'RetainRenameRecord', {
      hostedZoneId: zone.hostedZoneId,
      name: `${renameName ? 'kept-renamed' : 'kept'}.cdkd-test-${this.account}.internal`,
      type: 'A',
      ttl: '60',
      resourceRecords: ['192.0.2.10'],
    });
    retainRenameRecord.cfnOptions.updateReplacePolicy = cdk.CfnDeletionPolicy.RETAIN;

    // Fail only after the group's update has landed, so the rollback must really undo it.
    if (renameModes.includes('inject-fail')) {
      const failingQueue = this.node.tryFindChild('FailingQueue') as sqs.CfnQueue | undefined;
      if (!failingQueue) throw new Error('inject-fail mode declares no FailingQueue');
      failingQueue.addDependency(recordGroup);
    }

    // Lambda refuses a CORS origin whose host ends in a dot.
    const refCaseRecord = new route53.ARecord(this, 'RefCaseRecord', {
      zone,
      recordName: 'Ref-Case',
      target: route53.RecordTarget.fromIpAddresses('192.0.2.20'),
    });
    new route53.ARecord(this, 'RefCaseAlias', {
      zone,
      recordName: 'ref-alias',
      target: route53.RecordTarget.fromAlias(new targets.Route53RecordTarget(refCaseRecord)),
    });
    const refCaseFn = new lambda.Function(this, 'RefCaseFn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline('exports.handler = async () => ({ statusCode: 200 });'),
      environment: { API: `https://${refCaseRecord.domainName}/v1` },
    });
    refCaseFn.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.AWS_IAM,
      cors: { allowedOrigins: [`https://${refCaseRecord.domainName}`] },
    });
    new cdk.CfnOutput(this, 'RefCaseRecordRef', { value: refCaseRecord.domainName });
    new cdk.CfnOutput(this, 'RefCaseFnName', { value: refCaseFn.functionName });

    new cdk.CfnOutput(this, 'HostedZoneId', {
      value: zone.hostedZoneId,
    });

    new cdk.CfnOutput(this, 'ZoneName', {
      value: zone.zoneName,
    });

    new cdk.CfnOutput(this, 'HostedZoneNameServers', {
      value: cdk.Fn.join(',', zone.hostedZoneNameServers ?? []),
    });

    // No Fn::Join, so the element count stays observable; the `string` cast is deliberate.
    const cfnZone = zone.node.defaultChild as route53.CfnHostedZone;
    new cdk.CfnOutput(this, 'HostedZoneNameServersList', {
      value: cdk.Fn.getAtt(cfnZone.logicalId, 'NameServers') as unknown as string,
      description: 'Bare Fn::GetAtt over the NameServers LIST (no Fn::Join) — issue #1873',
    });

    new cdk.CfnOutput(this, 'HealthCheckId', {
      value: healthCheck.attrHealthCheckId,
      description: 'Route53 Health Check ID',
    });

    new cdk.CfnOutput(this, 'CidrRecordRef', {
      value: cidrRecord.ref,
      description: 'Ref of the CIDR RecordSet — must be the record NAME, not the composite id',
    });

    new cdk.CfnOutput(this, 'PipeRecordRef', {
      value: pipeRecord.ref,
      description: 'Ref of the RecordSet whose name contains | — must be the whole record NAME',
    });

    new cdk.CfnOutput(this, 'RecordGroupRef', {
      value: recordGroup.ref,
      description: 'Ref of the RecordSetGroup — must be the group logical id',
    });

    cdk.Tags.of(this).add('Project', 'cdkd');
    cdk.Tags.of(this).add('Example', 'route53');
  }
}
