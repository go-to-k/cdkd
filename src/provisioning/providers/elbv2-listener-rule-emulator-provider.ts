import {
  CreateRuleCommand,
  ElasticLoadBalancingV2Client,
  DeleteRuleCommand,
  DescribeRulesCommand,
  ModifyRuleCommand,
  SetRulePrioritiesCommand,
  type Action,
  type Rule,
  type RuleCondition,
  type RuleTransform,
  type Tag,
} from '@aws-sdk/client-elastic-load-balancing-v2';
import { isDeepStrictEqual } from 'node:util';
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
import { markNonRetryable } from '../../deployment/retryable-errors/marks.js';
import { ambientClientDefaults } from '../../utils/ambient-client-defaults.js';
import { awsEndpointOverrideActive } from '../../utils/aws-client-defaults.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { getLogger } from '../../utils/logger.js';
import { coerceCfnBoolean, coerceCfnInteger, requireConfigString } from '../config-shape.js';
import { conditionsToSend } from '../elbv2-listener-rule-patch.js';
import { resolveExplicitPhysicalId } from '../import-helpers.js';
import { maskerOrIdentity } from '../masked-retry-logger.js';
import { assertRegionMatch, type DeleteContext } from '../region-check.js';
import { markNotGone } from '../not-gone.js';
import { errorNamed, readAbsenceInRegion } from '../resource-absence.js';
import { readTagList, refuseMalformedDesiredTags } from '../tag-list.js';
import type { ELBv2Provider } from './elbv2-provider.js';
import {
  refuseSecretlessOidc,
  withoutOidcClientSecret,
  withoutOidcSecretMembers,
} from './elbv2/oidc-secret.js';
import { withoutServerErrorRetries } from './ambiguous-create.js';
import { recordedWithSkipped } from './lambda-emulator-qualified.js';

const TYPE = 'AWS::ElasticLoadBalancingV2::ListenerRule';
const IMPORT_PAGE_LIMIT = 100;
type Bag = Record<string, unknown>;

export type ListenerRuleElbv2Host = Pick<
  ELBv2Provider,
  'getClient' | 'applyTagDiff' | 'attachTags'
>;

const RULE_ARN =
  /^(arn:[^:]+:elasticloadbalancing:([^:]+):[^:]*:)listener-rule\/((?:app|net|gwy)\/[^/]+\/[^/]+\/[^/]+)\/[^/]+$/;

export function listenerArnOfRule(ruleArn: string): string | undefined {
  const match = RULE_ARN.exec(ruleArn);
  return match ? `${match[1]}listener/${match[3]}` : undefined;
}

function ruleArnRegion(ruleArn: string): string | undefined {
  const match = RULE_ARN.exec(ruleArn);
  return match ? canonicalizeRegion(match[2]!) : undefined;
}

function priorityOf(value: unknown): number {
  const n = coerceCfnInteger(value);
  if (n === undefined || n < 1 || n > 50000) {
    throw new Error('Priority must be an integer between 1 and 50000.');
  }
  return n;
}

function listOf(value: unknown, key: string, nonEmpty: boolean): Bag[] {
  if (!Array.isArray(value) || (nonEmpty && value.length === 0)) {
    throw new Error(`${key} must be a ${nonEmpty ? 'non-empty ' : ''}list.`);
  }
  if (!value.every((v) => v !== null && typeof v === 'object' && !Array.isArray(v))) {
    throw new Error(`${key} must be a list of objects.`);
  }
  return value as Bag[];
}

const READERS: Record<string, (value: unknown) => unknown> = {
  Priority: priorityOf,
  Actions: (v) => listOf(v, 'Actions', true),
  Conditions: (v) => listOf(v, 'Conditions', false),
  Transforms: (v) => (v == null ? undefined : listOf(v, 'Transforms', false)),
};

function sentTransforms(value: unknown): Bag[] | undefined {
  return Array.isArray(value) && value.length > 0 ? (value as Bag[]) : undefined;
}

const isBag = (v: unknown): v is Bag => v !== null && typeof v === 'object' && !Array.isArray(v);

const LEGACY_CONDITION_CONFIG: Readonly<Record<string, string>> = {
  'path-pattern': 'PathPatternConfig',
  'host-header': 'HostHeaderConfig',
  'http-request-method': 'HttpRequestMethodConfig',
  'source-ip': 'SourceIpConfig',
};

function configSpelledCondition(condition: unknown): unknown {
  if (!isBag(condition)) return condition;
  const field = condition['Field'];
  const config = typeof field === 'string' ? LEGACY_CONDITION_CONFIG[field] : undefined;
  if (config === undefined || !Array.isArray(condition['Values']) || condition[config] != null) {
    return condition;
  }
  const { Values: values, ...rest } = condition;
  return { ...rest, [config]: { Values: values } };
}

/**
 * Drop what would never match a read-back: the write-only OIDC secret and the `ForwardConfig`
 * ELBv2 fills in for a `TargetGroupArn`.
 */
function driftAction(action: unknown): unknown {
  if (!isBag(action)) return action;
  let out = withoutOidcSecretMembers(action);
  const forward = out['ForwardConfig'];
  const arn = out['TargetGroupArn'];
  if (typeof arn === 'string' && isBag(forward)) {
    const groups = forward['TargetGroups'];
    const stickiness = forward['TargetGroupStickinessConfig'];
    const filled =
      Object.keys(forward).every(
        (k) => k === 'TargetGroups' || k === 'TargetGroupStickinessConfig'
      ) &&
      Array.isArray(groups) &&
      groups.length === 1 &&
      isBag(groups[0]) &&
      groups[0]['TargetGroupArn'] === arn &&
      (groups[0]['Weight'] == null || groups[0]['Weight'] === 1) &&
      Object.keys(groups[0]).every((k) => k === 'TargetGroupArn' || k === 'Weight') &&
      (stickiness == null ||
        (isBag(stickiness) &&
          coerceCfnBoolean(stickiness['Enabled']) === false &&
          Object.keys(stickiness).every((k) => k === 'Enabled')));
    if (filled) {
      const { ForwardConfig: _filled, ...rest } = out;
      out = rest;
    }
  }
  return out;
}

/** AWS Emulator only: its Cloud Control reports SUCCESS for this type but creates no rule. */
export class EmulatorListenerRuleProvider implements ResourceProvider {
  static isActive(): boolean {
    return awsEndpointOverrideActive();
  }

  readonly handledProperties = new Map([
    [
      TYPE,
      new Set([
        'ListenerArn',
        'Priority',
        'Actions',
        'Conditions',
        'Transforms',
        'Tags',
      ]) as ReadonlySet<string>,
    ],
  ]);

  private readonly logger = getLogger().child('EmulatorListenerRuleProvider');

  private readonly elbv2: ListenerRuleElbv2Host;

  private createClient: Promise<ElasticLoadBalancingV2Client> | undefined;

  constructor(elbv2: ListenerRuleElbv2Host) {
    this.elbv2 = elbv2;
  }

  private client(): ReturnType<ELBv2Provider['getClient']> {
    return this.elbv2.getClient();
  }

  private getCreateClient(): Promise<ElasticLoadBalancingV2Client> {
    const shared = this.client();
    if (!(shared instanceof ElasticLoadBalancingV2Client)) return Promise.resolve(shared);
    this.createClient ??= shared.config.region().then(
      (region) =>
        withoutServerErrorRetries(
          new ElasticLoadBalancingV2Client({ ...ambientClientDefaults(), region })
        ),
      (error: unknown) => {
        this.createClient = undefined;
        throw error;
      }
    );
    return this.createClient;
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

  private read(
    logicalId: string,
    p: Bag,
    stateBorne: boolean,
    recordedListener?: string
  ): { listenerArn: string; values: Map<string, unknown>; skipped: string[] } {
    const listenerArn =
      p['ListenerArn'] == null && recordedListener !== undefined
        ? recordedListener
        : requireConfigString(p['ListenerArn'], '', 'ListenerArn');
    if (!listenerArn.trim()) throw new Error(`${TYPE} needs ListenerArn.`);
    const values = new Map<string, unknown>();
    const skipped: string[] = [];
    for (const [key, reader] of Object.entries(READERS)) {
      try {
        values.set(key, reader(p[key]));
      } catch (error) {
        if (!stateBorne) throw error;
        skipped.push(key);
        this.logger.warn(
          safeMsg`${logicalId}: the recorded ${key} is unusable (${describeAwsFailure(error).detail}), so it is left out and the rule keeps what it has there.`
        );
      }
    }
    return { listenerArn, values, skipped };
  }

  refuseCreate(logicalId: string, _type: string, p: Bag, context?: CreateContext): void {
    const req = this.createRequest(logicalId, p, context?.replayingState === true);
    if (context?.replayingState === true) {
      this.refuseSecretlessOidc(logicalId, req.listenerArn, req.values.get('Actions') as Bag[]);
    }
  }

  private createRequest(
    logicalId: string,
    p: Bag,
    stateBorne: boolean
  ): { listenerArn: string; values: Map<string, unknown>; skipped: string[]; tags: Tag[] } {
    const req = this.read(logicalId, p, stateBorne);
    const missing = req.skipped.filter((k) => k !== 'Transforms');
    if (missing.length > 0) {
      throw new Error(`${logicalId}: ${TYPE} needs a usable ${missing.join(', ')} to be created.`);
    }
    let tags: Tag[] = [];
    try {
      tags = refuseMalformedDesiredTags(p['Tags'], TYPE, logicalId);
    } catch (error) {
      if (!stateBorne) throw error;
      req.skipped.push('Tags');
      this.logger.warn(
        safeMsg`${logicalId}: the recorded Tags are unusable (${describeAwsFailure(error).detail}), so the rule is created without tags.`
      );
    }
    return { ...req, tags };
  }

  async create(
    logicalId: string,
    _type: string,
    p: Bag,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    const req = this.createRequest(logicalId, p, context?.replayingState === true);
    if (context?.replayingState === true) {
      this.refuseSecretlessOidc(logicalId, req.listenerArn, req.values.get('Actions') as Bag[]);
    }
    const transforms = sentTransforms(req.values.get('Transforms'));
    try {
      const createClient = await this.getCreateClient();
      const out = await createClient.send(
        new CreateRuleCommand({
          ListenerArn: req.listenerArn,
          Priority: req.values.get('Priority') as number,
          Actions: req.values.get('Actions') as Action[],
          Conditions: conditionsToSend(req.values.get('Conditions')) as RuleCondition[],
          ...(transforms !== undefined && { Transforms: transforms as unknown as RuleTransform[] }),
          ...(req.tags.length > 0 && { Tags: req.tags }),
        })
      );
      const ruleArn = out.Rules?.[0]?.RuleArn;
      if (!ruleArn) throw new Error('CreateRule returned no rule ARN.');
      const effectiveProperties = recordedWithSkipped(p, req.skipped);
      return {
        physicalId: ruleArn,
        attributes: { RuleArn: ruleArn, IsDefault: out.Rules?.[0]?.IsDefault ?? false },
        ...(effectiveProperties !== undefined && { effectiveProperties }),
      };
    } catch (error) {
      throw this.wrapCallError('create', context, error, logicalId, req.listenerArn);
    }
  }

  /** Refuse another region's ARN too: the call would miss the rule, and not-found reads as deleted. */
  private async assertAddressable(logicalId: string, physicalId: string): Promise<void> {
    const arnRegion = ruleArnRegion(physicalId);
    if (arnRegion === undefined) {
      throw markNonRetryable(
        new ProvisioningError(
          safeMsg`${logicalId}: its physical id is not a listener rule ARN, so cdkd cannot address the rule.`,
          TYPE,
          logicalId,
          physicalId
        )
      );
    }
    const clientRegion = canonicalizeRegion((await this.client().config.region())?.trim() ?? '');
    if (arnRegion === '' || arnRegion !== clientRegion) {
      throw markNonRetryable(
        new ProvisioningError(
          safeMsg`${logicalId}: the listener rule is in region ${arnRegion || 'unknown'}, but this run's ELBv2 client is in ${clientRegion || 'an unknown region'}, so cdkd cannot address it. Re-run with --region set to the stack's region.`,
          TYPE,
          logicalId,
          physicalId
        )
      );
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
    await this.assertAddressable(logicalId, physicalId);
    const stateBorne = context?.replayingState === true || context?.desiredFromAwsReadback === true;
    const ruleListener = listenerArnOfRule(physicalId)!;
    const req = this.read(logicalId, p, stateBorne, ruleListener);
    try {
      refuseMalformedDesiredTags(p['Tags'], TYPE, logicalId);
    } catch (error) {
      if (!stateBorne) throw error;
      req.skipped.push('Tags');
      this.logger.warn(
        safeMsg`${logicalId}: the recorded Tags are unusable (${describeAwsFailure(error).detail}), so they are left out and the rule keeps its tags.`
      );
    }
    // Compare with the rule ARN's listener, not the record, which may spell the same listener
    // differently.
    if (!stateBorne && req.listenerArn !== ruleListener) {
      throw markNonRetryable(
        new ProvisioningError(
          safeMsg`${logicalId}: ListenerArn is create-only, so the rule cannot move to another listener in place.`,
          TYPE,
          logicalId,
          physicalId
        )
      );
    }
    const unsettled = context?.unsettledProperties;
    const markUnsettled = (key: string): void => context?.markUnsettled?.(key);
    const before = (key: string): { usable: boolean; value: unknown } => {
      try {
        return { usable: true, value: READERS[key]!(previous[key]) };
      } catch {
        return { usable: false, value: undefined };
      }
    };
    // Prefer `changedProperties`: the record keeps secrets as references, so comparing it with the
    // resolved bag re-sends unchanged actions.
    const changedKeys = context?.changedProperties;
    const differs = (key: string, same: () => boolean): boolean =>
      !req.skipped.includes(key) &&
      (unsettled?.has(key) === true ||
        (changedKeys !== undefined ? changedKeys.has(key) : !same()));
    const changed = (key: string): boolean =>
      differs(key, () => isDeepStrictEqual(req.values.get(key), before(key).value));
    const mask = maskerOrIdentity(context?.maskSecrets);
    const sendActions = changed('Actions');
    if (sendActions && stateBorne) {
      this.refuseSecretlessOidc(logicalId, physicalId, req.values.get('Actions') as Bag[]);
    }
    try {
      if (changed('Priority')) {
        markUnsettled('Priority');
        await this.client().send(
          new SetRulePrioritiesCommand({
            RulePriorities: [
              { RuleArn: physicalId, Priority: req.values.get('Priority') as number },
            ],
          })
        );
      }
      const sendConditions = changed('Conditions');
      const sendTransforms = differs('Transforms', () =>
        isDeepStrictEqual(
          sentTransforms(req.values.get('Transforms')),
          sentTransforms(previous['Transforms'])
        )
      );
      if (sendActions || sendConditions || sendTransforms) {
        const transforms = sentTransforms(req.values.get('Transforms'));
        if (sendActions) markUnsettled('Actions');
        if (sendConditions) markUnsettled('Conditions');
        if (sendTransforms) markUnsettled('Transforms');
        await this.client().send(
          new ModifyRuleCommand({
            RuleArn: physicalId,
            ...(sendActions && {
              Actions: req.values.get('Actions') as Action[],
            }),
            ...(sendConditions && {
              Conditions: conditionsToSend(req.values.get('Conditions')) as RuleCondition[],
            }),
            ...(sendTransforms &&
              (transforms !== undefined
                ? { Transforms: transforms as unknown as RuleTransform[] }
                : { ResetTransforms: true })),
          })
        );
      }
      if (differs('Tags', () => isDeepStrictEqual(previous['Tags'] ?? [], p['Tags'] ?? []))) {
        // Removals stay scoped to the record's keys, sparing others' tags; unsettled tags are all
        // re-put, as AWS may hold either side.
        const desiredKeys = new Set(
          refuseMalformedDesiredTags(p['Tags'], TYPE, logicalId).map((t) => t.Key)
        );
        const recordedTags = previous['Tags'];
        const fromSide =
          unsettled?.has('Tags') === true &&
          Array.isArray(recordedTags) &&
          readTagList(recordedTags, 'recorded').kind === 'tags'
            ? recordedTags.filter((t) => !(isBag(t) && desiredKeys.has(t['Key'] as string)))
            : recordedTags;
        markUnsettled('Tags');
        await this.elbv2.applyTagDiff(physicalId, TYPE, logicalId, fromSide, p['Tags'], mask);
      }
      const effectiveProperties = recordedWithSkipped(
        p,
        req.skipped,
        await this.keptValues(physicalId, req.skipped, previous)
      );
      return {
        physicalId,
        wasReplaced: false,
        attributes: { RuleArn: physicalId, IsDefault: false },
        ...(effectiveProperties !== undefined && { effectiveProperties }),
        leftOutProperties: [
          ...(sendActions ? [] : ['Actions']),
          ...(sendConditions ? [] : ['Conditions']),
          ...(sendTransforms ? [] : ['Transforms']),
        ],
      };
    } catch (error) {
      throw this.wrapCallError('update', context, error, logicalId, physicalId);
    }
  }

  private refuseSecretlessOidc(logicalId: string, physicalId: string, actions: Bag[]): void {
    refuseSecretlessOidc(TYPE, 'rule', logicalId, physicalId, actions);
  }

  private async keptValues(
    physicalId: string,
    skipped: readonly string[],
    previous: Bag
  ): Promise<Bag> {
    const kept: Bag = {};
    let live: Bag | undefined;
    for (const key of skipped) {
      const prev = previous[key];
      if (prev == null) continue;
      try {
        if (key === 'Tags') refuseMalformedDesiredTags(prev, TYPE, '');
        else READERS[key]!(prev);
        kept[key] = prev;
      } catch {
        if (live === undefined) {
          const read = await this.readCurrentState(physicalId, '', TYPE, previous);
          live = read !== undefined && read !== RESOURCE_NOT_FOUND ? (read as Bag) : {};
        }
        if (live[key] !== undefined) kept[key] = live[key];
      }
    }
    return kept;
  }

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
      await this.assertAddressable(logicalId, physicalId);
    } catch (error) {
      throw markNotGone(error);
    }
    try {
      await this.client().send(new DeleteRuleCommand({ RuleArn: physicalId }));
    } catch (error) {
      if (errorNamed(error, 'RuleNotFoundException')) return;
      throw markNotGone(this.wrapCallError('delete', context, error, logicalId, physicalId));
    }
  }

  getDriftReadbackKeys(): readonly string[] {
    return ['ListenerArn', 'Priority', 'Actions', 'Conditions', 'Transforms', 'Tags'];
  }

  canonicalizeDriftProperties(resourceType: string, properties: Bag): Bag {
    return this.canonicalRule(resourceType, properties);
  }

  canonicalizeUnsettledProperties(resourceType: string, properties: Bag): Bag {
    return this.canonicalRule(resourceType, properties);
  }

  private canonicalRule(resourceType: string, properties: Bag): Bag {
    if (resourceType !== TYPE) return properties;
    const actions = properties['Actions'];
    const conditions = properties['Conditions'];
    if (!Array.isArray(actions) && !Array.isArray(conditions)) return properties;
    return {
      ...properties,
      ...(Array.isArray(actions) && {
        Actions: actions.map(driftAction),
      }),
      ...(Array.isArray(conditions) && {
        Conditions: (conditionsToSend(conditions) as unknown[]).map(configSpelledCondition),
      }),
    };
  }

  getDriftAbsentMeansDefaultKeys(_type: string, properties: Bag): readonly string[] {
    return properties['Transforms'] == null ? ['Transforms'] : [];
  }

  private async describeRule(physicalId: string): Promise<Rule | ResourceNotFound | undefined> {
    if (listenerArnOfRule(physicalId) === undefined) return undefined;
    try {
      const out = await this.client().send(new DescribeRulesCommand({ RuleArns: [physicalId] }));
      return out.Rules?.find((r) => r.RuleArn === physicalId) ?? RESOURCE_NOT_FOUND;
    } catch (error) {
      if (errorNamed(error, 'RuleNotFoundException')) return RESOURCE_NOT_FOUND;
      throw error;
    }
  }

  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _type: string,
    properties?: Bag
  ): Promise<Bag | ResourceNotFound | undefined> {
    const rule = await this.describeRule(physicalId);
    if (rule === undefined || rule === RESOURCE_NOT_FOUND) return rule;
    const result: Bag = {
      ListenerArn: listenerArnOfRule(physicalId),
      Priority: coerceCfnInteger(rule.Priority) ?? rule.Priority,
      Actions: ((rule.Actions ?? []) as unknown as Bag[]).map(withoutOidcClientSecret),
      Conditions: (rule.Conditions ?? []) as unknown as Bag[],
    };
    if ((rule.Transforms ?? []).length > 0 || properties?.['Transforms'] != null) {
      result['Transforms'] = (rule.Transforms ?? []) as unknown as Bag[];
    }
    await this.elbv2.attachTags(result, physicalId);
    return result;
  }

  async readResourceAbsence(
    physicalId: string,
    type: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (type !== TYPE) return undefined;
    const arnRegion = ruleArnRegion(physicalId);
    if (
      arnRegion === undefined ||
      arnRegion !== canonicalizeRegion(context.expectedRegion.trim())
    ) {
      return undefined;
    }
    const client = this.client();
    return readAbsenceInRegion(
      client,
      context.expectedRegion,
      async () => {
        const out = await client.send(new DescribeRulesCommand({ RuleArns: [physicalId] }));
        return out.Rules?.some((r) => r.RuleArn === physicalId) ? false : undefined;
      },
      (error) => errorNamed(error, 'RuleNotFoundException')
    );
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const id = resolveExplicitPhysicalId(input, null);
    const listenerArn = input.properties['ListenerArn'];
    let rule: Rule | undefined;
    if (id !== undefined) {
      if (
        typeof listenerArn === 'string' &&
        listenerArn.startsWith('arn:') &&
        listenerArnOfRule(id) !== listenerArn
      ) {
        return null;
      }
      const found = await this.describeRule(id);
      if (found === undefined || found === RESOURCE_NOT_FOUND) return null;
      rule = found;
    } else {
      const priority = coerceCfnInteger(input.properties['Priority']);
      if (typeof listenerArn !== 'string' || !listenerArn || priority === undefined) return null;
      let marker: string | undefined;
      try {
        for (let page = 0; page < IMPORT_PAGE_LIMIT && rule === undefined; page++) {
          const out = await this.client().send(
            new DescribeRulesCommand({
              ListenerArn: listenerArn,
              ...(marker && { Marker: marker }),
            })
          );
          rule = out.Rules?.find((r) => r.Priority === String(priority));
          marker = out.NextMarker;
          if (!marker) break;
        }
      } catch (error) {
        if (errorNamed(error, 'ListenerNotFoundException')) return null;
        throw error;
      }
    }
    if (!rule?.RuleArn || rule.IsDefault === true) return null;
    return { physicalId: rule.RuleArn, attributes: { RuleArn: rule.RuleArn, IsDefault: false } };
  }
}
