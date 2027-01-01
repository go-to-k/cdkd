import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import { isMarkedNonRetryable, markNonRetryable } from '../retryable-errors.js';
import { stripControlChars } from '../../utils/regexp.js';
import { displaySafe } from '../../utils/display-safe.js';
import { defineOwnKey } from '../../utils/own-keys.js';
import { withSharedDrainBudget } from '../drain-budget.js';
import { recordAssumedConditions } from '../assumed-conditions.js';
import { declaresNoEcho } from '../noecho-declared.js';
import { conditionParameterValues, heldParameterTexts } from '../scalar-spelling.js';
import {
  type Padding,
  paddingOfText,
  recordPaddedBindings,
  untrimmedValues,
} from '../untrimmed-bindings.js';
import {
  boundParameterText,
  readsParameterStore,
  ssmResolvedValueType,
  ssmTypeRefusal,
} from '../../utils/parameter-types.js';
import {
  maskSecretsInText,
  hasMaskableValues,
  recordLogOnlyValue,
  type RecordedSecretValues,
} from '../secret-redaction.js';
import type { CloudFormationTemplate } from '../../types/resource.js';
import {
  recordInheritedPseudoParameterValues,
  refuseCoercedInheritedSecret,
} from './parameter-secrets.js';
import type { SsmReads } from './ssm-batch-reads.js';
import { displayMasked, logOperand, maskValueLeaves } from './masking-display.js';
import { abandonedUnit } from './masking.js';
import { isSelectOutOfBounds, isSubValueRefusal } from './string-functions.js';
import { conditionSectionRefusal } from './condition-section-refusals.js';
import {
  type AbandonedResolution,
  type ResolverContext,
  type ParameterDefinition,
  isDeliberateResolutionRefusal,
  collectReferencedParameterNames,
  isUnboundTemplateParameter,
  coerceParameterDefault,
  stringifyParameterForLog,
  quotedRender,
  inheritedSecretsCarriedBy,
} from './support.js';

/**
 * Reads ahead the SSM parameters `resolveParameters` needs. A key that can carry a parent's secret
 * is left out: the binding may refuse it before any read.
 */
export async function readTemplateSsmParameters(
  resolver: IntrinsicFunctionResolver,
  template: CloudFormationTemplate,
  userParameters: Record<string, string> | undefined,
  options: {
    skip?: (name: string) => boolean;
    suppliedMayBeSecret: boolean;
    /** The names the template references, scanned once for a caller that needs them too. */
    referencedNames?: () => Set<string>;
  }
): Promise<SsmReads> {
  const declared = template.Parameters;
  if (!declared || typeof declared !== 'object') return new Map();
  const typed = Object.entries(declared).filter(
    ([name, definition]) =>
      readsParameterStore((definition as { Type?: unknown } | null)?.Type) &&
      !declaresNoEcho(definition) &&
      options.skip?.(name) !== true
  );
  // Before the scan below: most CDK stacks declare one such parameter, for the bootstrap version.
  if (typed.length < 2) return new Map();
  const names: string[] = [];
  let referenced: Set<string> | undefined;
  for (const [name, definition] of typed) {
    const { Default: fallback } = definition as unknown as Record<string, unknown>;
    const supplied =
      userParameters !== undefined && Object.hasOwn(userParameters, name)
        ? userParameters[name]
        : undefined;
    if (supplied !== undefined) {
      if (!options.suppliedMayBeSecret) names.push(boundParameterText(supplied));
    } else if (
      typeof fallback === 'string' &&
      (referenced ??= options.referencedNames?.() ?? collectReferencedParameterNames(template)).has(
        name
      )
    ) {
      names.push(boundParameterText(fallback));
    }
  }
  return names.length < 2 ? new Map() : resolver.readSsmParameters(names);
}

export async function resolveParameters(
  resolver: IntrinsicFunctionResolver,
  template: CloudFormationTemplate,
  userParameters?: Record<string, string>,
  options?: {
    inheritedSecrets?: RecordedSecretValues;
    recordPseudoParameters?: boolean;
    /** Parameters a parent gave a hidden value: logged as if they declared `NoEcho`. */
    hidden?: ReadonlySet<string>;
    /** Binds what an earlier cdkd sent for a SecureString: for a caller that sends nothing new. */
    asDeployed?: true;
    /** Binds each text as given, untrimmed, as every cdkd before #9422 did. */
    asGiven?: true;
    /** What `readTemplateSsmParameters` read for a caller that binds one parameter at a time. */
    ssmReads?: SsmReads;
  }
): Promise<Record<string, unknown>> {
  const inheritedSecrets = options?.inheritedSecrets;
  if (inheritedSecrets && options?.recordPseudoParameters !== false) {
    await recordInheritedPseudoParameterValues(resolver, inheritedSecrets, template);
  }
  // Keep mask, strip, mask: stripping deletes characters and can reassemble a split plaintext.
  const maskInherited = (text: string): string => {
    const mask = (value: string): string =>
      inheritedSecrets && hasMaskableValues(inheritedSecrets)
        ? maskSecretsInText(value, inheritedSecrets)
        : value;
    return displaySafe(mask(stripControlChars(mask(text))));
  };
  const inheritedLogContext: ResolverContext = {
    template,
    resources: {},
    ...(inheritedSecrets && { inheritedSecrets }),
  };
  // Null prototype: a parameter named __proto__ would otherwise be lost.
  const parameters: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const templateParameters = template.Parameters;

  if (!templateParameters || typeof templateParameters !== 'object') {
    return parameters;
  }

  let referenced: Set<string> | undefined;
  const referencedNames = (): Set<string> =>
    (referenced ??= collectReferencedParameterNames(template));
  const ssmReads =
    options?.ssmReads ??
    (await readTemplateSsmParameters(resolver, template, userParameters, {
      suppliedMayBeSecret: inheritedSecrets !== undefined || (options?.hidden?.size ?? 0) > 0,
      referencedNames,
    }));
  const padding = new Map<string, Padding>();
  const noteTrim = (name: string, given: unknown): void => {
    // A Number's text is padded too: only a text value takes the padding back.
    const bound = parameters[name];
    if (typeof given !== 'string' || (typeof bound !== 'string' && typeof bound !== 'number'))
      return;
    const padded = paddingOfText(given);
    if (padded !== undefined) padding.set(name, padded);
  };

  const bindSsmParameter = async (
    name: string,
    paramDef: ParameterDefinition,
    logDef: ParameterDefinition,
    key: string,
    source: 'supplied' | 'default'
  ): Promise<void> => {
    const ssmPath = boundParameterText(key);
    // A key a parent passed from a secret is one too, and so is what it names.
    const secretKey =
      source === 'supplied' &&
      (options?.hidden?.has(name) === true ||
        (inheritedSecrets !== undefined &&
          inheritedSecretsCarriedBy(key, inheritedSecrets).length > 0));
    // A Default key is template text; a supplied one CloudFormation shows only as `****`.
    const hidden = secretKey || (source === 'supplied' && declaresNoEcho(logDef));
    const shownPath = hidden ? '<redacted>' : maskInherited(ssmPath);
    resolver.logger.debug(
      `Parameter ${maskInherited(name)}: resolving SSM parameter path ${shownPath}`
    );
    let resolved: string;
    let ownRefusal: Error | undefined;
    try {
      const read = ssmReads.get(ssmPath) ?? (await resolver.resolveSSMParameter(ssmPath));
      const refused = ssmTypeRefusal(read.type);
      if (refused !== undefined && options?.asDeployed !== true) {
        throw (ownRefusal = markNonRetryable(
          new Error(
            `SSM parameter ${shownPath} (the value of template parameter ` +
              `${maskInherited(name)}) cannot be used. ${refused}. ` +
              (read.type === 'SecureString'
                ? `Read it with a {{resolve:ssm-secure:...}} reference in the property that ` +
                  `needs it, or pass the value to a NoEcho parameter.`
                : `Name a String or StringList parameter instead.`)
          )
        ));
      }
      resolved = read.value;
    } catch (error) {
      // SSM reports a missing path as a message-less ParameterNotFound, so the path must be
      // added here.
      const failure = (error as { name?: unknown } | null)?.name;
      if (failure !== 'ParameterNotFound' && failure !== 'ParameterVersionNotFound') {
        // An AWS message, or a refusal of the lookup itself, can spell the key.
        if (!hidden || error === ownRefusal) throw error;
        const masked = new Error(
          `SSM parameter <redacted> (the value of template parameter ${maskInherited(name)}) ` +
            `could not be read: ${typeof failure === 'string' ? displaySafe(failure, { asciiOnly: true }) : 'an error'}`
        );
        if (typeof failure === 'string') masked.name = failure;
        throw isMarkedNonRetryable(error) ? markNonRetryable(masked) : masked;
      }
      const region =
        resolver.explicitRegion !== undefined
          ? ` in region ${displaySafe(resolver.explicitRegion, { asciiOnly: true })}`
          : '';
      throw markNonRetryable(
        new Error(
          `SSM parameter ${shownPath} (the value of template parameter ` +
            `${maskInherited(name)}) was not found${region}. Create it there, or fix ` +
            (source === 'supplied'
              ? `the key the parent stack passes in its Parameters.`
              : `the path the stack reads (for example the name passed to ` +
                `ssm.StringParameter.valueForStringParameter).`),
          { cause: error }
        )
      );
    }
    const resolvedType = ssmResolvedValueType(paramDef.Type);
    parameters[name] =
      resolvedType === undefined
        ? boundParameterText(resolved)
        : resolver.coerceParameterValue(resolved, resolvedType);
    noteTrim(name, resolved);
    if (secretKey && inheritedSecrets !== undefined) {
      for (const leaf of [parameters[name]].flat()) {
        if (typeof leaf === 'string') recordLogOnlyValue(inheritedSecrets, leaf);
      }
    }
    resolver.logger.debug(
      `Parameter ${maskInherited(name)}: resolved SSM value ${logOperand(
        resolver,
        stringifyParameterForLog(hidden ? { ...logDef, NoEcho: true } : logDef, resolved),
        inheritedLogContext,
        { render: maskInherited, parameter: { name, value: parameters[name] } }
      )}`
    );
  };

  for (const [name, definition] of Object.entries(templateParameters)) {
    const paramDef = definition as ParameterDefinition;

    if (isUnboundTemplateParameter(name, template, userParameters)) {
      throw markNonRetryable(
        new Error(
          `Parameter ${maskInherited(name)} is required but no value was provided and no default exists`
        )
      );
    }

    if (userParameters && Object.hasOwn(userParameters, name)) {
      const userValue = userParameters[name];
      if (userValue !== undefined) {
        refuseCoercedInheritedSecret(resolver, name, paramDef, userValue, inheritedSecrets);
        const logDef =
          options?.hidden?.has(name) === true ? { ...paramDef, NoEcho: true } : paramDef;
        const ssmKey = readsParameterStore(paramDef.Type);
        if (!ssmKey) {
          parameters[name] = resolver.coerceParameterValue(userValue, paramDef.Type);
          noteTrim(name, userValue);
        }
        resolver.logger.debug(
          `Parameter ${maskInherited(name)}: using user-provided value ${logOperand(
            resolver,
            stringifyParameterForLog(
              logDef,
              maskValueLeaves(resolver, userValue, inheritedLogContext)
            ),
            inheritedLogContext,
            { render: maskInherited, parameter: { name, value: userValue } }
          )}`
        );
        // CloudFormation reads the SSM parameter a supplied key names, referenced or not.
        if (ssmKey) await bindSsmParameter(name, paramDef, logDef, userValue, 'supplied');
        continue;
      }
    }

    if ('Default' in paramDef) {
      if (readsParameterStore(paramDef.Type)) {
        // Skip unreferenced SSM params: CDK's BootstrapVersion (used only in Rules) would
        // otherwise require `cdk bootstrap` in the target region.
        if (!referencedNames().has(name)) {
          resolver.logger.debug(
            `Parameter ${maskInherited(name)}: skipping SSM resolution (not referenced by Resources/Outputs/Conditions/Rules)`
          );
          continue;
        }
        await bindSsmParameter(name, paramDef, paramDef, String(paramDef.Default), 'default');
        continue;
      }

      parameters[name] = coerceParameterDefault(paramDef.Default, paramDef.Type);
      noteTrim(name, paramDef.Default);
      resolver.logger.debug(
        `Parameter ${maskInherited(name)}: using default value ${logOperand(
          resolver,
          stringifyParameterForLog(paramDef, paramDef.Default),
          inheritedLogContext,
          { render: maskInherited, parameter: { name, value: parameters[name] } }
        )}`
      );
      continue;
    }
  }

  if (options?.asGiven !== true) {
    recordPaddedBindings(parameters, padding);
    return parameters;
  }
  return untrimmedValues(parameters, padding);
}

/**
 * CloudFormation decides Conditions over the trimmed text of a parameter value, a supplied text a
 * condition reads as written included.
 */
function trimmedTexts(
  template: CloudFormationTemplate,
  parameters: Record<string, unknown> | undefined,
  onTrim: (given: string, trimmed: string) => void
): Record<string, unknown> | undefined {
  if (parameters === undefined) return parameters;
  let trimmed: Record<string, unknown> | undefined;
  for (const name of Object.keys(template.Parameters ?? {})) {
    if (!Object.hasOwn(parameters, name)) continue;
    const value = parameters[name];
    if (typeof value !== 'string' || boundParameterText(value) === value) continue;
    // Null prototype: a parameter may be named __proto__.
    trimmed ??= Object.assign(Object.create(null) as Record<string, unknown>, parameters);
    defineOwnKey(trimmed, name, boundParameterText(value));
    onTrim(value, boundParameterText(value));
  }
  return trimmed ?? parameters;
}

export async function evaluateConditions(
  resolver: IntrinsicFunctionResolver,
  context: ResolverContext
): Promise<Record<string, boolean>> {
  // Null prototype: condition names are template-controlled (e.g. __proto__).
  const conditions: Record<string, boolean> = Object.create(null) as Record<string, boolean>;
  const templateConditions = context.template.Conditions;
  const assumed = new Set<string>();
  recordAssumedConditions(conditions, assumed);

  if (!templateConditions || typeof templateConditions !== 'object') {
    return conditions;
  }
  if (context.evaluateRefusedConditionSection !== true) {
    const refusal = conditionSectionRefusal(context.template);
    if (refusal !== undefined) throw refusal;
  }

  // Some callers pass no bag, and masking is a no-op without one. Keep the fallback bag private:
  // never return or merge it.
  const maskingContext: ResolverContext = context.recordedSecretValues
    ? context
    : { ...context, recordedSecretValues: new Map<string, string>() };
  // A secret's text the scope trims is masked like the secret, on every line the pass prints.
  const bags = [maskingContext.recordedSecretValues, context.inheritedSecrets].filter(
    (bag): bag is RecordedSecretValues => bag !== undefined && hasMaskableValues(bag)
  );
  const conditionParameters = trimmedTexts(
    context.template,
    conditionParameterValues(context.template, context.parameters, context.suppliedParameterTexts),
    (given, trimmed) => {
      if (!bags.some((bag) => maskSecretsInText(given, bag) !== given)) return;
      for (const bag of bags) recordLogOnlyValue(bag, trimmed);
    }
  );
  const heldTexts = heldParameterTexts(
    context.template,
    context.parameters,
    context.suppliedParameterTexts
  );
  const conditionContext: ResolverContext = {
    ...maskingContext,
    ...(conditionParameters !== context.parameters && { parameters: conditionParameters! }),
    heldParameterTexts: heldTexts,
    selectedPositions: new WeakMap<object, number>(),
  };

  const inProgress = new Set<string>();

  const evaluateByName = async (name: string): Promise<boolean> => {
    if (Object.hasOwn(conditions, name)) {
      if (assumed.has(name)) for (const dependent of inProgress) assumed.add(dependent);
      return conditions[name]!;
    }
    if (inProgress.has(name)) {
      throw new Error(
        `Circular condition reference detected involving condition ${quotedRender(displayMasked(resolver, name, maskingContext), '"')}`
      );
    }
    const bag = templateConditions as Record<string, unknown>;
    const definition = Object.hasOwn(bag, name) ? bag[name] : undefined;
    if (definition === undefined) {
      resolver.logger.warn(
        `Condition ${displayMasked(resolver, name, maskingContext)} not found in template, assuming false`
      );
      conditions[name] = false;
      assumed.add(name);
      for (const dependent of inProgress) assumed.add(dependent);
      return false;
    }

    inProgress.add(name);
    try {
      const result = await resolver.resolveValue(definition, {
        ...conditionContext,
        conditionResolver: evaluateByName,
      });
      const value = Boolean(result);
      conditions[name] = value;
      resolver.logger.debug(
        `Evaluated condition ${displayMasked(resolver, name, maskingContext)} = ${value}`
      );
      return value;
    } finally {
      inProgress.delete(name);
    }
  };

  for (const name of Object.keys(templateConditions)) {
    try {
      // Not drainDeadlines.run: each condition needs its own budget, but must inherit a caller's
      // budget when one is open.
      await withSharedDrainBudget(() => evaluateByName(name));
    } catch (error) {
      // Rethrow an out-of-bounds Fn::Select or an Fn::Sub variable that is no string: assuming
      // false would prune, and so delete, resources in a template CloudFormation refuses.
      if (isSelectOutOfBounds(error) || isSubValueRefusal(error)) throw error;
      resolver.logger.warn(
        displayMasked(
          resolver,
          `Failed to evaluate condition ${name}: ${describeAwsFailure(error).detail}, assuming false`,
          maskingContext
        )
      );
      conditions[name] = false;
      assumed.add(name);
      inProgress.delete(name);
    }
  }

  return conditions;
}

/**
 * An abandoned key keeps its input, so the caller must fail the operation. Gate at call sites: an
 * extra async frame per level lowers max depth.
 */
/** @internal */
export async function resolveKeyUnit(
  resolver: IntrinsicFunctionResolver,
  key: string,
  val: unknown,
  context: ResolverContext,
  abandoned: AbandonedResolution[]
): Promise<unknown> {
  try {
    return await resolver.resolveValue(val, context);
  } catch (err) {
    if (isDeliberateResolutionRefusal(err)) throw err;
    abandoned.push(abandonedUnit(resolver, 'key', key, err, context, val));
    return val;
  }
}
