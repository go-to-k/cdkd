import { warnOfRefusal } from '../../../utils/log-warning-sink.js';
import { invalidGetAttAttributeNames } from '../../../analyzer/getatt-attribute-names.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { boundParameterText, isSsmParameterType } from '../../../utils/parameter-types.js';
import { type Padding, paddedBindingsOf } from '../../../deployment/untrimmed-bindings.js';
import { displayIdent, displayStackName, safeMsg } from '../../../utils/display-safe.js';
import { nullPrototypeRecord } from '../../../utils/own-keys.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { StackState } from '../../../types/state.js';
import { TemplateParser } from '../../../analyzer/template-parser.js';
import {
  IntrinsicFunctionResolver,
  carriesDynamicReference,
  parameterTypeMayLoseSecretIdentity,
  coerceParameterTypedValue,
} from '../../../deployment/intrinsic-function-resolver.js';
import {
  DYNAMIC_REFERENCE_TOKEN_SCAN,
  isSingleDynamicReferenceToken,
  printingCorpusOf,
  type RecordedSecretValues,
} from '../../../deployment/secret-redaction.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import type { StaleAttributeHealer } from '../../../deployment/stale-attribute-heal.js';
import {
  conditionFingerprint,
  conditionInputsFrom,
  parentSuppliedValues,
  readRecordedConditionVerdicts,
} from '../../../deployment/condition-verdicts.js';
import { collectReferencedParameterNames } from '../../../deployment/intrinsic-resolver/support.js';
import { logger } from './logger.js';
import { STABLE_PSEUDO_PARAMETERS } from './trust.js';
import { previewBindingRefusals } from './binding-refusals.js';
import { SSM_VALUE_PARAMETER_PREFIX, type MayWriteSsm } from './run-written-ssm.js';
import { isMarkedNonRetryable } from '../../../deployment/retryable-errors.js';
import { holdsMaskLeaf } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { stackIdTailOf } from '../../../state/stack-id-tail.js';
import { isNestedRecordName } from '../../../state/nested-stack-name.js';
import {
  isSelectIndexRefusal,
  isSelectOutOfBounds,
  isSubValueRefusal,
} from '../../../deployment/intrinsic-resolver/string-functions.js';
import {
  conditionSectionRefusal,
  isConditionSectionRefusal,
} from '../../../deployment/intrinsic-resolver/condition-section-refusals.js';

export function collectRefTargets(value: unknown, refs: Set<string>): void {
  if (Array.isArray(value)) {
    for (const element of value) collectRefTargets(element, refs);
    return;
  }
  if (!value || typeof value !== 'object') return;
  const obj = value as Record<string, unknown>;
  if (typeof obj['Ref'] === 'string') refs.add(obj['Ref']);
  for (const nested of Object.values(obj)) collectRefTargets(nested, refs);
}

/** The text of every `Fn::Sub` in `value`. */
function substitutionText(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  return Object.entries(value)
    .map(([key, nested]) =>
      key === 'Fn::Sub' ? (JSON.stringify(nested) ?? '') : substitutionText(nested)
    )
    .join('\n');
}

function collectConditionTargets(value: unknown, names: Set<string>): void {
  if (Array.isArray(value)) {
    for (const element of value) collectConditionTargets(element, names);
    return;
  }
  if (!value || typeof value !== 'object') return;
  const obj = value as Record<string, unknown>;
  if (typeof obj['Condition'] === 'string') names.add(obj['Condition']);
  for (const nested of Object.values(obj)) collectConditionTargets(nested, names);
}

/**
 * Include transitive `{Condition: X}` deps: the evaluator reads a condition missing from its map
 * as FALSE, which prunes.
 */
export function unknownConditionNames(
  template: CloudFormationTemplate,
  unknownParameterNames: ReadonlySet<string>
): Set<string> {
  const unknown = new Set<string>();
  const definitions = template.Conditions;
  if (!definitions || typeof definitions !== 'object') return unknown;
  if (unknownParameterNames.size === 0) return unknown;

  // A fixpoint, not a memoized DFS: with reference cycles, a memo makes the answer depend on
  // declaration order.
  const parser = new TemplateParser();
  const conditionRefsOf = new Map<string, Set<string>>();
  for (const [name, definition] of Object.entries(definitions as Record<string, unknown>)) {
    const parameterRefs = new Set<string>();
    collectRefTargets(definition, parameterRefs);
    for (const ref of parser.extractReferences(definition)) parameterRefs.add(ref);
    // The parser skips a pseudo parameter inside an `Fn::Sub`.
    const text = substitutionText(definition);
    const readsUnknown = [...unknownParameterNames].some(
      (ref) => parameterRefs.has(ref) || (ref.startsWith('AWS::') && text.includes(`\${${ref}}`))
    );
    if (readsUnknown) unknown.add(name);
    const conditionRefs = new Set<string>();
    collectConditionTargets(definition, conditionRefs);
    conditionRefsOf.set(name, conditionRefs);
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const [name, conditionRefs] of conditionRefsOf) {
      if (unknown.has(name)) continue;
      if ([...conditionRefs].some((ref) => unknown.has(ref))) {
        unknown.add(name);
        grew = true;
      }
    }
  }
  return unknown;
}

/** An `Fn::If` on such a condition is previewed as unknown; a whole resource or output cannot be. */
export function warnMovedConditions(
  template: CloudFormationTemplate,
  conditions: ReadonlySet<string>,
  stackName: string
): void {
  const gated = gatedOn(template, conditions);
  if (gated.length === 0) return;
  logger.warn(
    safeMsg`Stack ${displayStackName(stackName)}: ${gated.map((name) => displayIdent(name)).join(', ')} depend on a condition over a value the parent stack's deploy changes. This diff decides the condition on the current value, so the deploy may create or delete them.`
  );
}

/**
 * An earlier cdkd handed such a parameter the reference's text, so the deployed resources follow
 * a comparison of that text. The diff reads no secret, so it cannot say which way it turns.
 */
export function warnConditionsOverResolvedText(
  template: CloudFormationTemplate,
  undecided: readonly string[],
  parameters: readonly string[],
  stackName: string
): void {
  if (parameters.length === 0) return;
  const reading = unknownConditionNames(template, new Set(parameters));
  const gated = gatedOn(template, new Set(undecided.filter((name) => reading.has(name))));
  if (gated.length === 0) return;
  logger.warn(
    safeMsg`Stack ${displayStackName(stackName)}: ${gated.map((name) => displayIdent(name)).join(', ')} depend on a condition over a parameter that receives a secret or a hidden (NoEcho) value. An earlier cdkd compared the text of the {{resolve:...}} reference there; the deploy compares the value, as CloudFormation does, so it may create or delete them. This diff does not read the value and shows no such change.`
  );
}

function gatedOn(template: CloudFormationTemplate, conditions: ReadonlySet<string>): string[] {
  return [...Object.entries(template.Resources ?? {}), ...Object.entries(template.Outputs ?? {})]
    .filter(([, entry]) => {
      const condition = (entry as { Condition?: unknown } | undefined)?.Condition;
      return typeof condition === 'string' && conditions.has(condition);
    })
    .map(([name]) => name);
}

/**
 * Must match state's shape (list types hold an array of `{{resolve:}}` strings); ask the real
 * coercion, not the type name.
 */
/** @internal */
export function tokenValueForComparison(token: unknown, declaredType: string | undefined): unknown {
  if (typeof token !== 'string' || declaredType === undefined) return token;
  const coerced = coerceParameterTypedValue(token, declaredType);
  if (coerced === token) return token;
  if (typeof coerced === 'string') return coerced;
  if (!Array.isArray(coerced)) return token;
  if (!coerced.every((element) => typeof element === 'string')) return token;
  return coerced;
}

export async function bindParametersAndConditions({
  template,
  parameters,
  stackName,
  resolvedStackName,
  stateBackend,
  currentState,
  intrinsicResolver,
  inheritedForResolver,
  inheritedSecrets,
  hiddenParameters,
  parentUnresolvedParameters,
  attributeHealer,
  deployBinds,
  mayWriteSsm,
  asGiven,
  reuse,
}: {
  template: CloudFormationTemplate;
  parameters: Record<string, unknown> | undefined;
  stackName: string;
  resolvedStackName: () => Promise<string>;
  stateBackend: S3StateBackend;
  currentState: StackState;
  intrinsicResolver: IntrinsicFunctionResolver;
  inheritedForResolver: RecordedSecretValues | undefined;
  inheritedSecrets: RecordedSecretValues | undefined;
  hiddenParameters: ReadonlySet<string> | undefined;
  parentUnresolvedParameters: ReadonlySet<string> | undefined;
  attributeHealer: StaleAttributeHealer | undefined;
  /** False where the deploy runs no engine for this stack, so its refusals never surface. */
  deployBinds: boolean;
  mayWriteSsm: MayWriteSsm | undefined;
  /** Binds each text untrimmed, as every cdkd before #9422 did. */
  asGiven?: true;
  /** What a trimmed binding of this stack gave, but for `except`: read no Parameter Store again. */
  reuse?: {
    values: Record<string, unknown>;
    padding: ReadonlyMap<string, Padding>;
    except: ReadonlySet<string>;
    unbound: ReadonlySet<string>;
  };
}) {
  const refusals: string[] = [];
  /** Whether the binding trimmed a text, and where. */
  let padded = false;
  const padding = new Map<string, Padding>();
  let mergedParameters: Record<string, unknown> | undefined = parameters;
  const unboundParameterNames = new Set<string>();
  // A `{{resolve:...}}` token is not the deployed value: it must not be type-coerced or used to
  // evaluate conditions.
  const tokenParameterNames = new Set(
    Object.entries(parameters ?? {})
      .filter(([, value]) => carriesDynamicReference(value))
      .map(([name]) => name)
  );
  for (const name of tokenParameterNames) {
    const declaredType = (template.Parameters?.[name] as { Type?: unknown } | undefined)?.Type;
    if (typeof declaredType === 'string' && parameterTypeMayLoseSecretIdentity(declaredType)) {
      warnOfRefusal(
        logger,
        stackName,
        `Stack ${displayStackName(stackName)}: parameter ${displayIdent(name)} is declared Type: ${displayIdent(declaredType)} and is fed ` +
          `a secret dynamic reference. 'cdkd deploy' refuses this when the coercion actually ` +
          `destroys the plaintext (a comma-bearing secret in a list-typed parameter) — declare ` +
          `it 'Type: String' — and this diff compares the unresolved reference, shaped by the ` +
          `declared type only where that keeps every part of it a string.`
      );
    }
  }
  const userParameters: Record<string, string> = {};
  for (const [name, value] of Object.entries(parameters ?? {})) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      userParameters[name] = String(value);
    }
  }
  const templateParameters = nullPrototypeRecord<unknown>();
  const declaredParameters =
    template.Parameters && typeof template.Parameters === 'object' ? template.Parameters : {};
  let referencedNames: ReadonlySet<string> | undefined;
  const runWrittenParameters = new Set(
    Object.entries(declaredParameters)
      .filter(([name, definition]) => {
        const { Type: type, Default: declared } = (definition ?? {}) as unknown as Record<
          string,
          unknown
        >;
        const supplied = Object.hasOwn(userParameters, name);
        const path = supplied ? userParameters[name] : declared;
        return (
          typeof type === 'string' &&
          type.startsWith(SSM_VALUE_PARAMETER_PREFIX) &&
          typeof path === 'string' &&
          parentUnresolvedParameters?.has(name) !== true &&
          // CDK declares an unread BootstrapVersion in every stack; spare those the scan.
          (supplied || (referencedNames ??= collectReferencedParameterNames(template)).has(name)) &&
          mayWriteSsm?.(boundParameterText(path)) === true
        );
      })
      .map(([name]) => name)
  );
  for (const [name, definition] of Object.entries(declaredParameters)) {
    if (reuse && reuse.unbound.has(name) && !reuse.except.has(name)) {
      unboundParameterNames.add(name);
      continue;
    }
    if (reuse && Object.hasOwn(reuse.values, name) && !reuse.except.has(name)) {
      const value = reuse.values[name];
      const around = reuse.padding.get(name);
      templateParameters[name] =
        around !== undefined && typeof value === 'string'
          ? `${around.lead}${value}${around.trail}`
          : value;
      continue;
    }
    try {
      // Narrow only `Parameters`: the SSM unreferenced-skip reads the rest of the template.
      const bound = await intrinsicResolver.resolveParameters(
        { ...template, Parameters: { [name]: definition } },
        userParameters,
        {
          ...(inheritedForResolver && { inheritedSecrets: inheritedForResolver }),
          ...(hiddenParameters && { hidden: hiddenParameters }),
          // Its deploy does not run, so nothing refuses the value its resources were given.
          ...(!deployBinds && { asDeployed: true as const }),
          ...(asGiven && { asGiven }),
        }
      );
      const around = paddedBindingsOf(bound)?.get(name);
      if (around !== undefined) {
        padded = true;
        padding.set(name, around);
      }
      if (Object.hasOwn(bound, name)) templateParameters[name] = bound[name];
    } catch (error) {
      unboundParameterNames.add(name);
      logger.debug(
        `Diff parameter binding for stack ${displayStackName(stackName)} is partial: ${describeAwsFailure(error).detail}`
      );
      // A key the parent passes is read here, as the child's deploy reads it.
      const parentDecides =
        parentUnresolvedParameters?.has(name) === true ||
        (parameters !== undefined &&
          Object.hasOwn(parameters, name) &&
          !isSsmParameterType((definition as { Type?: unknown } | undefined)?.Type));
      if (!deployBinds || parentDecides) continue;
      if (error instanceof Error && isMarkedNonRetryable(error)) {
        if (runWrittenParameters.has(name)) {
          warnOfRefusal(
            logger,
            stackName,
            safeMsg`Unless another stack or nested stack of this app writes it first: ${error.message}`
          );
        } else {
          refusals.push(error.message);
        }
      } else {
        warnOfRefusal(
          logger,
          stackName,
          safeMsg`Stack ${displayStackName(stackName)}: parameter ${displayIdent(name)} could not be read, so this diff shows its readers as (known after deploy), and \`cdkd deploy\` fails if it cannot read it either: ${describeAwsFailure(error).summary}`
        );
      }
    }
  }
  if (deployBinds) refusals.push(...invalidGetAttAttributeNames(template));
  mergedParameters = { ...parameters, ...templateParameters };
  for (const name of tokenParameterNames) {
    const declaredType = (template.Parameters?.[name] as { Type?: unknown } | undefined)?.Type;
    const given = (parameters ?? {})[name];
    const value = tokenValueForComparison(
      given,
      typeof declaredType === 'string' ? declaredType : undefined
    );
    const trimmed = typeof value === 'string' && value !== given;
    if (trimmed && asGiven !== true) padded = true;
    mergedParameters[name] = trimmed && asGiven === true ? given : value;
  }

  let effectiveTemplate = template;
  let conditions: Record<string, boolean> | undefined;
  const unknownConditions = unknownConditionNames(
    template,
    new Set([...unboundParameterNames, ...tokenParameterNames])
  );
  // Default deny: trust only values the next deploy also binds. NoEcho carriers never: deploy
  // promotes their readers anyway.
  const inheritedNeedles =
    inheritedSecrets === undefined
      ? []
      : [...printingCorpusOf(inheritedSecrets).keys()].filter(
          (needle) => needle.length > 0 && !isSingleDynamicReferenceToken(needle)
        );
  const carriesInheritedNoEcho = (value: unknown): boolean => {
    if (typeof value === 'string') {
      const outside = value.replace(DYNAMIC_REFERENCE_TOKEN_SCAN, '');
      return inheritedNeedles.some((needle) => outside.includes(needle));
    }
    if (Array.isArray(value)) return value.some(carriesInheritedNoEcho);
    return false;
  };
  const trustedParameters = new Set<string>();
  for (const [name, definition] of Object.entries(declaredParameters)) {
    if (unboundParameterNames.has(name) || parentUnresolvedParameters?.has(name)) continue;
    // Must precede the supplied branch: an SSM-typed parameter is never trusted, even when
    // supplied.
    const declaredType = (definition as { Type?: unknown } | undefined)?.Type;
    if (typeof declaredType === 'string' && declaredType.startsWith(SSM_VALUE_PARAMETER_PREFIX)) {
      continue;
    }
    if (parameters !== undefined && Object.hasOwn(parameters, name)) {
      if (!carriesInheritedNoEcho(parameters[name])) trustedParameters.add(name);
      continue;
    }
    trustedParameters.add(name);
  }
  const recordedVerdicts = nullPrototypeRecord<boolean>();
  const recorded = readRecordedConditionVerdicts(currentState);
  const recordedTokens = nullPrototypeRecord<string>();
  const unusableTokens = new Set<string>();
  for (const name of tokenParameterNames) {
    const token = (parameters ?? {})[name];
    if (typeof token === 'string') recordedTokens[name] = token;
    else unusableTokens.add(name);
  }
  const inputOf = conditionInputsFrom({
    tokens: recordedTokens,
    bound: templateParameters,
    // `Ref` resolves state resources before parameters, so such a name is no parameter input.
    unavailable: new Set([
      ...Object.keys(declaredParameters).filter((name) => !trustedParameters.has(name)),
      ...unusableTokens,
      ...Object.keys(currentState.resources ?? {}),
      // Withhold what the deploy withholds, so both fingerprints read the same inputs.
      ...parentSuppliedValues(template, parameters, tokenParameterNames),
    ]),
  });
  const mismatchedRecords: string[] = [];
  for (const name of unknownConditions) {
    if (!Object.hasOwn(recorded, name)) continue;
    const fingerprinted = conditionFingerprint(template, name, inputOf);
    if (fingerprinted !== undefined && fingerprinted.fingerprint === recorded[name]!.fingerprint) {
      recordedVerdicts[name] = recorded[name]!.verdict;
    } else {
      mismatchedRecords.push(name);
    }
  }
  const maskedParameters = Object.entries(parameters ?? {})
    .filter(([, value]) => holdsMaskLeaf(value))
    .map(([name]) => name);
  // Bound here on a value the deploy may replace.
  const laterValues = new Set([
    ...(parentUnresolvedParameters ?? []),
    ...runWrittenParameters,
    ...maskedParameters,
    // A first deploy mints the id; a recorded stack keeps its own.
    ...(currentState.stackInstanceId !== undefined || Object.keys(currentState.resources).length > 0
      ? []
      : isNestedRecordName(stackName)
        ? ['AWS::StackId', 'AWS::StackName']
        : ['AWS::StackId']),
  ]);
  const unsettledConditions = new Set([
    // A recorded verdict is the last deploy's; the secret behind it may have changed since.
    ...unknownConditions,
    ...unknownConditionNames(template, laterValues),
  ]);
  const evaluateWithout = (excluded: ReadonlySet<string>): Promise<Record<string, boolean>> =>
    intrinsicResolver.evaluateConditions({
      template:
        excluded.size === 0 || !template.Conditions
          ? template
          : {
              ...template,
              Conditions: Object.fromEntries(
                Object.entries(template.Conditions).filter(([name]) => !excluded.has(name))
              ),
            },
      resources: currentState.resources,
      stateBackend,
      stackName,
      stackIdTail: () => stackIdTailOf(currentState, stackName),
      resolvedStackName,
      stackIdOverride: () => currentState?.signalReceiverStackId,
      bestEffort: true,
      ...(mergedParameters && { parameters: mergedParameters }),
      suppliedParameterTexts: userParameters,
      ...(inheritedForResolver && { inheritedSecrets: inheritedForResolver }),
      ...(attributeHealer && { attributeHealer }),
    });
  let everyConditionKnown = false;
  let trustedConditions: ReadonlySet<string> = new Set();
  // The full template: `evaluateWithout` may drop the refused entry.
  const sectionRefusal = conditionSectionRefusal(template);
  if (sectionRefusal !== undefined) {
    if (deployBinds) refusals.push(sectionRefusal.message);
    else warnOfRefusal(logger, stackName, sectionRefusal.message);
  }
  try {
    const evaluated = await evaluateWithout(unknownConditions);
    for (const [name, verdict] of Object.entries(recordedVerdicts)) evaluated[name] = verdict;
    conditions = evaluated;
    trustedConditions = trustedConditionNames(template, evaluated, trustedParameters);
    effectiveTemplate = new TemplateParser().filterResourcesByCondition(template, conditions);
    everyConditionKnown = unboundParameterNames.size === 0 && unknownConditions.size === 0;
  } catch (error) {
    const message = `Diff condition evaluation for stack ${displayStackName(stackName)} skipped: ${describeAwsFailure(error).detail}`;
    const certain =
      isSelectOutOfBounds(error) && deployBinds
        ? await evaluateWithout(unsettledConditions).then(
            () => undefined,
            (again: unknown) => (isSelectOutOfBounds(again) ? (again as Error) : undefined)
          )
        : undefined;
    if (certain !== undefined) {
      refusals.push(certain.message);
    } else if (isSelectOutOfBounds(error) || isSubValueRefusal(error)) {
      warnOfRefusal(
        logger,
        stackName,
        `${message}. \`cdkd deploy\` refuses this template${deployBinds && isSelectOutOfBounds(error) ? ` unless a value it settles later changes the ${isSelectIndexRefusal(error) ? 'index' : 'list'}` : ''}.`
      );
    } else if (!isConditionSectionRefusal(error)) {
      logger.debug(message);
    }
  }
  if (mismatchedRecords.length > 0) {
    logger.warn(
      safeMsg`Stack ${displayStackName(stackName)}: condition(s) ${mismatchedRecords.map((name) => displayIdent(name)).join(', ')} read a secret-fed parameter and changed since the last deploy, or one of their inputs did. This diff cannot tell which branch the next deploy takes, and shows each Fn::If on them as its FALSE branch.`
    );
  }
  const stillUnknown = [...unknownConditions].filter(
    (name) => !Object.hasOwn(recordedVerdicts, name)
  );
  if (stillUnknown.length > 0) {
    const names = stillUnknown.map((name) => displayIdent(name)).join(', ');
    logger.debug(
      safeMsg`Stack ${displayStackName(stackName)}: condition(s) ${names} depend on a parameter this diff cannot bind or read and have no matching recorded verdict; resources gated on them are not pruned, and an Fn::If on them takes its FALSE branch`
    );
  }
  if (deployBinds) {
    const unsettledParameters = new Set([
      ...unboundParameterNames,
      ...tokenParameterNames,
      ...laterValues,
      ...Object.entries(parameters ?? {})
        .filter(([name]) => !Object.hasOwn(userParameters, name))
        .map(([name]) => name),
    ]);
    refusals.push(
      ...(await previewBindingRefusals({
        template,
        conditions,
        unsettledConditions,
        suppliedParameters: userParameters,
        parameterValues: mergedParameters,
        unsettledParameters,
        runWrittenParameters,
        resolvePseudo: (name) =>
          intrinsicResolver.resolve(
            { Ref: name },
            {
              template,
              resources: currentState.resources,
              stateBackend,
              stackName,
              stackIdTail: () => stackIdTailOf(currentState, stackName),
              resolvedStackName,
              stackIdOverride: () => currentState?.signalReceiverStackId,
              bestEffort: true,
            }
          ),
      }))
    );
  }
  return {
    refusals,
    mergedParameters,
    unboundParameterNames,
    effectiveTemplate,
    conditions,
    trustedParameters,
    everyConditionKnown,
    trustedConditions,
    stillUnknown,
    unsettledConditions,
    padded,
    padding,
  };
}

export function isScalarList(value: unknown): value is Array<string | number | boolean> {
  return (
    Array.isArray(value) &&
    value.every(
      (element) =>
        typeof element === 'string' || typeof element === 'number' || typeof element === 'boolean'
    )
  );
}

function trustedConditionNames(
  template: CloudFormationTemplate,
  bag: Record<string, boolean>,
  trustedParameters: ReadonlySet<string>
): Set<string> {
  const definitions = (template.Conditions ?? {}) as Record<string, unknown>;
  const parser = new TemplateParser();
  const memo = new Map<string, boolean>();
  const trusted = (name: string, visiting: Set<string>): boolean => {
    const known = memo.get(name);
    if (known !== undefined) return known;
    if (visiting.has(name) || !Object.hasOwn(bag, name) || !Object.hasOwn(definitions, name)) {
      return false;
    }
    visiting.add(name);
    const definition = definitions[name];
    const refs = new Set<string>();
    collectRefTargets(definition, refs);
    for (const ref of parser.extractReferences(definition)) refs.add(ref);
    const chained = new Set<string>();
    collectConditionTargets(definition, chained);
    const verdict =
      [...refs].every((ref) => trustedParameters.has(ref) || STABLE_PSEUDO_PARAMETERS.has(ref)) &&
      [...chained].every((next) => trusted(next, visiting));
    visiting.delete(name);
    memo.set(name, verdict);
    return verdict;
  };
  const names = new Set<string>();
  for (const name of Object.keys(bag)) if (trusted(name, new Set())) names.add(name);
  return names;
}

export const conditionsWithout = (
  conditions: Record<string, boolean>,
  left: (name: string) => boolean
): Record<string, boolean> =>
  Object.fromEntries(Object.entries(conditions).filter(([name]) => !left(name)));

export function once<T>(run: () => Promise<T>): () => Promise<T> {
  let result: Promise<T> | undefined;
  return () => (result ??= run());
}
