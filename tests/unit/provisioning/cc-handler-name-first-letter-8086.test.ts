import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';
import {
  applyDefaultNameForFallback,
  fallbackNamePathFor,
  fallbackNameRuleTypes,
  generatedNameFor,
  looksLikeCdkdGeneratedName,
  withStackScope,
} from '../../../src/provisioning/resource-name.js';
import { API_ONLY_LETTER_FIRST_ROWS, CC_HANDLER_LETTER_FIRST_TYPES } from './cc-handler-name-first-letter-8086.fixture.js';

/**
 * go-to-k/cdkd#8086 (the class of #8063): a Cloud Control handler names an
 * un-named resource itself where CloudFormation would pass a stack-derived
 * name. On DocumentDB, DAX, DMS and Backup the handler's name is random and
 * may start with a digit, which those services refuse ("Identifiers must
 * begin with a letter"), so cdkd names those types (`FALLBACK_NAME_RULES`).
 *
 * The population: every optional, writable top-level `*Name` / `*Identifier`
 * / `*Id` string in the public registry bundle
 * (`tests/fixtures/cfn-registry-optional-names.json`), and since
 * go-to-k/cdkd#8241 every row a name suffix misses (its `signal`): a suffix
 * name typed through a `$ref`, an optional writable primary-identifier member,
 * and a top-level or nested string whose description says it is generated.
 * Each row is decided here: cdkd names it, a measured handler names it safely,
 * it is no generated name, requires a separate subscription, or is open (filed). A row whose schema requires a
 * letter first must be decided; any other undecided row stays in the frozen
 * baseline, which may only shrink. A new type in a refreshed capture fails
 * until someone decides it.
 */
interface Row {
  property: string;
  pattern?: string;
  maxLength?: number;
  letterFirstBySchema?: true;
}
const capture = JSON.parse(
  readFileSync(new URL('../../fixtures/cfn-registry-optional-names.json', import.meta.url), 'utf8')
) as { types: Record<string, Row[]> };
const rows = Object.entries(capture.types).flatMap(([type, list]) =>
  list.map((row) => ({ key: `${type}.${row.property}`, type, ...row }))
);

/** cdkd names the row's type through this very property. */
const namedByCdkd = (type: string, property: string): boolean => {
  const path = fallbackNamePathFor(type);
  return path !== undefined && path.length === 1 && path[0] === property;
};

type Verdict =
  /** Measured 2026-12-12 (us-east-1): an un-named create got `<prefix>...`. */
  | { handlerLetterPrefix: string }
  /** The property is no name the handler generates. */
  | { notGenerated: string }
  /** Omitted-name behavior cannot be measured without a separate subscription. */
  | { requiresSubscription: 'Oracle Database@AWS' }
  /** Undecided, tracked by a filed issue. */
  | { open: string }
  /** Measured: the handler names it, and the schema's pattern takes any first character. */
  | { handlerNamedAnyFirst: string };

const REVIEWED: Record<string, Verdict> = {
  'AWS::AppSync::Resolver.DataSourceName': { notGenerated: 'references a data source' },
  'AWS::CustomerProfiles::CalculatedAttributeDefinition.DisplayName': { notGenerated: 'a display label; an optional input' },
  'AWS::CustomerProfiles::Integration.ObjectTypeName': { notGenerated: 'references an object type' },
  'AWS::ODB::OdbPeeringConnection.DisplayName': { notGenerated: 'a display label; an optional input' },
  'AWS::RDS::DBCluster.GlobalClusterIdentifier': { notGenerated: 'references a global cluster' },
  'AWS::RolesAnywhere::Profile.AliasName': { notGenerated: 'an optional input' },
  'AWS::RolesAnywhere::TrustAnchor.AliasName': { notGenerated: 'an optional input' },
  'AWS::DocDB::DBCluster.GlobalClusterIdentifier': { notGenerated: 'names a global cluster' },
  'AWS::OpenSearchServerless::Collection.CollectionGroupName': { notGenerated: 'references a collection group' },
  'AWS::ODB::AutonomousDatabaseBackup.DisplayName': { requiresSubscription: 'Oracle Database@AWS' },
  'AWS::RDS::DBParameterGroup.DBParameterGroupName': { handlerLetterPrefix: 'rds-' },
  'AWS::RDS::DBClusterParameterGroup.DBClusterParameterGroupName': { handlerLetterPrefix: 'rds-' },
  'AWS::RDS::OptionGroup.OptionGroupName': { handlerLetterPrefix: 'rds-' },
  'AWS::RDS::EventSubscription.SubscriptionName': { handlerLetterPrefix: 'rds-' },
  'AWS::RDS::GlobalCluster.GlobalClusterIdentifier': { handlerLetterPrefix: 'rds-' },
  'AWS::Neptune::DBClusterParameterGroup.Name': {
    handlerLetterPrefix: 'neptunedbclusterparametergroup-',
  },
  'AWS::Neptune::DBParameterGroup.Name': { handlerLetterPrefix: 'neptunedbparametergroup-' },
  'AWS::Neptune::EventSubscription.SubscriptionName': {
    handlerLetterPrefix: 'neptuneeventsubscription-',
  },
  'AWS::Neptune::GlobalCluster.GlobalClusterIdentifier': {
    handlerLetterPrefix: 'neptuneglobalcluster-',
  },
  // Four creates: `u-`, `q-`, `p-`, `t-`: a random letter, then `-`.
  'AWS::Redshift::ClusterParameterGroup.ParameterGroupName': { handlerLetterPrefix: '<letter>-' },
  // DMS names an un-named data provider `dp-<digits>` itself.
  'AWS::DMS::DataProvider.DataProviderName': { handlerLetterPrefix: 'dp-' },
  'AWS::Neptune::DBCluster.GlobalClusterIdentifier': { notGenerated: 'names a global cluster' },
  'AWS::Outposts::Outpost.AvailabilityZoneId': { notGenerated: 'an Availability Zone id' },
  'AWS::RDS::DBInstance.DBName': { notGenerated: 'the initial database; none without it' },
  'AWS::RDS::Deployment.TargetDBParameterGroupName': { notGenerated: 'names a parameter group' },
  'AWS::RDS::Deployment.TargetDBClusterParameterGroupName': {
    notGenerated: 'names a parameter group',
  },
  'AWS::RedshiftServerless::Namespace.DbName': { notGenerated: 'the database, `dev` by default' },
  'AWS::RedshiftServerless::Namespace.FinalSnapshotName': {
    notGenerated: 'a snapshot taken on delete only when named',
  },
  'AWS::CloudExtensions::ProfileEntry.Name': {
    notGenerated: "defaults to the extension's name (schema)",
  },
  // Measured 2026-12-12: an un-named create reads back `LineageMetadata.BranchName: mainline`.
  'AWS::BedrockAgentCore::ConfigurationBundle.BranchName': {
    notGenerated: 'the version branch, `mainline` by default',
  },
  // At most 11 characters: no room for the stack name and the 12-hex suffix.
  'AWS::ODB::CloudVmCluster.ClusterName': { open: 'go-to-k/cdkd#8091' },
  // Not measured (Oracle Database@AWS onboarding + cost): read from the API
  // model, where CreateAutonomousDatabase takes both as optional inputs and the
  // schema declares no default, so the handler has no name to generate.
  'AWS::ODB::AutonomousDatabase.DbName': { notGenerated: 'the database name; an optional input' },
  'AWS::ODB::AutonomousDatabase.DisplayName': {
    notGenerated: 'a non-unique display label; an optional input',
  },
  'AWS::ODB::AutonomousDatabase.OdbNetworkId': { notGenerated: 'references an existing ODB network' },
  'AWS::ODB::AutonomousDatabase.ResourcePoolLeaderId': {
    notGenerated: 'references an existing autonomous database',
  },
  // go-to-k/cdkd#8241: rows outside the name suffix (a `signal` in the capture) that are no
  // generated name, read from each schema's description: a reference, a CIDR or a secret.
  'AWS::ApiGateway::BasePathMapping.BasePath': { notGenerated: 'an empty base path when left out' },
  'AWS::ApiGatewayV2::ApiGatewayManagedOverrides.Route/AuthorizerId': {
    notGenerated: 'references an authorizer',
  },
  'AWS::ApplicationAutoScaling::ScalingPolicy.ScalableDimension': {
    notGenerated: "the scalable target's dimension",
  },
  'AWS::AuditManager::Assessment.FrameworkId': { notGenerated: 'references a framework' },
  'AWS::Bedrock::AutomatedReasoningPolicy.KmsKeyId': { notGenerated: 'references a KMS key' },
  'AWS::CloudFormation::ModuleDefaultVersion.Arn': { notGenerated: 'references a module version' },
  'AWS::Comprehend::DocumentClassifier.ModelKmsKeyId': { notGenerated: 'references a KMS key' },
  'AWS::Comprehend::DocumentClassifier.VolumeKmsKeyId': { notGenerated: 'references a KMS key' },
  'AWS::Connect::AnalyticsDashboard.OwnerId': { notGenerated: 'an owner label, absent when left out' },
  'AWS::CustomerProfiles::Integration.Uri': { notGenerated: 'references the integrated source' },
  'AWS::EC2::IPAMAllocation.Cidr': { notGenerated: 'a CIDR the pool allocates, no name' },
  'AWS::EC2::LocalGatewayRoute.DestinationCidrBlock': { notGenerated: 'a CIDR, no name' },
  'AWS::ECS::Service.Cluster': { notGenerated: 'references a cluster (`default` when left out)' },
  'AWS::ElasticLoadBalancingV2::TrustStoreRevocation.TrustStoreArn': {
    notGenerated: 'references a trust store',
  },
  'AWS::EventsV2::EventSource.Configuration/WebhookEventsConfiguration/AuthConfiguration/StaticTokenAuthConfiguration/SecretValue': {
    notGenerated: 'generated per create, but a secret, not a name',
  },
  'AWS::EventsV2::EventSource.Configuration/WebhookEventsConfiguration/AuthConfiguration/HmacAuthConfiguration/SecretValue': {
    notGenerated: 'generated per create, but a secret, not a name',
  },
  'AWS::M2::Environment.PreferredMaintenanceWindow': {
    notGenerated: 'a maintenance window the service picks, no name',
  },
  'AWS::LakeFormation::Tag.CatalogId': { notGenerated: 'the account id when left out' },
  'AWS::Route53::RecordSet.HealthCheckId': { notGenerated: 'references a health check' },
  'AWS::Route53::RecordSet.HostedZoneName': { notGenerated: 'references a hosted zone' },
  'AWS::Route53::RecordSet.HostedZoneId': { notGenerated: 'references a hosted zone' },
  'AWS::Route53GlobalResolver::AccessSource.CoreNetworkEndpointId': {
    notGenerated: 'references a core network endpoint',
  },
  'AWS::S3Vectors::Index.VectorBucketName': { notGenerated: 'references a vector bucket' },
  'AWS::S3Vectors::VectorBucketPolicy.VectorBucketArn': {
    notGenerated: 'references a vector bucket',
  },
  'AWS::S3Vectors::VectorBucketPolicy.VectorBucketName': {
    notGenerated: 'references a vector bucket',
  },
  'AWS::SageMaker::DataQualityJobDefinition.EndpointName': {
    notGenerated: 'references an endpoint',
  },
  'AWS::SageMaker::InferenceComponent.VariantName': {
    notGenerated: "references an endpoint's variant",
  },
  'AWS::SageMaker::ModelBiasJobDefinition.EndpointName': { notGenerated: 'references an endpoint' },
  'AWS::SageMaker::ModelExplainabilityJobDefinition.EndpointName': {
    notGenerated: 'references an endpoint',
  },
  'AWS::SageMaker::ModelPackage.ModelPackageGroupName': {
    notGenerated: 'references a model package group',
  },
  'AWS::SageMaker::ModelQualityJobDefinition.EndpointName': {
    notGenerated: 'references an endpoint',
  },
  'AWS::SageMaker::MonitoringSchedule.EndpointName': { notGenerated: 'references an endpoint' },
  'AWS::SecurityHub::SecurityControl.SecurityControlId': {
    notGenerated: 'references a Security Hub control',
  },
  'AWS::ServiceCatalog::PortfolioPrincipalAssociation.PrincipalARN': {
    notGenerated: 'references an IAM principal',
  },
  'AWS::Timestream::ScheduledQuery.KmsKeyId': { notGenerated: 'references a KMS key' },
  'AWS::VpcLattice::ResourceConfiguration.ResourceConfigurationGroupId': {
    notGenerated: 'references a resource configuration group',
  },
  // #8601: an un-named Cloud Control create (us-east-1) got a random
  // `[A-Za-z0-9_-]` name; the pattern `^[A-Za-z0-9_.-]+$` refuses no first character.
  'AWS::IAM::WorkloadIdentityProvider.ProviderName': {
    handlerNamedAnyFirst: 'fLMdJBTNJbARMrCpB1gmT3LrA-GEWavPqBg624',
  },
  'AWS::IAM::WorkloadIdentityTemplate.Name': {
    notGenerated: 'required on a caller-authored template; IAM renders it from a TemplateDefinition',
  },
};

const limits = JSON.parse(
  readFileSync(new URL('../../fixtures/generated-name-limits.json', import.meta.url), 'utf8')
) as { types: Record<string, { apiMaxLength: number }> };

/** The baseline's exact size: lowered when a row is decided, never raised. */
const BASELINE_CEILING = 967;
const baseline = readFileSync(
  new URL('../../fixtures/cc-handler-name-unreviewed-baseline.txt', import.meta.url),
  'utf8'
)
  .split('\n')
  .filter((line) => line !== '' && !line.startsWith('#'));

const ID = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
// `null`: a legacy stack (no instance id). Not `undefined`, which a default
// parameter would replace.
const scoped = <T>(stackName: string, fn: () => T, instanceId: string | null = ID): T => {
  const stackInstanceId = instanceId ?? undefined;
  return withStackScope(
    {
      stackName,
      stackInstanceId,
      nameGenerations: stackInstanceId === undefined ? undefined : new Map(),
    },
    fn
  );
};

describe('Cloud Control handler names that may start with a digit (#8086)', () => {
  it('the capture is the whole registry population, not a sample', () => {
    // A literal floor: a truncated capture must not shrink the population.
    expect(rows.length).toBeGreaterThanOrEqual(1000);
  });

  it('decides every row whose schema requires a letter first', () => {
    const undecided = rows
      .filter((r) => r.letterFirstBySchema === true)
      .filter((r) => !namedByCdkd(r.type, r.property) && REVIEWED[r.key] === undefined)
      .map((r) => r.key);
    expect(undecided).toEqual([]);
  });

  it('decides every row whose API alone requires a letter first (#9528)', () => {
    const keys = new Set(rows.map((r) => r.key));
    for (const key of API_ONLY_LETTER_FIRST_ROWS) {
      expect(keys.has(key), key).toBe(true);
      const dot = key.lastIndexOf('.');
      expect(
        namedByCdkd(key.slice(0, dot), key.slice(dot + 1)) || REVIEWED[key] !== undefined,
        key
      ).toBe(true);
    }
  });

  it('holds every other undecided row in the frozen baseline, which only shrinks', () => {
    const undecided = rows
      .filter((r) => !namedByCdkd(r.type, r.property) && REVIEWED[r.key] === undefined)
      .map((r) => r.key)
      .sort();
    expect(undecided).toEqual([...baseline].sort());
    // An exact ceiling: a PR adding a capture row and a baseline line together
    // fails here; a decided row lowers it (go-to-k/cdkd#8241 widened it once).
    expect(baseline.length).toBe(BASELINE_CEILING);
  });

  it('reviews only rows of the population that cdkd does not name', () => {
    const keys = new Set(rows.map((r) => r.key));
    for (const key of Object.keys(REVIEWED)) {
      expect(keys.has(key), key).toBe(true);
      const [type, property] = [key.slice(0, key.lastIndexOf('.')), key.slice(key.lastIndexOf('.') + 1)];
      expect(namedByCdkd(type, property), key).toBe(false);
    }
  });

  it('limits the subscription exception to the ODB backup display name', () => {
    expect(Object.keys(REVIEWED).filter((key) => 'requiresSubscription' in REVIEWED[key]!)).toEqual([
      'AWS::ODB::AutonomousDatabaseBackup.DisplayName',
    ]);
  });

  // A handler-named verdict must agree with its capture row and its live create
  // (`cc-handler-un-named-create-ledger.json`).
  const ledgerRows = (
    JSON.parse(
      readFileSync(
        new URL('../../fixtures/cc-handler-un-named-create-ledger.json', import.meta.url),
        'utf8'
      )
    ) as { rows: Record<string, { verdict: string; detail: string }> }
  ).rows;
  const fitsRow = (key: string, name: string): void => {
    const row = rows.find((r) => r.key === key)!;
    if (row.pattern !== undefined) expect(name, key).toMatch(new RegExp(row.pattern));
    if (row.maxLength !== undefined) expect(name.length, key).toBeLessThanOrEqual(row.maxLength);
  };
  it.each(
    Object.entries(REVIEWED).flatMap(([key, v]) =>
      'handlerNamedAnyFirst' in v ? [[key, v.handlerNamedAnyFirst] as const] : []
    )
  )('%s: an any-first-character verdict stands only where the schema admits one', (key, sample) => {
    expect(rows.find((r) => r.key === key)!.letterFirstBySchema, key).not.toBe(true);
    expect(ledgerRows[key]?.verdict, key).toBe('handlerNamed');
    expect(ledgerRows[key]!.detail.startsWith(sample), key).toBe(true);
    fitsRow(key, sample);
  });
  it.each(
    Object.entries(REVIEWED).flatMap(([key, v]) =>
      'handlerLetterPrefix' in v ? [[key, v.handlerLetterPrefix] as const] : []
    )
  )('%s: a letter-prefix verdict is a letter first, as its live create named it', (key, prefix) => {
    expect(prefix, key).toMatch(/^(?:[A-Za-z]|<letter>)/);
    expect(ledgerRows[key]?.verdict, key).toBe('handlerNamed');
    expect(ledgerRows[key]!.detail.startsWith(prefix), key).toBe(true);
    fitsRow(key, `${prefix.replace('<letter>', 'a')}a1`);
  });

  it('names every #8086 type through the property the capture shows', () => {
    for (const type of CC_HANDLER_LETTER_FIRST_TYPES) {
      const property = fallbackNamePathFor(type);
      expect(property, type).toBeDefined();
      expect(
        rows.some((r) => r.type === type && r.property === property![0]),
        type
      ).toBe(true);
    }
  });

  // The services' identifier rule: a letter first, letters and digits, no
  // leading, trailing or doubled separator (Backup's separator is `_`).
  const IDENTIFIER = /^[a-zA-Z](?:[-_]?[a-zA-Z0-9])*$/;
  const STACKS = ['MyStack', 'My--Stack', 'A', 'x1-Stack', `S${'a'.repeat(127)}`];
  const LOGICAL_IDS = ['Resource', '1Resource', `Resource${'X'.repeat(300)}`];
  describe.each(CC_HANDLER_LETTER_FIRST_TYPES)('%s', (type) => {
    const row = rows.find((r) => r.type === type && r.property === fallbackNamePathFor(type)![0])!;
    // The service's limit (generated-name-limits.json), under the schema's.
    const max = Math.min(row.maxLength ?? Infinity, limits.types[type]!.apiMaxLength);
    it.each([
      ['a stack with an instance id', ID],
      ['a legacy stack', null],
    ])('fills a letter-first name that fits, on %s', (_label, instanceId) => {
      for (const stackName of STACKS) {
        for (const logicalId of LOGICAL_IDS) {
          const filled = scoped(
            stackName,
            () => applyDefaultNameForFallback(logicalId, type, {}),
            instanceId
          );
          const name = filled[row.property] as string;
          expect(name, `${stackName}/${logicalId}`).toMatch(IDENTIFIER);
          expect(name.length).toBeLessThanOrEqual(max);
          if (row.pattern !== undefined) expect(name).toMatch(new RegExp(row.pattern));
          expect(name).toBe(scoped(stackName, () => generatedNameFor(type, logicalId), instanceId));
        }
      }
    });

    it('keeps a declared name', () => {
      const filled = scoped('MyStack', () =>
        applyDefaultNameForFallback('Resource', type, { [row.property]: 'declared' })
      );
      expect(filled[row.property]).toBe('declared');
    });
  });

  // A rule option that reshapes the name (Backup's `_`) must not hide it from
  // the recognizer the name-collision advice reads: every rule's generated name
  // is recognized as cdkd's, on both scopes.
  const RESHAPED_ELSEWHERE = new Set([
    // `/cdkd/` before the stack name, a zone suffix after the hash.
    'AWS::Logs::LogGroup',
    'AWS::S3Express::DirectoryBucket',
  ]);
  it.each(fallbackNameRuleTypes().filter((t) => !RESHAPED_ELSEWHERE.has(t)))(
    '%s: the generated name reads as cdkd-generated',
    (type) => {
      const path = fallbackNamePathFor(type)!;
      for (const instanceId of [ID, null]) {
        for (const logicalId of LOGICAL_IDS) {
          const filled = scoped('MyStack', () => applyDefaultNameForFallback(logicalId, type, {
            ...(path.length === 2 ? { [path[0]!]: {} } : {}),
          }), instanceId);
          const name = (path.length === 2
            ? (filled[path[0]!] as Record<string, unknown>)[path[1]!]
            : filled[path[0]!]) as string | undefined;
          if (name === undefined) continue; // a legacy stack's handler-named type
          expect(
            looksLikeCdkdGeneratedName(name, logicalId, 'MyStack', instanceId ?? undefined, {
              through: 0,
            }),
            `${type} ${name}`
          ).toBe(true);
        }
      }
    }
  );
});
