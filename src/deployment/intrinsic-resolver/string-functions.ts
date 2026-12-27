import { readsHeldText, resolveKeepingHeldText, resolvePickedText } from './held-references.js';
import type { IntrinsicFunctionResolver } from '../intrinsic-function-resolver.js';
import {
  displayMasked,
  logOperand,
  maskValueLeaves,
  splitDelimiterRender,
} from './masking-display.js';
import { resolveDynamicReferencesWithLogTwin } from './dynamic-refs.js';
import {
  hasLogOnlyNeedles,
  logTwinOfProduct,
  logTwinText,
  maskRenderedNeedlesForLog,
  nestedPartResolution,
  productLogTwin,
  recordLeafResolution,
  rememberLogTwin,
  splitLogTwins,
} from './masking.js';
import {
  IntrinsicResolutionRefusalError,
  SelectIndexRefusalError,
  SelectOutOfBoundsRefusalError,
  SubValueRefusalError,
} from '../../utils/error-handler.js';
import {
  type LogTwin,
  type ResolverContext,
  allSettledKeepingFirstRejection,
  quotedRender,
  selectIndexPosition,
} from './support.js';
import { markNonRetryable } from '../retryable-errors.js';
import { AWS_NO_VALUE } from './ref-values.js';
import { recordDroppedArrayElementsIn } from './parameter-secrets.js';
import { servedNumberText } from './number-text.js';
import { markSecretCut, operandDisplayTainted } from './display-taint.js';
import { maskedOperands, taintComputedResult } from './computed-taint.js';
import { composedOfTemplateText } from '../secret-redaction/public-provenance.js';
import { boundValueScope, cfnIndexOfText, isPublicIndexText } from '../scalar-spelling.js';
import {
  splitOutsideDynamicReferences,
  standsForInheritedSecret,
} from '../secret-redaction/nested-stack.js';
import {
  type DynamicReferenceSubstitution,
  type IntrinsicLeafResolution,
  type RecordedSecretValues,
  intrinsicLeafResolutionOf,
  recordIntrinsicLeafResolutionAs,
  SECRET_MASK,
  carryLogOnlyValues,
  crossStackSourceKey,
  hasLogOnlyValues,
  recordLogOnlySplitFragments,
  recordPersistedSecretSplitFragments,
} from '../secret-redaction.js';

export type ParameterSpans = NonNullable<IntrinsicLeafResolution['parameterSpans']>;

export function partParameterSpans(
  context: ResolverContext,
  part: unknown,
  resolved: string
): ParameterSpans {
  if (context.recordedSecretValues === undefined) return [];
  if (typeof part !== 'object' || part === null) return [];
  const own = intrinsicLeafResolutionOf(context.recordedSecretValues, part);
  if (own === undefined || own.output !== resolved) return [];
  return own.parameterSpans ?? [];
}

export function wholeReferenceSpans(
  source: Record<string, unknown>,
  value: unknown
): ParameterSpans {
  if (typeof value !== 'string' || value === '') return [];
  const key = crossStackSourceKey(source);
  return key === undefined ? [] : [{ start: 0, length: value.length, key }];
}

export function appendShiftedSpans(
  out: ParameterSpans[number][],
  spans: ParameterSpans,
  by: number
): void {
  for (const span of spans) {
    out.push({ start: span.start + by, length: span.length, key: span.key });
  }
}

export async function resolveJoin(
  resolver: IntrinsicFunctionResolver,
  joinArgs: [string, unknown],
  context: ResolverContext,
  source: object
): Promise<string> {
  const [delimiter, rawValues] = joinArgs;

  let values: unknown = rawValues;
  if (!Array.isArray(values)) {
    const { value: items, noEcho } = await resolveKeepingHeldText(resolver, values, context);
    const texts = servedNumberText(resolver, rawValues, context);
    values =
      noEcho === undefined
        ? Array.isArray(texts)
          ? [...texts]
          : items
        : await resolvePickedText(resolver, items, { held: true, noEcho }, context, source);
  }

  if (!Array.isArray(values)) {
    throw markNonRetryable(
      new Error(
        `Fn::Join's second argument must be a list (an array literal or a list-returning intrinsic such as Fn::Cidr / Fn::GetAZs / Fn::Split / a Ref to a list-typed parameter — any List<...> type or CommaDelimitedList), but resolved to ${typeof values}`
      )
    );
  }

  // Drain every part before a rejection surfaces, and twin products only afterwards: a sibling can
  // record a secret later.
  const literalList = Array.isArray(rawValues);
  const resolvedParts = await allSettledKeepingFirstRejection(
    () =>
      values.map(
        async (
          v
        ): Promise<
          LogTwin & {
            readonly product: boolean;
            readonly raw?: { value: unknown };
            readonly input: string;
            readonly substitutions: readonly DynamicReferenceSubstitution[];
            readonly complete: boolean;
            readonly parameterSpans: ParameterSpans;
            readonly noValue?: true;
          }
        > => {
          if (typeof v === 'string') {
            const part = v.includes('{{resolve:')
              ? await resolveDynamicReferencesWithLogTwin(
                  resolver,
                  v,
                  logTwinOfProduct(resolver, { result: v, twin: v }, context).twin,
                  context
                )
              : { result: v, twin: v, substitutions: [], complete: true };
            return {
              result: part.result,
              twin: part.twin,
              product: !literalList,
              input: v,
              substitutions: part.substitutions,
              complete: part.complete,
              parameterSpans: [],
            };
          }
          const raw = await resolver.resolveValue(v, context);
          if (raw === AWS_NO_VALUE) {
            return {
              result: '',
              twin: '',
              product: false,
              input: '',
              substitutions: [],
              complete: true,
              parameterSpans: [],
              noValue: true,
            };
          }
          const text = typeof raw === 'number' ? servedNumberText(resolver, v, context) : undefined;
          const resolved = typeof text === 'string' ? text : String(raw);
          return {
            result: resolved,
            twin: resolved,
            product: true,
            raw: { value: typeof text === 'string' ? text : raw },
            parameterSpans: literalList ? partParameterSpans(context, v, resolved) : [],
            ...nestedPartResolution(resolver, context, v, resolved),
          };
        }
      ),
    (pending) => resolver.warnAbandonedParts(pending)
  );
  // An AWS::NoValue part drops out of the list with its delimiter, as in any other list.
  const keptParts = resolvedParts.filter((part) => part.noValue !== true);
  if (literalList && keptParts.length !== resolvedParts.length) {
    const dropped = resolvedParts.flatMap((part, index) => (part.noValue ? [index] : []));
    recordDroppedArrayElementsIn(context, rawValues, dropped);
  }
  const parts = keptParts.map((part) => {
    if (!part.product) return part;
    if (part.raw)
      return { result: part.result, twin: productLogTwin(resolver, part.raw.value, context) };
    return logTwinOfProduct(resolver, part, context);
  });

  let result = parts.map((part) => part.result).join(delimiter);
  let twin = parts.map((part) => part.twin).join(delimiter);
  const substitutions = keptParts.flatMap((part) => part.substitutions);
  let complete = keptParts.every((part) => part.complete);
  const parameterSpans: ParameterSpans[number][] = [];
  let offset = 0;
  for (const [index, part] of keptParts.entries()) {
    if (index > 0) offset += delimiter.length;
    appendShiftedSpans(parameterSpans, part.parameterSpans, offset);
    offset += part.result.length;
  }
  let spansValid = true;
  if (result.includes('{{resolve:')) {
    const joined = await resolveDynamicReferencesWithLogTwin(resolver, result, twin, context);
    if (joined.result !== result) spansValid = false;
    ({ result, twin } = joined);
    substitutions.push(...joined.substitutions);
    complete &&= joined.complete;
  }
  recordLeafResolution(resolver, context, source, {
    input: keptParts.map((part) => part.input).join(delimiter),
    output: result,
    substitutions,
    complete,
    ...(spansValid ? { parameterSpans } : {}),
  });
  rememberLogTwin(resolver, context, result, twin);
  resolver.logger.debug(
    `Resolved Fn::Join: ${logOperand(resolver, logTwinText(resolver, result, twin, context), context)}`
  );
  return result;
}

export async function resolveSelect(
  resolver: IntrinsicFunctionResolver,
  selectArgs: unknown,
  context: ResolverContext,
  selectSource: object
): Promise<unknown> {
  if (!Array.isArray(selectArgs) || selectArgs.length !== 2) {
    throw markNonRetryable(
      new IntrinsicResolutionRefusalError(
        `Fn::Select takes a two-element list [index, list], got ${describeOperandShape(resolver, selectArgs, context)}`
      )
    );
  }
  const [index, list] = selectArgs as [unknown, unknown];

  // A secret list keeps main's reading too: a newly read index must not pick a piece to print.
  const publicText =
    context.conditionResolver !== undefined &&
    isPublicIndexText(index, context) &&
    isPublicIndexText(list, context);
  const resolvedIndex = await resolver.resolveValue(
    index,
    publicText ? context : boundValueScope(context)
  );
  const position = publicText
    ? publicIndexPosition(resolver, resolvedIndex, context)
    : selectIndexPosition(resolvedIndex);
  const indexMasked = maskedOperands(resolver, [{ node: index, value: resolvedIndex }], context);
  if (position === undefined) {
    const source = describeSplitValueSource(resolver, index);
    const sourceClause = source
      ? ` (from ${logOperand(resolver, source.label, context, { render: 'plain' })})`
      : '';
    throw markNonRetryable(
      new IntrinsicResolutionRefusalError(
        `Fn::Select: the index${sourceClause} must resolve to a non-negative integer ` +
          `(a number, or its decimal string with no leading zero), got ${describeOperandShape(resolver, resolvedIndex, context)}. ` +
          `Use a literal, a Ref to a parameter or an Fn::FindInMap that yields one.`
      )
    );
  }

  context.selectedPositions?.set(selectSource, position);
  const { value: resolvedList, ...from } = await resolveKeepingHeldText(resolver, list, context);
  // After the list's own lines: only what the index picks is computed from it.
  taintComputedResult(indexMasked);

  if (!Array.isArray(resolvedList)) {
    // Deliberately a plain Error: `cdkd scrub` abandons only this key for it, but the whole
    // property for a refusal class.
    throw markNonRetryable(
      new Error(`Fn::Select: list must be an array, got ${typeof resolvedList}`)
    );
  }

  const loggedPosition = displayMasked(resolver, String(position), context);
  if (position >= resolvedList.length) {
    // A legacy stack id ending in `cdkd` (not a UUID) keeps the old answer, or already-deployed
    // stacks start failing.
    let tail: string | undefined;
    try {
      tail = context?.stackIdTail?.();
    } catch (error) {
      throw error instanceof Error ? markNonRetryable(error) : error;
    }
    if (tail === undefined && loggedPosition === String(position) && readsStackId(list)) {
      resolver.logger.warn(
        `Fn::Select: index ${logOperand(resolver, String(position), context, { render: () => loggedPosition })} out of bounds (array length: ${composedOfTemplateText(list, context.template) ? resolvedList.length : logOperand(resolver, String(resolvedList.length), context, { render: String })}) ` +
          "over this stack's AWS::StackId, which ends in `cdkd` because the stack was first " +
          'deployed before cdkd derived it from a UUID; the value is a placeholder'
      );
      return `{{Fn::Select:${position}:OutOfBounds}}`;
    }
    throw markNonRetryable(
      new SelectOutOfBoundsRefusalError(
        `Fn::Select: the index ${logOperand(resolver, String(position), context, { render: () => loggedPosition })} is out of bounds (array length: ` +
          `${composedOfTemplateText(list, context.template) ? resolvedList.length : logOperand(resolver, String(resolvedList.length), context, { render: String })}). CloudFormation refuses this template too ("Fn::Select ` +
          'cannot select nonexistent value"); select an index inside the list.'
      )
    );
  }

  const result: unknown = await resolvePickedText(
    resolver,
    resolvedList[position],
    from,
    context,
    selectSource
  );
  // allow-template-keyed-bag-read: a checked non-negative integer index into an array
  const chosen: unknown = Array.isArray(list) ? list[position] : undefined;
  if (context.recordedSecretValues !== undefined && readsHeldText(chosen, context.template)) {
    const own = intrinsicLeafResolutionOf(context.recordedSecretValues, chosen as object);
    if (own !== undefined && own.input !== own.output && own.output === result) {
      recordIntrinsicLeafResolutionAs(context.recordedSecretValues, selectSource, chosen);
    }
  }
  resolver.logger.debug(
    // Mask leaves before JSON.stringify: escaping defeats the literal needle match.
    `Resolved Fn::Select: index ${logOperand(resolver, String(position), context, { render: () => loggedPosition })} resolved to ${logOperand(resolver, JSON.stringify(maskValueLeaves(resolver, result, context)), context, { structured: true })}`
  );
  return result;
}

/** A public index text read as CloudFormation reads it: `isPublicIndexText` held for its source. */
function publicIndexPosition(
  resolver: IntrinsicFunctionResolver,
  resolvedIndex: unknown,
  context: ResolverContext
): number | undefined {
  const text =
    typeof resolvedIndex === 'number' && Number.isFinite(resolvedIndex)
      ? String(resolvedIndex)
      : resolvedIndex;
  if (typeof text !== 'string') return undefined;
  const read = cfnIndexOfText(text);
  if (read !== undefined && read >= 0) return read;
  // The render trims, so say what it hid.
  const padded = text.trim() === text ? '' : ', padded with whitespace';
  const shown = `${describeOperandShape(resolver, resolvedIndex, context)}${padded}`;
  if (read === undefined) {
    throw markNonRetryable(
      new SelectIndexRefusalError(
        `Fn::Select: the index (${shown}) is not ${/^[+-]?[0-9]+$/.test(text) ? 'a 32-bit integer' : 'an integer'}. CloudFormation refuses this template ` +
          'too ("Fn::Select requires a list argument with two elements: an integer index and a ' +
          'list"); give the index as decimal digits.'
      )
    );
  }
  throw markNonRetryable(
    new SelectOutOfBoundsRefusalError(
      `Fn::Select: the index (${shown}) is negative. CloudFormation refuses this template too ` +
        '("Fn::Select cannot select nonexistent value"); select an index inside the list.'
    )
  );
}

export function renderGetAttArg(_resolver: IntrinsicFunctionResolver, arg: unknown): string {
  if (typeof arg === 'string') return arg;
  if (typeof arg === 'object' && arg !== null && !Array.isArray(arg)) {
    const keys = Object.keys(arg as Record<string, unknown>);
    const key = keys.length === 1 ? keys[0] : undefined;
    if (key !== undefined && (key === 'Ref' || key.startsWith('Fn::'))) return `<${key}>`;
  }
  return '<intrinsic>';
}

export function describeOperandShape(
  resolver: IntrinsicFunctionResolver,
  value: unknown,
  context: ResolverContext
): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    return `an array of ${logOperand(resolver, String(value.length), context, { render: String })}`;
  }
  if (typeof value === 'string')
    return `string ${quotedRender(logOperand(resolver, value, context, { render: 'plain' }), '"')}`;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return `${typeof value} ${logOperand(resolver, String(value), context, { render: 'plain' })}`;
  }
  return typeof value;
}

export function describeSplitValueSource(
  resolver: IntrinsicFunctionResolver,
  value: unknown
): { label: string; kind: 'getatt' | 'ref' | 'other' } | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const keys = Object.keys(value as Record<string, unknown>);
  if (keys.length !== 1) return undefined;
  const key = keys[0] as string;
  // allow-template-keyed-bag-read: `key` came out of `Object.keys(value)` two
  // lines up, so it is an OWN key by construction.
  const args = (value as Record<string, unknown>)[key];

  if (key === 'Ref') {
    return typeof args === 'string'
      ? { label: `Ref ${args}`, kind: 'ref' }
      : { label: 'Ref', kind: 'ref' };
  }
  if (key !== 'Fn::GetAtt') {
    return key.startsWith('Fn::') ? { label: key, kind: 'other' } : undefined;
  }
  if (Array.isArray(args)) {
    return {
      label: `Fn::GetAtt [${args.map((a) => renderGetAttArg(resolver, a)).join(', ')}]`,
      kind: 'getatt',
    };
  }
  if (typeof args === 'string') {
    // Split on the first dot only: an attribute name may contain dots.
    const dot = args.indexOf('.');
    const rendered = dot === -1 ? args : `${args.slice(0, dot)}, ${args.slice(dot + 1)}`;
    return { label: `Fn::GetAtt [${rendered}]`, kind: 'getatt' };
  }
  return { label: 'Fn::GetAtt', kind: 'getatt' };
}

function splitValueResolvesReferences(value: unknown): boolean {
  if (typeof value === 'string') return true;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && (keys[0] === 'Fn::Join' || keys[0] === 'Fn::Sub');
}

/**
 * Refuse arrays, as CloudFormation does. Mark non-retryable: the message carries template text
 * that the substring-matching retry classifier could match.
 */
export async function resolveSplit(
  resolver: IntrinsicFunctionResolver,
  splitArgs: [string, unknown],
  context: ResolverContext,
  splitSource: object
): Promise<unknown> {
  const [delimiter, value] = splitArgs;

  const { value: resolvedValue, ...from } = await resolveKeepingHeldText(resolver, value, context);

  if (typeof resolvedValue !== 'string') {
    const source = describeSplitValueSource(resolver, value);
    const sourceClause = source
      ? ` (from ${logOperand(resolver, source.label, context, { render: 'plain' })})`
      : '';
    if (Array.isArray(resolvedValue)) {
      const remedy =
        source?.kind === 'ref'
          ? `A list-typed parameter — any List<...> type (List<AWS::EC2::Subnet::Id>, ` +
            `List<Number>, …) or CommaDelimitedList — is already a list.`
          : source?.kind === 'getatt'
            ? `A list-valued Fn::GetAtt (for example ` +
              `AWS::Route53::HostedZone.NameServers or AWS::EC2::VPC.Ipv6CidrBlocks) ` +
              `already returns a list. If you wrote the Fn::Split as a workaround for ` +
              `cdkd resolving that attribute to a comma-delimited string, that bug is ` +
              `fixed and the workaround is no longer needed.`
            : `Several intrinsics already return a list — among them a ` +
              `list-valued Fn::GetAtt, a Ref to a list-typed parameter (any ` +
              `List<...> type or CommaDelimitedList), Fn::GetAZs, Fn::Cidr, ` +
              `and Fn::Split itself.`;
      throw markNonRetryable(
        new IntrinsicResolutionRefusalError(
          `Fn::Split: the value to split${sourceClause} is ALREADY a list ` +
            `(an array of ${logOperand(resolver, `${resolvedValue.length} item${resolvedValue.length === 1 ? '' : 's'}`, context, { render: String })}), ` +
            `not a string. CloudFormation rejects Fn::Split over a list too, so this ` +
            `template is not valid CloudFormation either. Remove the Fn::Split and use ` +
            `the value directly. ${remedy}`
        )
      );
    }
    const got = resolvedValue === null ? 'null' : typeof resolvedValue;
    throw markNonRetryable(
      new IntrinsicResolutionRefusalError(
        `Fn::Split: the value to split${sourceClause} must be a string, got ${got}. ` +
          `Fn::Split accepts only a string; check the value or the intrinsic that ` +
          `produced it.`
      )
    );
  }

  // Comparison passes hold secrets as tokens: keep a token whole only if the real pass resolves it
  // before splitting.
  const result =
    context.skipDynamicReferences === true && typeof delimiter === 'string'
      ? splitOutsideDynamicReferences(
          resolvedValue,
          delimiter,
          splitValueResolvesReferences(value)
            ? () => true
            : (token) =>
                standsForInheritedSecret(context.inheritedSecrets, token) ||
                context.secretStandInTokens?.has(token) === true
        )
      : resolvedValue.split(delimiter);
  // Record pieces of log-only needles BEFORE the debug line; keep them log-only so persist walks
  // never read them.
  let lineContext = context;
  if (context.recordedSecretValues) {
    recordPersistedSecretSplitFragments(
      context.recordedSecretValues,
      resolvedValue,
      String(delimiter),
      result
    );
  }
  if (hasLogOnlyNeedles(resolver, context)) {
    if (context.recordedSecretValues) {
      recordLogOnlySplitFragments(
        [context.inheritedSecrets, context.recordedSecretValues],
        context.recordedSecretValues,
        resolvedValue,
        String(delimiter),
        result
      );
    } else {
      const linePieces: RecordedSecretValues = new Map();
      if (context.printingSecrets !== undefined) {
        carryLogOnlyValues(context.printingSecrets, linePieces);
      }
      recordLogOnlySplitFragments(
        [context.inheritedSecrets],
        linePieces,
        resolvedValue,
        String(delimiter),
        result
      );
      lineContext = { ...context, printingSecrets: linePieces };
    }
  }
  if (context.printingSecrets !== undefined && hasLogOnlyValues(context.printingSecrets)) {
    recordLogOnlySplitFragments(
      [context.printingSecrets],
      context.printingSecrets,
      resolvedValue,
      String(delimiter),
      result
    );
  }
  if (context.secretNameSink !== undefined && hasLogOnlyValues(context.secretNameSink)) {
    recordLogOnlySplitFragments(
      [context.secretNameSink],
      context.secretNameSink,
      resolvedValue,
      String(delimiter),
      result
    );
  }
  const holdsSecret =
    maskRenderedNeedlesForLog(resolver, resolvedValue, lineContext) !== resolvedValue;
  // An empty delimiter yields characters no needle can mask: print `***`. Per-character log twins
  // would move state.
  const characterCut = String(delimiter) === '' && holdsSecret;
  const pieceTwins = characterCut
    ? result.map(() => SECRET_MASK)
    : splitLogTwins(resolver, resolvedValue, delimiter, result, context);
  resolver.logger.debug(
    `Resolved Fn::Split: split by ${logOperand(resolver, String(delimiter), lineContext, { render: (text) => splitDelimiterRender(resolver, text, lineContext) })} resolved to ${logOperand(resolver, JSON.stringify(maskValueLeaves(resolver, pieceTwins, lineContext)), lineContext, { structured: true })}`
  );
  // Twins mask the other pieces where they print; a nested parameter fed one reads the note.
  if (
    holdsSecret ||
    pieceTwins.some((twin, index) => twin !== result[index]) ||
    operandDisplayTainted(context)
  ) {
    markSecretCut(characterCut);
  }
  return (await resolvePickedText(resolver, result, from, context, splitSource)) as unknown[];
}

function readsStackId(node: unknown): boolean {
  if (typeof node === 'string') return false;
  if (Array.isArray(node)) return node.some(readsStackId);
  if (node === null || typeof node !== 'object') return false;
  const record = node as Record<string, unknown>;
  if (record['Ref'] === 'AWS::StackId') return true;
  const sub = record['Fn::Sub'];
  const subText = typeof sub === 'string' ? sub : Array.isArray(sub) ? sub[0] : undefined;
  if (typeof subText === 'string' && subText.includes('${AWS::StackId}')) return true;
  return Object.values(record).some(readsStackId);
}

/** An index text CloudFormation refuses; `cdkd diff` names the index, not the list, as what may change. */
export function isSelectIndexRefusal(error: unknown): boolean {
  return causedBy(error, SelectIndexRefusalError);
}

export function isSelectOutOfBounds(error: unknown): boolean {
  return causedBy(error, SelectOutOfBoundsRefusalError);
}

export function isSubValueRefusal(error: unknown): boolean {
  return causedBy(error, SubValueRefusalError);
}

function causedBy(error: unknown, type: new (message: string) => Error): boolean {
  for (let link = error, depth = 0; link instanceof Error && depth < 16; depth++) {
    if (link instanceof type) return true;
    link = (link as { cause?: unknown }).cause;
  }
  return false;
}
