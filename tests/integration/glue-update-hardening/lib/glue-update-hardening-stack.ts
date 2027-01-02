import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as glue from 'aws-cdk-lib/aws-glue';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as logs from 'aws-cdk-lib/aws-logs';

// verify.sh asserts these exact tag sets (BASE_TAGS / UPDATED_TAGS); keep them in sync.
const BASE_TAG_MAP = { env: 'integ', team: 'data-platform' };
const UPDATED_TAG_MAP = { env: 'integ-updated', owner: 'cdkd' };
// verify.sh compares this Configuration byte for byte.
const CRAWLER_CONFIGURATION =
  '{"Version":1.0,"CrawlerOutput":{"Partitions":{"AddOrUpdateBehavior":"InheritFromTable"}}}';

export class GlueUpdateHardeningStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    const isRemoval = process.env.CDKD_TEST_REMOVAL === 'true';

    const run = process.env.CDKD_TEST_RULESET_ID ?? 'local';
    new glue.CfnDataQualityRuleset(this, 'QualityRules', {
      name: `${this.stackName.toLowerCase()}-${run}`,
      ruleset: 'Rules = [ RowCount > 1 ]',
      clientToken: isUpdate ? undefined : run,
    });

    const scriptBucket = new s3.Bucket(this, 'ScriptBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    const glueRole = new iam.Role(this, 'GlueRole', {
      assumedBy: new iam.ServicePrincipal('glue.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSGlueServiceRole'),
      ],
    });
    scriptBucket.grantRead(glueRole);

    const job = new glue.CfnJob(this, 'EtlJob', {
      name: `${this.stackName}-etl-job`.toLowerCase(),
      role: glueRole.roleArn,
      command: {
        name: 'glueetl',
        scriptLocation: `s3://${scriptBucket.bucketName}/scripts/etl.py`,
        pythonVersion: '3',
      },
      glueVersion: '4.0',
      maxRetries: 1,
      timeout: isUpdate ? 90 : 60,
      numberOfWorkers: 2,
      workerType: 'G.1X',
      executionProperty: {
        maxConcurrentRuns: 2,
      },
      tags: isUpdate ? UPDATED_TAG_MAP : BASE_TAG_MAP,
    });

    const crawlerTable = new dynamodb.Table(this, 'CrawlerTable', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    // CreateCrawler calls dynamodb:DescribeTable as the crawler role, so the grant is needed at
    // create time.
    crawlerTable.grantReadData(glueRole);

    // Keep scan tuning non-default: unset ScanAll reads true and unset ScanRate null, so defaults
    // could satisfy the readback.
    const crawler = new glue.CfnCrawler(this, 'EventsCrawler', {
      name: `${this.stackName}-crawler`.toLowerCase(),
      role: glueRole.roleArn,
      databaseName: `${this.stackName}-crawler-db`.toLowerCase(),
      ...(isRemoval
        ? {}
        : {
            description: 'cdkd crawler',
            tablePrefix: 'cdkd_',
            schemaChangePolicy: { updateBehavior: 'LOG', deleteBehavior: 'LOG' },
            configuration: CRAWLER_CONFIGURATION,
          }),
      targets: {
        s3Targets: [{ path: `s3://${scriptBucket.bucketName}/data/` }],
        dynamoDbTargets: [
          {
            path: crawlerTable.tableName,
            scanAll: isUpdate,
            scanRate: isUpdate ? 1.2 : 0.9,
          },
        ],
      },
    });
    // CreateCrawler uses the role's policy at once and cdkd adds no implicit edge to it; without
    // this dependency the create races the attach.
    crawler.node.addDependency(glueRole);

    const workflow = new glue.CfnWorkflow(this, 'EtlWorkflow', {
      name: `${this.stackName}-workflow`.toLowerCase(),
      ...(isRemoval
        ? {}
        : {
            description: 'cdkd workflow',
            defaultRunProperties: { stage: 'integ' },
            maxConcurrentRuns: 1,
          }),
      tags: isUpdate ? UPDATED_TAG_MAP : BASE_TAG_MAP,
    });

    const unnamedWorkflow = new glue.CfnWorkflow(this, 'UnnamedWorkflow', {
      description: 'cdkd #7366: no name declared',
    });

    new glue.CfnConnection(this, 'Connection', {
      catalogId: this.account,
      connectionInput: {
        name: `${this.stackName}-connection`.toLowerCase(),
        connectionType: 'JDBC',
        connectionProperties: {
          JDBC_CONNECTION_URL: 'jdbc:postgresql://cdkd-integ.invalid:5432/cdkd',
          USERNAME: 'cdkd',
          PASSWORD: 'cdkd-integ-not-a-secret',
        },
      },
      ...(!isRemoval && { tags: isUpdate ? UPDATED_TAG_MAP : BASE_TAG_MAP }),
    });

    new logs.CfnLogGroup(this, 'TaggedLogGroup', {
      logGroupName: `/cdkd-integ/${this.stackName}-tagged`,
      tags: Object.entries(isUpdate ? UPDATED_TAG_MAP : BASE_TAG_MAP).map(([key, value]) => ({
        key,
        value,
      })),
    });

    const tableDb = new glue.CfnDatabase(this, 'TableDatabase', {
      catalogId: this.account,
      // A Glue view create is refused while the account's Lake Formation default grants
      // IAM_ALLOWED_PRINCIPALS.
      databaseInput: {
        name: `${this.stackName}-table-db`.toLowerCase(),
        createTableDefaultPermissions: [],
      },
    });

    const unnamedDb = new glue.CfnDatabase(this, 'UnnamedDatabase', {
      catalogId: this.account,
      databaseInput: {
        description: isUpdate ? 'no name updated' : 'no name initial',
        // Empty at create, set by the update, empty again in the removal phase.
        locationUri: isUpdate && !isRemoval ? `s3://${scriptBucket.bucketName}/db/` : '',
      },
    });
    const unnamedTable = new glue.CfnTable(this, 'UnnamedTable', {
      catalogId: this.account,
      databaseName: unnamedDb.ref,
      tableInput: {
        tableType: 'EXTERNAL_TABLE',
        description: isUpdate ? 'no name updated' : 'no name initial',
      },
    });

    // Dropping the name replaces the table; '' drops it as an omitted name does (#9017).
    const droppedName = process.env.CDKD_TEST_DROP_TABLE_NAME;
    new glue.CfnTable(this, 'NameDropTable', {
      catalogId: this.account,
      databaseName: unnamedDb.ref,
      tableInput: {
        ...(droppedName !== 'omit' && {
          name: droppedName === 'empty' ? '' : `${this.stackName}-name-drop`.toLowerCase(),
        }),
        tableType: 'EXTERNAL_TABLE',
      },
    });

    const skewedValue = isUpdate ? 'CA' : 'US';
    const skewedTable = new glue.CfnTable(this, 'SkewedTable', {
      catalogId: this.account,
      databaseName: `${this.stackName}-table-db`.toLowerCase(),
      tableInput: {
        name: `${this.stackName}-skewed-table`.toLowerCase(),
        tableType: 'EXTERNAL_TABLE',
        storageDescriptor: {
          location: `s3://${scriptBucket.bucketName}/skewed/`,
          inputFormat: 'org.apache.hadoop.mapred.TextInputFormat',
          outputFormat: 'org.apache.hadoop.hive.ql.io.HiveIgnoreKeyTextOutputFormat',
          columns: [
            { name: 'id', type: 'bigint' },
            { name: 'country', type: 'string' },
          ],
          serdeInfo: {
            serializationLibrary: 'org.apache.hadoop.hive.serde2.lazy.LazySimpleSerDe',
            parameters: { 'field.delim': ',' },
          },
          skewedInfo: {
            skewedColumnNames: ['country'],
            skewedColumnValues: [skewedValue],
            skewedColumnValueLocationMaps: {
              [skewedValue]: `s3://${scriptBucket.bucketName}/skewed/${skewedValue}/`,
            },
          },
        },
      },
    });
    skewedTable.addDependency(tableDb);

    const renameSuffix = process.env.CDKD_TEST_RENAME === 'true' ? 'b' : 'a';
    const renameTable = new glue.CfnTable(this, 'RenameTable', {
      catalogId: this.account,
      databaseName: `${this.stackName}-table-db`.toLowerCase(),
      tableInput: {
        name: `${this.stackName}-rename-${renameSuffix}`.toLowerCase(),
        tableType: 'EXTERNAL_TABLE',
        description: 'managed by cdkd',
      },
    });
    renameTable.addDependency(tableDb);
    // The added `Name` must equal `TableInput.Name`, so the replacement keeps the table's address.
    if (process.env.CDKD_TEST_TOPLEVEL_NAME === 'true') {
      renameTable.addPropertyOverride(
        'Name',
        `${this.stackName}-rename-${renameSuffix}`.toLowerCase()
      );
    }

    const separatorTable = new glue.CfnTable(this, 'SeparatorTable', {
      catalogId: this.account,
      databaseName: `${this.stackName}-table-db`.toLowerCase(),
      tableInput: {
        name: `${this.stackName}-sep|table`.toLowerCase(),
        tableType: 'EXTERNAL_TABLE',
        description: isUpdate ? 'separator table updated' : 'separator table initial',
      },
    });
    separatorTable.addDependency(tableDb);

    // AWS refuses a resource link that has a Description.
    const linkDb = new glue.CfnDatabase(this, 'ResourceLinkDatabase', {
      catalogId: this.account,
      databaseInput: {
        name: `${this.stackName}-link-db`.toLowerCase(),
        targetDatabase: {
          catalogId: this.account,
          databaseName: `${this.stackName}-table-db`.toLowerCase(),
        },
      },
    });
    linkDb.addDependency(tableDb);
    if (process.env.CDKD_TEST_DBINPUT_MALFORMED === 'true') {
      linkDb.addPropertyOverride('DatabaseInput.TargetDatabase', 'not-a-block');
    }

    const pipeDb = new glue.CfnDatabase(this, 'PipeNamedDatabase', {
      catalogId: this.account,
      databaseInput: { name: `${this.stackName}-pipe|db`.toLowerCase() },
    });
    const pipeDbTable = new glue.CfnTable(this, 'PipeDbTable', {
      catalogId: this.account,
      databaseName: `${this.stackName}-pipe|db`.toLowerCase(),
      tableInput: {
        name: `${this.stackName}-in-pipe-db`.toLowerCase(),
        tableType: 'EXTERNAL_TABLE',
        description: isUpdate ? 'pipe db table updated' : 'pipe db table initial',
      },
    });
    pipeDbTable.addDependency(pipeDb);

    const viewDefiner = new iam.Role(this, 'ViewDefinerRole', {
      assumedBy: new iam.ServicePrincipal('glue.amazonaws.com'),
    });
    const registry = new glue.CfnRegistry(this, 'SchemaRegistry', {
      name: `${this.stackName}-reg`.toLowerCase(),
    });
    const schema = new glue.CfnSchema(this, 'RegistrySchema', {
      name: `${this.stackName}-sch`.toLowerCase(),
      compatibility: 'NONE',
      dataFormat: 'AVRO',
      schemaDefinition: JSON.stringify({
        type: 'record',
        name: 'r',
        fields: [{ name: 'a', type: 'string' }],
      }),
      registry: { name: registry.name },
    });
    schema.addDependency(registry);
    const schemaRefTable = new glue.CfnTable(this, 'SchemaRefTable', {
      catalogId: this.account,
      databaseName: `${this.stackName}-table-db`.toLowerCase(),
      tableInput: {
        name: `${this.stackName}-schema-ref`.toLowerCase(),
        description: isUpdate ? 'schema table updated' : 'schema table initial',
        storageDescriptor: {
          schemaReference: {
            schemaId: { registryName: registry.name, schemaName: schema.name },
            schemaVersionNumber: 1,
          },
        },
      },
    });
    schemaRefTable.addDependency(schema);
    schemaRefTable.addDependency(tableDb);
    const viewSql = `select id from \`${this.stackName}-table-db\`.\`${this.stackName}-skewed-table\``.toLowerCase();
    const viewTable = new glue.CfnTable(this, 'ViewTable', {
      catalogId: this.account,
      databaseName: `${this.stackName}-table-db`.toLowerCase(),
      tableInput: {
        name: `${this.stackName}-view`.toLowerCase(),
        tableType: 'VIRTUAL_VIEW',
        description: isUpdate ? 'view updated' : 'view initial',
        storageDescriptor: { columns: [{ name: 'id', type: 'bigint' }] },
        viewDefinition: {
          isProtected: true,
          definer: viewDefiner.roleArn,
          representations: [
            {
              dialect: 'SPARK',
              dialectVersion: '1.0',
              viewOriginalText: viewSql,
              viewExpandedText: viewSql,
            },
          ],
        },
      },
    });
    viewTable.addDependency(skewedTable);

    // Not `basicAuthenticationCredentials`: Glue stores those in a secret it creates and leaves
    // behind on delete.
    const authSecret = new secretsmanager.Secret(this, 'AuthConnectionSecret', {
      // Run-scoped names: verify.sh's cleanup deletes them by name.
      secretName: `${this.stackName.toLowerCase()}-auth-${run}`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    new glue.CfnConnection(this, 'AuthConnection', {
      catalogId: this.account,
      connectionInput: {
        name: `${this.stackName.toLowerCase()}-auth-${run}`,
        connectionType: 'MYSQL',
        description: 'auth connection',
        connectionProperties: { HOST: 'cdkd-integ.invalid', PORT: '3306', DATABASE: 'cdkd' },
        validateCredentials: false,
        authenticationConfiguration: {
          authenticationType: 'BASIC',
          secretArn: authSecret.secretArn,
        },
      },
    });

    // Permission sets must differ from AWS's default [ALL]. 000000000000 is a placeholder, so no
    // real catalog is touched.
    new glue.CfnDatabase(this, 'DefaultPermissionsDatabase', {
      catalogId: process.env.CDKD_TEST_CATALOG === 'foreign' ? '000000000000' : this.account,
      databaseInput: {
        name: `${this.stackName}-perm-db`.toLowerCase(),
        description: 'default table permissions probe',
        createTableDefaultPermissions: [
          {
            principal: { dataLakePrincipalIdentifier: 'IAM_ALLOWED_PRINCIPALS' },
            permissions: isUpdate ? ['ALL', 'DROP'] : ['SELECT'],
          },
        ],
      },
    });

    const trigger = new glue.CfnTrigger(this, 'EtlTrigger', {
      name: `${this.stackName}-trigger`.toLowerCase(),
      type: 'ON_DEMAND',
      ...(!isRemoval && {
        description: isUpdate ? 'updated trigger description' : 'initial trigger description',
      }),
      actions: [{ jobName: job.name! }],
    });
    trigger.addDependency(job);

    const eventTrigger = new glue.CfnTrigger(this, 'EventTrigger', {
      name: `${this.stackName}-event-trigger`.toLowerCase(),
      type: 'EVENT',
      workflowName: workflow.ref,
      ...(!isRemoval && {
        description: 'cdkd event trigger',
        eventBatchingCondition: { batchSize: 5, batchWindow: 300 },
      }),
      actions: [{ jobName: job.name! }],
    });
    eventTrigger.addDependency(job);

    new cdk.CfnOutput(this, 'JobName', { value: job.name! });
    new cdk.CfnOutput(this, 'WorkflowName', { value: `${this.stackName}-workflow`.toLowerCase() });
    new cdk.CfnOutput(this, 'UnnamedWorkflowName', { value: unnamedWorkflow.ref });
    new cdk.CfnOutput(this, 'UnnamedDatabaseName', { value: unnamedDb.ref });
    new cdk.CfnOutput(this, 'UnnamedTableName', { value: unnamedTable.ref });
    new cdk.CfnOutput(this, 'CrawlerName', { value: `${this.stackName}-crawler`.toLowerCase() });
    new cdk.CfnOutput(this, 'CrawlerTableName', { value: crawlerTable.tableName });
    new cdk.CfnOutput(this, 'TriggerName', { value: `${this.stackName}-trigger`.toLowerCase() });
    new cdk.CfnOutput(this, 'EventTriggerName', {
      value: `${this.stackName}-event-trigger`.toLowerCase(),
    });
    new cdk.CfnOutput(this, 'SkewedTableDbName', {
      value: `${this.stackName}-table-db`.toLowerCase(),
    });
    new cdk.CfnOutput(this, 'SeparatorTableRef', { value: separatorTable.ref });
    new cdk.CfnOutput(this, 'PipeDbTableRef', { value: pipeDbTable.ref });
    new cdk.CfnOutput(this, 'SkewedTableName', {
      value: `${this.stackName}-skewed-table`.toLowerCase(),
    });
  }
}
