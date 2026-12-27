import { mentionsMask } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { GetParameterCommand } from '@aws-sdk/client-ssm';
import { displayIdent } from '../../../utils/display-safe.js';
import {
  boundParameterText,
  isSsmParameterType,
  ssmTypeRefusal,
} from '../../../utils/parameter-types.js';
import { type Parameter } from '@aws-sdk/client-cloudformation';
import { CdkdError } from '../../../utils/error-handler.js';
import { nullPrototypeRecord } from '../../../utils/own-keys.js';
import {
  nestedRowParametersByName,
  unsplittableRowParameters,
} from '../../../deployment/secret-redaction/nested-row-parameters.js';
import { S3StateBackend } from '../../../state/s3-state-backend.js';
import {
  AWS_NO_VALUE,
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../deployment/intrinsic-function-resolver.js';
import { AwsClients } from '../../../utils/aws-clients.js';
import { type StackState } from '../../../types/state.js';
import { stateSecretNameNeedles } from '../../../deployment/secret-name-needles.js';
import { type CdkdStateStackTree, quotedOrNotShown, recordValueOrNotShown } from './render.js';
import { flattenCdkdStateTreeRootFirst } from './stack-tree.js';
import { stackIdTailOf } from '../../../state/stack-id-tail.js';
import { stackNameResolverFor } from '../../../state/nested-stack-name.js';
import { declaresNoEcho } from '../../../deployment/noecho-declared.js';
import { coerceParameterTypedValue } from '../../../deployment/intrinsic-resolver/support.js';
import { recordLogOnlyValue } from '../../../deployment/secret-redaction/log-only.js';
import { type RecordedSecretValues } from '../../../deployment/secret-redaction/pairs.js';
import {
  conditionDefinitionsReadByRow,
  rowConditionVerdicts,
  rowParametersBlock,
} from './row-conditions.js';

export function parseParameterOverrides(tokens: string[] | undefined): Record<string, string> {
  const map: Record<string, string> = {};
  if (!tokens) return map;
  for (const t of tokens) {
    const eq = t.indexOf('=');
    if (eq < 1) {
      throw new Error(
        `Invalid --parameter ${quotedOrNotShown(t)}: expected 'Key=Value' (e.g. --parameter Env=prod)`
      );
    }
    const key = t.slice(0, eq).trim();
    const value = t.slice(eq + 1);
    if (!key) {
      throw new Error(`Invalid --parameter ${quotedOrNotShown(t)}: key is empty`);
    }
    map[key] = value;
  }
  return map;
}

export function resolveTemplateParameters(
  template: Record<string, unknown>,
  userOverrides: Record<string, string>
): { parameters: Parameter[]; missing: string[] } {
  const tplParams = template['Parameters'];
  if (!tplParams || typeof tplParams !== 'object' || Array.isArray(tplParams)) {
    const stray = Object.keys(userOverrides);
    if (stray.length > 0) {
      throw new Error(
        `--parameter override(s) supplied (${stray.map((n) => quotedOrNotShown(n)).join(', ')}) ` +
          `but template has no Parameters section.`
      );
    }
    return { parameters: [], missing: [] };
  }

  const parameters: Parameter[] = [];
  const missing: string[] = [];
  const known = new Set<string>();

  for (const [name, raw] of Object.entries(tplParams as Record<string, unknown>)) {
    known.add(name);
    const def = (raw ?? {}) as { Default?: unknown };
    const override = Object.hasOwn(userOverrides, name) ? userOverrides[name] : undefined;
    if (override !== undefined) {
      parameters.push({ ParameterKey: name, ParameterValue: boundParameterText(override) });
      continue;
    }
    if ('Default' in def) {
      const value = boundParameterText(
        typeof def.Default === 'string' ? def.Default : String(def.Default)
      );
      parameters.push({ ParameterKey: name, ParameterValue: value });
      continue;
    }
    missing.push(name);
  }

  for (const name of Object.keys(userOverrides)) {
    if (!known.has(name)) {
      throw new Error(
        `--parameter override ${quotedOrNotShown(name)} does not match any parameter in the ` +
          `synthesized template (template declares: ` +
          `${[...known].map((n) => quotedOrNotShown(n)).join(', ') || '(none)'})`
      );
    }
  }

  return { parameters, missing };
}

export function rootParameterValues(
  template: Record<string, unknown>,
  parameterFlags: string[] | undefined
): Record<string, string> {
  try {
    const { parameters } = resolveTemplateParameters(
      template,
      parseParameterOverrides(parameterFlags)
    );
    return parameterValuesOf(parameters);
  } catch {
    return {};
  }
}

export function parameterValuesOf(parameters: readonly Parameter[]): Record<string, string> {
  const out = nullPrototypeRecord<string>();
  for (const p of parameters) {
    if (typeof p.ParameterKey === 'string' && typeof p.ParameterValue === 'string') {
      out[p.ParameterKey] = p.ParameterValue;
    }
  }
  return out;
}

export { isSsmParameterType };

function isSsmListParameterType(type: unknown): boolean {
  if (!isSsmParameterType(type)) return false;
  const inner = (type as string).slice('AWS::SSM::Parameter::Value<'.length);
  return inner.startsWith('List<') || inner.startsWith('CommaDelimitedList>');
}

export function extractChildImportParameters(
  parentTemplate: Record<string, unknown>,
  childLogicalId: string,
  conditions?: Readonly<Record<string, boolean>>
): { params: Parameter[]; intrinsicSkipped: string[] } {
  const resources = parentTemplate['Resources'];
  if (!resources || typeof resources !== 'object' || Array.isArray(resources)) {
    return { params: [], intrinsicSkipped: [] };
  }
  const row = (resources as Record<string, unknown>)[childLogicalId];
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    return { params: [], intrinsicSkipped: [] };
  }
  const props = (row as { Properties?: unknown }).Properties;
  if (!props || typeof props !== 'object' || Array.isArray(props)) {
    return { params: [], intrinsicSkipped: [] };
  }
  const block = (props as { Parameters?: unknown }).Parameters;
  const rawParams = nestedRowParametersByName(block, conditions);
  // No name can be read from it, so the warning names the block's own key.
  if (rawParams === undefined && unsplittableRowParameters(block)) {
    return { params: [], intrinsicSkipped: Object.keys(block as object) };
  }
  if (rawParams === undefined) return { params: [], intrinsicSkipped: [] };
  const out: Parameter[] = [];
  const intrinsicSkipped: string[] = [];
  for (const [k, v] of Object.entries(rawParams)) {
    if (typeof v === 'string') {
      out.push({ ParameterKey: k, ParameterValue: boundParameterText(v) });
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      out.push({ ParameterKey: k, ParameterValue: String(v) });
    } else {
      intrinsicSkipped.push(k);
    }
  }
  return { params: out, intrinsicSkipped };
}

/** The resolver would take an unknown condition's FALSE branch: a guess. Follows taken branches. */
function readsUnknownCondition(
  node: unknown,
  conditions: Readonly<Record<string, boolean>> | undefined,
  depth: number
): boolean {
  if (node === null || typeof node !== 'object') return false;
  // Past the walk's depth an Fn::If may still hide: fail closed.
  if (depth > 64) return true;
  if (Array.isArray(node))
    return node.some((item) => readsUnknownCondition(item, conditions, depth + 1));
  return Object.entries(node).some(([key, inner]) => {
    if (key === 'Fn::If' && Array.isArray(inner)) {
      const name: unknown = inner[0];
      if (
        typeof name !== 'string' ||
        conditions === undefined ||
        !Object.hasOwn(conditions, name)
      ) {
        return true;
      }
      return readsUnknownCondition(conditions[name] ? inner[1] : inner[2], conditions, depth + 1);
    }
    return readsUnknownCondition(inner, conditions, depth + 1);
  });
}

/** Whether a whole-block `Fn::If` chain reaches a condition with no verdict before naming a map. */
function blockSelectionUndecided(
  block: unknown,
  conditions: Readonly<Record<string, boolean>> | undefined
): boolean {
  let node = block;
  for (let depth = 0; depth <= 64; depth++) {
    const inner =
      node !== null && typeof node === 'object' && !Array.isArray(node)
        ? (node as Record<string, unknown>)['Fn::If']
        : undefined;
    if (!Array.isArray(inner)) return false;
    const name: unknown = inner[0];
    if (typeof name !== 'string' || conditions === undefined || !Object.hasOwn(conditions, name)) {
      return true;
    }
    node = conditions[name] ? inner[1] : inner[2];
  }
  return true;
}

export async function resolveChildImportParameters(
  parentTemplate: Record<string, unknown>,
  parentResolverContext: ResolverContext,
  childLogicalId: string,
  resolver: IntrinsicFunctionResolver
): Promise<{ params: Parameter[]; intrinsicSkipped: string[] }> {
  const conditions = parentResolverContext.conditions;
  const base = extractChildImportParameters(parentTemplate, childLogicalId, conditions);
  if (base.intrinsicSkipped.length === 0) {
    return base;
  }
  const resources = parentTemplate['Resources'];
  if (!resources || typeof resources !== 'object' || Array.isArray(resources)) {
    return base;
  }
  const row = (resources as Record<string, unknown>)[childLogicalId];
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    return base;
  }
  const props = (row as { Properties?: unknown }).Properties;
  if (!props || typeof props !== 'object' || Array.isArray(props)) {
    return base;
  }
  const block = (props as { Parameters?: unknown }).Parameters;
  const rawParams = nestedRowParametersByName(block, conditions);
  if (rawParams === undefined) return base;
  if (rawParams !== block && blockSelectionUndecided(block, conditions)) {
    return { params: [], intrinsicSkipped: Object.keys(rawParams) };
  }

  const resolvedParams: Parameter[] = [...base.params];
  const stillSkipped: string[] = [];
  for (const key of base.intrinsicSkipped) {
    const intrinsicValue = rawParams[key];
    if (readsUnknownCondition(intrinsicValue, conditions, 0)) {
      stillSkipped.push(key);
      continue;
    }
    let result: unknown;
    try {
      result = await resolver.resolve(intrinsicValue, parentResolverContext);
    } catch {
      stillSkipped.push(key);
      continue;
    }
    // Refuse a masked value: passing `***` or using the child's Default declares a value the child
    // was not deployed with.
    if (mentionsMask(result ?? null)) {
      throw new CdkdError(
        `Cannot export the nested stack row ${quotedOrNotShown(childLogicalId)}: its parameter ` +
          `${quotedOrNotShown(key)} resolves from a value cdkd stores only as the redaction mask ` +
          `(***), a NoEcho value, so the export has no value to pass to the child. ` +
          `Export the stack without that nested stack and adopt it into CloudFormation by hand, ` +
          `passing the parameter value yourself.`,
        'EXPORT_MASKED_CHILD_PARAMETER'
      );
    }
    if (result === AWS_NO_VALUE) continue;
    if (result === undefined || result === null) {
      stillSkipped.push(key);
      continue;
    }
    if (typeof result === 'string') {
      resolvedParams.push({ ParameterKey: key, ParameterValue: boundParameterText(result) });
    } else if (typeof result === 'number' || typeof result === 'boolean') {
      resolvedParams.push({ ParameterKey: key, ParameterValue: String(result) });
    } else if (Array.isArray(result)) {
      resolvedParams.push({
        ParameterKey: key,
        ParameterValue: boundParameterText((result as unknown[]).map((e) => String(e)).join(',')),
      });
    } else {
      stillSkipped.push(key);
    }
  }
  return { params: resolvedParams, intrinsicSkipped: stillSkipped };
}

export type SsmParameterReader = (name: string) => Promise<{ value: string; type?: string }>;

/** Never set WithDecryption: SecureString is refused, so no secret is read. */
export function ssmParameterReader(client: AwsClients['ssm']): SsmParameterReader {
  return async (name) => {
    const resp = await client.send(new GetParameterCommand({ Name: name, WithDecryption: false }));
    const value = resp.Parameter?.Value;
    if (typeof value !== 'string') {
      throw Object.assign(new Error('GetParameter returned no value'), { name: 'NoValue' });
    }
    return { value, ...(resp.Parameter?.Type !== undefined && { type: resp.Parameter.Type }) };
  };
}

/**
 * Over-approximates on purpose: a missed parameter would reach the child as the SSM parameter's
 * name.
 */
function childRowMentionsParameter(
  parentTemplate: Record<string, unknown>,
  childLogicalId: string,
  name: string
): boolean {
  // The conditions the row reads too: the deploy evaluated them on the parameter's value.
  const read = [
    rowParametersBlock(parentTemplate, childLogicalId),
    ...conditionDefinitionsReadByRow(parentTemplate, childLogicalId),
  ];
  const subRef = '$' + '{' + name;
  const walk = (v: unknown): boolean => {
    if (typeof v === 'string')
      return v === name || v.includes(subRef + '}') || v.includes(subRef + '.');
    if (Array.isArray(v)) return v.some(walk);
    if (v && typeof v === 'object') return Object.values(v as Record<string, unknown>).some(walk);
    return false;
  };
  return walk(read);
}

export class SsmChildParameterRefusalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsmChildParameterRefusalError';
  }
}

async function resolveSsmParameterForChild(args: {
  parentStackName: string;
  parentIsRoot: boolean;
  childStackName: string;
  parameterKey: string;
  ssmName: string;
  /** The name of a NoEcho parameter's SSM key is itself withheld. */
  hidden: boolean;
  read: SsmParameterReader | undefined;
  cache: Map<string, Promise<{ value: string; type?: string }>>;
}): Promise<string> {
  const { parentStackName, childStackName, parameterKey, ssmName } = args;
  const context =
    `Stack ${quotedOrNotShown(parentStackName)} passes its SSM-typed Parameter ` +
    // recordValueOrNotShown, not showRecordValue: this refusal ends on a `--parameter` remedy.
    `${quotedOrNotShown(parameterKey)} (SSM parameter ${args.hidden ? '<redacted>' : recordValueOrNotShown(ssmName)}) to nested stack ` +
    `${quotedOrNotShown(childStackName)}. CloudFormation hands a nested stack the parameter's VALUE, ` +
    `and after the export that stack is a standalone CloudFormation stack, so cdkd export reads ` +
    `the value with ssm:GetParameter before migrating anything.`;
  if (args.read === undefined) {
    throw new SsmChildParameterRefusalError(`${context} No SSM client was available to read it.`);
  }
  const read = args.read;
  let got: { value: string; type?: string };
  try {
    let pending = args.cache.get(ssmName);
    if (pending === undefined) {
      pending = read(ssmName);
      args.cache.set(ssmName, pending);
    }
    got = await pending;
  } catch (err) {
    // Only the error name: its message can quote the parameter name.
    const errName = err instanceof Error ? displayIdent(err.name) : 'an unknown error';
    const remedy = args.parentIsRoot
      ? `Grant ssm:GetParameter on that parameter, or pass a readable one for ` +
        `${quotedOrNotShown(parameterKey)} with '--parameter <Key>=<Name>', and re-run.`
      : `Grant ssm:GetParameter on that parameter, or change the name the parent row passes to ` +
        `${quotedOrNotShown(parameterKey)}, and re-run.`;
    throw new SsmChildParameterRefusalError(`${context} The read failed (${errName}). ${remedy}`);
  }
  const refused = ssmTypeRefusal(got.type);
  if (refused !== undefined) {
    throw new SsmChildParameterRefusalError(
      `${context} ${refused}; pass a String or StringList parameter instead.`
    );
  }
  return got.value;
}

export interface ResolvedParamsStackNode {
  cdkdName: string;
  template: Record<string, unknown>;
  state: StackState;
}

/**
 * Resolve root-first (a child needs its parent's resolved Parameters), though IMPORT runs
 * leaf-first.
 */
export async function buildResolvedParametersPerStack(args: {
  rootStackName: string;
  rootParameters: Parameter[];
  perStackNodes: ResolvedParamsStackNode[];
  tree: CdkdStateStackTree;
  resolver: IntrinsicFunctionResolver;
  stateBackend?: S3StateBackend;
  readSsmParameter?: SsmParameterReader;
}): Promise<{
  paramsByCdkdName: Map<string, Parameter[]>;
  intrinsicSkippedByCdkdName: Map<string, string[]>;
}> {
  const ssmCache = new Map<string, Promise<{ value: string; type?: string }>>();
  const paramsByCdkdName = new Map<string, Parameter[]>();
  const intrinsicSkippedByCdkdName = new Map<string, string[]>();
  paramsByCdkdName.set(args.rootStackName, args.rootParameters);

  const nodeByName = new Map(args.perStackNodes.map((n) => [n.cdkdName, n]));
  // Plaintexts an ancestor holds as NoEcho: a child may declare the parameter it is passed plain.
  const secretTextsByStack = new Map<string, readonly string[]>();
  for (const ref of flattenCdkdStateTreeRootFirst(args.tree)) {
    if (ref.stackName === args.rootStackName) continue;
    const node = nodeByName.get(ref.stackName);
    if (!node) {
      throw new Error(
        `buildResolvedParametersPerStack: tree node ${quotedOrNotShown(ref.stackName)} has no per-stack ` +
          `template/state entry. This is a cdkd bug.`
      );
    }
    const parentLogicalId = node.state.parentLogicalId;
    const parentStackName = node.state.parentStack;
    if (!parentLogicalId || !parentStackName) {
      throw new Error(
        `buildResolvedParametersPerStack: child ${quotedOrNotShown(node.cdkdName)} state is missing ` +
          `parentLogicalId / parentStack (v6 fields). Re-deploy or re-import the parent stack.`
      );
    }
    const parentNode = nodeByName.get(parentStackName);
    if (!parentNode) {
      throw new Error(
        `buildResolvedParametersPerStack: child ${quotedOrNotShown(node.cdkdName)} references parent ` +
          `${quotedOrNotShown(parentStackName)} which is not in the per-stack node list — tree shape is inconsistent.`
      );
    }
    // Null prototype: a `__proto__` parameter key must become an own key.
    const parentParamValues = Object.create(null) as Record<string, unknown>;
    const declaredParentParameters = parentNode.template['Parameters'];
    const declaredOf = (key: string): { Type?: unknown; Default?: unknown } | undefined =>
      declaredParentParameters &&
      typeof declaredParentParameters === 'object' &&
      Object.hasOwn(declaredParentParameters, key)
        ? ((declaredParentParameters as Record<string, unknown>)[key] as
            | { Type?: unknown; Default?: unknown }
            | undefined)
        : undefined;
    const inheritedTexts = secretTextsByStack.get(parentStackName) ?? [];
    const given = [...(paramsByCdkdName.get(parentStackName) ?? [])];
    if (parentStackName !== args.rootStackName && declaredParentParameters) {
      // A key the grandparent row does not pass takes its Default there, as the deploy bound it.
      const skipped = new Set(intrinsicSkippedByCdkdName.get(parentStackName) ?? []);
      const passed = new Set(given.map((p) => p.ParameterKey));
      for (const key of Object.keys(declaredParentParameters)) {
        const fallback = declaredOf(key)?.Default;
        if (passed.has(key) || skipped.has(key) || fallback === undefined || fallback === null) {
          continue;
        }
        const text =
          typeof fallback === 'string' ||
          typeof fallback === 'number' ||
          typeof fallback === 'boolean'
            ? String(fallback)
            : Array.isArray(fallback)
              ? fallback.map((item) => String(item)).join(',')
              : undefined;
        if (text !== undefined) given.push({ ParameterKey: key, ParameterValue: text });
      }
    }
    for (const p of given) {
      if (p.ParameterKey === undefined) continue;
      const type = declaredOf(p.ParameterKey)?.Type;
      if (
        !isSsmParameterType(type) ||
        typeof p.ParameterValue !== 'string' ||
        !childRowMentionsParameter(parentNode.template, parentLogicalId, p.ParameterKey)
      ) {
        const listed =
          typeof p.ParameterValue === 'string' &&
          typeof type === 'string' &&
          !isSsmParameterType(type) &&
          type !== 'List<Number>'
            ? coerceParameterTypedValue(p.ParameterValue, type)
            : undefined;
        parentParamValues[p.ParameterKey] = Array.isArray(listed)
          ? listed
          : typeof p.ParameterValue === 'string'
            ? boundParameterText(p.ParameterValue)
            : p.ParameterValue;
        continue;
      }
      const stored = await resolveSsmParameterForChild({
        parentStackName,
        parentIsRoot: parentStackName === args.rootStackName,
        childStackName: node.cdkdName,
        parameterKey: p.ParameterKey,
        ssmName: boundParameterText(p.ParameterValue),
        hidden:
          declaresNoEcho(declaredOf(p.ParameterKey)) ||
          inheritedTexts.some((text) => text !== '' && p.ParameterValue!.includes(text)),
        read: args.readSsmParameter,
        cache: ssmCache,
      });
      parentParamValues[p.ParameterKey] = isSsmListParameterType(type)
        ? stored.split(',').map((v) => v.trim())
        : boundParameterText(stored);
    }
    const secretTexts = [...inheritedTexts];
    for (const key of Object.keys(parentParamValues)) {
      if (!declaresNoEcho(declaredOf(key))) continue;
      const value = parentParamValues[key];
      for (const text of Array.isArray(value) ? value : [value]) {
        if (typeof text === 'string' && text !== '') secretTexts.push(text);
      }
    }
    secretTextsByStack.set(node.cdkdName, secretTexts);
    const logMasks: RecordedSecretValues = new Map();
    for (const text of secretTexts) recordLogOnlyValue(logMasks, text);
    const parentResolverContext: ResolverContext = {
      template: parentNode.template as unknown as ResolverContext['template'],
      recordedSecretValues: logMasks,
      resources: parentNode.state.resources,
      secretNameNeedles: stateSecretNameNeedles(parentNode.state.resources),
      secretNameSink: new Map<string, string>(),
      parameters: parentParamValues,
      stackName: parentNode.cdkdName,
      stackIdTail: () => stackIdTailOf(parentNode.state, parentNode.cdkdName),
      resolvedStackName: stackNameResolverFor(
        parentNode.cdkdName,
        parentNode.state,
        (name) => nodeByName.get(name)?.state
      ),
      stackIdOverride: () => parentNode.state?.signalReceiverStackId,
      ...(args.stateBackend && { stateBackend: args.stateBackend }),
    };
    const conditions = await rowConditionVerdicts({
      template: parentNode.template,
      logicalId: parentLogicalId,
      context: parentResolverContext,
      resolver: args.resolver,
    });
    if (conditions !== undefined) parentResolverContext.conditions = conditions;
    const { params, intrinsicSkipped } = await resolveChildImportParameters(
      parentNode.template,
      parentResolverContext,
      parentLogicalId,
      args.resolver
    );
    paramsByCdkdName.set(node.cdkdName, params);
    if (intrinsicSkipped.length > 0) {
      intrinsicSkippedByCdkdName.set(node.cdkdName, intrinsicSkipped);
    }
  }
  return { paramsByCdkdName, intrinsicSkippedByCdkdName };
}
