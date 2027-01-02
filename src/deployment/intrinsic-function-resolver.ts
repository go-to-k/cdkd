import {
  consumptionDepth,
  consumptionScopeOpenFor,
  withConsumptionScope,
} from './secret-redaction/consumed-references.js';
import { declaresNoEcho } from './noecho-declared.js';
import { recordDerivedSecretText } from './secret-redaction/derived-secret-leaves.js';
import { dispatchedIntrinsicKeyOf } from './secret-redaction/dispatched-intrinsic.js';
import { GetParameterCommand } from '@aws-sdk/client-ssm';
import {
  displayScopeOpenFor,
  innermostCrossStackReadTainted,
  recordTaintedCrossStackValue,
  withDisplayScope,
} from './intrinsic-resolver/display-taint.js';
import {
  parameterKeepsReferenceText,
  resolveHeldReferences,
} from './intrinsic-resolver/held-references.js';
import { getLogger } from '../utils/logger.js';
import { displayIdent } from '../utils/display-safe.js';
import { readSsmBatches, type SsmReads } from './intrinsic-resolver/ssm-batch-reads.js';
import { removedSsmReason, type SsmWriteLookup } from './intrinsic-resolver/previewed-ssm.js';
import { canonicalizeRegion, sameRegion } from '../utils/aws-partition.js';
import { withSharedDrainBudget } from './drain-budget.js';
import { SECRET_MASK, crossStackSourceKey } from './secret-redaction.js';
import { nestedOutputReadOf } from './intrinsic-resolver/cross-stack/attribute-read.js';
import { crossStackReadResolutionOf } from './intrinsic-resolver/cross-stack/read-resolutions.js';
import { markNonRetryable } from './retryable-errors.js';
import {
  type ResolverContext,
  AWS_NO_VALUE,
  detectUnknownIntrinsicKey,
  buildUnknownIntrinsicError,
  DRAIN_AFTER_REJECTION_MS,
  concurrentDrainCap,
  allSettledKeepingFirstRejection,
  coerceParameterTypedValue,
} from './intrinsic-resolver/support.js';
import { resolveGetAtt } from './intrinsic-resolver/getatt.js';
import { resolveImportValue } from './intrinsic-resolver/cross-stack.js';
import { CfnFallbackCache } from './intrinsic-resolver/cfn-fallback.js';
import { resolveGetStackOutput } from './intrinsic-resolver/stack-output.js';
import {
  DynamicReferenceCache,
  resolveTemplateLeafReferences,
} from './intrinsic-resolver/dynamic-refs.js';
import {
  resolveJoin,
  resolveSelect,
  resolveSplit,
  wholeReferenceSpans,
} from './intrinsic-resolver/string-functions.js';
import { resolveSub } from './intrinsic-resolver/sub.js';
import {
  resolveAnd,
  resolveBase64,
  resolveCidr,
  resolveConditionReference,
  resolveEquals,
  resolveFindInMap,
  resolveGetAZs,
  resolveIf,
  resolveNot,
  resolveOr,
} from './intrinsic-resolver/functions.js';
import { recordLeafResolution, regionLogText } from './intrinsic-resolver/masking.js';
import { displayMasked, logRender } from './intrinsic-resolver/masking-display.js';
import {
  evaluateConditions as evaluateTemplateConditions,
  resolveKeyUnit,
  resolveParameters as resolveTemplateParameters,
} from './intrinsic-resolver/params-conditions.js';
import { recordDroppedArrayElementsIn } from './intrinsic-resolver/parameter-secrets.js';
import { givenNumberText } from './intrinsic-resolver/number-text.js';
import { resolveRef } from './intrinsic-resolver/refs.js';
import { ResolverClients } from './intrinsic-resolver/clients.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import type {
  CdkCrossAccountRefVerdict,
  ProducerLookup,
} from './intrinsic-resolver/cdk-cross-account-ref.js';
export {
  AWS_NO_VALUE,
  isStalePlaceholderArnAttribute,
  type RefStateLookup,
  type RefStateLookupOptions,
  refStateLookupFromResource,
  glueTableRefFromPhysicalId,
  cfnRefValueFromPhysicalId,
  lacksRecordedTableArn,
  lacksRecordedRefArn,
  carriesDynamicReference,
  type AbandonedResolution,
  DYNAMIC_REFERENCE_PREFIX,
  carriesFetchableDynamicReference,
  NAMELESS_DYNAMIC_REFERENCE_MARKERS,
  isNamelessDynamicReferenceError,
  type RedactedAttributeRead,
  type ResolverContext,
  type AwsAccountInfo,
  dynamicReferenceRetryDelays,
  concurrentDrainCap,
  isClientSafeRegion,
  getAccountInfo,
  isImpossibleEmptyStoredAttribute,
  resetAccountInfoCache,
  embedsAccountId,
  type ParameterDefinition,
  isUnboundTemplateParameter,
  parameterTypeMayLoseSecretIdentity,
  coerceParameterTypedValue,
} from './intrinsic-resolver/support.js';

export interface IntrinsicFunctionResolverOptions {
  strictGetAtt?: boolean;
  cfnFallback?: boolean;
  producerLookup?: ProducerLookup;
  consumerAccount?: string;
  /** Log nothing: for a pass whose results are never shown. */
  quiet?: boolean;
  /** Only for a preview: what an earlier stack of the run leaves in an SSM parameter. */
  previewedSsm?: SsmWriteLookup;
  /** Told of each read that fails once an earlier stack of the run has deployed. */
  onRemovedRead?: (reason: string) => void;
}

export class IntrinsicFunctionResolver {
  /** @internal */
  logger = getLogger().child('IntrinsicFunctionResolver');
  /** @internal */
  readonly resolverRegion: string;
  /** @internal */
  readonly explicitRegion: string | undefined;
  /**
   * The AWS clients this resolver builds for itself and their caches
   * (`regionScopedClients`, `serviceDiscoveryClients`, `cfnClients`; issues
   * #1957, #1994, #1697). Created once in the constructor and never replaced,
   * so every cache lives exactly as long as this resolver, as the fields it
   * replaces did.
   * @internal
   */
  readonly clients: ResolverClients;
  /**
   * The CloudFormation fallback for cross-stack references (issue #1697) and
   * its two memos (`cfnExportsPromises`, `cfnStackOutputsCache`). Created once
   * in the constructor and never replaced, like {@link clients}.
   * @internal
   */
  readonly cfnFallbackCache: CfnFallbackCache;
  /**
   * One resolver per producer region, so foreign values never enter this resolver's region-blind
   * value cache.
   */
  private readonly producerRegionResolvers = new Map<string, IntrinsicFunctionResolver>();
  /** Guests never write the process-global secret-verdict store: its key has no region. */
  /** @internal */
  producerRegionGuest = false;

  /**
   * Masked text for logging a guest's region, which a template can assemble around a secret;
   * display only.
   */
  /** @internal */
  explicitRegionLogText: string | undefined;
  /** @internal */
  readonly strictGetAtt: boolean;
  /** @internal */
  readonly cfnFallback: boolean;
  /** @internal */
  readonly producerLookup: ProducerLookup | undefined;
  /** @internal */
  readonly consumerAccount: string | undefined;
  /** @internal */
  readonly previewedSsm: SsmWriteLookup | undefined;
  /** @internal */
  readonly onRemovedRead: ((reason: string) => void) | undefined;
  /** @internal */
  readonly cdkCrossAccountRefVerdicts = new Map<string, CdkCrossAccountRefVerdict>();
  /** Reset at deploy start and again before provisioning, or diff-phase fallbacks count twice. */
  /** @internal */
  physicalIdFallbackCount = 0;

  /**
   * The dynamic-reference value cache (`cachedDynamicReferences`, issues
   * #1933, #3660) and the warned-once set for anomalous SSM `Type`s
   * (`warnedUnrecognizedSsmTypes`). Created once in the constructor and never
   * replaced or cleared, like {@link clients}; a producer-region guest is its
   * own resolver and builds its own.
   * @internal
   */
  readonly dynamicReferenceCache: DynamicReferenceCache;

  constructor(region?: string, options?: IntrinsicFunctionResolverOptions) {
    if (options?.quiet === true) {
      const silent = { value: () => undefined };
      this.logger = Object.create(this.logger, {
        debug: silent,
        info: silent,
        warn: silent,
      }) as ReturnType<ReturnType<typeof getLogger>['child']>;
    }
    this.resolverRegion = region || process.env['AWS_REGION'] || 'us-east-1';
    this.explicitRegion = region || undefined;
    this.strictGetAtt = options?.strictGetAtt ?? false;
    this.cfnFallback = options?.cfnFallback ?? true;
    this.producerLookup = options?.producerLookup;
    this.consumerAccount = options?.consumerAccount;
    this.previewedSsm = options?.previewedSsm;
    this.onRemovedRead = options?.onRemovedRead;
    // `explicitRegionLogText` and `logger` change after construction, so read them live.
    this.clients = new ResolverClients({
      explicitRegion: this.explicitRegion,
      explicitRegionLogText: () => this.explicitRegionLogText,
      logger: () => this.logger,
    });
    this.cfnFallbackCache = new CfnFallbackCache({
      clients: this.clients,
      resolverRegion: this.resolverRegion,
      logger: () => this.logger,
      resolver: this,
    });
    this.dynamicReferenceCache = new DynamicReferenceCache();
  }

  getPhysicalIdFallbackCount(): number {
    return this.physicalIdFallbackCount;
  }

  resetPhysicalIdFallbackCount(): void {
    this.physicalIdFallbackCount = 0;
  }

  /**
   * Resolve an SSM Parameter Store path to its actual value.
   * Used for parameters with type AWS::SSM::Parameter::Value<...>.
   * @internal
   */
  async resolveSSMParameter(
    parameterName: string
  ): Promise<{ value: string; type: string | undefined }> {
    const previewed = this.previewedSsm?.(parameterName, true);
    if (previewed?.kind === 'known') {
      return { value: previewed.value, type: 'String' };
    }
    if (previewed?.kind === 'removed') {
      throw markNonRetryable(
        new Error(removedSsmReason(displayIdent(parameterName), previewed.writerStack))
      );
    }
    const client = this.clients.clientsForRegion(this.explicitRegion).ssm;
    const response = await client.send(new GetParameterCommand({ Name: parameterName }));
    return { value: response.Parameter?.Value ?? '', type: response.Parameter?.Type };
  }

  /** Reads many names at once; a name this run writes is left to `resolveSSMParameter`. */
  async readSsmParameters(names: Iterable<string>): Promise<SsmReads> {
    const live = [...names].filter((name) => this.previewedSsm?.(name, true) === undefined);
    return live.length < 2
      ? new Map()
      : readSsmBatches(this.clients.clientsForRegion(this.explicitRegion).ssm, live);
  }

  /**
   * Coerce parameter value to the correct type based on parameter definition
   * @internal
   */
  coerceParameterValue(value: string, type: string): unknown {
    return coerceParameterTypedValue(value, type);
  }

  async resolve(value: unknown, context: ResolverContext): Promise<unknown> {
    const resolved = await withSharedDrainBudget(() => this.resolveValue(value, context));
    return context.publishes === true
      ? (givenNumberText(context, value, resolved) ?? resolved)
      : resolved;
  }

  /** @internal */
  warnAbandonedParts(pending: number): void {
    const capSeconds = (concurrentDrainCap.ms ?? DRAIN_AFTER_REJECTION_MS) / 1000;
    const parts = pending === 1 ? '1 concurrent part was' : `${pending} concurrent parts were`;
    this.logger.warn(
      `A resolution failed while ${parts} still running, and cdkd stopped waiting ` +
        `because the wait after a failure (capped at ${capSeconds}s) was used up. ` +
        'A secret such a part resolves from now on is still recorded, but only what ' +
        'runs after it arrives can mask it: output already printed or saved is not revisited.'
    );
  }

  private recordCrossStackReadSpan(
    context: ResolverContext,
    source: Record<string, unknown>,
    value: unknown,
    crossStack = false
  ): unknown {
    if (crossStack && innermostCrossStackReadTainted()) {
      recordTaintedCrossStackValue(context, value);
    }
    if (typeof value === 'string') {
      const secrets = context.recordedSecretValues;
      const key = crossStack ? crossStackSourceKey(source) : undefined;
      const read = !crossStack
        ? nestedOutputReadOf(context, source, value)
        : key !== undefined && secrets !== undefined
          ? crossStackReadResolutionOf(secrets, key, value)
          : undefined;
      recordLeafResolution(this, context, source, {
        input: read?.input ?? value,
        output: value,
        substitutions: read?.substitutions ?? [],
        complete: read?.complete ?? true,
        parameterSpans: wholeReferenceSpans(source, value),
      });
    }
    return value;
  }

  /** @internal */
  async resolveValue(value: unknown, context: ResolverContext): Promise<unknown> {
    if (
      context.recordedSecretValues !== undefined &&
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      isIntrinsicCallShape(value) &&
      !consumptionScopeOpenFor(value)
    ) {
      const secrets = context.recordedSecretValues;
      const outermost = consumptionDepth() === 0;
      return withConsumptionScope(value, async () => {
        const resolved = await this.resolveValue(value, context);
        recordDerivedSecretText(
          value,
          resolved,
          secrets,
          outermost,
          () => noEchoParameterValues(context),
          context.template,
          () => publicParameterValues(context)
        );
        return resolved;
      });
    }
    if (
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      isIntrinsicCallShape(value) &&
      !displayScopeOpenFor(value)
    ) {
      const scoped = withDisplayScope(value, context, () => this.resolveValue(value, context));
      if (scoped !== undefined) return scoped;
    }
    if (typeof value !== 'object' || value === null) {
      if (typeof value === 'string' && value.includes('{{resolve:')) {
        return await resolveTemplateLeafReferences(this, value, context);
      }
      return value;
    }

    if (Array.isArray(value)) {
      const resolved = await allSettledKeepingFirstRejection(
        () => value.map((v) => this.resolveValue(v, context)),
        (pending) => this.warnAbandonedParts(pending)
      );
      const kept = resolved.filter((v) => v !== AWS_NO_VALUE);
      if (kept.length !== resolved.length) {
        const dropped: number[] = [];
        resolved.forEach((v, i) => {
          if (v === AWS_NO_VALUE) dropped.push(i);
        });
        recordDroppedArrayElementsIn(context, value, dropped);
      }
      return kept;
    }

    const obj = value as Record<string, unknown>;

    if ('Ref' in obj) {
      const logicalId = obj['Ref'] as string;
      let fromParameter = false;
      const value = await resolveRef(this, logicalId, context, () => {
        fromParameter = true;
      });
      if (!fromParameter) return value;
      const resolved =
        parameterKeepsReferenceText(context.template, logicalId) ||
        context.heldNoEcho?.own.has(logicalId)
          ? value
          : await resolveHeldReferences(this, value, context, obj);
      if (typeof value === 'string' && resolved === value) {
        recordLeafResolution(this, context, obj, {
          input: value,
          output: value,
          substitutions: [],
          complete: true,
          parameterSpans: wholeReferenceSpans({ Ref: logicalId }, value),
        });
      }
      return resolved;
    }

    if ('Fn::GetAtt' in obj) {
      return this.recordCrossStackReadSpan(
        context,
        obj,
        await resolveGetAtt(this, obj['Fn::GetAtt'] as [string, unknown] | string, context)
      );
    }

    if ('Fn::Join' in obj) {
      return await resolveJoin(this, obj['Fn::Join'] as [string, unknown], context, obj);
    }

    if ('Fn::Sub' in obj) {
      return await resolveSub(
        this,
        obj['Fn::Sub'] as string | [string, Record<string, unknown>],
        context,
        obj
      );
    }

    if ('Fn::Select' in obj) {
      return await resolveSelect(this, obj['Fn::Select'], context, obj);
    }

    if ('Fn::Split' in obj) {
      return await resolveSplit(this, obj['Fn::Split'] as [string, unknown], context, obj);
    }

    if ('Fn::If' in obj) {
      return await resolveIf(this, obj['Fn::If'] as [string, unknown, unknown], context, obj);
    }

    if ('Fn::Equals' in obj) {
      return await resolveEquals(this, obj['Fn::Equals'] as [unknown, unknown], context);
    }

    // Gate on conditionResolver: elsewhere `{Condition: "x"}` is a plain property named Condition.
    if (
      context.conditionResolver &&
      'Condition' in obj &&
      Object.keys(obj).length === 1 &&
      typeof obj['Condition'] === 'string'
    ) {
      return await resolveConditionReference(this, obj['Condition'], context);
    }

    if ('Fn::And' in obj) {
      return await resolveAnd(this, obj['Fn::And'] as unknown[], context);
    }

    if ('Fn::Or' in obj) {
      return await resolveOr(this, obj['Fn::Or'] as unknown[], context);
    }

    if ('Fn::Not' in obj) {
      return await resolveNot(this, obj['Fn::Not'] as [unknown], context);
    }

    if ('Fn::ImportValue' in obj) {
      return this.recordCrossStackReadSpan(
        context,
        obj,
        await resolveImportValue(this, obj['Fn::ImportValue'], context),
        true
      );
    }

    if ('Fn::GetStackOutput' in obj) {
      return this.recordCrossStackReadSpan(
        context,
        obj,
        await resolveGetStackOutput(this, obj['Fn::GetStackOutput'], context),
        true
      );
    }

    if ('Fn::FindInMap' in obj) {
      return await resolveFindInMap(
        this,
        obj['Fn::FindInMap'] as [unknown, unknown, unknown] | [unknown, unknown, unknown, unknown],
        context,
        obj
      );
    }

    if ('Fn::Base64' in obj) {
      return await resolveBase64(this, obj['Fn::Base64'], context);
    }

    if ('Fn::GetAZs' in obj) {
      return await resolveGetAZs(this, obj['Fn::GetAZs'], context);
    }

    if ('Fn::Cidr' in obj) {
      return await resolveCidr(this, obj['Fn::Cidr'] as [unknown, unknown, unknown], context);
    }

    const unknownIntrinsicKey = detectUnknownIntrinsicKey(obj);
    if (unknownIntrinsicKey !== undefined) {
      throw markNonRetryable(buildUnknownIntrinsicError(unknownIntrinsicKey));
    }

    // Define `__proto__` keys with defineProperty; no null-prototype object, since callers
    // String() these values.
    const resolved: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(obj)) {
      const resolvedVal =
        context.abandonedResolutions === undefined
          ? await this.resolveValue(val, context)
          : await resolveKeyUnit(this, key, val, context, context.abandonedResolutions);
      if (resolvedVal !== AWS_NO_VALUE) {
        if (key === '__proto__') {
          Object.defineProperty(resolved, key, {
            value: resolvedVal,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        } else {
          resolved[key] = resolvedVal;
        }
      } else {
        this.logger.debug(
          `Property ${logRender(this, key, context)} resolved to AWS::NoValue, omitting from object`
        );
      }
    }
    return resolved;
  }

  resolverForRecordedRegion(region: string): IntrinsicFunctionResolver {
    return this.resolverForProducerRegion(region);
  }

  /** @internal */
  resolverForProducerRegion(
    producerRegion: string | undefined,
    context?: ResolverContext,
    producerRegionLogText?: string
  ): IntrinsicFunctionResolver {
    if (!producerRegion) return this;
    const target = canonicalizeRegion(producerRegion);
    if (sameRegion(target, this.explicitRegion)) return this;

    const regionText =
      producerRegionLogText !== undefined
        ? canonicalizeRegion(producerRegionLogText)
        : regionLogText(this, producerRegion, context);
    // Use displayMasked, not bare mask/strip: the text is printed again and also needs
    // displaySafe.
    const guestRegionText = displayMasked(this, regionText, context);

    const cached = this.producerRegionResolvers.get(target);
    if (cached) {
      if (cached.explicitRegionLogText !== guestRegionText) {
        cached.explicitRegionLogText = SECRET_MASK;
      }
      return cached;
    }

    const scoped = new IntrinsicFunctionResolver(target, {
      strictGetAtt: this.strictGetAtt,
      cfnFallback: this.cfnFallback,
    });
    scoped.producerRegionGuest = true;
    scoped.explicitRegionLogText = guestRegionText;
    this.producerRegionResolvers.set(target, scoped);
    this.logger.debug(`Using a producer-region resolver for ${guestRegionText}`);
    return scoped;
  }

  resolveParameters(
    template: CloudFormationTemplate,
    userParameters?: Record<string, string>,
    options?: Parameters<typeof resolveTemplateParameters>[3]
  ): Promise<Record<string, unknown>> {
    return resolveTemplateParameters(this, template, userParameters, options);
  }

  evaluateConditions(context: ResolverContext): Promise<Record<string, boolean>> {
    return evaluateTemplateConditions(this, context);
  }
}

function noEchoParameterValues(context: ResolverContext): Map<string, string[]> {
  const memo = noEchoValuesMemo.get(context);
  if (memo !== undefined && memo.parameters === context.parameters) return memo.values;
  const values = computeNoEchoParameterValues(context);
  noEchoValuesMemo.set(context, { parameters: context.parameters, values });
  return values;
}

const noEchoValuesMemo = new WeakMap<
  ResolverContext,
  { parameters: ResolverContext['parameters']; values: Map<string, string[]> }
>();

function publicParameterValues(context: ResolverContext): readonly string[] {
  // Test secrets at call time, not in the memo: a later-recorded secret may equal a candidate.
  const secrets = context.recordedSecretValues;
  const candidates = publicParameterCandidates(context);
  return secrets === undefined ? candidates : candidates.filter((value) => !secrets.has(value));
}

function publicParameterCandidates(context: ResolverContext): readonly string[] {
  const memo = publicValuesMemo.get(context);
  if (memo !== undefined && memo.parameters === context.parameters) return memo.values;
  const values: string[] = [];
  const declared = context.template?.Parameters;
  if (context.inheritedSecrets === undefined && declared !== null && typeof declared === 'object') {
    for (const [name, definition] of Object.entries(declared)) {
      if (declaresNoEcho(definition)) continue;
      const parameters = context.parameters;
      const bound =
        parameters !== undefined && Object.hasOwn(parameters, name) ? parameters[name] : undefined;
      for (const value of Array.isArray(bound) ? bound : [bound]) {
        if (typeof value !== 'string' || value === '') continue;
        values.push(value);
      }
    }
  }
  publicValuesMemo.set(context, { parameters: context.parameters, values });
  return values;
}

const publicValuesMemo = new WeakMap<
  ResolverContext,
  { parameters: ResolverContext['parameters']; values: readonly string[] }
>();

function computeNoEchoParameterValues(context: ResolverContext): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const declared = context.template?.Parameters;
  if (declared === null || typeof declared !== 'object') return out;
  for (const [name, definition] of Object.entries(declared)) {
    if (!declaresNoEcho(definition)) continue;
    const parameters = context.parameters;
    const bound =
      parameters !== undefined && Object.hasOwn(parameters, name) ? parameters[name] : undefined;
    const values = (Array.isArray(bound) ? bound : [bound]).filter(
      (v): v is string => typeof v === 'string' && v !== ''
    );
    if (values.length > 0) out.set(name, values);
  }
  return out;
}

function isIntrinsicCallShape(value: object): boolean {
  return dispatchedIntrinsicKeyOf(value) !== undefined;
}
