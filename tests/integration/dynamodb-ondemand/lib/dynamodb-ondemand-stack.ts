import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';

export class DynamodbOndemandStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const stream = new kinesis.Stream(this, 'KdsStream', {
      streamName: 'cdkd-ondemand-test-stream',
      shardCount: 1,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const table = new dynamodb.Table(this, 'OndemandTable', {
      tableName: 'cdkd-ondemand-test-table',
      partitionKey: {
        name: 'id',
        type: dynamodb.AttributeType.STRING,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      maxReadRequestUnits: 10,
      maxWriteRequestUnits: 5,
      kinesisStream: stream,
      kinesisPrecisionTimestamp:
        process.env.CDKD_TEST_KDS_PRECISION_DROP === 'true'
          ? undefined
          : process.env.CDKD_TEST_UPDATE === 'true'
            ? dynamodb.ApproximateCreationDateTimePrecision.MICROSECOND
            : dynamodb.ApproximateCreationDateTimePrecision.MILLISECOND,
      contributorInsightsSpecification: {
        enabled: true,
        mode: dynamodb.ContributorInsightsMode.ACCESSED_AND_THROTTLED_KEYS,
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    table.addToResourcePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        principals: [new iam.AccountRootPrincipal()],
        actions: ['dynamodb:GetItem'],
        resources: ['*'],
      })
    );

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const provisionedTable = new dynamodb.Table(this, 'ProvisionedTable', {
      tableName: 'cdkd-ondemand-test-provisioned-table',
      partitionKey: {
        name: 'id',
        type: dynamodb.AttributeType.STRING,
      },
      billingMode: dynamodb.BillingMode.PROVISIONED,
      readCapacity: isUpdate ? 20 : 5,
      writeCapacity: isUpdate ? 10 : 5,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // L1 override avoids depending on the L2 prop's cdk-lib version. The padded ' 14 ' must be
    // refused before any AWS call.
    const pitrRefuse = process.env.CDKD_TEST_PITR_REFUSE;
    const provisionedCfn = provisionedTable.node.defaultChild as dynamodb.CfnTable;
    provisionedCfn.addPropertyOverride(
      'PointInTimeRecoverySpecification',
      process.env.CDKD_TEST_PITR_DROP === 'true'
        ? { PointInTimeRecoveryEnabled: true }
        : {
            PointInTimeRecoveryEnabled: true,
            RecoveryPeriodInDays: pitrRefuse === 'update' ? ' 14 ' : 7,
          }
    );
    if (pitrRefuse === 'create') {
      const refusedTable = new dynamodb.Table(this, 'PitrRefusedTable', {
        tableName: 'cdkd-ondemand-test-pitr-refused-table',
        partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      });
      (refusedTable.node.defaultChild as dynamodb.CfnTable).addPropertyOverride(
        'PointInTimeRecoverySpecification',
        { PointInTimeRecoveryEnabled: true, RecoveryPeriodInDays: ' 14 ' }
      );
    }

    // The same deploy removes this index and flips the billing mode; AWS demands per-index
    // capacity for every index still live at flip time.
    // allow-mode-gated-drop: the removal IS the scenario. Unlike the sibling
    // index above, this one is deliberately mode-gated — Phase 1.5 is the last
    // deploy in this fixture (destroy follows), so no later step re-drops it.
    const droppedGsi = isUpdate
      ? []
      : [
          {
            indexName: 'billing-removal-dropped-gsi',
            keySchema: [{ attributeName: 'droppedpk', keyType: 'HASH' }],
            projection: { projectionType: 'KEYS_ONLY' },
          },
        ];

    const billingRemovalTable = new dynamodb.CfnTable(this, 'BillingRemovalTable', {
      tableName: 'cdkd-ondemand-test-billing-removal-table',
      keySchema: [{ attributeName: 'id', keyType: 'HASH' }],
      attributeDefinitions: [
        { attributeName: 'id', attributeType: 'S' },
        { attributeName: 'gsipk', attributeType: 'S' },
        // DynamoDB rejects a CreateTable whose AttributeDefinitions include an attribute no key
        // schema references.
        ...(isUpdate ? [] : [{ attributeName: 'droppedpk', attributeType: 'S' }]),
      ],
      globalSecondaryIndexes: [
        {
          indexName: 'billing-removal-gsi',
          keySchema: [{ attributeName: 'gsipk', keyType: 'HASH' }],
          projection: { projectionType: 'ALL' },
          ...(isUpdate
            ? { provisionedThroughput: { readCapacityUnits: 2, writeCapacityUnits: 2 } }
            : {}),
        },
        ...droppedGsi,
      ],
      ...(isUpdate
        ? { provisionedThroughput: { readCapacityUnits: 3, writeCapacityUnits: 4 } }
        : { billingMode: 'PAY_PER_REQUEST' }),
    });
    billingRemovalTable.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new cdk.CfnOutput(this, 'BillingRemovalTableName', {
      value: billingRemovalTable.ref,
      description:
        'PAY_PER_REQUEST table whose BillingMode is REMOVED under CDKD_TEST_UPDATE=true (issue #1553)',
    });

    // Update changes only the index READ ceiling (WRITE is the control). Padded strings need
    // addPropertyOverride: L1 synth rejects them.
    const gsiCeilingTable = new dynamodb.CfnTable(this, 'GsiCeilingTable', {
      tableName: 'cdkd-ondemand-test-gsi-ceiling-table',
      billingMode: 'PAY_PER_REQUEST',
      keySchema: [{ attributeName: 'id', keyType: 'HASH' }],
      attributeDefinitions: [
        { attributeName: 'id', attributeType: 'S' },
        { attributeName: 'gsipk', attributeType: 'S' },
      ],
      onDemandThroughput: {
        maxReadRequestUnits: 30,
      },
      globalSecondaryIndexes: [
        {
          indexName: 'gsi-ceiling',
          keySchema: [{ attributeName: 'gsipk', keyType: 'HASH' }],
          projection: { projectionType: 'ALL' },
          onDemandThroughput: {
            maxReadRequestUnits: isUpdate ? 40 : 20,
            maxWriteRequestUnits: 15,
          },
        },
      ],
    });
    gsiCeilingTable.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
    const ceilingRefuse = process.env.CDKD_TEST_CEILING_REFUSE;
    if (ceilingRefuse === 'update') {
      gsiCeilingTable.addPropertyOverride('OnDemandThroughput.MaxWriteRequestUnits', ' 25 ');
    }
    if (ceilingRefuse === 'gsi-update') {
      gsiCeilingTable.addPropertyOverride(
        'GlobalSecondaryIndexes.0.OnDemandThroughput.MaxWriteRequestUnits',
        ' 15 '
      );
    }
    if (ceilingRefuse === 'create') {
      const refusedCeilingTable = new dynamodb.CfnTable(this, 'CeilingRefusedTable', {
        tableName: 'cdkd-ondemand-test-ceiling-refused-table',
        billingMode: 'PAY_PER_REQUEST',
        keySchema: [{ attributeName: 'id', keyType: 'HASH' }],
        attributeDefinitions: [
          { attributeName: 'id', attributeType: 'S' },
          { attributeName: 'gsipk', attributeType: 'S' },
        ],
        globalSecondaryIndexes: [
          {
            indexName: 'gsi-ceiling-refused',
            keySchema: [{ attributeName: 'gsipk', keyType: 'HASH' }],
            projection: { projectionType: 'ALL' },
            onDemandThroughput: { maxReadRequestUnits: 20 },
          },
        ],
      });
      refusedCeilingTable.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);
      refusedCeilingTable.addPropertyOverride(
        'GlobalSecondaryIndexes.0.OnDemandThroughput.MaxWriteRequestUnits',
        ' 25 '
      );
    }

    new cdk.CfnOutput(this, 'GsiCeilingTableName', {
      value: gsiCeilingTable.ref,
      description:
        'PAY_PER_REQUEST table whose per-GSI OnDemandThroughput read ceiling changes under CDKD_TEST_UPDATE=true (issues #3287 / #3286)',
    });

    // Keep the READ ceilings declared while WRITE is dropped, to catch a wholesale reset. Values
    // must differ from the other tables'.
    const ceilingRemovalTable = new dynamodb.CfnTable(this, 'CeilingRemovalTable', {
      tableName: 'cdkd-ondemand-test-ceiling-removal-table',
      billingMode: 'PAY_PER_REQUEST',
      keySchema: [{ attributeName: 'id', keyType: 'HASH' }],
      attributeDefinitions: [
        { attributeName: 'id', attributeType: 'S' },
        { attributeName: 'gsipk', attributeType: 'S' },
      ],
      onDemandThroughput: {
        maxReadRequestUnits: 61,
        ...(isUpdate ? {} : { maxWriteRequestUnits: 57 }),
      },
      globalSecondaryIndexes: [
        {
          indexName: 'gsi-ceiling-removal',
          keySchema: [{ attributeName: 'gsipk', keyType: 'HASH' }],
          projection: { projectionType: 'ALL' },
          onDemandThroughput: {
            maxReadRequestUnits: 43,
            ...(isUpdate ? {} : { maxWriteRequestUnits: 39 }),
          },
        },
      ],
    });
    ceilingRemovalTable.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new cdk.CfnOutput(this, 'CeilingRemovalTableName', {
      value: ceilingRemovalTable.ref,
      description:
        'PAY_PER_REQUEST table whose TABLE-level and per-GSI OnDemandThroughput WRITE ceilings are REMOVED under CDKD_TEST_UPDATE=true, with the READ ceilings retained (issue go-to-k/cdkd#3373)',
    });

    // verify.sh cleanup finds the key by tag if the alias is gone. The key stays in both modes.
    const sseKey = new kms.Key(this, 'SseRemovalKey', {
      alias: `${this.stackName}-sse-removal`,
      description: 'cdkd dynamodb-ondemand integ: SSESpecification removal (#5412)',
      pendingWindow: cdk.Duration.days(7),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    cdk.Tags.of(sseKey).add('cdkd-integ-sse-removal', this.stackName);
    const sseRemovalTable = new dynamodb.CfnTable(this, 'SseRemovalTable', {
      tableName: 'cdkd-ondemand-test-sse-removal-table',
      billingMode: 'PAY_PER_REQUEST',
      keySchema: [{ attributeName: 'id', keyType: 'HASH' }],
      attributeDefinitions: [{ attributeName: 'id', attributeType: 'S' }],
      ...(isUpdate
        ? {}
        : {
            sseSpecification: {
              sseEnabled: true,
              sseType: 'KMS',
              kmsMasterKeyId: sseKey.keyArn,
            },
          }),
    });
    sseRemovalTable.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new cdk.CfnOutput(this, 'SseRemovalTableName', {
      value: sseRemovalTable.ref,
      description:
        'PAY_PER_REQUEST table on a customer managed key whose SSESpecification is REMOVED under CDKD_TEST_UPDATE=true (issue go-to-k/cdkd#5412)',
    });

    // Separate table: the main table's Kinesis destination changes precision in the same deploy.
    const kinesisRemovalTable = new dynamodb.CfnTable(this, 'KinesisRemovalTable', {
      tableName: 'cdkd-ondemand-test-kinesis-removal-table',
      billingMode: 'PAY_PER_REQUEST',
      keySchema: [{ attributeName: 'id', keyType: 'HASH' }],
      attributeDefinitions: [{ attributeName: 'id', attributeType: 'S' }],
      ...(isUpdate ? {} : { kinesisStreamSpecification: { streamArn: stream.streamArn } }),
    });
    kinesisRemovalTable.applyRemovalPolicy(cdk.RemovalPolicy.DESTROY);

    new cdk.CfnOutput(this, 'KinesisRemovalTableName', {
      value: kinesisRemovalTable.ref,
      description:
        'PAY_PER_REQUEST table whose KinesisStreamSpecification is REMOVED under CDKD_TEST_UPDATE=true (issue go-to-k/cdkd#5423)',
    });
  }
}
