/**
 * go-to-k/cdkd#8427 / #8428: drift's write-only handling over EVERY registry
 * type's write-only paths (the committed snapshot), nested and under lists
 * included. For each type a template holding a sentinel at every write-only
 * position, and a read holding the same containers without them:
 * - a Cloud Control comparison's baseline (`withoutUnreadWriteOnlyLeaves`)
 *   equals the read and holds no sentinel, so nothing drifts and `--json`
 *   prints none;
 * - an SDK revert whose provider declares the nested positions unreadable
 *   names every top-level key holding one (`sdkRevertFillPaths`,
 *   `sdkRevertWriteOnlyNames`) and fills each on BOTH sides
 *   (`withWriteOnlyGapsFilled`).
 * And every SDK-registered type's nested write-only path is DECIDED: its provider
 * declares it unreadable (`getDriftUnknownPaths`, so it leaves both comparison
 * sides and a revert fills it), or it is in the shrink-only list of paths an
 * SDK read compares, so a new type or path fails until someone decides it.
 */
import { describe, expect, it } from 'vite-plus/test';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import {
  sdkRevertFillPaths,
  sdkRevertWriteOnlyNames,
  unknownListPaths,
  withWriteOnlyGapsFilled,
  withoutUnreadWriteOnlyLeaves,
} from '../../../src/cli/commands/drift/write-only-gaps.js';
import { loadProviderRegistries } from '../_provider-registries.js';

const SENTINEL = 'wo-sentinel-8427';
type Bag = Record<string, unknown>;
type Paths = ReadonlyArray<readonly string[]>;

/** The containers of every path, a sentinel leaf at each of `leafPaths` (`true`: all). */
function build(paths: Paths, leafPaths: boolean | Paths): Bag {
  const root: Bag = {};
  for (const path of paths) {
    const leaves = leafPaths === true || (leafPaths !== false && leafPaths.includes(path));
    let node: unknown = root;
    for (let i = 0; i < path.length; i++) {
      const segment = path[i]!;
      const last = i === path.length - 1;
      if (segment === '*') {
        // A one-element list: its element is the container below.
        const list = node as unknown[];
        if (last) {
          if (leaves && list.length === 0) list.push(SENTINEL);
          break;
        }
        if (list.length === 0) list.push(path[i + 1] === '*' ? [] : {});
        node = list[0];
        continue;
      }
      const record = node as Bag;
      if (last) {
        if (leaves && !(segment in record)) record[segment] = SENTINEL;
        break;
      }
      if (!(segment in record)) record[segment] = path[i + 1] === '*' ? [] : {};
      node = record[segment];
    }
  }
  return root;
}

/** Each type's paths, and the leaves among them (a strict prefix of another names a container). */
const population = [...WRITE_ONLY_PATHS_SNAPSHOT]
  .filter(([, paths]) => paths.length > 0)
  .map(([type, paths]) => {
    const leaves = paths.filter(
      (p) => p.length > 0 && !paths.some((q) => q.length > p.length && p.every((s, i) => q[i] === s))
    );
    return { type, paths, leaves };
  });

/**
 * SDK-registered types' nested write-only paths their read is compared on, as
 * before go-to-k/cdkd#8428, and a revert never fills: the provider declares
 * none of them, nor a container of one, unreadable.
 * SHRINK-ONLY: a path leaves when its provider declares it (or its read is
 * shown to return it, then say so here); a new one is decided, not appended.
 */
const SDK_NESTED_WRITE_ONLY_COMPARED = new Set([
  // The read returns the member, same key (audited for go-to-k/cdkd#8428).
  'AWS::EC2::VPC VpcEncryptionControl.EgressOnlyInternetGatewayExclusion',
  'AWS::EC2::VPC VpcEncryptionControl.ElasticFileSystemExclusion',
  'AWS::EC2::VPC VpcEncryptionControl.InternetGatewayExclusion',
  'AWS::EC2::VPC VpcEncryptionControl.LambdaExclusion',
  'AWS::EC2::VPC VpcEncryptionControl.NatGatewayExclusion',
  'AWS::EC2::VPC VpcEncryptionControl.VirtualPrivateGatewayExclusion',
  'AWS::EC2::VPC VpcEncryptionControl.VpcLatticeExclusion',
  'AWS::EC2::VPC VpcEncryptionControl.VpcPeeringExclusion',
  'AWS::ECS::TaskDefinition TrustedExecutionConfiguration.AttestationPolicy',
  'AWS::EMR::InstanceFleetConfig InstanceTypeConfigs.*.EbsConfiguration.EbsBlockDeviceConfigs.*.VolumesPerInstance',
  'AWS::EMR::InstanceGroupConfig EbsConfiguration.EbsBlockDeviceConfigs.*.VolumesPerInstance',
  'AWS::KinesisFirehose::DeliveryStream DirectPutSourceConfiguration.ThroughputHintInMBs',
  'AWS::KinesisFirehose::DeliveryStream ElasticsearchDestinationConfiguration.CloudWatchLoggingOptions.Enabled',
  'AWS::KinesisFirehose::DeliveryStream ExtendedS3DestinationConfiguration.CustomTimeZone',
  'AWS::KinesisFirehose::DeliveryStream ExtendedS3DestinationConfiguration.FileExtension',
  'AWS::KinesisFirehose::DeliveryStream HttpEndpointDestinationConfiguration.ProcessingConfiguration',
  'AWS::KinesisFirehose::DeliveryStream HttpEndpointDestinationConfiguration.S3Configuration.EncryptionConfiguration.KMSEncryptionConfig.AWSKMSKeyARN',
  'AWS::KinesisFirehose::DeliveryStream HttpEndpointDestinationConfiguration.SecretsManagerConfiguration',
  'AWS::KinesisFirehose::DeliveryStream RedshiftDestinationConfiguration.ProcessingConfiguration',
  'AWS::KinesisFirehose::DeliveryStream RedshiftDestinationConfiguration.S3BackupConfiguration.EncryptionConfiguration.KMSEncryptionConfig.AWSKMSKeyARN',
  'AWS::KinesisFirehose::DeliveryStream RedshiftDestinationConfiguration.S3BackupConfiguration.ErrorOutputPrefix',
  'AWS::KinesisFirehose::DeliveryStream RedshiftDestinationConfiguration.S3Configuration.EncryptionConfiguration.KMSEncryptionConfig.AWSKMSKeyARN',
  'AWS::KinesisFirehose::DeliveryStream RedshiftDestinationConfiguration.S3Configuration.ErrorOutputPrefix',
  'AWS::KinesisFirehose::DeliveryStream RedshiftDestinationConfiguration.SecretsManagerConfiguration.Enabled',
  'AWS::KinesisFirehose::DeliveryStream RedshiftDestinationConfiguration.SecretsManagerConfiguration.RoleARN',
  'AWS::KinesisFirehose::DeliveryStream RedshiftDestinationConfiguration.SecretsManagerConfiguration.SecretARN',
  'AWS::KinesisFirehose::DeliveryStream SplunkDestinationConfiguration.BufferingHints',
  'AWS::KinesisFirehose::DeliveryStream SplunkDestinationConfiguration.CloudWatchLoggingOptions',
  'AWS::KinesisFirehose::DeliveryStream SplunkDestinationConfiguration.ProcessingConfiguration',
  'AWS::KinesisFirehose::DeliveryStream SplunkDestinationConfiguration.S3Configuration.EncryptionConfiguration.NoEncryptionConfig',
  'AWS::KinesisFirehose::DeliveryStream SplunkDestinationConfiguration.SecretsManagerConfiguration',
  'AWS::Lambda::Function Code.ImageUri',
  // go-to-k/cdkd#8454: GetFunction returns a ZIP function's source key; a
  // revert of it sends the template's code source or is refused pre-write.
  'AWS::Lambda::Function Code.SourceKMSKeyArn',
  'AWS::Lambda::Function SnapStart.ApplyOn',
  'AWS::S3::Bucket LifecycleConfiguration.Rules.*.ExpiredObjectDeleteMarker',
  'AWS::S3::Bucket ReplicationConfiguration.Rules.*.Prefix',
  // A legacy spelling the read reports in its current one (a peer group's id, the plural / object lifecycle forms): declared unreadable it would be filled beside that one.
  'AWS::EC2::SecurityGroup SecurityGroupIngress.*.SourceSecurityGroupName',
  'AWS::S3::Bucket LifecycleConfiguration.Rules.*.NoncurrentVersionExpirationInDays',
  'AWS::S3::Bucket LifecycleConfiguration.Rules.*.NoncurrentVersionTransition',
  'AWS::S3::Bucket LifecycleConfiguration.Rules.*.Transition',
  // go-to-k/cdkd#8439: the read returns the block (type, secret ARN, KMS key);
  // its credential members are in no read and the provider's
  // canonicalizeDriftProperties leaves them out of both sides, never filled:
  // a revert keeps the credential AWS stores rather than replaying one.
  'AWS::Glue::Connection ConnectionInput.AuthenticationConfiguration',
  'AWS::Glue::Connection ConnectionInput.AuthenticationConfiguration.AuthenticationType',
  'AWS::Glue::Connection ConnectionInput.AuthenticationConfiguration.BasicAuthenticationCredentials',
  'AWS::Glue::Connection ConnectionInput.AuthenticationConfiguration.CustomAuthenticationCredentials',
  'AWS::Glue::Connection ConnectionInput.AuthenticationConfiguration.KmsKeyArn',
  'AWS::Glue::Connection ConnectionInput.AuthenticationConfiguration.OAuth2Properties.AuthorizationCodeProperties',
  'AWS::Glue::Connection ConnectionInput.AuthenticationConfiguration.OAuth2Properties.OAuth2Credentials',
  // go-to-k/cdkd#8457: a Glue view. The read returns `SubObjects` and a SPARK
  // representation's SQL; the provider's canonicalizeDriftProperties leaves
  // any other representation's SQL (stored rewritten) and every
  // `ValidationConnection` (never read) out of both sides, and a revert never
  // sends them: it keeps an unchanged view and refuses a changed one.
  'AWS::Glue::Table TableInput.ViewDefinition.Representations.*.ValidationConnection',
  'AWS::Glue::Table TableInput.ViewDefinition.Representations.*.ViewExpandedText',
  'AWS::Glue::Table TableInput.ViewDefinition.Representations.*.ViewOriginalText',
  'AWS::Glue::Table TableInput.ViewDefinition.SubObjects',
  // go-to-k/cdkd#8510: DescribeCertificate returns each validation entry but
  // never its zone; the provider's canonicalizeDriftPair strips it from the
  // baseline (the read never holds it), and a revert never fills it: ACM's
  // update never sends the list, and refuses a changed one.
  'AWS::CertificateManager::Certificate DomainValidationOptions.*.HostedZoneId',
  // go-to-k/cdkd#8458: the Snowflake description returns it, and the read maps it.
  'AWS::KinesisFirehose::DeliveryStream SnowflakeDestinationConfiguration.SnowflakeVpcConfiguration',
  // Unhandled by design on the SDK provider (`unhandledByDesign`): a resource declaring the container is routed through Cloud Control, whose schema lookup covers it.
  'AWS::ApiGatewayV2::Api BodyS3Location.Bucket',
  'AWS::ApiGatewayV2::Api BodyS3Location.Etag',
  'AWS::ApiGatewayV2::Api BodyS3Location.Key',
  'AWS::ApiGatewayV2::Api BodyS3Location.Version',
  'AWS::EFS::FileSystem ReplicationConfiguration.Destinations.*.AvailabilityZoneName',
  'AWS::EFS::FileSystem ReplicationConfiguration.Destinations.*.KmsKeyId',
]);

describe('write-only positions across the registry snapshot (go-to-k/cdkd#8427, #8428)', () => {
  it('covers the population, nested and list paths included', () => {
    expect(population.length).toBeGreaterThan(400);
    const nested = population.filter((t) => t.leaves.some((p) => p.length > 1));
    const listed = population.filter((t) => t.leaves.some((p) => p.includes('*')));
    expect(nested.length).toBeGreaterThan(80);
    expect(listed.length).toBeGreaterThan(20);
    expect(listed.map((t) => t.type)).toEqual(
      expect.arrayContaining([
        'AWS::ElasticLoadBalancingV2::Listener',
        'AWS::ElasticLoadBalancingV2::ListenerRule',
      ])
    );
  });

  it("decides every SDK-registered type's nested write-only path: declared unreadable, or compared", () => {
    const { realAws } = loadProviderRegistries();
    const sdkTypes = realAws.getRegisteredTypes().filter((t) => t.startsWith('AWS::'));
    expect(sdkTypes.length).toBeGreaterThan(100);
    const declared: string[] = [];
    const undecided: string[] = [];
    const compared = new Set<string>();
    for (const type of sdkTypes) {
      const listPaths = (WRITE_ONLY_PATHS_SNAPSHOT.get(type) ?? []).filter((p) => p.length > 1);
      if (listPaths.length === 0) continue;
      const leaves = population.find((t) => t.type === type)?.leaves ?? [];
      const unknown = new Set(
        realAws.getProvider(type).getDriftUnknownPaths?.(type, build(leaves, true)) ?? []
      );
      for (const path of listPaths) {
        const row = `${type} ${path.join('.')}`;
        const dotted = path.join('.');
        // Declared: the path itself, or a container of it (`KerberosAttributes`).
        if ([...unknown].some((u) => dotted === u || dotted.startsWith(`${u}.`))) declared.push(row);
        else if (SDK_NESTED_WRITE_ONLY_COMPARED.has(row)) compared.add(row);
        else undecided.push(row);
      }
    }
    expect(undecided).toEqual([]);
    expect([...SDK_NESTED_WRITE_ONLY_COMPARED].filter((row) => !compared.has(row))).toEqual([]);
    expect(declared).toContain(
      'AWS::ElasticLoadBalancingV2::Listener DefaultActions.*.AuthenticateOidcConfig.ClientSecret'
    );
  });

  it('keeps a declared list path off both comparison sides, and fills only declared nested paths', () => {
    const path = 'DefaultActions.*.AuthenticateOidcConfig.ClientSecret';
    expect(unknownListPaths(['Top', 'A.B', path])).toEqual([path.split('.')]);
    expect(
      sdkRevertFillPaths([path.split('.'), ['Top'], ['Other', 'Leaf']], [path, 'Top'])
    ).toEqual([path.split('.')]);
  });

  for (const { type, leaves } of population) {
    it(`${type}: compares clean, prints no write-only value, and fills every declared position`, () => {
      const template = build(leaves, true);
      const read = build(leaves, false);
      expect(JSON.stringify(template)).toContain(SENTINEL);
      expect(JSON.stringify(read)).not.toContain(SENTINEL);

      const baseline = withoutUnreadWriteOnlyLeaves(template, read, leaves);
      expect(baseline).toEqual(read);
      expect(JSON.stringify(baseline)).not.toContain(SENTINEL);

      // An SDK revert whose provider declares every position unreadable.
      const fillPaths = sdkRevertFillPaths(
        leaves,
        leaves.map((p) => p.join('.'))
      );
      const names = sdkRevertWriteOnlyNames(template, read, fillPaths);
      expect(names.sort()).toEqual([...new Set(fillPaths.map((p) => p[0]!))].sort());

      const filled = withWriteOnlyGapsFilled(read, structuredClone(read), template, names, fillPaths);
      const expected = build(leaves, fillPaths);
      expect(filled.skipped).toEqual([]);
      expect(filled.desired).toEqual(expected);
      expect(filled.previous).toEqual(expected);
    });
  }
});
