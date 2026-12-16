import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as glue from 'aws-cdk-lib/aws-glue';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as logs from 'aws-cdk-lib/aws-logs';

// Issue #4073: the update changes `env`, drops `team` and adds `owner`.
const BASE_TAG_MAP = { env: 'integ', team: 'data-platform' };
const UPDATED_TAG_MAP = { env: 'integ-updated', owner: 'cdkd' };
// The crawler's `Configuration` (16); verify.sh compares it byte for byte.
const CRAWLER_CONFIGURATION =
  '{"Version":1.0,"CrawlerOutput":{"Partitions":{"AddOrUpdateBehavior":"InheritFromTable"}}}';

/**
 * Glue update / delete hardening integ stack.
 *
 * Exercises the four Glue provider fixes:
 *  1. Glue Job stringly-typed numeric coercion — `MaxCapacity` / `Timeout` /
 *     `NumberOfWorkers` / `MaxRetries` / `ExecutionProperty.MaxConcurrentRuns`
 *     are set as NUMBERS in CDK (they synth as STRINGS in the template), so the
 *     provider must coerce them back to numbers before the Glue SDK call.
 *  2. Glue Crawler running-state delete handling (issue #6752): verify.sh
 *     starts a crawl right before the destroy, which must stop it and delete
 *     the crawler.
 *  3. Glue Trigger state-machine — an ON_DEMAND trigger that runs the Job.
 *     CDKD_TEST_UPDATE flips its description to exercise the update path.
 *  4. Glue Workflow Tags from a MAP shape (CfnWorkflow `tags` is a `{k:v}` map)
 *     must reach AWS, not be silently dropped.
 *  5. Glue Crawler `Targets.DynamoDBTargets[].ScanAll` / `.ScanRate` (issue
 *     #1391). The SDK `DynamoDBTarget` is a lowercase island — `Path` is
 *     PascalCase but the scan tuning is `scanAll` / `scanRate` — while CFn
 *     spells them `ScanAll` / `ScanRate`. The SDK v3 serializer drops unknown
 *     members, so the tuning silently never reached AWS while the target
 *     itself (matched by `Path`) survived. CDKD_TEST_UPDATE flips both values
 *     so the update path is covered too.
 *  6. Glue Table `StorageDescriptor.SkewedInfo` (issue #1505). The provider's
 *     `buildStorageDescriptor` was an explicit allow-list that dropped this
 *     member outright, and the #1479 live-merge made a DECLARED one worse than
 *     a plain drop (declaring it suppressed the carry-forward while the builder
 *     sent nothing). CDKD_TEST_UPDATE flips the skewed value so the update path
 *     is covered too.
 *  7. Glue Database `TargetDatabase` (a RESOURCE LINK) and
 *     `CreateTableDefaultPermissions` (issue #1807) — `buildDatabaseInput`
 *     named only Description / LocationUri / Parameters, so both blocks were
 *     dropped silently. CDKD_TEST_UPDATE flips the granted permission set so
 *     the update path is covered with a second distinct payload.
 *  8. A Glue Table `TableInput.Name` rename (issues #3724, #3750) is a
 *     replacement, never a write onto the table holding the new name;
 *     CDKD_TEST_RENAME flips the name, and `--force-stateful-recreation`
 *     performs it.
 *  9. A Glue Database `CatalogId` move (issue #3756) is refused rather than
 *     sent to another account's catalog; CDKD_TEST_CATALOG=foreign sets it.
 * 10. A malformed `DatabaseInput.TargetDatabase` on a template-path update
 *     (issue #3740) is refused before any Glue call, the link intact;
 *     CDKD_TEST_DBINPUT_MALFORMED sets it.
 * 11. A Glue Table whose NAME contains `|` (issue #1672), which AWS accepts and
 *     CloudFormation manages: cdkd deploys it (recording `<db>|<name>`),
 *     updates it (CDKD_TEST_UPDATE flips its description) and resolves its
 *     `Ref` to the WHOLE name (the `SeparatorTableRef` output).
 * 12. A Glue Table inside a DATABASE whose name contains `|` (issue #3892).
 *     Glue accepts such a database (live probe through this fixture,
 *     2026-09-28), and cdkd refused the table in it. The table's id is
 *     `<db>|<name>` with the `|` in the database part, so every reader must
 *     place the table by the recorded DatabaseName: the `PipeDbTableRef` output
 *     is the `Ref`, and CDKD_TEST_UPDATE flips the table's description.
 * 13. A `Tags` update on a Glue Workflow and Job (key -> value maps) and on a
 *     CloudWatch Logs log group (a list), issue #4073: CDKD_TEST_UPDATE changes
 *     one value, drops one key and adds one, and verify.sh asserts the exact
 *     tag set AWS holds afterwards. The Workflow update used to drop Tags
 *     altogether; which calls produced the set is pinned by unit tests.
 * 14. A Glue Table replacement that keeps its address (issue #3932):
 *     CDKD_TEST_TOPLEVEL_NAME adds the top-level `Name`. The collision is with
 *     the table itself, so `--replace` deletes it first and re-creates it.
 * 15. A Glue Connection (issue #4639): `CreateConnection` goes through the
 *     provider's dedicated create client, which refuses the SDK's 5xx replay.
 *     verify.sh asserts it exists after the deploy and is gone after destroy.
 *     Its `Tags` (go-to-k/cdkd#2762) change with the #4073 tag sets in 13.
 * 16. Removal of optional Workflow / Trigger properties (issue #1160):
 *     CDKD_TEST_REMOVAL drops the Workflow's Description, DefaultRunProperties
 *     and MaxConcurrentRuns, the ON_DEMAND trigger's Description, and the
 *     EVENT trigger's Description and EventBatchingCondition. A CloudFormation
 *     A/B showed CloudFormation clears each one, and so do the full-replace
 *     UpdateWorkflow / UpdateTrigger calls that omit them. It also drops the
 *     crawler's Description, TablePrefix, SchemaChangePolicy and
 *     Configuration, which CloudFormation KEEPS (A/B): UpdateCrawler keeps a
 *     field it is not sent, and cdkd names them in a warning.
 * 18. A multi-dialect view and a schema-registry table (issue #7871):
 *     CDKD_TEST_UPDATE flips only their Description, which every cdkd update
 *     of either refused before the fix (no `ViewUpdateAction`; registry-derived
 *     Columns re-sent beside `SchemaReference`).
 * 19. A connection holding an authentication configuration (issue #8439):
 *     the read now maps it, so a `drift --revert` of an out-of-band
 *     Description change re-sends the block, which AWS refused to update
 *     without.
 * 20. The same view (issue #8457): the read now maps its definition, so a
 *     `drift --revert` of an out-of-band Description change re-sends the
 *     view beside its storage descriptor, which AWS refused without it.
 *
 * All resources are idle (no schedule; ON_DEMAND / EVENT triggers, and nothing
 * sends the event) until verify.sh's one crawl before the destroy, so deploy +
 * destroy is fast and clean — no quota, no running jobs.
 */
export class GlueUpdateHardeningStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // CDKD_TEST_UPDATE flips the trigger description + job timeout so a second
    // deploy of this same fixture exercises the update() paths.
    const isUpdate = process.env.CDKD_TEST_UPDATE === 'true';
    // 16. CDKD_TEST_REMOVAL drops the optional Workflow / Trigger properties.
    const isRemoval = process.env.CDKD_TEST_REMOVAL === 'true';

    // #8310: change only the write-only idempotency token on this resource.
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

    // IAM role assumed by Glue for the Job + Crawler.
    const glueRole = new iam.Role(this, 'GlueRole', {
      assumedBy: new iam.ServicePrincipal('glue.amazonaws.com'),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSGlueServiceRole'),
      ],
    });
    scriptBucket.grantRead(glueRole);

    // Glue Job — numeric props. NOTE: CDK's L1 validator rejects stringly-typed
    // numerics at synth time, so the string-shaped template that the provider's
    // coercion fix targets cannot be produced via CDK here; that path is
    // exercised by the unit tests (string in -> number out). This fixture
    // proves the happy path (real numbers reach AWS unchanged) + clean destroy.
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

    // DynamoDB table referenced by the Crawler's `dynamoDbTargets` entry below.
    // Empty (verify.sh starts one crawl, right before the destroy) — it only has
    // to exist so the target is a real table. `tableName` is a Ref, which gives
    // the DAG the Crawler -> Table edge for free.
    const crawlerTable = new dynamodb.Table(this, 'CrawlerTable', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    // CreateCrawler VALIDATES a DynamoDB target eagerly — it calls
    // dynamodb:DescribeTable as the crawler role — so the grant is required at
    // create time, before any crawl. Without it the create fails with
    // AccessDeniedException on DescribeTable.
    crawlerTable.grantReadData(glueRole);

    // Glue Crawler — no schedule (verify.sh starts its one crawl itself). Targets
    // a path under the script bucket plus the DynamoDB table above.
    //
    // The scan tuning (issue #1391) deliberately uses NON-DEFAULT values so the
    // readback cannot be satisfied by an AWS-side default: `ScanAll` defaults to
    // `true` when unset, and `ScanRate` is stored as null when unset (the 0.5 /
    // 0.25 fallbacks are runtime behavior, not a persisted value). Base deploy
    // sends `false` / 0.9; CDKD_TEST_UPDATE sends `true` / 1.2 so the update
    // path is exercised with a second distinct pair.
    const crawler = new glue.CfnCrawler(this, 'EventsCrawler', {
      name: `${this.stackName}-crawler`.toLowerCase(),
      role: glueRole.roleArn,
      databaseName: `${this.stackName}-crawler-db`.toLowerCase(),
      // 16. CDKD_TEST_REMOVAL drops these four optional properties.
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
    // `grantReadData` above mutates GlueRoleDefaultPolicy, and nothing gives
    // the crawler a DAG edge to that policy (cdkd only adds implicit
    // role -> policy edges for Custom Resources and Lambda VpcConfig). Since
    // CreateCrawler eagerly calls dynamodb:DescribeTable AS the role, the
    // create otherwise races the policy attach and AWS reports it as
    // "Service is unable to assume the role ... to access null".
    crawler.node.addDependency(glueRole);

    // Glue Workflow — `tags` is a MAP shape (the shape that exposed the
    // silent-drop bug). MaxConcurrentRuns set as a NUMBER (synths as a string).
    // 16. CDKD_TEST_REMOVAL drops its three optional properties.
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

    // 17. go-to-k/cdkd#7366: a workflow WITHOUT a name. CloudFormation
    // generates one; cdkd refused the create before the fix.
    const unnamedWorkflow = new glue.CfnWorkflow(this, 'UnnamedWorkflow', {
      description: 'cdkd #7366: no name declared',
    });

    // Glue Connection (issue #4639): a live `CreateConnection` through the
    // provider's dedicated create client. Glue does not dial the URL at create,
    // so the host is a reserved `.invalid` name and the credentials are inert.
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
      // go-to-k/cdkd#2762: Tags on CreateConnection, then diffed by
      // TagResource / UntagResource on update (one changed, one dropped, one
      // added), asserted with the other #4073 tag sets. 16. CDKD_TEST_REMOVAL
      // drops them all, which must untag every key.
      ...(!isRemoval && { tags: isUpdate ? UPDATED_TAG_MAP : BASE_TAG_MAP }),
    });

    // CloudWatch Logs log group whose `Tags` list changes on update (issue
    // #4073). Named so verify.sh can read its tags and prove it gone.
    new logs.CfnLogGroup(this, 'TaggedLogGroup', {
      logGroupName: `/cdkd-integ/${this.stackName}-tagged`,
      tags: Object.entries(isUpdate ? UPDATED_TAG_MAP : BASE_TAG_MAP).map(([key, value]) => ({
        key,
        value,
      })),
    });

    // Glue Database + Table — `StorageDescriptor.SkewedInfo` (issue #1505).
    //
    // `buildStorageDescriptor` was an explicit allow-list of 11 members, so
    // `SkewedInfo` (and its sibling `SchemaReference`) never reached AWS. The
    // #1479 merge made a DECLARED one worse than a plain drop: its key sets
    // come from the RAW template, so declaring the member suppressed the live
    // carry-forward while the builder produced nothing — erasing it outright.
    //
    // `SkewedColumnValueLocationMaps` is deliberately populated: CFn types it
    // as a free-form object while the SDK member is Record<string,string>, so
    // it also covers the value coercion. CDKD_TEST_UPDATE flips the skewed
    // value so the update path is exercised with a second distinct payload.
    const tableDb = new glue.CfnDatabase(this, 'TableDatabase', {
      catalogId: this.account,
      // A Glue view create is refused while the account's Lake Formation default grants IAM_ALLOWED_PRINCIPALS.
      databaseInput: {
        name: `${this.stackName}-table-db`.toLowerCase(),
        createTableDefaultPermissions: [],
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

    // 8. A `TableInput.Name` rename (issues #3724, #3750) is a REPLACEMENT, as
    //    in CloudFormation; an in-place `UpdateTable` once rewrote whichever
    //    table held the NEW name. CDKD_TEST_RENAME flips the name; verify.sh
    //    plants an unmanaged decoy under it first. The description is what an
    //    overwrite would stamp onto that decoy.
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
    // 14. CDKD_TEST_TOPLEVEL_NAME=true adds the top-level `Name` (createOnly,
    //     which CDK's L1 does not emit) equal to `TableInput.Name`: a
    //     replacement that KEEPS the table's address (issue #3932), so its
    //     create-first attempt collides with this very table.
    if (process.env.CDKD_TEST_TOPLEVEL_NAME === 'true') {
      renameTable.addPropertyOverride(
        'Name',
        `${this.stackName}-rename-${renameSuffix}`.toLowerCase()
      );
    }

    // 11. A table NAME containing cdkd's composite-id separator (issue #1672).
    //     The id is `<db>|<name>`, so `<db>|sep|table`: every reader must place
    //     the name by the recorded DatabaseName. The output is the `Ref`, which
    //     CloudFormation resolves to the whole name; after-LAST-pipe gave `table`.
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

    // 7. Glue Database `TargetDatabase` / `CreateTableDefaultPermissions`
    //    (issue #1807). `buildDatabaseInput` named only Description /
    //    LocationUri / Parameters, so both blocks were dropped on the floor:
    //    same spelling on the CFn and SDK sides, so nothing errored and
    //    `cdkd drift` could not see it either — a database declared as a
    //    RESOURCE LINK came up as a plain empty database.
    //
    //    A resource link is the honest shape for this: `TargetDatabase` is the
    //    ONLY thing that distinguishes it, so if the block is dropped the
    //    readback shows a plain database rather than a subtly different one.
    //    NOTE the link carries NO description — AWS refuses that combination
    //    outright ("Description and resource link cannot exist together in a
    //    database!", probed us-east-1 2026-08-13), which is also why the
    //    permissions arm lives on a SEPARATE database.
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
    // 10. CDKD_TEST_DBINPUT_MALFORMED=true replaces the link's TargetDatabase
    //     with a string (issue #3740). `DatabaseInput` is mutable in place, so
    //     the change diffs as an UPDATE, and a template-path update must REFUSE
    //     the malformed block before any Glue call. Before the fix it warned,
    //     retained the previous block and reported success. An escape-hatch
    //     override, because the L1 types reject the shape at synth.
    if (process.env.CDKD_TEST_DBINPUT_MALFORMED === 'true') {
      linkDb.addPropertyOverride('DatabaseInput.TargetDatabase', 'not-a-block');
    }

    // 12. A table inside a database whose NAME carries `|` (issue #3892). The
    //     table name itself is plain, so the first-`|` reading of its id
    //     (`db|<name>`) is WRONG and only the DatabaseName anchor gives `<name>`.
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

    // 18. A multi-dialect VIEW and a SCHEMA-REGISTRY table (issue #7871).
    //     Before the fix every update of either failed, a Description-only one
    //     included: the view's UpdateTable lacked `ViewUpdateAction`, and the
    //     schema table's carried back the Columns AWS fills from the registry
    //     beside `SchemaReference`. CDKD_TEST_UPDATE flips ONLY their
    //     Description; verify.sh asserts the new one and the unchanged
    //     ViewDefinition / SchemaReference.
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

    // 19. go-to-k/cdkd#8439: a MYSQL connection authenticating through a
    //     secret. Its own secret, not `basicAuthenticationCredentials`: Glue
    //     stores those in a secret it creates and leaves behind on delete.
    //     Secrets Manager generates the value, so no credential is in the
    //     template (the connection is never validated against a database).
    const authSecret = new secretsmanager.Secret(this, 'AuthConnectionSecret', {
      // Run-scoped names (verify.sh's cleanup deletes them by name).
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

    // `CreateTableDefaultPermissions` on its own database. CDKD_TEST_UPDATE
    // flips the granted permission set so the UPDATE path is covered with a
    // second distinct payload — a stale carry-forward cannot pass. The
    // principal stays `IAM_ALLOWED_PRINCIPALS`, the value AWS itself defaults
    // to, so the fixture needs no Lake Formation onboarding; the PERMISSIONS
    // list is what makes the declared value differ from that default (probed:
    // an undeclared database reads back `[ALL]`, so `[SELECT]` / `[ALL,
    // DROP]` are both distinguishable from "cdkd sent nothing").
    // 9. CDKD_TEST_CATALOG=foreign points this database at another account's
    //    Data Catalog (issue #3756). `CatalogId` is not createOnly on a
    //    Database, so the change diffs as an in-place UPDATE, which would
    //    address a same-named database in THAT catalog; cdkd must refuse it.
    //    The id is a placeholder no caller owns, so no real catalog is touched.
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

    // Glue Trigger — ON_DEMAND (idle, will not auto-fire) running the Job.
    const trigger = new glue.CfnTrigger(this, 'EtlTrigger', {
      name: `${this.stackName}-trigger`.toLowerCase(),
      type: 'ON_DEMAND',
      ...(!isRemoval && {
        description: isUpdate ? 'updated trigger description' : 'initial trigger description',
      }),
      actions: [{ jobName: job.name! }],
    });
    trigger.addDependency(job);

    // 16. An EVENT trigger starting the Workflow (idle: it fires only on an
    // EventBridge event, which nothing sends). CDKD_TEST_REMOVAL drops its
    // Description and EventBatchingCondition.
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
