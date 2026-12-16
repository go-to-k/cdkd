import {
  CreateRuleCommand,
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
import { awsEndpointOverrideActive } from '../../utils/aws-client-defaults.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { safeMsg } from '../../utils/display-safe.js';
import { cdkdRemedy } from '../../utils/pasteable-command.js';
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
import { recordedWithSkipped } from './lambda-emulator-qualified.js';

const TYPE = 'AWS::ElasticLoadBalancingV2::ListenerRule';
/** The most `DescribeRules` pages `import()` reads, following `NextMarker`, before giving up. */
const IMPORT_PAGE_LIMIT = 100;
type Bag = Record<string, unknown>;

/** What this provider uses of the ELBv2 provider: its client, tag diff and tag read. */
export type ListenerRuleElbv2Host = Pick<
  ELBv2Provider,
  'getClient' | 'applyTagDiff' | 'attachTags'
>;

/**
 * A listener rule ARN:
 * `arn:<partition>:elasticloadbalancing:<region>:<account>:listener-rule/<app|net|gwy>/<lb>/<lb-id>/<listener-id>/<rule-id>`.
 * Only the structure is checked, never the account's or the ids' spelling:
 * another emulator build may mint them otherwise, and the region is what an
 * update or delete compares with the client's.
 */
const RULE_ARN =
  /^(arn:[^:]+:elasticloadbalancing:([^:]+):[^:]*:)listener-rule\/((?:app|net|gwy)\/[^/]+\/[^/]+\/[^/]+)\/[^/]+$/;

/** The listener ARN a rule ARN names, or `undefined` for anything else. */
export function listenerArnOfRule(ruleArn: string): string | undefined {
  const match = RULE_ARN.exec(ruleArn);
  return match ? `${match[1]}listener/${match[3]}` : undefined;
}

/** The rule ARN's region, or `undefined` when it is not a rule ARN. */
function ruleArnRegion(ruleArn: string): string | undefined {
  const match = RULE_ARN.exec(ruleArn);
  return match ? canonicalizeRegion(match[2]!) : undefined;
}

/** ELBv2 limits a rule's priority to 1 - 50000. */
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

/** The predicate each optional or updatable key is read through, desired and previous alike. */
const READERS: Record<string, (value: unknown) => unknown> = {
  Priority: priorityOf,
  Actions: (v) => listOf(v, 'Actions', true),
  Conditions: (v) => listOf(v, 'Conditions', false),
  Transforms: (v) => (v == null ? undefined : listOf(v, 'Transforms', false)),
};

/** `Transforms` as `ModifyRule` sends it: a non-empty list, or nothing. */
function sentTransforms(value: unknown): Bag[] | undefined {
  return Array.isArray(value) && value.length > 0 ? (value as Bag[]) : undefined;
}

const isBag = (v: unknown): v is Bag => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * The action without its OIDC `ClientSecret`. The schema declares
 * each action's `AuthenticateOidcConfig.ClientSecret` write-only and AWS never
 * returns it, but AWS Emulator's `DescribeRules` does (1.0.1237): the
 * read-back keeps it out of state and of a revert's desired bag, as on AWS.
 */
function withoutOidcClientSecret(action: Bag): Bag {
  const oidc = action['AuthenticateOidcConfig'];
  if (!isBag(oidc) || !('ClientSecret' in oidc)) return action;
  const { ClientSecret: _secret, ...rest } = oidc;
  return { ...action, AuthenticateOidcConfig: rest };
}

/**
 * Whether the action is `authenticate-oidc` without a `ClientSecret` to send:
 * absent, not a string, or empty / whitespace only (which leaves the rule's
 * secret as empty as no secret at all).
 */
function oidcWithoutSecret(action: unknown): boolean {
  if (!isBag(action)) return false;
  const oidc = action['AuthenticateOidcConfig'];
  if (!isBag(oidc)) return false;
  const secret = oidc['ClientSecret'];
  return typeof secret !== 'string' || secret.trim() === '';
}

/** CloudFormation's legacy top-level `Values` per field, and the `*Config` member AWS reads it back as. */
const LEGACY_CONDITION_CONFIG: Readonly<Record<string, string>> = {
  'path-pattern': 'PathPatternConfig',
  'host-header': 'HostHeaderConfig',
  'http-request-method': 'HttpRequestMethodConfig',
  'source-ip': 'SourceIpConfig',
};

/**
 * One condition in one spelling for a comparison: a legacy `{Field, Values}`
 * becomes its `*Config` member, as ELBv2 reads it back, so a template still
 * declaring the legacy form compares equal to the read-back (whose `Values`
 * echo `conditionsToSend` drops). Anything else is kept.
 */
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
 * One action as a drift comparison side holds it: the OIDC `ClientSecret` and
 * `UseExistingClientSecret` left out (write-only: no read returns them), and
 * the `ForwardConfig` ELBv2 fills in for a declared `TargetGroupArn` (that one
 * group, weight 1 or none, stickiness off with no duration) left out, so a
 * template baseline and a read-back compare equal. Anything else is kept.
 */
function driftAction(action: unknown): unknown {
  if (!isBag(action)) return action;
  let out = action;
  const oidc = out['AuthenticateOidcConfig'];
  if (isBag(oidc) && ('UseExistingClientSecret' in oidc || 'ClientSecret' in oidc)) {
    const { UseExistingClientSecret: _existing, ClientSecret: _secret, ...kept } = oidc;
    out = { ...out, AuthenticateOidcConfig: kept };
  }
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

/**
 * `AWS::ElasticLoadBalancingV2::ListenerRule` on AWS Emulator only
 * (go-to-k/cdkd#8391). The emulator's Cloud Control accepts the type and
 * reports SUCCESS, but creates no rule on the listener. This provider does
 * what CloudFormation's handler does: `CreateRule` with the declared
 * actions, conditions, transforms and tags; on an update, `SetRulePriorities`
 * for a new `Priority`, `ModifyRule` for new actions, conditions or
 * transforms (a removed `Transforms` resets them) and `AddTags` /
 * `RemoveTags`; `DeleteRule` on delete. `ListenerArn` is create-only, so a
 * new listener is a replacement. `Ref` and `Fn::GetAtt RuleArn` are the rule
 * ARN (the physical id); `Fn::GetAtt IsDefault` is `false`. Real AWS keeps
 * the Cloud Control route.
 */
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

  constructor(elbv2: ListenerRuleElbv2Host) {
    this.elbv2 = elbv2;
  }

  private client(): ReturnType<ELBv2Provider['getClient']> {
    return this.elbv2.getClient();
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
   * The declared request. A malformed key is refused on the template path. A
   * state-borne bag (a rollback replay, `drift --revert`) cannot be fixed by
   * editing the template, so there a malformed key is warned about and left
   * out: an update leaves the rule's value as it is, and a create of a rule
   * without its required actions, conditions or priority is refused anyway
   * (ELBv2 rejects every such rule).
   */
  private read(
    logicalId: string,
    p: Bag,
    stateBorne: boolean,
    recordedListener?: string
  ): { listenerArn: string; values: Map<string, unknown>; skipped: string[] } {
    // An update reads the listener off the rule ARN when the bag has none (a
    // record written without the key): the rule cannot move, so it is the one.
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

  /**
   * The create's pre-flight. On a replay (a rollback re-creating the rule, a
   * delete-first one included) it also refuses an OIDC action without its
   * secret, so the refusal comes before the engine deletes anything.
   */
  refuseCreate(logicalId: string, _type: string, p: Bag, context?: CreateContext): void {
    const req = this.createRequest(logicalId, p, context?.replayingState === true);
    if (context?.replayingState === true) {
      this.refuseSecretlessOidc(logicalId, req.listenerArn, req.values.get('Actions') as Bag[]);
    }
  }

  /** The create's request: the required keys are refused on every path, the rest downgrade on a replay. */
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
      const out = await this.client().send(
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

  /**
   * Refuses (non-retryable) an id that is not a rule ARN, or a rule ARN of
   * another region than the client's: the call would miss it, and a not-found
   * there reads as deleted.
   */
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
    // go-to-k/cdkd#3994: a malformed Tags is refused before any write on the
    // template path; a state-borne one is warned about and left out (the rule
    // keeps its tags), before any write too.
    try {
      refuseMalformedDesiredTags(p['Tags'], TYPE, logicalId);
    } catch (error) {
      if (!stateBorne) throw error;
      req.skipped.push('Tags');
      this.logger.warn(
        safeMsg`${logicalId}: the recorded Tags are unusable (${describeAwsFailure(error).detail}), so they are left out and the rule keeps its tags.`
      );
    }
    // `ListenerArn` is create-only: the engine plans a new listener as a
    // replacement, so a template naming another listener than the one the
    // rule ARN names cannot be applied here. Compared with the rule ARN, not
    // the record, which may hold another spelling of the same listener.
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
    // A key an earlier failed update left unsettled is re-sent: AWS may hold
    // either side (UpdateContext.unsettledProperties). On a template-path
    // update the engine names the changed keys (`changedProperties`), decided
    // on the as-written bags: the record keeps a secret as its reference, so
    // comparing it with the resolved bag would re-send an unchanged action.
    // The rollback and revert arms set none and compare the two bags here.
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
        // Removals stay scoped to the record's keys, so a tag another owner
        // set is never removed. Tags an earlier failed update left unsettled
        // are all put again, as AWS may hold either side: the record's side
        // then holds only the keys the template drops, so the one diff
        // removes those and puts every desired tag. A malformed record is
        // passed as it is, so the diff stays add-only (#3994).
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
      };
    } catch (error) {
      throw this.wrapCallError('update', context, error, logicalId, physicalId);
    }
  }

  /**
   * Refuses (non-retryable), before any write, a state-borne create or update
   * (a rollback replay, `drift --revert`) that would send an
   * `authenticate-oidc` action without a `ClientSecret`. No read returns the
   * secret, and AWS Emulator accepts such an action (`UseExistingClientSecret`
   * or not) while leaving the rule's secret empty (measured, 1.0.1237), so
   * cdkd cannot prove the update keeps the secret (`specs/tla/rule-revert`).
   * The template path sends what it declares.
   */
  private refuseSecretlessOidc(logicalId: string, physicalId: string, actions: Bag[]): void {
    if (!actions.some(oidcWithoutSecret)) return;
    throw markNonRetryable(
      new ProvisioningError(
        safeMsg`${logicalId}: an authenticate-oidc action would be sent without its client secret, and cdkd cannot prove AWS Emulator still holds it (no read returns it, and the emulator accepts the update and leaves the secret empty), so nothing was changed. Deploy the stack from a template whose action declares the ClientSecret and differs from the recorded one, so the deploy sends it; or run ${cdkdRemedy('cdkd drift', '--accept')} to keep the rule as it is.`,
        TYPE,
        logicalId,
        physicalId
      )
    );
  }

  /**
   * What the rule still holds for each skipped key: the previous record's
   * value when it is usable, else the live reading; an absent previous drops
   * the key.
   */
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

  /** `DeleteRule`; a rule already gone is deleted. */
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

  /**
   * Both comparison sides with the actions' write-only OIDC secret and the
   * `ForwardConfig` ELBv2 fills in left out (`driftAction`), and each
   * condition's read-back `Values` echo dropped (`conditionsToSend`), so a
   * template baseline and the read-back of the same rule compare equal. The
   * comparator never walks into a list, so no unknown path can name these.
   */
  canonicalizeDriftProperties(resourceType: string, properties: Bag): Bag {
    return this.canonicalRule(resourceType, properties);
  }

  /**
   * The proof after a successful update that a key an earlier failure left
   * unsettled settled: the same folds as drift. The OIDC secret leaves both
   * sides: the read-back never holds it, so keeping it would never settle a
   * re-send that succeeded and would re-send the action on every deploy. It
   * runs only after the update sent the declared action; a failed update is
   * never proven, so its mark stays and the next deploy re-sends.
   */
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

  /**
   * A rule with no transforms reads back without the key, and `update()`
   * resets them on removal: an out-of-band addition is drift that
   * `drift --revert` removes, while the template declares none.
   */
  getDriftAbsentMeansDefaultKeys(_type: string, properties: Bag): readonly string[] {
    return properties['Transforms'] == null ? ['Transforms'] : [];
  }

  /** The one rule, by its ARN; `undefined` when the id is not a rule ARN. */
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

  /**
   * The rule. `ListenerArn` (write-only: no read returns it) is the listener
   * the rule ARN names; `Transforms` is reported when the rule has some or
   * the record declares it; `Tags` always.
   */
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

  /** go-to-k/cdkd#7977: the rule, read by its ARN in the stack's region. */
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

  /**
   * Adopts a rule named by its ARN (`--resource`), when it is on the
   * template's `ListenerArn` (when that is a string), or the template's
   * `ListenerArn` rule of the declared `Priority`, read page by page. A
   * listener's default rule is never adopted: no template declares it.
   */
  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const id = resolveExplicitPhysicalId(input, null);
    const listenerArn = input.properties['ListenerArn'];
    let rule: Rule | undefined;
    if (id !== undefined) {
      // Only a concrete listener ARN is compared: an unresolved reference
      // names nothing to compare with.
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
