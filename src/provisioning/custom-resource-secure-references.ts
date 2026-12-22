import {
  dynamicReferenceTokens,
  MIN_NEEDLE_LENGTH,
  SECRET_MASK,
  type RecordedSecretValues,
} from '../deployment/secret-redaction.js';

export function isCustomResourceType(resourceType: string): boolean {
  return (
    resourceType === 'AWS::CloudFormation::CustomResource' || resourceType.startsWith('Custom::')
  );
}

/**
 * Services CloudFormation calls secure. Plain ssm is left out: one that names a SecureString is
 * only known at resolve time, where carriesResolvedSecret catches it.
 */
const SECURE_REFERENCE_SERVICES: ReadonlySet<string> = new Set(['secretsmanager', 'ssm-secure']);

/**
 * Openers only, for use inside intrinsics: a sibling part (split around a Ref) or a ${...} can
 * complete the token.
 */
const SECURE_REFERENCE_OPENERS: readonly string[] = [
  '{{resolve:secretsmanager:',
  '{{resolve:ssm-secure:',
  '{{resolve:${',
];

function referenceService(token: string): string {
  return token.slice('{{resolve:'.length).split(':')[0] ?? '';
}

export function findSecureReferencePaths(
  resourceType: string,
  properties: Record<string, unknown> | undefined
): string[] {
  if (!isCustomResourceType(resourceType) || properties == null) return [];
  const paths: string[] = [];
  const onPath = new Set<object>();
  const walk = (node: unknown, path: string, inIntrinsic: boolean): void => {
    if (typeof node === 'string') {
      const tokens = dynamicReferenceTokens(node);
      if (
        tokens.some((t) => SECURE_REFERENCE_SERVICES.has(referenceService(t))) ||
        (inIntrinsic && SECURE_REFERENCE_OPENERS.some((opener) => node.includes(opener)))
      ) {
        paths.push(path === '' ? '(Properties)' : path);
      }
      return;
    }
    if (node === null || typeof node !== 'object' || onPath.has(node)) return;
    onPath.add(node);
    if (Array.isArray(node)) {
      node.forEach((item, i) => walk(item, inIntrinsic ? path : `${path}[${i}]`, inIntrinsic));
    } else {
      for (const [key, child] of Object.entries(node)) {
        if (key.startsWith('Fn::') || key === 'Ref') {
          walk(child, path, true);
        } else {
          walk(child, inIntrinsic ? path : path ? `${path}.${key}` : key, inIntrinsic);
        }
      }
    }
    onPath.delete(node);
  };
  walk(properties, '', false);
  return [...new Set(paths)];
}

/** Name paths only, never the reference. */
export function buildSecureReferenceMessage(logicalId: string, paths: readonly string[]): string {
  return `  - ${logicalId}: ${paths.join(', ')}`;
}

/**
 * Tests the whole bag (fail closed): a secret can arrive transformed. Mask-only NoEcho entries do
 * not count; CloudFormation delivers those.
 */
export function carriesResolvedSecret(secrets: RecordedSecretValues | undefined): boolean {
  if (secrets === undefined) return false;
  for (const [plaintext, expression] of secrets) {
    if (expression !== SECRET_MASK && plaintext.length > 0) return true;
  }
  return false;
}

export function findResolvedSecretPaths(
  properties: Record<string, unknown> | undefined,
  secrets: RecordedSecretValues | undefined
): string[] {
  if (properties == null || secrets === undefined || secrets.size === 0) return [];
  const plaintexts = [...secrets.entries()]
    .filter(([plaintext, expression]) => expression !== SECRET_MASK && plaintext.length > 0)
    .map(([plaintext]) => plaintext);
  if (plaintexts.length === 0) return [];
  const carries = (leaf: string): boolean =>
    plaintexts.some(
      (plaintext) =>
        leaf === plaintext || (plaintext.length >= MIN_NEEDLE_LENGTH && leaf.includes(plaintext))
    );
  const paths: string[] = [];
  const onPath = new Set<object>();
  const walk = (node: unknown, path: string): void => {
    if (typeof node === 'string') {
      if (carries(node)) paths.push(path);
      return;
    }
    if (node === null || typeof node !== 'object' || onPath.has(node)) return;
    onPath.add(node);
    if (Array.isArray(node)) {
      node.forEach((item, i) => walk(item, `${path}[${i}]`));
    } else {
      for (const [key, child] of Object.entries(node)) {
        walk(child, path ? `${path}.${key}` : key);
      }
    }
    onPath.delete(node);
  };
  walk(properties, '');
  return paths;
}
