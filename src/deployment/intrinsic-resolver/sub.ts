import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import { displayMasked, logOperand } from './masking-display.js';
import { resolveDynamicReferencesWithLogTwin } from './dynamic-refs.js';
import {
  logTwinText,
  nestedPartResolution,
  productLogTwin,
  recordLeafResolution,
  rememberLogTwin,
} from './masking.js';
import {
  IntrinsicResolutionRefusalError,
  SubValueRefusalError,
} from '../../utils/error-handler.js';
import {
  type ResolverContext,
  isUnboundTemplateParameter,
  recordKeptPlaceholder,
} from './support.js';
import { markNonRetryable } from '../retryable-errors.js';
import { type IntrinsicLeafResolution } from '../secret-redaction.js';
import { noteJoinedText, type TextPart } from '../secret-redaction/masked-sources.js';
import type { DynamicReferenceSubstitution } from '../secret-redaction/pairs.js';
import {
  type ParameterSpans,
  appendShiftedSpans,
  partParameterSpans,
  wholeReferenceSpans,
  readsPublicText,
} from './string-functions.js';
import { resolveKeyUnit } from './params-conditions.js';
import { nameIsNeverAResource, resolveRef } from './refs.js';
import { resolvePseudoParameter } from './functions.js';
import { resolveGetAtt } from './getatt.js';
import { openPartReads, type PartReads } from './getatt/unresolved-reads.js';
import { AWS_NO_VALUE } from './ref-values.js';

export function subPlaceholderWarning(
  _resolver: IntrinsicFunctionResolver,
  varName: string,
  error: unknown
): string {
  const reason = describeAwsFailure(error).detail;
  return `Fn::Sub variable ${varName} could not be resolved (${reason}), keeping placeholder`;
}

/** Check both template Resources and state resources: each can name a resource the other lacks. */
export function subPlaceholderNamesADeclaredTemplateEntity(
  resolver: IntrinsicFunctionResolver,
  varName: string,
  context: ResolverContext
): boolean {
  const firstDot = varName.indexOf('.');
  const head = firstDot >= 0 ? varName.slice(0, firstDot) : varName;
  if (head === '') return false;
  if (!nameIsNeverAResource(resolver, head, context) && Object.hasOwn(context.resources, head)) {
    return true;
  }
  const declared = context.template?.Resources;
  if (declared !== undefined && declared !== null && typeof declared === 'object') {
    if (Object.hasOwn(declared, head)) return true;
  }
  return isUnboundTemplateParameter(head, context.template, context.parameters);
}

/**
 * Re-throw the original unchanged: retry classification reads its message and marker. bestEffort
 * (diff/scrub) is exempt.
 */
export function rethrowStructuralSubFailure(
  resolver: IntrinsicFunctionResolver,
  varName: string,
  error: unknown,
  context: ResolverContext
): void {
  if (context.bestEffort) return;
  if (!subPlaceholderNamesADeclaredTemplateEntity(resolver, varName, context)) return;
  throw error;
}

/**
 * Remember only heads the template declares nowhere: `cdkd scrub` takes no --parameters, so it
 * could never clear the others.
 */
function noteKeptSubPlaceholder(
  varName: string,
  placeholder: string,
  because: unknown,
  context: ResolverContext
): void {
  if (context.abandonedResolutions === undefined) return;
  const firstDot = varName.indexOf('.');
  const head = firstDot >= 0 ? varName.slice(0, firstDot) : varName;
  for (const declared of [context.template?.Resources, context.template?.Parameters]) {
    if (declared !== undefined && declared !== null && typeof declared === 'object') {
      if (Object.hasOwn(declared, head)) return;
    }
  }
  recordKeptPlaceholder(context.abandonedResolutions, placeholder, because);
}

/**
 * Returns, not throws: the caller throws after the final dynamic-reference pass so every secret
 * still records its needle.
 */
export function subListRefusal(
  resolver: IntrinsicFunctionResolver,
  subject: string,
  value: unknown,
  context: ResolverContext
): IntrinsicResolutionRefusalError | undefined {
  if (value === AWS_NO_VALUE) {
    return markNonRetryable(
      new SubValueRefusalError(
        `Fn::Sub: ${logOperand(resolver, subject, context, { render: 'plain' })} resolves to AWS::NoValue, ` +
          `which has no text to substitute; CloudFormation rejects this template too. ` +
          `Remove the reference, or move the Fn::If that selects ` +
          `it outside the Fn::Sub so each branch is a whole value; Fn::Join drops an AWS::NoValue part.`
      )
    );
  }
  if (!Array.isArray(value)) return undefined;
  // The length of a list computed from a secret spells it.
  const count = logOperand(
    resolver,
    `${value.length} item${value.length === 1 ? '' : 's'}`,
    context,
    {
      render: String,
    }
  );
  return markNonRetryable(
    new SubValueRefusalError(
      `Fn::Sub: ${logOperand(resolver, subject, context, { render: 'plain' })} resolves to a list (an array of ${count}), ` +
        `not a string. CloudFormation rejects this template too, because every Fn::Sub ` +
        `variable must resolve to a string. Render the list with Fn::Join in the variable ` +
        `map instead, for example ["ids=\${Ids}", {"Ids": {"Fn::Join": [",", {"Ref": "SubnetIds"}]}}].`
    )
  );
}

/** Gives each part of the template's own text the references that stand in it, in their order. */
function withOwnReferences(
  parts: readonly TextPart[],
  found: readonly DynamicReferenceSubstitution[]
): TextPart[] {
  let next = 0;
  return parts.map((part) => {
    if (!part.spelled || part.substitutions !== undefined) return part;
    const own: DynamicReferenceSubstitution[] = [];
    let at = 0;
    for (; next < found.length; next++) {
      const substitution = found.at(next)!;
      const start = part.text.indexOf(substitution.token, at);
      if (start < 0) break;
      own.push(substitution);
      at = start + substitution.token.length;
    }
    return own.length > 0 ? { ...part, substitutions: own } : part;
  });
}

export async function resolveSub(
  resolver: IntrinsicFunctionResolver,
  subArgs: string | [string, Record<string, unknown>],
  context: ResolverContext,
  source: object
): Promise<string> {
  let template: string;
  // Never write resolved values back into the template (plaintext leak). Null prototype:
  // `__proto__` is a legal variable name.
  const variables: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const variableTwins: Record<string, string> = Object.create(null) as Record<string, string>;
  const variableSources: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const variableRecords: Record<
    string,
    Pick<IntrinsicLeafResolution, 'input' | 'substitutions' | 'complete'>
  > = Object.create(null) as Record<
    string,
    Pick<IntrinsicLeafResolution, 'input' | 'substitutions' | 'complete'>
  >;
  const variableReads = new Map<string, PartReads>();
  const partReads: Array<{ reads: PartReads; text: string }> = [];
  let listRefusal: IntrinsicResolutionRefusalError | undefined;

  const subTemplateKind = (value: unknown): string =>
    value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  if (Array.isArray(subArgs)) {
    const [templateString, variableMap] = subArgs as unknown[];
    if (typeof templateString !== 'string') {
      throw markNonRetryable(
        new Error(
          `Fn::Sub: the first element must be a string, got ${subTemplateKind(templateString)}`
        )
      );
    }
    template = templateString;
    if (typeof variableMap !== 'object' || variableMap === null) {
      throw markNonRetryable(
        new Error(
          `Fn::Sub: the second element must be a variable map, got ${
            variableMap === null ? 'null' : typeof variableMap
          }`
        )
      );
    }
    for (const [key, val] of Object.entries(variableMap)) {
      if (typeof val === 'string') {
        const resolved = val.includes('{{resolve:')
          ? await resolveDynamicReferencesWithLogTwin(resolver, val, val, context)
          : { result: val, twin: val, substitutions: [], complete: true };
        variables[key] = resolved.result;
        variableTwins[key] = resolved.twin;
        variableRecords[key] = {
          input: val,
          substitutions: resolved.substitutions,
          complete: resolved.complete,
        };
      } else {
        const reads = openPartReads(resolver, context);
        variableReads.set(key, reads);
        variables[key] =
          context.abandonedResolutions === undefined
            ? await resolver.resolveValue(val, reads.context)
            : await resolveKeyUnit(resolver, key, val, reads.context, context.abandonedResolutions);
        variableSources[key] = val;
        // CloudFormation validates every map value, whether or not the template uses it.
        listRefusal ??= subListRefusal(
          resolver,
          `the variable-map value ${key}`,
          variables[key],
          context
        );
      }
    }
  } else {
    if (typeof subArgs !== 'string') {
      throw markNonRetryable(
        new Error(`Fn::Sub: the template must be a string, got ${subTemplateKind(subArgs)}`)
      );
    }
    template = subArgs;
  }

  const replacements: Array<{
    match: string;
    replacement: string;
    twin: string;
    record?: Pick<IntrinsicLeafResolution, 'input' | 'substitutions' | 'complete'>;
    parameterSpans: ParameterSpans;
  }> = [];
  const matches = template.matchAll(/\$\{(!)?([^}]*)\}/g);

  for (const match of matches) {
    const isEscaped = match[1] === '!';
    const varNameStr = match[2];

    if (isEscaped) {
      const escapedLiteral = `\${${varNameStr ?? ''}}`;
      replacements.push({
        match: match[0],
        replacement: escapedLiteral,
        twin: escapedLiteral,
        parameterSpans: [],
      });
      continue;
    }

    if (!varNameStr) {
      replacements.push({
        match: match[0],
        replacement: match[0],
        twin: match[0],
        parameterSpans: [],
      });
      continue;
    }

    let replacement: string;
    let twinReplacement: string | undefined;
    let record: Pick<IntrinsicLeafResolution, 'input' | 'substitutions' | 'complete'> | undefined;
    let parameterSpans: ParameterSpans = [];

    if (Object.hasOwn(variables, varNameStr)) {
      replacement =
        variables[varNameStr] === AWS_NO_VALUE ? match[0] : String(variables[varNameStr]);
      const reads = variableReads.get(varNameStr);
      if (reads !== undefined) partReads.push({ reads, text: replacement });
      twinReplacement = Object.hasOwn(variableTwins, varNameStr)
        ? variableTwins[varNameStr]
        : productLogTwin(resolver, variables[varNameStr], context);
      if (Object.hasOwn(variableRecords, varNameStr)) record = variableRecords[varNameStr];
      else if (Object.hasOwn(variableSources, varNameStr)) {
        record = nestedPartResolution(resolver, context, variableSources[varNameStr], replacement);
        parameterSpans = partParameterSpans(context, variableSources[varNameStr], replacement);
      }
    } else {
      const pseudoValue = await resolvePseudoParameter(resolver, varNameStr, context);
      const pseudoRefusal = subListRefusal(
        resolver,
        `the variable \${${varNameStr}}`,
        pseudoValue,
        context
      );
      listRefusal ??= pseudoRefusal;
      if (pseudoRefusal) {
        replacement = match[0];
      } else if (pseudoValue !== undefined) {
        replacement = String(pseudoValue);
      } else {
        const fallback = varNameStr.includes('.') ? 'GetAtt' : undefined;
        try {
          let fromParameter = false;
          const value = await resolveRef(
            resolver,
            varNameStr,
            context,
            () => {
              fromParameter = true;
            },
            fallback
          );
          const refusal = subListRefusal(
            resolver,
            `the variable \${${varNameStr}}`,
            value,
            context
          );
          listRefusal ??= refusal;
          replacement = refusal ? match[0] : String(value);
          if (!refusal) twinReplacement = productLogTwin(resolver, value, context);
          if (!refusal && fromParameter) {
            parameterSpans = wholeReferenceSpans({ Ref: varNameStr }, value);
          }
        } catch (refError) {
          if (refError instanceof IntrinsicResolutionRefusalError) throw refError;
          // The name is known and its value could not be read: a placeholder would reach AWS.
          if (context.heldNoEcho?.failed.get(varNameStr) === refError) throw refError;
          if (fallback) {
            try {
              const reads = openPartReads(resolver, context);
              const value = await resolveGetAtt(resolver, varNameStr, reads.context);
              partReads.push({ reads, text: String(value) });
              const refusal = subListRefusal(
                resolver,
                `the variable \${${varNameStr}}`,
                value,
                context
              );
              listRefusal ??= refusal;
              replacement = refusal ? match[0] : String(value);
              if (!refusal) {
                twinReplacement = productLogTwin(resolver, value, context);
                parameterSpans = wholeReferenceSpans({ 'Fn::GetAtt': varNameStr }, value);
              }
            } catch (getAttError) {
              if (getAttError instanceof IntrinsicResolutionRefusalError) throw getAttError;
              rethrowStructuralSubFailure(resolver, varNameStr, getAttError, context);
              resolver.logger.warn(
                displayMasked(
                  resolver,
                  subPlaceholderWarning(resolver, varNameStr, getAttError),
                  context
                )
              );
              replacement = match[0];
              noteKeptSubPlaceholder(varNameStr, match[0], getAttError, context);
            }
          } else {
            rethrowStructuralSubFailure(resolver, varNameStr, refError, context);
            resolver.logger.warn(
              displayMasked(
                resolver,
                subPlaceholderWarning(resolver, varNameStr, refError),
                context
              )
            );
            replacement = match[0];
            noteKeptSubPlaceholder(varNameStr, match[0], refError, context);
          }
        }
      }
    }

    replacements.push({
      match: match[0],
      replacement,
      twin: twinReplacement ?? replacement,
      ...(record ? { record } : {}),
      parameterSpans,
    });
  }

  // One positional pass: sequential String.replace would clobber the literal output of an escaped
  // `${!X}`.
  let cursor = 0;
  let shift = 0;
  let parameterSpans: ParameterSpans[number][] | undefined = [];
  let result = template.replace(
    /\$\{(!)?([^}]*)\}/g,
    (whole: string, _bang: unknown, _name: unknown, at: number) => {
      const entry = replacements[cursor++];
      const replacement = entry ? entry.replacement : whole;
      if (entry === undefined) parameterSpans = undefined;
      else if (parameterSpans !== undefined) {
        appendShiftedSpans(parameterSpans, entry.parameterSpans, at + shift);
      }
      shift += replacement.length - whole.length;
      return replacement;
    }
  );
  let twinCursor = 0;
  let twin = template.replace(/\$\{(!)?([^}]*)\}/g, (whole) => {
    const entry = replacements[twinCursor++];
    return entry ? entry.twin : whole;
  });

  let inputCursor = 0;
  const input = template.replace(/\$\{(!)?([^}]*)\}/g, (whole) => {
    const entry = replacements[inputCursor++];
    return entry ? (entry.record?.input ?? entry.replacement) : whole;
  });
  const substitutions = replacements.flatMap((entry) => entry.record?.substitutions ?? []);
  let complete = replacements.every((entry) => entry.record?.complete ?? true);

  const joined: TextPart[] = [];
  let partCursor = 0;
  let spelledHere: readonly DynamicReferenceSubstitution[] = [];
  let from = 0;
  for (const match of template.matchAll(/\$\{(!)?([^}]*)\}/g)) {
    const entry = replacements[partCursor++]!;
    const name = match[2]!;
    const own = Object.hasOwn(variables, name);
    const node = own ? variableSources[name] : { Ref: name };
    joined.push({ text: template.slice(from, match.index), spelled: true });
    joined.push(
      own && node === undefined
        ? {
            text: variableRecords[name]!.input,
            spelled: true,
            substitutions: variableRecords[name]!.substitutions,
          }
        : { text: entry.replacement, spelled: match[1] === '!' || readsPublicText(node, context) }
    );
    from = match.index + match[0].length;
  }
  joined.push({ text: template.slice(from), spelled: true });

  if (result.includes('{{resolve:')) {
    const substituted = await resolveDynamicReferencesWithLogTwin(resolver, result, twin, context);
    if (substituted.result !== result) parameterSpans = undefined;
    ({ result, twin } = substituted);
    substitutions.push(...substituted.substitutions);
    spelledHere = substituted.substitutions;
    complete &&= substituted.complete;
  }
  if (listRefusal) throw listRefusal;
  if (context.recordedSecretValues !== undefined) {
    noteJoinedText(result, withOwnReferences(joined, spelledHere), context.recordedSecretValues);
  }
  for (const { reads, text } of partReads) reads.settle(text, result);
  recordLeafResolution(resolver, context, source, {
    input,
    output: result,
    substitutions,
    complete,
    ...(parameterSpans === undefined ? {} : { parameterSpans }),
  });
  rememberLogTwin(resolver, context, result, twin);
  resolver.logger.debug(
    `Resolved Fn::Sub: ${logOperand(resolver, logTwinText(resolver, result, twin, context), context)}`
  );
  return result;
}
