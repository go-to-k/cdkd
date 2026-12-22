import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ddb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as kms from 'aws-cdk-lib/aws-kms';

export interface DynamoDBGlobalTableReplicaSettingsStackProps extends cdk.StackProps {
  readonly secondRegion: string;
  readonly replicaKeyArn: string;
  readonly replicaKey2Arn: string;
  readonly replicaStreamArn: string;
}

/** covers: AWS::DynamoDB::GlobalTable, AWS::KMS::Key, AWS::KMS::Alias, AWS::Kinesis::Stream */
export class DynamoDBGlobalTableReplicaSettingsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: DynamoDBGlobalTableReplicaSettingsStackProps) {
    super(scope, id, props);

    const modes = new Set((process.env.CDKD_TEST_UPDATE ?? '').split(',').filter(Boolean));
    const removed = modes.has('removed');

    const localKey = new kms.Key(this, 'LocalKey', {
      alias: `${this.stackName}-local`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      pendingWindow: cdk.Duration.days(7),
    });

    const localKey2 = new kms.Key(this, 'LocalKey2', {
      alias: `${this.stackName}-local2`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      pendingWindow: cdk.Duration.days(7),
    });

    const localStream = new kinesis.Stream(this, 'LocalStream', {
      streamName: `${this.stackName}-local`,
      streamMode: kinesis.StreamMode.ON_DEMAND,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    // Account-root grants are inert for anyone outside the account.
    const grant = (action: string): iam.PolicyDocument =>
      new iam.PolicyDocument({
        statements: [
          new iam.PolicyStatement({
            principals: [new iam.AccountRootPrincipal()],
            actions: [action],
            resources: ['*'],
          }),
        ],
      });
    const settings = (stream: kinesis.IStream): ddb.TableOptionsV2 =>
      removed
        ? {}
        : {
            pointInTimeRecoverySpecification: {
              pointInTimeRecoveryEnabled: true,
              recoveryPeriodInDays: 10,
            },
            contributorInsightsSpecification: { enabled: true },
            kinesisStream: stream,
            streamResourcePolicy: grant('dynamodb:GetRecords'),
            ...(modes.has('policy') && { resourcePolicy: grant('dynamodb:GetItem') }),
          };

    const idx = modes.has('idx');
    const withGsi = idx || modes.has('gsi');
    const indexInsights = idx && !removed;
    const table = new ddb.TableV2(this, 'ReplicaSettingsTable', {
      tableName: `${this.stackName}-table`,
      partitionKey: { name: 'pk', type: ddb.AttributeType.STRING },
      ...(withGsi && {
        globalSecondaryIndexes: [
          {
            indexName: 'gsi1',
            partitionKey: { name: 'gpk', type: ddb.AttributeType.STRING },
            projectionType: ddb.ProjectionType.KEYS_ONLY,
            ...(indexInsights && { contributorInsightsSpecification: { enabled: true } }),
          },
        ],
      }),

      removalPolicy: cdk.RemovalPolicy.DESTROY,
      ...(!removed && {
        encryption: modes.has('managed')
          ? ddb.TableEncryptionV2.awsManagedKey()
          : modes.has('rotated')
            ? ddb.TableEncryptionV2.customerManagedKey(localKey2, {
                [props.secondRegion]: props.replicaKey2Arn,
              })
            : ddb.TableEncryptionV2.customerManagedKey(localKey, {
                [props.secondRegion]: props.replicaKeyArn,
              }),
        tableClass: ddb.TableClass.STANDARD_INFREQUENT_ACCESS,
      }),
      ...settings(localStream),
      replicas: [
        {
          region: props.secondRegion,
          ...((!removed || modes.has('protect')) && { deletionProtection: true }),
          ...(indexInsights && {
            globalSecondaryIndexOptions: {
              gsi1: { contributorInsightsSpecification: { enabled: true } },
            },
          }),
          ...settings(kinesis.Stream.fromStreamArn(this, 'ReplicaStream', props.replicaStreamArn)),
        },
      ],
    });
    if (modes.has('tag')) cdk.Tags.of(table).add('Cdkd5355', 'tagged');
    const cfnTable = table.node.defaultChild as ddb.CfnGlobalTable;
    const replicaCount = 2;
    for (let i = 0; i < replicaCount; i++) {
      if (indexInsights) {
        cfnTable.addPropertyOverride(`Replicas.${i}.ReplicaStreamSpecification.Tags`, [
          { Key: 'Cdkd5489', Value: `stream-${i}` },
        ]);
      }
      if (modes.has('replmode')) {
        cfnTable.addPropertyOverride(`Replicas.${i}.GlobalTableSettingsReplicationMode`, 'ENABLED');
      }
    }
    if (idx) {
      const modeTable = new ddb.TableV2(this, 'ModeTable', {
        tableName: `${this.stackName}-table3`,
        partitionKey: { name: 'pk', type: ddb.AttributeType.STRING },
        sortKey: { name: 'sk', type: ddb.AttributeType.STRING },
        removalPolicy: cdk.RemovalPolicy.DESTROY,
        ...(modes.has('lsi') && {
          localSecondaryIndexes: [
            {
              indexName: 'lsi1',
              sortKey: { name: 'lsk', type: ddb.AttributeType.STRING },
              projectionType: ddb.ProjectionType.KEYS_ONLY,
            },
          ],
        }),
      });
      (modeTable.node.defaultChild as ddb.CfnGlobalTable).addPropertyOverride(
        'Replicas.0.GlobalTableSettingsReplicationMode',
        'ENABLED'
      );
    }

    if (modes.has('ssetable')) {
      new ddb.TableV2(this, 'SseRevertTable', {
        tableName: `${this.stackName}-table2`,
        partitionKey: { name: 'pk', type: ddb.AttributeType.STRING },
        removalPolicy: cdk.RemovalPolicy.DESTROY,
        replicas: [{ region: props.secondRegion }],
      });
    }

    if (modes.has('ts')) {
      const update2 = modes.has('ts2');
      const vectorTable = new ddb.TableV2(this, 'VectorTable', {
        tableName: `${this.stackName}-table4`,
        partitionKey: { name: 'pk', type: ddb.AttributeType.STRING },
        removalPolicy: cdk.RemovalPolicy.DESTROY,
        replicas: [{ region: props.secondRegion }],
      });
      const cfnVector = vectorTable.node.defaultChild as ddb.CfnGlobalTable;
      const vectorIndex = (indexName: string, attribute: string, dimensions: number): object => ({
        IndexName: indexName,
        VectorAttribute: { AttributeName: attribute },
        Dimensions: dimensions,
        DistanceFunction: 'COSINE',
        Projection: { ProjectionType: 'KEYS_ONLY' },
      });
      cfnVector.addPropertyOverride('VectorIndexes', [
        vectorIndex('vec1', 'embedding', modes.has('tsshape') ? 4 : 3),
        ...(update2 ? [vectorIndex('vec2', 'embedding2', 4)] : []),
      ]);
      cfnVector.addPropertyOverride('WarmThroughput', {
        ReadUnitsPerSecond: update2 ? 14000 : 13000,
      });
      cfnVector.addPropertyOverride(
        'TableType',
        modes.has('tsregional') ? 'Regional' : 'GlobalTableReplica'
      );
      const readTable = new ddb.TableV2(this, 'TableLevelReadTable', {
        tableName: `${this.stackName}-table5`,
        partitionKey: { name: 'pk', type: ddb.AttributeType.STRING },
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
      const cfnRead = readTable.node.defaultChild as ddb.CfnGlobalTable;
      cfnRead.addPropertyOverride('Replicas.0.GlobalTableSettingsReplicationMode', 'ENABLED');
      cfnRead.addPropertyOverride('ReadOnDemandThroughputSettings', {
        MaxReadRequestUnits: update2 ? 55 : 50,
      });
      cfnRead.addPropertyOverride('TableType', 'Regional');
      const capacityTable = new ddb.TableV2(this, 'TableLevelCapacityTable', {
        tableName: `${this.stackName}-table6`,
        partitionKey: { name: 'pk', type: ddb.AttributeType.STRING },
        billing: ddb.Billing.provisioned({
          readCapacity: ddb.Capacity.fixed(7),
          writeCapacity: ddb.Capacity.autoscaled({ maxCapacity: 5 }),
        }),
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
      const cfnCapacity = capacityTable.node.defaultChild as ddb.CfnGlobalTable;
      cfnCapacity.addPropertyOverride('Replicas.0.GlobalTableSettingsReplicationMode', 'ENABLED');
      // TableV2 renders the read side on the replica; this case needs it at the table level.
      cfnCapacity.addPropertyDeletionOverride('Replicas.0.ReadProvisionedThroughputSettings');
      cfnCapacity.addPropertyOverride('ReadProvisionedThroughputSettings', {
        ReadCapacityUnits: update2 ? 8 : 7,
      });
      // Keep the write target single-valued so a rise or drop changes capacity without traffic;
      // CFn auto-scales only the write side.
      const writes = update2 && !modes.has('tsdown') ? 4 : 3;
      new ddb.TableV2(this, 'LocalCapacityTable', {
        tableName: `${this.stackName}-table7`,
        partitionKey: { name: 'pk', type: ddb.AttributeType.STRING },
        billing: ddb.Billing.provisioned({
          readCapacity: ddb.Capacity.fixed(modes.has('ts3') ? 4 : writes),
          writeCapacity: ddb.Capacity.autoscaled({ minCapacity: writes, maxCapacity: writes }),
        }),
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
      const replicaReadCapacity = modes.has('ts4')
        ? {}
        : {
            readCapacity: ddb.Capacity.fixed(2),
            globalSecondaryIndexOptions: { gsi1: { readCapacity: ddb.Capacity.fixed(6) } },
          };
      const localRead = modes.has('ts4') ? 5 : modes.has('ts3') ? 4 : 3;
      const replicaOverrideTable = new ddb.TableV2(this, 'ReplicaOverrideTable', {
        tableName: `${this.stackName}-table9`,
        partitionKey: { name: 'pk', type: ddb.AttributeType.STRING },
        billing: ddb.Billing.provisioned({
          readCapacity: ddb.Capacity.fixed(localRead),
          writeCapacity: ddb.Capacity.autoscaled(
            modes.has('ts3') ? { minCapacity: 6, maxCapacity: 6 } : { maxCapacity: 5 }
          ),
        }),
        dynamoStream: ddb.StreamViewType.NEW_AND_OLD_IMAGES,
        globalSecondaryIndexes: [
          {
            indexName: 'gsi1',
            partitionKey: { name: 'g', type: ddb.AttributeType.STRING },
            readCapacity: ddb.Capacity.fixed(4),
            writeCapacity: ddb.Capacity.autoscaled({ maxCapacity: 5 }),
          },
        ],
        replicas:
          update2 || modes.has('ts3')
            ? [{ region: props.secondRegion, ...replicaReadCapacity }]
            : [],
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
      if (modes.has('ts6')) {
        const cfnReplicaOverride = replicaOverrideTable.node.defaultChild as ddb.CfnGlobalTable;
        cfnReplicaOverride.addPropertyDeletionOverride(
          'WriteProvisionedThroughputSettings.WriteCapacityAutoScalingSettings'
        );
        cfnReplicaOverride.addPropertyOverride(
          'WriteProvisionedThroughputSettings.WriteCapacityUnits',
          3
        );
      }
      new ddb.TableV2(this, 'TwoRegionCreateTable', {
        tableName: `${this.stackName}-table10`,
        partitionKey: { name: 'pk', type: ddb.AttributeType.STRING },
        billing: ddb.Billing.provisioned({
          readCapacity: ddb.Capacity.fixed(3),
          writeCapacity: ddb.Capacity.autoscaled({ maxCapacity: 5 }),
        }),
        dynamoStream: ddb.StreamViewType.NEW_AND_OLD_IMAGES,
        globalSecondaryIndexes: [
          {
            indexName: 'gsi1',
            partitionKey: { name: 'g', type: ddb.AttributeType.STRING },
            readCapacity: ddb.Capacity.fixed(4),
            writeCapacity: ddb.Capacity.autoscaled({ maxCapacity: 5 }),
          },
        ],
        replicas: [
          {
            region: props.secondRegion,
            readCapacity: ddb.Capacity.fixed(2),
            globalSecondaryIndexOptions: { gsi1: { readCapacity: ddb.Capacity.fixed(6) } },
          },
        ],
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
      new ddb.TableV2(this, 'AutoScaledWriteTable', {
        tableName: `${this.stackName}-table8`,
        partitionKey: { name: 'pk', type: ddb.AttributeType.STRING },
        billing: ddb.Billing.provisioned({
          readCapacity: ddb.Capacity.fixed(update2 ? 4 : 3),
          writeCapacity: ddb.Capacity.autoscaled({ maxCapacity: 5 }),
        }),
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
    }

    new cdk.CfnOutput(this, 'TableName', { value: table.tableName });
  }
}
