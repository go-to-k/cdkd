import {
  DescribeDBClustersCommand,
  DescribeDBInstancesCommand,
  RDSClient,
} from '@aws-sdk/client-rds';
import {
  DescribeDBClustersCommand as DescribeDocDBClustersCommand,
  DescribeDBInstancesCommand as DescribeDocDBInstancesCommand,
  DocDBClient,
} from '@aws-sdk/client-docdb';
import { DescribeClustersCommand, RedshiftClient } from '@aws-sdk/client-redshift';
import {
  GetNamespaceCommand,
  ListWorkgroupsCommand,
  RedshiftServerlessClient,
} from '@aws-sdk/client-redshift-serverless';
import {
  DescribeSecretCommand,
  GetSecretValueCommand,
  type GetSecretValueCommandOutput,
  PutSecretValueCommand,
  type SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import {
  RESOURCE_NOT_FOUND,
  type CreateContext,
  type ResourceCreateResult,
  type ResourceImportInput,
  type ResourceImportResult,
  type ResourceNotFound,
  type ResourceProvider,
  type ResourceUpdateResult,
  type UpdateContext,
} from '../../types/resource.js';
import {
  isExplicitDenyError,
  markRedactedCause,
  RETRYABLE_ERROR_MESSAGE_PATTERNS,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { awsEndpointOverrideActive } from '../../utils/aws-client-defaults.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { redactedAwsCause } from '../../utils/local-aws-failure.js';
import { safeMsg } from '../../utils/display-safe.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { getLogger } from '../../utils/logger.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import { requireConfigString } from '../config-shape.js';
import { resolveExplicitPhysicalId } from '../import-helpers.js';
import { maskerOrIdentity, type MaskerFn } from '../masked-retry-logger.js';
import { assertRegionMatch, holderRefusalMask, type DeleteContext } from '../region-check.js';
import { markNotGone } from '../not-gone.js';
import { errorNamed, readAbsenceInRegion } from '../resource-absence.js';
import { survivingHolderOfPhysicalId } from '../surviving-holders.js';
import { arnInRegion } from './orphan-absence-ids.js';
import {
  forgetWrittenSecretVersion,
  noteWrittenSecretVersion,
  readWrittenVersion,
  readPlaceMatters,
  writtenSecretEntry,
} from '../secret-written-versions.js';

const TYPE = 'AWS::SecretsManager::SecretTargetAttachment';
type Bag = Record<string, unknown>;
type Connection = Record<string, string | number>;

/** null: a target whose secret key set AWS does not document; it is left unwritten. */
const IDENTIFIER_KEY: Readonly<Record<string, string | null>> = {
  'AWS::RDS::DBInstance': 'dbInstanceIdentifier',
  'AWS::RDS::DBCluster': 'dbClusterIdentifier',
  'AWS::Redshift::Cluster': 'dbClusterIdentifier',
  'AWS::RedshiftServerless::Namespace': 'namespaceName',
  'AWS::DocDB::DBInstance': 'dbInstanceIdentifier',
  'AWS::DocDB::DBCluster': 'dbClusterIdentifier',
  'AWS::DocDBElastic::Cluster': null,
};

export function attachmentKeys(targetType: unknown): string[] {
  const known = typeof targetType === 'string' && Object.hasOwn(IDENTIFIER_KEY, targetType);
  if (known && IDENTIFIER_KEY[targetType] === null) return [];
  const ids = known ? [IDENTIFIER_KEY[targetType]] : [...new Set(Object.values(IDENTIFIER_KEY))];
  return ['engine', 'host', 'port', ...ids.filter((k): k is string => k !== null)];
}

/** Aurora PostgreSQL attached secrets read `postgres` on AWS. */
export function rotationEngine(engine: string): string {
  if (engine === 'aurora' || engine === 'aurora-mysql' || engine === 'mysql') return 'mysql';
  if (engine === 'aurora-postgresql' || engine === 'postgres') return 'postgres';
  for (const family of ['oracle', 'sqlserver', 'db2']) {
    if (engine === family || engine.startsWith(`${family}-`)) return family;
  }
  return engine;
}

function readSecretObject(text: string | undefined): Bag | undefined {
  if (text === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Bag)
    : undefined;
}

function parseSecretObject(text: string | undefined, logicalId: string): Bag {
  const value = readSecretObject(text);
  if (value) return value;
  throw new Error(
    `The secret attached by ${logicalId} must hold a JSON object in its SecretString, as CloudFormation requires. Store the credentials as JSON and deploy again.`
  );
}

function attachedTo(value: Bag, targetType: unknown, targetId: unknown): boolean {
  const idKey =
    typeof targetType === 'string' && Object.hasOwn(IDENTIFIER_KEY, targetType)
      ? IDENTIFIER_KEY[targetType]
      : null;
  if (!idKey || typeof targetId !== 'string' || value[idKey] !== targetId) return false;
  const engine = value['engine'];
  const family = (targetType as string).startsWith('AWS::DocDB::')
    ? engine === 'mongo'
    : (targetType as string).startsWith('AWS::Redshift')
      ? engine === 'redshift'
      : engine !== 'mongo' && engine !== 'redshift';
  if (!family) return false;
  return ['engine', 'host', 'port'].every(
    (key) => value[key] !== undefined && value[key] !== null && value[key] !== ''
  );
}

const EXPLICIT_DENY_PHRASE = 'with an explicit deny';

function withheldText(error: Error): string {
  const phrases = RETRYABLE_ERROR_MESSAGE_PATTERNS.filter((p) => error.message.includes(p));
  if (isExplicitDenyError(error.message)) phrases.push(EXPLICIT_DENY_PHRASE);
  return [error.name, ...phrases].join(': ');
}

interface SecretReadMark {
  read: boolean;
}

/** The secret value must never reach state, a log line or a thrown message. */
export class EmulatorSecretTargetAttachmentProvider implements ResourceProvider {
  static isActive(): boolean {
    return awsEndpointOverrideActive();
  }

  readonly handledProperties = new Map([
    [TYPE, new Set(['SecretId', 'TargetId', 'TargetType']) as ReadonlySet<string>],
  ]);

  private readonly logger = getLogger().child('EmulatorSecretTargetAttachmentProvider');
  private readonly region = ambientRegion();
  private clients?: {
    sm: SecretsManagerClient;
    rds: RDSClient;
    docdb: DocDBClient;
    redshift: RedshiftClient;
    serverless: RedshiftServerlessClient;
  };

  private getClients(): NonNullable<typeof this.clients> {
    if (!this.clients) {
      const region = this.region ? { region: this.region } : {};
      this.clients = {
        sm: getAwsClients().secretsManager,
        rds: new RDSClient({ ...ambientClientDefaults(), ...region }),
        docdb: new DocDBClient({ ...ambientClientDefaults(), ...region }),
        redshift: new RedshiftClient({ ...ambientClientDefaults(), ...region }),
        serverless: new RedshiftServerlessClient({ ...ambientClientDefaults(), ...region }),
      };
    }
    return this.clients;
  }

  /**
   * The masker doesn't know the secret's values: after the secret is read, withhold AWS error text
   * everywhere, including the cause.
   */
  private wrapOperationError(
    op: 'create' | 'update' | 'delete',
    mask: MaskerFn | undefined,
    error: unknown,
    logicalId: string,
    physicalId: string,
    mark: SecretReadMark
  ): ProvisioningError {
    const m = maskerOrIdentity(mask);
    const build = (text: string) =>
      new ProvisioningError(
        `Failed to ${op} ${logicalId}: ${text}`,
        TYPE,
        logicalId,
        physicalId,
        error instanceof Error ? error : undefined
      );
    const failure = describeAwsFailure(error);
    if (!failure.redacted) return wrapMaskedAwsError(m, error, build);
    if (!mark.read) {
      this.logger.debug(m(build(m(failure.detail)).message));
      const wrapped = build(m(failure.summary));
      return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
    }
    const name = error instanceof Error ? error.name : 'Error';
    const summary = `${name} (AWS's message is withheld: this operation read the secret)`;
    const wrapped = new ProvisioningError(
      `Failed to ${op} ${logicalId}: ${m(summary)}`,
      TYPE,
      logicalId,
      physicalId,
      redactedAwsCause(error, error instanceof Error ? withheldText(error) : name)
    );
    return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
  }

  private preflight(p: Bag) {
    const secretId = requireConfigString(p['SecretId'], '', 'SecretId');
    const targetId = requireConfigString(p['TargetId'], '', 'TargetId');
    const targetType = requireConfigString(p['TargetType'], '', 'TargetType');
    if (!secretId.trim() || !targetId.trim()) {
      throw new Error(`${TYPE} needs SecretId and TargetId.`);
    }
    if (!Object.hasOwn(IDENTIFIER_KEY, targetType)) {
      throw new Error(
        `TargetType must be one of ${Object.keys(IDENTIFIER_KEY).join(', ')} (got '${targetType}').`
      );
    }
    return { secretId, targetId, targetType };
  }

  refuseCreate(_logicalId: string, _type: string, p: Bag): void {
    this.preflight(p);
  }

  private async connection(
    logicalId: string,
    targetType: string,
    targetId: string
  ): Promise<Connection | undefined> {
    const idKey = IDENTIFIER_KEY[targetType];
    if (!idKey) {
      this.logger.warn(
        safeMsg`${logicalId}: cdkd does not add connection information for ${targetType} on AWS Emulator, so the secret is left unchanged. Add host and port to the secret yourself if your code reads them.`
      );
      return undefined;
    }
    const c = this.getClients();
    let engine: string | undefined;
    let host: string | undefined;
    let port: number | undefined;
    switch (targetType) {
      case 'AWS::RDS::DBInstance':
      case 'AWS::DocDB::DBInstance': {
        const input = { DBInstanceIdentifier: targetId };
        const { DBInstances } =
          targetType === 'AWS::RDS::DBInstance'
            ? await c.rds.send(new DescribeDBInstancesCommand(input))
            : await c.docdb.send(new DescribeDocDBInstancesCommand(input));
        const db = DBInstances?.[0];
        engine = db?.Engine;
        host = db?.Endpoint?.Address;
        port = db?.Endpoint?.Port;
        break;
      }
      case 'AWS::RDS::DBCluster':
      case 'AWS::DocDB::DBCluster': {
        const input = { DBClusterIdentifier: targetId };
        const { DBClusters } =
          targetType === 'AWS::RDS::DBCluster'
            ? await c.rds.send(new DescribeDBClustersCommand(input))
            : await c.docdb.send(new DescribeDocDBClustersCommand(input));
        const db = DBClusters?.[0];
        engine = db?.Engine;
        host = db?.Endpoint;
        port = db?.Port;
        break;
      }
      case 'AWS::Redshift::Cluster': {
        const { Clusters } = await c.redshift.send(
          new DescribeClustersCommand({ ClusterIdentifier: targetId })
        );
        engine = 'redshift';
        host = Clusters?.[0]?.Endpoint?.Address;
        port = Clusters?.[0]?.Endpoint?.Port;
        break;
      }
      default: {
        await c.serverless.send(new GetNamespaceCommand({ namespaceName: targetId }));
        engine = 'redshift';
        let nextToken: string | undefined;
        do {
          const page = await c.serverless.send(new ListWorkgroupsCommand({ nextToken }));
          const group = page.workgroups?.find((w) => w.namespaceName === targetId);
          if (group) {
            host = group.endpoint?.address;
            port = group.endpoint?.port;
            break;
          }
          nextToken = page.nextToken;
        } while (nextToken);
      }
    }
    if (engine === undefined || host === undefined || port === undefined) {
      throw new Error(
        `${targetType} ${targetId} reports no endpoint yet, so its connection information cannot be added to the secret. Deploy again once it is available.`
      );
    }
    if (targetType.startsWith('AWS::DocDB::')) engine = 'mongo';
    else if (targetType.startsWith('AWS::RDS::')) engine = rotationEngine(engine);
    return { engine, host, port, [idKey]: targetId };
  }

  private async rewrite(
    secretId: string,
    logicalId: string,
    mark: SecretReadMark,
    change: (value: Bag) => Bag,
    onUnparsable?: () => void
  ): Promise<string> {
    const sm = this.getClients().sm;
    const current = await this.readCurrentValue(secretId, false);
    mark.read = true;
    const arn = current.ARN ?? secretId;
    const parsed = onUnparsable ? readSecretObject(current.SecretString) : undefined;
    if (onUnparsable && !parsed) {
      onUnparsable();
      return arn;
    }
    const before = parsed ?? parseSecretObject(current.SecretString, logicalId);
    const after = change({ ...before });
    if (JSON.stringify(after) !== JSON.stringify(before)) {
      forgetWrittenSecretVersion([arn, secretId]);
      const put = await sm.send(
        new PutSecretValueCommand({ SecretId: arn, SecretString: JSON.stringify(after) })
      );
      noteWrittenSecretVersion([arn], put?.VersionId);
    }
    return arn;
  }

  /** `orCurrent`: a written version still unreadable falls back to the secret's current one. */
  private async readCurrentValue(
    secretId: string,
    orCurrent = true
  ): Promise<GetSecretValueCommandOutput> {
    const sm = this.getClients().sm;
    const place = readPlaceMatters(secretId) ? { region: await sm.config.region() } : undefined;
    const written = writtenSecretEntry(secretId, place);
    const version = written?.versionId;
    const current = () => sm.send(new GetSecretValueCommand({ SecretId: secretId }));
    if (version === undefined) return current();
    try {
      return await readWrittenVersion(
        () => sm.send(new GetSecretValueCommand({ SecretId: secretId, VersionId: version })),
        true
      );
    } catch (error) {
      // An unreadable version is not a deleted secret: ask the secret itself.
      if (!errorNamed(error, 'ResourceNotFoundException')) throw error;
      if (orCurrent) return current();
      if (written!.arn !== secretId) {
        // A name in another account is another secret, which never held this version.
        const other = await current();
        if (typeof other.ARN === 'string' && other.ARN !== written!.arn) return other;
      }
      // A merge into the current version would write an older value back; and a delete must not
      // read this as a deleted secret.
      throw new Error(
        'The secret version cdkd just wrote is still not readable, so cdkd did not merge the ' +
          'connection information into an older value. Run the command again.',
        { cause: error }
      );
    }
  }

  async create(
    logicalId: string,
    _type: string,
    p: Bag,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    const { secretId, targetId, targetType } = this.preflight(p);
    const mark: SecretReadMark = { read: false };
    try {
      const info = await this.connection(logicalId, targetType, targetId);
      const arn = info
        ? await this.rewrite(secretId, logicalId, mark, (value) => ({ ...value, ...info }))
        : await this.secretArn(secretId);
      return { physicalId: arn, attributes: {} };
    } catch (error) {
      throw this.wrapOperationError(
        'create',
        context?.maskSecrets,
        error,
        logicalId,
        secretId,
        mark
      );
    }
  }

  private async secretArn(secretId: string): Promise<string> {
    const { ARN } = await this.getClients().sm.send(
      new DescribeSecretCommand({ SecretId: secretId })
    );
    return ARN ?? secretId;
  }

  private async assertRegion(
    logicalId: string,
    physicalId: string,
    expectedRegion: string | undefined,
    phase: 'pre-update' | 'pre-delete' | 'not-found'
  ): Promise<void> {
    assertRegionMatch(
      expectedRegion ? await this.getClients().sm.config.region() : undefined,
      expectedRegion,
      TYPE,
      logicalId,
      physicalId,
      phase
    );
  }

  async update(
    logicalId: string,
    physicalId: string,
    _type: string,
    p: Bag,
    previous: Bag,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    await this.assertRegion(logicalId, physicalId, context?.expectedRegion, 'pre-update');
    const { targetId, targetType } = this.preflight(p);
    const mark: SecretReadMark = { read: false };
    try {
      const info = await this.connection(logicalId, targetType, targetId);
      const kept = new Set(info ? Object.keys(info) : []);
      const stale = attachmentKeys(previous['TargetType']).filter((key) => !kept.has(key));
      await this.rewrite(physicalId, logicalId, mark, (value) => {
        for (const key of stale) delete value[key];
        return { ...value, ...info };
      });
      return { physicalId, wasReplaced: false, attributes: {} };
    } catch (error) {
      throw this.wrapOperationError(
        'update',
        context?.maskSecrets,
        error,
        logicalId,
        physicalId,
        mark
      );
    }
  }

  /**
   * A renamed attachment leaves two records on one secret: write the surviving record's
   * information back after removing this one's keys.
   */
  async delete(
    logicalId: string,
    physicalId: string,
    _type: string,
    properties?: Bag,
    context?: DeleteContext
  ): Promise<void> {
    try {
      await this.assertRegion(logicalId, physicalId, context?.expectedRegion, 'pre-delete');
    } catch (error) {
      throw markNotGone(error);
    }
    const keys = attachmentKeys(properties?.['TargetType']);
    const mark: SecretReadMark = { read: false };
    try {
      const keep = await this.survivorConnection(logicalId, physicalId, context);
      const remove = keys.filter((key) => !keep.keys.includes(key));
      await this.rewrite(
        physicalId,
        logicalId,
        mark,
        (value) => {
          for (const key of remove) delete value[key];
          return { ...value, ...keep.info };
        },
        () =>
          this.logger.warn(
            safeMsg`${logicalId}: the secret holds no JSON object, so there is no connection information to remove.`
          )
      );
    } catch (error) {
      if (errorNamed(error, 'ResourceNotFoundException')) return;
      if (
        errorNamed(error, 'InvalidRequestException') &&
        /marked for deletion/i.test(describeAwsFailure(error).detail)
      ) {
        return;
      }
      throw markNotGone(
        this.wrapOperationError('delete', context?.maskSecrets, error, logicalId, physicalId, mark)
      );
    }
  }

  /**
   * If the survivor's target cannot be read, fail writing nothing, or the secret keeps the deleted
   * record's values.
   */
  private async survivorConnection(
    logicalId: string,
    physicalId: string,
    context: DeleteContext | undefined
  ): Promise<{ keys: string[]; info: Connection | undefined }> {
    const holder = survivingHolderOfPhysicalId(TYPE, logicalId, physicalId);
    if (!holder) return { keys: [], info: undefined };
    const [holderId, record] = holder;
    const targetType = record.properties?.['TargetType'];
    const targetId = record.properties?.['TargetId'];
    const keys = attachmentKeys(targetType);
    if (typeof targetType !== 'string' || typeof targetId !== 'string')
      return { keys, info: undefined };
    try {
      return { keys, info: await this.connection(holderId, targetType, targetId) };
    } catch (error) {
      const mask = holderRefusalMask(context, maskerOrIdentity(context?.maskSecrets));
      this.logger.debug(
        mask(
          safeMsg`${logicalId}: ${holderId}'s target read failed: ${describeAwsFailure(error).detail}`
        )
      );
      throw new ProvisioningError(
        mask(
          `${logicalId}: ${holderId} still attaches the secret, but its target could not be read (${describeAwsFailure(error).summary}). The secret is unchanged; run the command again once ${holderId}'s target can be read.`
        ),
        TYPE,
        logicalId,
        physicalId,
        error instanceof Error ? error : undefined
      );
    }
  }

  getDriftReadbackKeys(): readonly string[] {
    return ['SecretId', 'TargetId', 'TargetType'];
  }

  async readCurrentState(
    physicalId: string,
    logicalId: string,
    _type: string,
    properties?: Bag
  ): Promise<Bag | ResourceNotFound | undefined> {
    const targetType = properties?.['TargetType'];
    const idKey =
      typeof targetType === 'string' && Object.hasOwn(IDENTIFIER_KEY, targetType)
        ? IDENTIFIER_KEY[targetType]
        : null;
    if (!idKey) return undefined;
    let value: Bag;
    try {
      const current = await this.readCurrentValue(physicalId);
      value = parseSecretObject(current.SecretString, logicalId);
    } catch (error) {
      if (errorNamed(error, 'ResourceNotFoundException')) return RESOURCE_NOT_FOUND;
      throw error;
    }
    // Only echo the recorded id: any other value could leak secret text.
    const result: Bag = { SecretId: properties?.['SecretId'] };
    if (attachedTo(value, targetType, properties?.['TargetId'])) {
      result['TargetId'] = properties?.['TargetId'];
      result['TargetType'] = targetType;
    }
    return result;
  }

  async readResourceAbsence(
    physicalId: string,
    type: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (type !== TYPE) return undefined;
    if (!arnInRegion(physicalId, 'secretsmanager', context.expectedRegion, /^secret:[^:]+$/)) {
      return undefined;
    }
    const sm = this.getClients().sm;
    return readAbsenceInRegion(
      sm,
      context.expectedRegion,
      async () => {
        const { ARN } = await sm.send(new DescribeSecretCommand({ SecretId: physicalId }));
        return ARN === undefined || ARN === physicalId ? false : undefined;
      },
      (error) => errorNamed(error, 'ResourceNotFoundException')
    );
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const id = resolveExplicitPhysicalId(input, 'SecretId');
    if (!id) return null;
    const targetType = input.properties['TargetType'];
    const idKey =
      typeof targetType === 'string' && Object.hasOwn(IDENTIFIER_KEY, targetType)
        ? IDENTIFIER_KEY[targetType]
        : undefined;
    try {
      if (!idKey) return null;
      const current = await this.getClients().sm.send(new GetSecretValueCommand({ SecretId: id }));
      const value = readSecretObject(current.SecretString);
      if (!value || !attachedTo(value, targetType, input.properties['TargetId'])) return null;
      return { physicalId: current.ARN ?? id, attributes: {} };
    } catch (error) {
      if (errorNamed(error, 'ResourceNotFoundException')) return null;
      throw error;
    }
  }
}
