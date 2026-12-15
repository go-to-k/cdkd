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
import { describeAwsFailure, VERBOSE_POINTER } from '../../utils/aws-failure-text.js';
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

const TYPE = 'AWS::SecretsManager::SecretTargetAttachment';
type Bag = Record<string, unknown>;
type Connection = Record<string, string | number>;

/**
 * The key naming the target in the secret, per `TargetType` (the values the
 * CloudFormation reference allows). The rest of what the attachment writes
 * is `engine`, `host` and `port`, the keys of "JSON structure of AWS Secrets
 * Manager secrets" in the Secrets Manager user guide. `null`: a target whose
 * key set that page does not give, which this provider leaves unwritten.
 */
const IDENTIFIER_KEY: Readonly<Record<string, string | null>> = {
  'AWS::RDS::DBInstance': 'dbInstanceIdentifier',
  'AWS::RDS::DBCluster': 'dbClusterIdentifier',
  'AWS::Redshift::Cluster': 'dbClusterIdentifier',
  'AWS::RedshiftServerless::Namespace': 'namespaceName',
  'AWS::DocDB::DBInstance': 'dbInstanceIdentifier',
  'AWS::DocDB::DBCluster': 'dbClusterIdentifier',
  'AWS::DocDBElastic::Cluster': null,
};

/**
 * The keys an attachment of `targetType` adds: none for a target this
 * provider leaves unwritten, every key any target adds when the type is
 * unknown (an unreadable record).
 */
export function attachmentKeys(targetType: unknown): string[] {
  const known = typeof targetType === 'string' && Object.hasOwn(IDENTIFIER_KEY, targetType);
  if (known && IDENTIFIER_KEY[targetType] === null) return [];
  const ids = known ? [IDENTIFIER_KEY[targetType]] : [...new Set(Object.values(IDENTIFIER_KEY))];
  return ['engine', 'host', 'port', ...ids.filter((k): k is string => k !== null)];
}

/**
 * The `engine` value the rotation functions read, from an RDS engine name.
 * An Aurora PostgreSQL cluster's attached secret reads `postgres` on AWS;
 * the other spellings are the user guide's. An engine it does not list is
 * written as RDS reports it.
 */
export function rotationEngine(engine: string): string {
  if (engine === 'aurora' || engine === 'aurora-mysql' || engine === 'mysql') return 'mysql';
  if (engine === 'aurora-postgresql' || engine === 'postgres') return 'postgres';
  for (const family of ['oracle', 'sqlserver', 'db2']) {
    if (engine === family || engine.startsWith(`${family}-`)) return family;
  }
  return engine;
}

/** The secret's JSON object, or `undefined`. Its text never reaches a message: it holds credentials. */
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

/**
 * Whether `value` holds an attachment of `targetType` to `targetId`: its
 * identifier key names that id, beside a non-empty engine, host and port.
 */
function attachedTo(value: Bag, targetType: unknown, targetId: unknown): boolean {
  const idKey =
    typeof targetType === 'string' && Object.hasOwn(IDENTIFIER_KEY, targetType)
      ? IDENTIFIER_KEY[targetType]
      : null;
  if (!idKey || typeof targetId !== 'string' || value[idKey] !== targetId) return false;
  // The engine tells targets sharing an identifier key apart (a Redshift and
  // an RDS cluster both write `dbClusterIdentifier`).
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

/** What `isExplicitDenyError` matches: fixed AWS wording, kept beside the retryable phrases. */
const EXPLICIT_DENY_PHRASE = 'with an explicit deny';

/**
 * `error` without its message: the class and the fields retries read, plus
 * any of cdkd's own retryable phrases the message held (fixed text, so a
 * transient failure stays retryable), nothing else AWS wrote.
 */
function withheldCause(error: Error): Error {
  const phrases = RETRYABLE_ERROR_MESSAGE_PATTERNS.filter((p) => error.message.includes(p));
  // The veto on those phrases (#4969) reads this one; keep it with them.
  if (isExplicitDenyError(error.message)) phrases.push(EXPLICIT_DENY_PHRASE);
  const copy = new Error([error.name, ...phrases].join(': '));
  copy.name = error.name;
  const source = error as unknown as Record<string, unknown>;
  for (const key of ['$metadata', '$fault', '$retryable', '$service', 'Code', 'code']) {
    if (source[key] !== undefined) (copy as unknown as Record<string, unknown>)[key] = source[key];
  }
  return copy;
}

/** One operation's record of whether it read the secret, so a failure after that logs no AWS text. */
interface SecretReadMark {
  read: boolean;
}

/**
 * `AWS::SecretsManager::SecretTargetAttachment` on AWS Emulator only
 * (go-to-k/cdkd#8349). The emulator's Cloud Control accepts the type and
 * returns an id, but never adds the connection information to the secret.
 * This provider does what CloudFormation's handler does: read the target,
 * merge `engine`, `host`, `port` and the target's identifier into the
 * secret's JSON, and write it back with `PutSecretValue` (a new version).
 * Removing the attachment removes those keys the same way. `Ref` is the
 * secret ARN, as on AWS. Real AWS keeps the Cloud Control route.
 *
 * The secret's value is read and written here and nowhere else: it never
 * reaches state, a log line or a thrown message.
 */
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
        // The deploy bag's client, as AWS::SecretsManager::Secret's provider uses.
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
   * An AWS failure is named by its class. Its text goes to debug, masked,
   * only while the operation has not read the secret: the masker does not
   * know the secret's values, so after the read AWS's text is withheld
   * everywhere, the `cause` included (a copy keeping the class and retry
   * fields, never the message), and no `--verbose` pointer promises it.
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
    const summary = `${failure.summary.replace(VERBOSE_POINTER, '').trim()} (AWS's message is withheld: this operation read the secret)`;
    const wrapped = new ProvisioningError(
      `Failed to ${op} ${logicalId}: ${m(summary)}`,
      TYPE,
      logicalId,
      physicalId,
      error instanceof Error ? withheldCause(error) : undefined
    );
    // The retry classifiers read the cause chain only behind this mark.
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

  /** What CloudFormation adds for this target, or `undefined` for a target it leaves alone here. */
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
        // AWS::RedshiftServerless::Namespace: the endpoint is its workgroup's.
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

  /**
   * Reads the secret, applies `change`, and writes a new version only when the
   * JSON changed. `onUnparsable` answers a secret that holds no JSON object;
   * without it that is refused.
   */
  private async rewrite(
    secretId: string,
    logicalId: string,
    mark: SecretReadMark,
    change: (value: Bag) => Bag,
    onUnparsable?: () => void
  ): Promise<string> {
    const sm = this.getClients().sm;
    const current = await sm.send(new GetSecretValueCommand({ SecretId: secretId }));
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
      await sm.send(
        new PutSecretValueCommand({ SecretId: arn, SecretString: JSON.stringify(after) })
      );
    }
    return arn;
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

  /**
   * A new target: the previous target's keys this one does not write are
   * removed, then the new information is merged, as a fresh attachment
   * would leave the secret. A rollback replays the recorded target the same way.
   * `SecretId` is create-only (the schema snapshot), so a new secret is a
   * replacement and never reaches here: `physicalId` is always this secret.
   */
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
   * CloudFormation removes the connection information with `PutSecretValue`
   * when the attachment leaves the stack. A secret already gone, or already
   * scheduled for deletion, takes that information with it, and one holding
   * no JSON object holds none of it.
   *
   * A renamed attachment leaves two records on one secret: the new record's
   * create runs first, then the old one's delete (a rollback deletes the
   * create instead). The other record that outlives the operation still
   * attaches the secret, so the delete writes ITS information back after
   * removing its own keys (`specs/tla/secret-attachment`).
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
      // Not this resource's absence, whatever its text says (#5228).
      throw markNotGone(
        this.wrapOperationError('delete', context?.maskSecrets, error, logicalId, physicalId, mark)
      );
    }
  }

  /**
   * What the other record attaching this secret (one that outlives the
   * operation) keeps in it: its keys, and its target's current information.
   * When that target cannot be read the delete fails, writing nothing: the
   * secret would otherwise keep the deleted record's values under the
   * survivor's keys. The record stays, and a re-run retries.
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
      // Before any read of the secret, so AWS's text may go to debug
      // (`--verbose`), masked for names of the stack's other records (#6772).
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

  /**
   * The attachment as the secret shows it: the recorded `TargetType` and the
   * id under its key while `engine`, `host` and `port` are all there. Only
   * those values leave this method; nothing else of the secret is returned.
   */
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
      const current = await this.getClients().sm.send(
        new GetSecretValueCommand({ SecretId: physicalId })
      );
      value = parseSecretObject(current.SecretString, logicalId);
    } catch (error) {
      if (errorNamed(error, 'ResourceNotFoundException')) return RESOURCE_NOT_FOUND;
      throw error;
    }
    // Only the recorded id is ever echoed: any other value of the key is
    // reported as a missing attachment, so no secret text can leave here.
    const result: Bag = { SecretId: properties?.['SecretId'] };
    if (attachedTo(value, targetType, properties?.['TargetId'])) {
      result['TargetId'] = properties?.['TargetId'];
      result['TargetType'] = targetType;
    }
    return result;
  }

  /**
   * go-to-k/cdkd#7977: the attachment is gone when its secret is (the keys go
   * with it). A live secret reads `false`: whether it still holds the keys
   * says nothing about another record writing them.
   */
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

  /**
   * Adopts the secret only when it holds the declared target's information,
   * so a later delete never removes keys another attachment wrote.
   */
  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const id = resolveExplicitPhysicalId(input, 'SecretId');
    if (!id) return null;
    const targetType = input.properties['TargetType'];
    const idKey =
      typeof targetType === 'string' && Object.hasOwn(IDENTIFIER_KEY, targetType)
        ? IDENTIFIER_KEY[targetType]
        : undefined;
    try {
      // An elastic cluster's attachment writes nothing, so nothing proves it.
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
