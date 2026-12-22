import { mentionsDynamicReference } from '../../../deployment/secret-redaction/recorded-secrecy.js';
import { AccountIdUnavailableError } from '../../../utils/error-handler.js';
import { getAccountInfo } from '../../../deployment/intrinsic-function-resolver.js';
import { defineOwnKey } from '../../../utils/own-keys.js';
import { canonicalizeRegion, derivePartitionAndUrlSuffix } from '../../../utils/aws-partition.js';

/**
 * AWS::StackName/StackId are excluded on purpose: cdkd's values differ from those in
 * CloudFormation-deployed names.
 */
const IMPORT_PREPASS_PSEUDO_PARAMETERS: ReadonlySet<string> = new Set([
  'AWS::AccountId',
  'AWS::Region',
  'AWS::Partition',
  'AWS::URLSuffix',
]);

const SUB_PLACEHOLDER = /\$\{(!)?([^}]*)\}/g;

function isClosedOperand(value: unknown, needs: Set<string>): boolean {
  return typeof value === 'string' || collectPseudoParameterClosure(value, needs);
}

function collectPseudoParameterClosure(value: unknown, needs: Set<string>): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 1) return false;
  const key = keys[0] as string;
  const arg = (value as Record<string, unknown>)[key];
  if (key === 'Ref') {
    if (typeof arg !== 'string' || !IMPORT_PREPASS_PSEUDO_PARAMETERS.has(arg)) return false;
    needs.add(arg);
    return true;
  }
  if (key === 'Fn::Join') {
    if (!Array.isArray(arg) || arg.length !== 2) return false;
    const [delimiter, items] = arg as unknown[];
    if (typeof delimiter !== 'string' || !Array.isArray(items)) return false;
    return items.every((item) => isClosedOperand(item, needs));
  }
  if (key === 'Fn::Sub') {
    const parts = subParts(arg);
    if (parts === undefined) return false;
    const { body, variables } = parts;
    if (!Object.values(variables).every((v) => isClosedOperand(v, needs))) return false;
    for (const match of body.matchAll(SUB_PLACEHOLDER)) {
      if (match[1] === '!') continue;
      const name = match[2] as string;
      if (Object.hasOwn(variables, name)) continue;
      if (!IMPORT_PREPASS_PSEUDO_PARAMETERS.has(name)) return false;
      needs.add(name);
    }
    return true;
  }
  return false;
}

function subParts(arg: unknown): { body: string; variables: Record<string, unknown> } | undefined {
  if (typeof arg === 'string') return { body: arg, variables: {} };
  if (!Array.isArray(arg) || arg.length !== 2) return undefined;
  const [body, variables] = arg as unknown[];
  if (typeof body !== 'string') return undefined;
  if (variables === null || typeof variables !== 'object' || Array.isArray(variables)) {
    return undefined;
  }
  return { body, variables: variables as Record<string, unknown> };
}

function evaluatePseudoParameterClosure(
  value: unknown,
  values: ReadonlyMap<string, string>
): string {
  if (typeof value === 'string') return value;
  const obj = value as Record<string, unknown>;
  if ('Ref' in obj) return values.get(obj['Ref'] as string) as string;
  if ('Fn::Join' in obj) {
    const [delimiter, items] = obj['Fn::Join'] as [string, unknown[]];
    return items.map((item) => evaluatePseudoParameterClosure(item, values)).join(delimiter);
  }
  const { body, variables } = subParts(obj['Fn::Sub']) as {
    body: string;
    variables: Record<string, unknown>;
  };
  return body.replace(SUB_PLACEHOLDER, (_match, bang: string | undefined, name: string) => {
    if (bang === '!') return `\${${name}}`;
    if (Object.hasOwn(variables, name)) {
      return evaluatePseudoParameterClosure(variables[name], values);
    }
    return values.get(name) as string;
  });
}

function isIntrinsicShape(value: Record<string, unknown>): boolean {
  const keys = Object.keys(value);
  return keys.length === 1 && (keys[0] === 'Ref' || (keys[0] as string).startsWith('Fn::'));
}

/**
 * Do not use IntrinsicFunctionResolver.resolve: it would fetch any {{resolve:}} reference the
 * assembled string spells.
 */
export async function resolvePseudoParameterIntrinsics(
  value: unknown,
  region: string
): Promise<unknown> {
  const canonicalRegion = canonicalizeRegion(region);
  const { partition, urlSuffix } = derivePartitionAndUrlSuffix(canonicalRegion);
  const values = new Map<string, string>([
    ['AWS::Region', canonicalRegion],
    ['AWS::Partition', partition],
    ['AWS::URLSuffix', urlSuffix],
  ]);
  const walk = async (node: unknown): Promise<unknown> => {
    if (node === null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return Promise.all(node.map(walk));
    const obj = node as Record<string, unknown>;
    if (isIntrinsicShape(obj)) {
      const needs = new Set<string>();
      if (!collectPseudoParameterClosure(obj, needs)) return node;
      if (needs.has('AWS::AccountId')) {
        let accountId: string;
        try {
          accountId = (await getAccountInfo()).accountId;
        } catch (error) {
          if (error instanceof AccountIdUnavailableError) return node;
          throw error;
        }
        values.set('AWS::AccountId', accountId);
      }
      const resolved = evaluatePseudoParameterClosure(obj, values);
      return mentionsDynamicReference(resolved) ? node : resolved;
    }
    // Use defineOwnKey so a `__proto__` template key stays a key.
    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      defineOwnKey(result, k, await walk(v));
    }
    return result;
  };
  return walk(value);
}
