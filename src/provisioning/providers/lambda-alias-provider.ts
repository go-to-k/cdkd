import {
  CreateAliasCommand,
  DeleteAliasCommand,
  GetAliasCommand,
  UpdateAliasCommand,
  type AliasRoutingConfiguration,
  type LambdaClient,
} from '@aws-sdk/client-lambda';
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
import { wrapMaskedAwsError } from '../../deployment/retryable-errors.js';
import { awsEndpointOverrideActive } from '../../utils/aws-client-defaults.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../../utils/pasteable-command.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { getLogger } from '../../utils/logger.js';
import { requireConfigObject, requireConfigString } from '../config-shape.js';
import { resolveExplicitPhysicalId } from '../import-helpers.js';
import { maskerOrIdentity } from '../masked-retry-logger.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { markNotGone } from '../not-gone.js';
import { markCreatedBeforeFailure } from '../auxiliary-failure.js';
import { errorNamed, readAbsenceInRegion } from '../resource-absence.js';
import {
  buildCodeDeployAliasClients,
  shiftAliasThroughCodeDeploy,
  type CodeDeployAliasHost,
} from '../cloud-control/codedeploy-alias-update.js';
import { arnInRegion } from './orphan-absence-ids.js';
import {
  deleteProvisionedConcurrency,
  provisionedConcurrency,
  putProvisionedConcurrency,
  readProvisionedConcurrency,
  recordedWithSkipped,
  assertArnInClientRegion,
  splitQualifiedArn,
} from './lambda-emulator-qualified.js';
import { continueAfterDeadline, deadlineSleep } from '../../deployment/resource-deadline.js';

const TYPE = 'AWS::Lambda::Alias';
type Bag = Record<string, unknown>;

/**
 * `RoutingConfig` as the API takes it: CloudFormation's list of
 * `{FunctionVersion, FunctionWeight}` becomes the `AdditionalVersionWeights`
 * map. `undefined` when absent.
 */
export function routingConfig(value: unknown): AliasRoutingConfiguration | undefined {
  if (value == null) return undefined;
  const config = requireConfigObject(value, 'RoutingConfig');
  const list = config['AdditionalVersionWeights'];
  const weights: Record<string, number> = {};
  if (list != null) {
    if (!Array.isArray(list))
      throw new Error('RoutingConfig.AdditionalVersionWeights must be a list.');
    list.forEach((item, i) => {
      const path = `RoutingConfig.AdditionalVersionWeights[${i}]`;
      const entry = requireConfigObject(item, path);
      const version = requireConfigString(entry['FunctionVersion'], '', `${path}.FunctionVersion`, {
        coerceNumber: true,
      });
      const weight = Number(entry['FunctionWeight']);
      if (!version || entry['FunctionWeight'] == null || !Number.isFinite(weight)) {
        throw new Error(`${path} needs FunctionVersion and a numeric FunctionWeight.`);
      }
      weights[version] = weight;
    });
  }
  return { AdditionalVersionWeights: weights };
}

/** The API's routing map in CloudFormation's list shape, or `undefined` when it routes nothing. */
function routingConfigToCfn(config: AliasRoutingConfiguration | undefined): Bag | undefined {
  const entries = Object.entries(config?.AdditionalVersionWeights ?? {});
  if (entries.length === 0) return undefined;
  return {
    AdditionalVersionWeights: entries.map(([FunctionVersion, FunctionWeight]) => ({
      FunctionVersion,
      FunctionWeight,
    })),
  };
}

/**
 * `AWS::Lambda::Alias` on AWS Emulator only (go-to-k/cdkd#8357). The
 * emulator's Cloud Control accepts the type and returns an id, but creates no
 * alias. This provider does what CloudFormation's handler does: `CreateAlias`
 * then the alias's provisioned concurrency (waiting for `READY`);
 * `UpdateAlias` for `FunctionVersion`, `Description` and `RoutingConfig`
 * (`FunctionName` and `Name` are create-only, so a change is a replacement);
 * `DeleteAlias` on delete. A removed `Description` is kept and a removed
 * `RoutingConfig` or provisioned concurrency is cleared, as CloudFormation
 * does (`cc-top-level-removals.ts`). Under `--update-policy`, a
 * `CodeDeployLambdaAliasUpdate` shifts `FunctionVersion` through CodeDeploy
 * first, as on the Cloud Control route. `Ref` and `Fn::GetAtt AliasArn` are
 * the alias ARN (the physical id). Real AWS keeps the Cloud Control route.
 */
export class EmulatorLambdaAliasProvider implements ResourceProvider {
  static isActive(): boolean {
    return awsEndpointOverrideActive();
  }

  readonly handledProperties = new Map([
    [
      TYPE,
      new Set([
        'FunctionName',
        'FunctionVersion',
        'Name',
        'Description',
        'RoutingConfig',
        'ProvisionedConcurrencyConfig',
      ]) as ReadonlySet<string>,
    ],
  ]);

  private readonly logger = getLogger().child('EmulatorLambdaAliasProvider');

  /** go-to-k/cdkd#6437: the CodeDeploy deployments this process started, per alias ARN. */
  private readonly startedAliasDeployments = new Map<string, string>();

  private client(): LambdaClient {
    return getAwsClients().lambda;
  }

  private codeDeployHost(): CodeDeployAliasHost {
    return {
      logger: this.logger,
      sleep: (ms) => deadlineSleep(ms),
      startedAliasDeployments: this.startedAliasDeployments,
      codeDeployAliasClients: () =>
        buildCodeDeployAliasClients(() => this.client().config.region()),
    };
  }

  private wrapCallError(
    op: 'create' | 'update' | 'delete',
    context: CreateContext | UpdateContext | DeleteContext | undefined,
    error: unknown,
    logicalId: string,
    physicalId: string
  ): ProvisioningError {
    return wrapMaskedAwsError(
      maskerOrIdentity(context?.maskSecrets),
      error,
      (text) =>
        new ProvisioningError(
          `Failed to ${op} ${logicalId}: ${text}`,
          TYPE,
          logicalId,
          physicalId,
          error instanceof Error ? error : undefined
        )
    );
  }

  /**
   * The declared request. A malformed optional block is refused on the
   * template path; a state-borne bag (a rollback replay, `drift --revert`)
   * cannot be fixed by editing the template, so there it is warned about and
   * left out (on an update, the alias keeps what it has there).
   */
  private read(
    logicalId: string,
    p: Bag,
    stateBorne = false
  ): {
    functionName: string;
    name: string;
    functionVersion: string;
    description: string | undefined;
    routing: { usable: boolean; value: AliasRoutingConfiguration | undefined };
    concurrency: { usable: boolean; value: number | undefined };
    /** The state-borne keys left out as unusable. */
    skipped: string[];
  } {
    const functionName = requireConfigString(p['FunctionName'], '', 'FunctionName');
    const name = requireConfigString(p['Name'], '', 'Name');
    const functionVersion = requireConfigString(p['FunctionVersion'], '', 'FunctionVersion', {
      coerceNumber: true,
    });
    if (!functionName.trim() || !name.trim() || !functionVersion.trim()) {
      throw new Error(`${TYPE} needs FunctionName, FunctionVersion and Name.`);
    }
    const skipped: string[] = [];
    const optional = <T>(key: string, parse: (value: unknown) => T) => {
      try {
        return { usable: true, value: parse(p[key]) };
      } catch (error) {
        if (!stateBorne) throw error;
        skipped.push(key);
        this.logger.warn(
          safeMsg`${logicalId}: the recorded ${key} is unusable (${describeAwsFailure(error).detail}), so it is left out.`
        );
        return { usable: false, value: undefined };
      }
    };
    const description = optional('Description', (v) =>
      v == null ? undefined : requireConfigString(v, '', 'Description')
    );
    return {
      functionName,
      name,
      functionVersion,
      description: description.value,
      routing: optional('RoutingConfig', routingConfig),
      concurrency: optional('ProvisionedConcurrencyConfig', provisionedConcurrency),
      skipped,
    };
  }

  refuseCreate(logicalId: string, _type: string, p: Bag, context?: CreateContext): void {
    this.read(logicalId, p, context?.replayingState === true);
  }

  /**
   * Creates the alias, then its provisioned concurrency. A failure after
   * `CreateAlias` deletes the alias again (`CreateAlias` fails on an existing
   * one, so it is this create's) and throws the original error.
   */
  async create(
    logicalId: string,
    _type: string,
    p: Bag,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    const req = this.read(logicalId, p, context?.replayingState === true);
    let created: string | undefined;
    try {
      const out = await this.client().send(
        new CreateAliasCommand({
          FunctionName: req.functionName,
          Name: req.name,
          FunctionVersion: req.functionVersion,
          ...(req.description !== undefined && { Description: req.description }),
          ...(req.routing.value !== undefined && { RoutingConfig: req.routing.value }),
        })
      );
      if (!out.AliasArn) throw new Error('CreateAlias returned no alias ARN.');
      created = out.AliasArn;
      if (req.concurrency.value !== undefined) {
        await putProvisionedConcurrency(
          this.client(),
          req.functionName,
          req.name,
          req.concurrency.value,
          maskerOrIdentity(context?.maskSecrets)
        );
      }
      const effectiveProperties = recordedWithSkipped(p, req.skipped);
      return {
        physicalId: out.AliasArn,
        attributes: { AliasArn: out.AliasArn },
        ...(effectiveProperties !== undefined && { effectiveProperties }),
      };
    } catch (error) {
      const wrapped = this.wrapCallError('create', context, error, logicalId, created ?? req.name);
      if (created !== undefined) {
        try {
          // go-to-k/cdkd#8837: a failed create's cleanup finishes past the deadline.
          await continueAfterDeadline(() =>
            this.client().send(
              new DeleteAliasCommand({ FunctionName: req.functionName, Name: req.name })
            )
          );
        } catch (cleanup) {
          this.logger.warn(
            maskerOrIdentity(context?.maskSecrets)(
              safeMsg`${logicalId}: the alias was created but setting it up did not finish, and deleting it failed too (${describeAwsFailure(cleanup).summary}). The failed deploy records it for ${proseQuoted(cdkdRemedy('cdkd rollback', '--revert-failed'), '`')}, or delete it by hand.`
            )
          );
          // The alias exists and nothing records it: name it for --revert-failed (#4583).
          markCreatedBeforeFailure(wrapped, logicalId, TYPE, created);
        }
      }
      throw wrapped;
    }
  }

  async update(
    logicalId: string,
    physicalId: string,
    _type: string,
    p: Bag,
    previous: Bag,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    assertRegionMatch(
      context?.expectedRegion ? await this.client().config.region() : undefined,
      context?.expectedRegion,
      TYPE,
      logicalId,
      physicalId,
      'pre-update'
    );
    const split = splitQualifiedArn(physicalId);
    if (!split) throw new Error(safeMsg`${logicalId}: ${physicalId} is not a Lambda alias ARN.`);
    await assertArnInClientRegion(this.client(), physicalId, `Lambda alias ${logicalId}`);
    const stateBorne = context?.replayingState === true || context?.desiredFromAwsReadback === true;
    const req = this.read(logicalId, p, stateBorne);
    const mask = maskerOrIdentity(context?.maskSecrets);
    try {
      // go-to-k/cdkd#6437: under `--update-policy`, CodeDeploy owns a
      // `FunctionVersion` change; `UpdateAlias` then carries the rest.
      const shifted =
        (await shiftAliasThroughCodeDeploy(this.codeDeployHost(), {
          logicalId,
          physicalId,
          resourceType: TYPE,
          properties: p,
          previousProperties: previous,
          context,
          mask,
        })) === 'shifted';
      const routingRemoved =
        req.routing.usable && req.routing.value === undefined && previous['RoutingConfig'] != null;
      await this.client().send(
        new UpdateAliasCommand({
          FunctionName: split.functionArn,
          Name: split.qualifier,
          ...(!shifted && { FunctionVersion: req.functionVersion }),
          ...(req.description !== undefined && { Description: req.description }),
          ...(req.routing.value !== undefined && { RoutingConfig: req.routing.value }),
          ...(routingRemoved && { RoutingConfig: { AdditionalVersionWeights: {} } }),
        })
      );
      if (req.concurrency.usable) {
        let before: number | undefined;
        try {
          before = provisionedConcurrency(previous['ProvisionedConcurrencyConfig']);
        } catch {
          before = undefined;
        }
        const desired = req.concurrency.value;
        if (desired !== undefined && desired !== before) {
          await putProvisionedConcurrency(
            this.client(),
            split.functionArn,
            split.qualifier,
            desired,
            mask
          );
        } else if (desired === undefined && previous['ProvisionedConcurrencyConfig'] != null) {
          await deleteProvisionedConcurrency(this.client(), split.functionArn, split.qualifier);
        }
      }
      // A skipped block was not sent: the alias keeps what it held.
      const effectiveProperties = recordedWithSkipped(
        p,
        req.skipped,
        await this.keptValues(physicalId, req.skipped, previous)
      );
      return {
        physicalId,
        wasReplaced: false,
        attributes: { AliasArn: physicalId },
        ...(effectiveProperties !== undefined && { effectiveProperties }),
      };
    } catch (error) {
      throw this.wrapCallError('update', context, error, logicalId, physicalId);
    }
  }

  /**
   * What the alias still holds for each skipped key: the previous record's
   * value when it is usable, else the live reading (a record whose own value
   * is unusable would otherwise record the junk again); an absent previous
   * drops the key.
   */
  private async keptValues(
    physicalId: string,
    skipped: readonly string[],
    previous: Bag
  ): Promise<Bag> {
    const usable: Record<string, (v: unknown) => unknown> = {
      Description: (v) => requireConfigString(v, '', 'Description'),
      RoutingConfig: routingConfig,
      ProvisionedConcurrencyConfig: provisionedConcurrency,
    };
    const kept: Bag = {};
    let live: Bag | undefined;
    for (const key of skipped) {
      const prev = previous[key];
      if (prev == null) continue;
      try {
        usable[key]?.(prev);
        kept[key] = prev;
      } catch {
        if (live === undefined) {
          const read = await this.readCurrentState(physicalId, '', TYPE, {});
          live = read !== undefined && read !== RESOURCE_NOT_FOUND ? (read as Bag) : {};
        }
        if (live[key] !== undefined) kept[key] = live[key];
      }
    }
    return kept;
  }

  /** `DeleteAlias`; an alias or function already gone is deleted. */
  async delete(
    logicalId: string,
    physicalId: string,
    _type: string,
    _properties?: Bag,
    context?: DeleteContext
  ): Promise<void> {
    try {
      assertRegionMatch(
        context?.expectedRegion ? await this.client().config.region() : undefined,
        context?.expectedRegion,
        TYPE,
        logicalId,
        physicalId,
        'pre-delete'
      );
    } catch (error) {
      throw markNotGone(error);
    }
    const split = splitQualifiedArn(physicalId);
    if (!split) {
      throw markNotGone(
        new ProvisioningError(
          safeMsg`Failed to delete ${logicalId}: its physical id is not a Lambda alias ARN, so cdkd cannot address the alias.`,
          TYPE,
          logicalId,
          physicalId
        )
      );
    }
    try {
      await assertArnInClientRegion(this.client(), physicalId, `Lambda alias ${logicalId}`);
    } catch (error) {
      throw markNotGone(error);
    }
    try {
      await this.client().send(
        new DeleteAliasCommand({ FunctionName: split.functionArn, Name: split.qualifier })
      );
    } catch (error) {
      if (errorNamed(error, 'ResourceNotFoundException')) return;
      throw markNotGone(this.wrapCallError('delete', context, error, logicalId, physicalId));
    }
  }

  getDriftReadbackKeys(): readonly string[] {
    return [
      'FunctionName',
      'Name',
      'FunctionVersion',
      'Description',
      'RoutingConfig',
      'ProvisionedConcurrencyConfig',
    ];
  }

  /**
   * An alias with no routing or provisioned concurrency reads back without
   * the key, and `update()` clears either on removal, as CloudFormation does:
   * an out-of-band addition is drift that `drift --revert` removes, while the
   * template declares neither.
   */
  getDriftAbsentMeansDefaultKeys(_type: string, properties: Bag): readonly string[] {
    return ['RoutingConfig', 'ProvisionedConcurrencyConfig'].filter((k) => properties[k] == null);
  }

  getDriftUnorderedPaths(): string[] {
    return ['RoutingConfig.AdditionalVersionWeights'];
  }

  /**
   * The alias. `FunctionName` is the recorded spelling (a name or an ARN of
   * the same function); `Description` is reported when set or declared, and
   * `RoutingConfig` / provisioned concurrency when the alias has them.
   */
  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _type: string,
    properties?: Bag
  ): Promise<Bag | ResourceNotFound | undefined> {
    const split = splitQualifiedArn(physicalId);
    if (!split) return undefined;
    let alias;
    try {
      alias = await this.client().send(
        new GetAliasCommand({ FunctionName: split.functionArn, Name: split.qualifier })
      );
    } catch (error) {
      if (errorNamed(error, 'ResourceNotFoundException')) return RESOURCE_NOT_FOUND;
      throw error;
    }
    const result: Bag = {
      FunctionName: properties?.['FunctionName'] ?? split.functionArn,
      Name: alias.Name ?? split.qualifier,
      FunctionVersion: alias.FunctionVersion,
    };
    if ((alias.Description ?? '') !== '' || properties?.['Description'] != null) {
      result['Description'] = alias.Description ?? '';
    }
    const routing = routingConfigToCfn(alias.RoutingConfig);
    if (routing !== undefined) result['RoutingConfig'] = routing;
    const concurrency = await readProvisionedConcurrency(
      this.client(),
      split.functionArn,
      split.qualifier
    );
    if (concurrency !== undefined) result['ProvisionedConcurrencyConfig'] = concurrency;
    return result;
  }

  /** go-to-k/cdkd#7977: the alias, read by its ARN in the stack's region. */
  async readResourceAbsence(
    physicalId: string,
    type: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (type !== TYPE) return undefined;
    const split = splitQualifiedArn(physicalId);
    if (
      !split ||
      !arnInRegion(physicalId, 'lambda', context.expectedRegion, /^function:[^:]+:[^:]+$/)
    ) {
      return undefined;
    }
    const lambda = this.client();
    return readAbsenceInRegion(
      lambda,
      context.expectedRegion,
      async () => {
        const out = await lambda.send(
          new GetAliasCommand({ FunctionName: split.functionArn, Name: split.qualifier })
        );
        return out.AliasArn === undefined || out.AliasArn === physicalId ? false : undefined;
      },
      (error) => errorNamed(error, 'ResourceNotFoundException')
    );
  }

  /** Adopts an alias named by its ARN (`--resource`), or by the template's `FunctionName` and `Name`. */
  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const id = resolveExplicitPhysicalId(input, null);
    let functionName: string | undefined;
    let name: string | undefined;
    if (id !== undefined) {
      const split = splitQualifiedArn(id);
      if (!split) return null;
      functionName = split.functionArn;
      name = split.qualifier;
    } else {
      const fn = input.properties['FunctionName'];
      const n = input.properties['Name'];
      if (typeof fn !== 'string' || typeof n !== 'string' || !fn || !n) return null;
      functionName = fn;
      name = n;
    }
    try {
      const out = await this.client().send(
        new GetAliasCommand({ FunctionName: functionName, Name: name })
      );
      if (!out.AliasArn) return null;
      return { physicalId: out.AliasArn, attributes: { AliasArn: out.AliasArn } };
    } catch (error) {
      if (errorNamed(error, 'ResourceNotFoundException')) return null;
      throw error;
    }
  }
}
