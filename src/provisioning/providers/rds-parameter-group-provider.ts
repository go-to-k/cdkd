import {
  CreateDBClusterParameterGroupCommand,
  CreateDBParameterGroupCommand,
  DeleteDBClusterParameterGroupCommand,
  DeleteDBParameterGroupCommand,
  DescribeDBClusterParameterGroupsCommand,
  DescribeDBParameterGroupsCommand,
  DescribeDBClusterParametersCommand,
  DescribeDBParametersCommand,
  ModifyDBClusterParameterGroupCommand,
  ModifyDBParameterGroupCommand,
  ResetDBClusterParameterGroupCommand,
  ResetDBParameterGroupCommand,
  type Parameter,
} from '@aws-sdk/client-rds';
import {
  RESOURCE_NOT_FOUND,
  type ResourceProvider,
  type ResourceCreateResult,
  type ResourceUpdateResult,
  type ResourceImportInput,
  type ResourceImportResult,
  type ResourceNotFound,
  type CreateContext,
  type UpdateContext,
} from '../../types/resource.js';
import { awsEndpointOverrideActive } from '../../utils/aws-client-defaults.js';
import { safeMsg } from '../../utils/display-safe.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../auxiliary-failure.js';
import { reportCreatedResource, retractCreatedResource } from '../created-resource-sink.js';
import { requireConfigObject, requireConfigString } from '../config-shape.js';
import { resolveExplicitPhysicalId } from '../import-helpers.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { isRedactedRecordedValue } from '../redacted-delete-address.js';
import { errorNamed, readAbsenceInRegion } from '../resource-absence.js';
import { generateResourceName } from '../resource-name.js';
import { refuseMalformedDesiredTags } from '../tag-list.js';
import type { RDSProvider } from './rds-provider.js';
import {
  continueAfterDeadline,
  throwIfDeadlineExpired,
} from '../../deployment/resource-deadline.js';

const CLUSTER = 'AWS::RDS::DBClusterParameterGroup';
const INSTANCE = 'AWS::RDS::DBParameterGroup';
type Bag = Record<string, unknown>;

function nameKey(type: string): string {
  if (type === CLUSTER) return 'DBClusterParameterGroupName';
  if (type === INSTANCE) return 'DBParameterGroupName';
  throw new Error(`Unsupported RDS parameter group type: ${type}`);
}

function parameters(raw: unknown): Map<string, string> {
  const values = new Map<string, string>();
  if (raw === undefined) return values;
  for (const [key, value] of Object.entries(requireConfigObject(raw, 'Parameters'))) {
    if (!key.trim() || value === undefined)
      throw new Error('Expected a parameter name and value in Parameters.');
    values.set(key, requireConfigString(value, '', 'Parameters value', { coerceNumber: true }));
  }
  return values;
}

// Import can leave unresolved values in the previous template. Keep known
// keys for removals, but never treat an unreadable value as a match.
function recordedParameters(raw: unknown, warn: (message: string) => void) {
  const values = new Map<string, string | undefined>();
  if (raw === undefined) return values;
  const bag = requireConfigObject(raw, 'Parameters', {
    onUnusable: () =>
      warn(
        'The previous Parameters map is unreadable. Applying declared settings only. Check the group for obsolete overrides.'
      ),
  });
  for (const [key, value] of Object.entries(bag ?? {})) {
    if (!key.trim() || isRedactedRecordedValue(key)) continue;
    const scalar =
      typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
    values.set(key, scalar && !isRedactedRecordedValue(value) ? String(value) : undefined);
  }
  return values;
}

function attributes(type: string, name: string, arn?: string): Bag {
  return {
    [nameKey(type)]: name,
    ...(arn && { [type === CLUSTER ? 'DBClusterParameterGroupArn' : 'DBParameterGroupArn']: arn }),
  };
}

function missing(error: unknown): boolean {
  // Both operations model DBParameterGroupNotFoundFault. Older emulator
  // responses may carry the cluster-specific spelling instead.
  return errorNamed(error, 'DBParameterGroupNotFoundFault', 'DBClusterParameterGroupNotFoundFault');
}

/**
 * Only registered on AWS Emulator. Its Cloud Control stores a UUID that is
 * invisible to RDS. Share the consumers' regional clients, including the
 * non-replaying create client, and return the group's RDS name for Ref.
 */
export class EmulatorRDSParameterGroupProvider implements ResourceProvider {
  static isActive(): boolean {
    return awsEndpointOverrideActive();
  }

  readonly handledProperties = new Map(
    [CLUSTER, INSTANCE].map(
      (type) =>
        [type, new Set([nameKey(type), 'Family', 'Description', 'Parameters', 'Tags'])] as const
    )
  );

  private readonly rds: RDSProvider;

  constructor(rds: RDSProvider) {
    this.rds = rds;
  }

  private wrapGroupError(
    op: 'create' | 'update',
    error: unknown,
    type: string,
    logicalId: string,
    physicalId: string,
    mask: CreateContext['maskSecrets'],
    cleanup = ''
  ): ProvisioningError {
    return this.rds.wrapCaughtError(
      mask,
      error,
      (text) =>
        new ProvisioningError(
          `Failed to ${op} ${logicalId}: ${text}${cleanup}`,
          type,
          logicalId,
          physicalId,
          error instanceof Error ? error : undefined
        )
    );
  }

  private preflight(logicalId: string, type: string, p: Bag) {
    const key = nameKey(type);
    const declared = requireConfigString(p[key], '', key);
    if (p[key] !== undefined && !declared.trim()) throw new Error(`Expected a non-empty ${key}.`);
    const name =
      declared || `rds-${generateResourceName(logicalId, { maxLength: 251, lowercase: true })}`;
    const Family = requireConfigString(p['Family'], '', 'Family');
    const Description = requireConfigString(p['Description'], '', 'Description');
    if (!Family.trim() || !Description.trim())
      throw new Error(`${type} needs Family and Description.`);
    return {
      name,
      values: parameters(p['Parameters']),
      input: {
        DBParameterGroupFamily: Family,
        Description,
        Tags: refuseMalformedDesiredTags(p['Tags'], type, logicalId),
      },
    };
  }

  refuseCreate(logicalId: string, type: string, p: Bag): void {
    this.preflight(logicalId, type, p);
  }

  async create(
    logicalId: string,
    type: string,
    p: Bag,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    const { name, values, input } = this.preflight(logicalId, type, p);
    let created: string | undefined;
    try {
      const client = this.rds.getCreateClient();
      let arn: string | undefined;
      if (type === CLUSTER) {
        const { DBClusterParameterGroup: group } = await client.send(
          new CreateDBClusterParameterGroupCommand({ ...input, DBClusterParameterGroupName: name })
        );
        created = group?.DBClusterParameterGroupName;
        arn = group?.DBClusterParameterGroupArn;
      } else {
        const { DBParameterGroup: group } = await client.send(
          new CreateDBParameterGroupCommand({ ...input, DBParameterGroupName: name })
        );
        created = group?.DBParameterGroupName;
        arn = group?.DBParameterGroupArn;
      }
      if (!created)
        throw new Error('RDS returned no parameter group name. Check the group before retrying.');
      reportCreatedResource(logicalId, type, created);
      await this.write(type, created, values, new Map());
      return { physicalId: created, attributes: attributes(type, created, arn) };
    } catch (error) {
      let cleanup = '';
      if (created) {
        markAuxiliaryFailure(error, logicalId);
        try {
          // go-to-k/cdkd#8837: a failed create's cleanup runs on past the --resource-timeout.
          const createdNow = created;
          await continueAfterDeadline(async () => {
            await this.delete(logicalId, createdNow, type, p, context);
            retractCreatedResource(logicalId, type, createdNow);
          });
        } catch {
          const command = type === CLUSTER ? 'db-cluster-parameter-group' : 'db-parameter-group';
          const masked = context?.maskSecrets?.(created) ?? created;
          cleanup = ` Cleanup failed for ${masked}. Remove the unused group with aws rds delete-${command} on the emulator before retrying.`;
        }
      }
      const failure = this.wrapGroupError(
        'create',
        error,
        type,
        logicalId,
        created ?? name,
        context?.maskSecrets,
        cleanup
      );
      if (created && cleanup) markCreatedBeforeFailure(failure, logicalId, type, created);
      throw failure;
    }
  }

  private async *list(type: string, name: string, userOnly = false): AsyncGenerator<Parameter> {
    const client = this.rds.getClient();
    let Marker: string | undefined;
    do {
      const input = { Marker, ...(userOnly && { Source: 'user' }) };
      const page =
        type === CLUSTER
          ? await client.send(
              new DescribeDBClusterParametersCommand({
                ...input,
                DBClusterParameterGroupName: name,
              })
            )
          : await client.send(
              new DescribeDBParametersCommand({ ...input, DBParameterGroupName: name })
            );
      yield* page.Parameters ?? [];
      Marker = page.Marker;
    } while (Marker);
  }

  private async write(
    type: string,
    name: string,
    desired: Map<string, string>,
    previous: ReadonlyMap<string, string | undefined>
  ): Promise<void> {
    const changed = [...desired.keys()].filter((k) => desired.get(k) !== previous.get(k));
    const removed = [...previous.keys()].filter((k) => !desired.has(k));
    if (!changed.length && !removed.length) return;

    // Static parameters require pending-reboot. Setting a dynamic cluster
    // parameter pending instead can block its next reset in AWS Emulator.
    const wanted = new Set([...changed, ...removed]);
    const dynamic = new Set<string>();
    for await (const item of this.list(type, name)) {
      if (!item.ParameterName || !wanted.delete(item.ParameterName)) continue;
      if (item.ApplyType === 'dynamic') dynamic.add(item.ParameterName);
      if (wanted.size === 0) break;
    }
    const client = this.rds.getClient();
    for (const [keys, reset] of [
      [changed, false],
      [removed, true],
    ] as const) {
      // Modify and Reset both accept at most 20 settings per request.
      for (let i = 0; i < keys.length; i += 20) {
        const Parameters: Parameter[] = keys.slice(i, i + 20).map((ParameterName) => ({
          ParameterName,
          ApplyMethod: dynamic.has(ParameterName) ? 'immediate' : 'pending-reboot',
          ...(!reset && { ParameterValue: desired.get(ParameterName) }),
        }));
        if (type === CLUSTER) {
          const input = { DBClusterParameterGroupName: name, Parameters };
          // go-to-k/cdkd#8837: no further batch once the deadline fired.
          throwIfDeadlineExpired();
          await (reset
            ? client.send(new ResetDBClusterParameterGroupCommand(input))
            : client.send(new ModifyDBClusterParameterGroupCommand(input)));
        } else {
          const input = { DBParameterGroupName: name, Parameters };
          // go-to-k/cdkd#8837: no further batch once the deadline fired.
          throwIfDeadlineExpired();
          await (reset
            ? client.send(new ResetDBParameterGroupCommand(input))
            : client.send(new ModifyDBParameterGroupCommand(input)));
        }
      }
    }
  }

  private async describe(type: string, name: string) {
    const client = this.rds.getClient();
    if (type === CLUSTER) {
      const { DBClusterParameterGroups } = await client.send(
        new DescribeDBClusterParameterGroupsCommand({ DBClusterParameterGroupName: name })
      );
      const group = DBClusterParameterGroups?.[0];
      return {
        name: group?.DBClusterParameterGroupName,
        arn: group?.DBClusterParameterGroupArn,
        Family: group?.DBParameterGroupFamily,
        Description: group?.Description,
      };
    }
    const { DBParameterGroups } = await client.send(
      new DescribeDBParameterGroupsCommand({ DBParameterGroupName: name })
    );
    const group = DBParameterGroups?.[0];
    return {
      name: group?.DBParameterGroupName,
      arn: group?.DBParameterGroupArn,
      Family: group?.DBParameterGroupFamily,
      Description: group?.Description,
    };
  }

  async update(
    logicalId: string,
    physicalId: string,
    type: string,
    p: Bag,
    previous: Bag,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    nameKey(type);
    assertRegionMatch(
      context?.expectedRegion ? await this.rds.getClient().config.region() : undefined,
      context?.expectedRegion,
      type,
      logicalId,
      physicalId,
      'pre-update'
    );
    refuseMalformedDesiredTags(p['Tags'], type, logicalId, physicalId);
    const desired = parameters(p['Parameters']);
    const warn = (message: string) =>
      this.rds.logger.warn(safeMsg`${logicalId} (${type}): ${message}`);
    const before = recordedParameters(previous['Parameters'], warn);
    // #8040: a template omission keeps instance overrides. A rollback,
    // however, restores just the keys the failed update could have changed.
    if (type === INSTANCE && p['Parameters'] === undefined && !context?.desiredFromAwsReadback) {
      if (context?.replayingState && before.size) {
        const snapshot = context.restoredObservedProperties?.['Parameters'];
        const observed = requireConfigObject(snapshot, 'Parameters', { onUnusable: () => {} });
        let skipped = false;
        for (const key of before.keys()) {
          if (observed && !Object.hasOwn(observed, key)) continue; // previously at its default
          const value = observed?.[key];
          if (typeof value === 'string' && !isRedactedRecordedValue(value)) desired.set(key, value);
          else {
            before.delete(key);
            skipped = true;
          }
        }
        if (skipped)
          warn(
            'No usable pre-deploy value for one or more parameters. Check the settings on the group and declare the intended values in Parameters.'
          );
      } else before.clear();
    }
    try {
      const { arn } = await this.describe(type, physicalId);
      if (!arn)
        throw new Error(
          'RDS did not return the parameter group ARN. Check the group before retrying.'
        );
      await this.write(type, physicalId, desired, before);
      await this.rds.applyTagDiff(arn, type, logicalId, previous['Tags'], p['Tags']);
      return { physicalId, wasReplaced: false, attributes: attributes(type, physicalId, arn) };
    } catch (error) {
      if (error instanceof ProvisioningError) throw error;
      throw this.wrapGroupError('update', error, type, logicalId, physicalId, context?.maskSecrets);
    }
  }

  async delete(
    logicalId: string,
    physicalId: string,
    type: string,
    _properties?: Bag,
    context?: DeleteContext
  ): Promise<void> {
    nameKey(type);
    const client = this.rds.getClient();
    assertRegionMatch(
      context?.expectedRegion ? await client.config.region() : undefined,
      context?.expectedRegion,
      type,
      logicalId,
      physicalId,
      'pre-delete'
    );
    try {
      throwIfDeadlineExpired();
      if (type === CLUSTER)
        await client.send(
          new DeleteDBClusterParameterGroupCommand({ DBClusterParameterGroupName: physicalId })
        );
      else
        await client.send(new DeleteDBParameterGroupCommand({ DBParameterGroupName: physicalId }));
    } catch (error) {
      if (missing(error)) return;
      throw this.rds.wrapDeleteError(
        context?.maskSecrets,
        error,
        (text) =>
          new ProvisioningError(
            `Failed to delete ${logicalId}: ${text}`,
            type,
            logicalId,
            physicalId,
            error instanceof Error ? error : undefined
          )
      );
    }
  }

  async readResourceAbsence(
    physicalId: string,
    type: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (type !== CLUSTER && type !== INSTANCE) return undefined;
    if (!/^[a-zA-Z](?:[a-zA-Z0-9]|-(?=[a-zA-Z0-9])){0,254}$/.test(physicalId)) return undefined;
    return readAbsenceInRegion(
      this.rds.getClient(),
      context.expectedRegion,
      async () => ((await this.describe(type, physicalId)).name === physicalId ? false : undefined),
      missing
    );
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const type = input.resourceType;
    const id = resolveExplicitPhysicalId(input, nameKey(type));
    if (!id || id.startsWith('arn:')) return null;
    try {
      const { name, arn } = await this.describe(type, id);
      return name ? { physicalId: name, attributes: attributes(type, name, arn) } : null;
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  }

  getDriftReadbackKeys(type: string): readonly string[] {
    return [nameKey(type), 'Family', 'Description', 'Parameters', 'Tags'];
  }

  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    type: string
  ): Promise<Bag | ResourceNotFound | undefined> {
    const key = nameKey(type);
    try {
      const { name, arn, Family, Description } = await this.describe(type, physicalId);
      if (!name || !arn) return undefined;
      const values = new Map<string, string>();
      for await (const item of this.list(type, name, true)) {
        if (item.ParameterName && item.ParameterValue !== undefined)
          values.set(item.ParameterName, item.ParameterValue);
      }
      const result: Bag = {
        [key]: name,
        Family,
        Description,
        Parameters: Object.fromEntries(values),
      };
      await this.rds.attachTags(result, arn);
      return result;
    } catch (error) {
      if (missing(error)) return RESOURCE_NOT_FOUND;
      throw error;
    }
  }
}
