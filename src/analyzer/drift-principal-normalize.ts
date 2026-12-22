/**
 * AWS renders an IAM principal as ARN or unique id; rewrite BOTH sides, only for proven pairs,
 * else keep the drift.
 */

import { hasPlainPrototype, nullPrototypeRecord } from '../utils/own-keys.js';

const PRINCIPAL_UNIQUE_ID_RE = /^A(?:ROA|IDA)[A-Z0-9]{6,}$/;

const IAM_PRINCIPAL_ARN_RE = /^arn:[a-z0-9-]+:iam::\d{12}:(role|user)\/(.+)$/;

export function parseIamPrincipalArn(
  arn: string
): { kind: 'role' | 'user'; name: string } | undefined {
  const match = IAM_PRINCIPAL_ARN_RE.exec(arn);
  if (!match) return undefined;
  const name = match[2]!.split('/').pop();
  if (!name) return undefined;
  return { kind: match[1] as 'role' | 'user', name };
}

export type PrincipalUniqueIdResolver = (arn: string) => Promise<string | undefined>;

function collectPrincipalStrings(value: unknown, out: string[]): void {
  if (Array.isArray(value)) {
    for (const element of value) collectPrincipalStrings(element, out);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [key, member] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'Principal' || key === 'NotPrincipal') {
      pushPrincipalValue(member, out);
    }
    collectPrincipalStrings(member, out);
  }
}

function pushPrincipalValue(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const element of value) if (typeof element === 'string') out.push(element);
    return;
  }
  if (!value || typeof value !== 'object') return;
  const awsMember = (value as Record<string, unknown>)['AWS'];
  if (typeof awsMember === 'string') out.push(awsMember);
  else if (Array.isArray(awsMember))
    for (const element of awsMember) if (typeof element === 'string') out.push(element);
}

export function collectPrincipalForms(value: unknown): {
  uniqueIds: Set<string>;
  arns: Set<string>;
} {
  const strings: string[] = [];
  collectPrincipalStrings(value, strings);
  const uniqueIds = new Set<string>();
  const arns = new Set<string>();
  for (const s of strings) {
    if (PRINCIPAL_UNIQUE_ID_RE.test(s)) uniqueIds.add(s);
    else if (IAM_PRINCIPAL_ARN_RE.test(s)) arns.add(s);
  }
  return { uniqueIds, arns };
}

export function holdsPrincipalForm(value: unknown, form: 'uniqueIds' | 'arns'): boolean {
  if (typeof value !== 'string' && collectPrincipalForms(value)[form].size > 0) return true;
  return embeddedJsonDocuments(value).some((document) => holdsPrincipalForm(document, form));
}

function embeddedJsonDocuments(value: unknown): unknown[] {
  const out: unknown[] = [];
  const walk = (node: unknown): void => {
    if (typeof node === 'string') {
      if (!node.trimStart().startsWith('{')) return;
      try {
        out.push(JSON.parse(node) as unknown);
      } catch {
        // Not JSON: no document to search.
      }
      return;
    }
    if (!node || typeof node !== 'object') return;
    for (const member of Array.isArray(node) ? node : Object.values(node)) walk(member);
  };
  walk(value);
  return out;
}

/**
 * Principal positions only: elsewhere (e.g. Condition) a unique id and an ARN are not
 * interchangeable.
 */
export function rewritePrincipalUniqueIds(
  value: unknown,
  arnByUniqueId: ReadonlyMap<string, string>
): unknown {
  if (Array.isArray(value)) return value.map((el) => rewritePrincipalUniqueIds(el, arnByUniqueId));
  if (!value || typeof value !== 'object') return value;
  if (!hasPlainPrototype(value)) return value;
  const out = nullPrototypeRecord();
  for (const [key, member] of Object.entries(value as Record<string, unknown>)) {
    out[key] =
      key === 'Principal' || key === 'NotPrincipal'
        ? rewritePrincipalValue(member, arnByUniqueId)
        : rewritePrincipalUniqueIds(member, arnByUniqueId);
  }
  return out;
}

function rewritePrincipalValue(
  value: unknown,
  arnByUniqueId: ReadonlyMap<string, string>
): unknown {
  const swap = (s: unknown): unknown =>
    typeof s === 'string'
      ? (arnByUniqueId.get(s) ?? s)
      : rewritePrincipalUniqueIds(s, arnByUniqueId);
  if (typeof value === 'string') return swap(value);
  if (Array.isArray(value)) return value.map(swap);
  if (!value || typeof value !== 'object') return value;
  if (!hasPlainPrototype(value)) return value;
  const out = nullPrototypeRecord();
  for (const [key, member] of Object.entries(value as Record<string, unknown>)) {
    if (key !== 'AWS') {
      out[key] = rewritePrincipalUniqueIds(member, arnByUniqueId);
      continue;
    }
    out[key] = Array.isArray(member) ? member.map(swap) : swap(member);
  }
  return out;
}

export async function canonicalizePrincipalUniqueIds(
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  resolve: PrincipalUniqueIdResolver
): Promise<{ baseline: Record<string, unknown>; aws: Record<string, unknown> }> {
  const baselineForms = collectPrincipalForms(baseline);
  const awsForms = collectPrincipalForms(aws);
  const uniqueIds = new Set([...baselineForms.uniqueIds, ...awsForms.uniqueIds]);
  if (uniqueIds.size === 0) return { baseline, aws };
  const arns = new Set([...baselineForms.arns, ...awsForms.arns]);
  if (arns.size === 0) return { baseline, aws };

  const arnByUniqueId = new Map<string, string>();
  for (const arn of arns) {
    const uniqueId = await resolve(arn);
    if (uniqueId !== undefined && uniqueIds.has(uniqueId)) arnByUniqueId.set(uniqueId, arn);
  }
  if (arnByUniqueId.size === 0) return { baseline, aws };

  return {
    baseline: rewritePrincipalUniqueIds(baseline, arnByUniqueId) as Record<string, unknown>,
    aws: rewritePrincipalUniqueIds(aws, arnByUniqueId) as Record<string, unknown>,
  };
}
