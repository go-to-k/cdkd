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
import { markRedactedCause, wrapMaskedAwsError } from '../../deployment/retryable-errors.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { awsEndpointOverrideActive } from '../../utils/aws-client-defaults.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { getLogger } from '../../utils/logger.js';
import { ambientRegion } from '../../utils/stack-aws-scope.js';
import { requireConfigString } from '../config-shape.js';
import { resolveExplicitPhysicalId } from '../import-helpers.js';
import { maskerOrIdentity, type MaskerFn } from '../masked-retry-logger.js';
import { markNotGone } from '../not-gone.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { errorNamed, readAbsenceInRegion } from '../resource-absence.js';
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

/** The keys an attachment of `targetType` adds; every key any target adds when unknown. */
export function attachmentKeys(targetType: unknown): string[] {
  const known = typeof targetType === 'string' && Object.hasOwn(IDENTIFIER_KEY, targetType);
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

/** The secret's JSON object. Its text never reaches a message: it holds credentials. */
function parseSecretObject(text: string | undefined, logicalId: string): Bag {
  const refusal = `The secret attached by ${logicalId} must hold a JSON object in its SecretString, as CloudFormation requires. Store the credentials as JSON and deploy again.`;
  if (text === undefined) throw new Error(refusal);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(refusal);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(refusal);
  }
  return parsed as Bag;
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

  /** An AWS failure is named by its class; its text goes to debug, masked. */
  private wrapOperationError(
    op: 'create' | 'update' | 'delete',
    mask: MaskerFn | undefined,
    error: unknown,
    logicalId: string,
    physicalId: string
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
    this.logger.debug(m(build(m(failure.detail)).message));
    const wrapped = build(m(failure.summary));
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

  /** Reads the secret, applies `change`, and writes a new version only when the JSON changed. */
  private async rewrite(
    secretId: string,
    logicalId: string,
    change: (value: Bag) => Bag
  ): Promise<string> {
    const sm = this.getClients().sm;
    const current = await sm.send(new GetSecretValueCommand({ SecretId: secretId }));
    const arn = current.ARN ?? secretId;
    const before = parseSecretObject(current.SecretString, logicalId);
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
    try {
      const info = await this.connection(logicalId, targetType, targetId);
      const arn = info
        ? await this.rewrite(secretId, logicalId, (value) => ({ ...value, ...info }))
        : await this.secretArn(secretId);
      return { physicalId: arn, attributes: {} };
    } catch (error) {
      throw this.wrapOperationError('create', context?.maskSecrets, error, logicalId, secretId);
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
    try {
      const info = await this.connection(logicalId, targetType, targetId);
      const kept = new Set(info ? Object.keys(info) : []);
      const stale = attachmentKeys(previous['TargetType']).filter((key) => !kept.has(key));
      await this.rewrite(physicalId, logicalId, (value) => {
        for (const key of stale) delete value[key];
        return { ...value, ...info };
      });
      return { physicalId, wasReplaced: false, attributes: {} };
    } catch (error) {
      throw this.wrapOperationError('update', context?.maskSecrets, error, logicalId, physicalId);
    }
  }

  /**
   * CloudFormation removes the connection information with `PutSecretValue`
   * when the attachment leaves the stack. A secret already gone, or already
   * scheduled for deletion, takes that information with it.
   */
  async delete(
    logicalId: string,
    physicalId: string,
    _type: string,
    properties?: Bag,
    context?: DeleteContext
  ): Promise<void> {
    await this.assertRegion(logicalId, physicalId, context?.expectedRegion, 'pre-delete');
    const keys = attachmentKeys(properties?.['TargetType']);
    try {
      await this.rewrite(physicalId, logicalId, (value) => {
        for (const key of keys) delete value[key];
        return value;
      });
    } catch (error) {
      if (errorNamed(error, 'ResourceNotFoundException')) return;
      if (
        errorNamed(error, 'InvalidRequestException') &&
        /marked for deletion/i.test(describeAwsFailure(error).detail)
      ) {
        return;
      }
      const thrown = this.wrapOperationError(
        'delete',
        context?.maskSecrets,
        error,
        logicalId,
        physicalId
      );
      throw error instanceof Error && error.name.includes('NotFound')
        ? markNotGone(thrown)
        : thrown;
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
    const result: Bag = { SecretId: properties?.['SecretId'] };
    const attached = ['engine', 'host', 'port'].every((key) => value[key] !== undefined);
    if (attached && typeof value[idKey] === 'string') {
      result['TargetId'] = value[idKey];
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

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const id = resolveExplicitPhysicalId(input, 'SecretId');
    if (!id) return null;
    try {
      return { physicalId: await this.secretArn(id), attributes: {} };
    } catch (error) {
      if (errorNamed(error, 'ResourceNotFoundException')) return null;
      throw error;
    }
  }
}
