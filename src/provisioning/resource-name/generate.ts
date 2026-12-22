import { createHash } from 'node:crypto';
import {
  currentNameGeneration,
  getCurrentSkipPrefix,
  stackScopeStore,
  withSkipPrefix,
} from './stack-scope.js';

/**
 * Only these types' user-supplied names can get the stack prefix, depending on the flag; keep in
 * sync with the `generateResourceNameWithFallback` call sites.
 */
export const PATTERN_B_RESOURCE_TYPES: readonly string[] = [
  'AWS::IAM::Role',
  'AWS::IAM::User',
  'AWS::IAM::Group',
  'AWS::IAM::InstanceProfile',
  'AWS::IAM::ManagedPolicy',
  'AWS::ElasticLoadBalancingV2::LoadBalancer',
  'AWS::ElasticLoadBalancingV2::TargetGroup',
] as const;

/** Keep in sync with `PATTERN_B_RESOURCE_TYPES` and each provider's name property lookup. */
export const PATTERN_B_NAME_PROPERTIES: Readonly<Record<string, string>> = {
  'AWS::IAM::Role': 'RoleName',
  'AWS::IAM::User': 'UserName',
  'AWS::IAM::Group': 'GroupName',
  'AWS::IAM::InstanceProfile': 'InstanceProfileName',
  'AWS::IAM::ManagedPolicy': 'ManagedPolicyName',
  'AWS::ElasticLoadBalancingV2::LoadBalancer': 'Name',
  'AWS::ElasticLoadBalancingV2::TargetGroup': 'Name',
};

/** Keep in sync with the options each provider passes to `generateResourceNameWithFallback`. */
export const PATTERN_B_NAME_OPTIONS: Readonly<Record<string, ResourceNameOptions>> = {
  'AWS::IAM::Role': { maxLength: 64 },
  'AWS::IAM::User': { maxLength: 64 },
  'AWS::IAM::Group': { maxLength: 128 },
  'AWS::IAM::InstanceProfile': { maxLength: 128 },
  'AWS::IAM::ManagedPolicy': { maxLength: 128 },
  'AWS::ElasticLoadBalancingV2::LoadBalancer': { maxLength: 32 },
  'AWS::ElasticLoadBalancingV2::TargetGroup': { maxLength: 32 },
};

/** Call inside the stack's `withStackScope`, or the prefixed form cannot be derived. */
export function derivesPatternBName(
  resourceType: string,
  declared: unknown,
  live: unknown
): boolean {
  if (!Object.prototype.hasOwnProperty.call(PATTERN_B_NAME_OPTIONS, resourceType)) return false;
  if (typeof declared !== 'string' || declared === '') return false;
  if (typeof live !== 'string' || live === '') return false;
  const options = PATTERN_B_NAME_OPTIONS[resourceType]!;
  return [true, false].some(
    (skip) =>
      withSkipPrefix(skip, () =>
        generateResourceName(declared, { ...options, userSupplied: true })
      ) === live
  );
}

export interface ResourceNameOptions {
  maxLength: number;
  lowercase?: boolean;
  allowedPattern?: RegExp;
  userSupplied?: boolean;
}

export const STACK_INSTANCE_SUFFIX_LENGTH = 12;

const MAX_RECOGNIZED_GENERATION = 1024;

/** Generation 0 must hash exactly the input without a generation, or existing names change. */
export function stackInstanceNameSuffix(
  stackInstanceId: string,
  name: string,
  generation = 0
): string {
  const hash = createHash('sha256').update(stackInstanceId).update('\u0000').update(name);
  if (generation !== 0) hash.update('\u0000').update(String(generation));
  return hash.digest('hex').substring(0, STACK_INSTANCE_SUFFIX_LENGTH);
}

export function generateResourceName(name: string, options: ResourceNameOptions): string {
  const scope = stackScopeStore.getStore();
  if (scope?.beforeStateRead === true && options.userSupplied !== true) {
    throw new Error(
      `cdkd internal error: a generated name for ${name} was derived before the state record ` +
        `of ${scope.stackName} was read, so it cannot carry the stack's instance id`
    );
  }
  let generation = 0;
  if (scope?.stackInstanceId !== undefined && options.userSupplied !== true) {
    const known = currentNameGeneration(name);
    if (known === undefined) {
      throw new Error(
        `cdkd internal error: a generated name for ${name} was derived in a scope of ` +
          `${scope.stackName} that carries no name generations, so it could name the resource ` +
          `after an earlier generation`
      );
    }
    generation = known;
  }
  return deriveResourceName(name, options, scope?.stackName, scope?.stackInstanceId, generation);
}

function deriveResourceName(
  name: string,
  options: ResourceNameOptions,
  currentStackName: string | undefined,
  stackInstanceId: string | undefined,
  generation = 0
): string {
  const {
    maxLength,
    lowercase = false,
    allowedPattern = /[^a-zA-Z0-9-]/g,
    userSupplied = false,
  } = options;

  const shouldPrefix = currentStackName && !(userSupplied && getCurrentSkipPrefix());
  const fullName = shouldPrefix ? `${currentStackName}-${name}` : name;

  // Lowercase BEFORE pattern matching, so A-Z are not removed by a lowercase-only pattern.
  let sanitized = lowercase ? fullName.toLowerCase() : fullName;
  sanitized = sanitized.replace(allowedPattern, '-');

  sanitized = sanitized.replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '');

  // Only generated names on stacks with an instance id get the suffix; legacy stacks must keep
  // their names byte for byte.
  if (shouldPrefix && !userSupplied && stackInstanceId !== undefined) {
    const suffix = stackInstanceNameSuffix(stackInstanceId, name, generation);
    const base = sanitized.substring(0, maxLength - suffix.length - 1).replace(/-+$/, '');
    return base === '' ? suffix : `${base}-${suffix}`;
  }

  if (sanitized.length <= maxLength) {
    return sanitized;
  }

  const hash = createHash('sha256').update(fullName).digest('hex').substring(0, 8);
  const maxPrefixLength = maxLength - hash.length - 1;
  const prefix = sanitized.substring(0, maxPrefixLength).replace(/-+$/, '');

  return `${prefix}-${hash}`;
}

/**
 * Approximate: answer `false` when unsure. A wrong `true` tells a user who named the resource that
 * they did not.
 */
export function looksLikeCdkdGeneratedName(
  physicalId: string,
  logicalId: string,
  stackName: string | undefined,
  stackInstanceId: string | undefined,
  generations?: { through: number }
): boolean {
  if (!physicalId || !logicalId || !stackName) return false;
  const name = physicalId.replace(/\.fifo$/i, '');
  const skeleton = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]/g, '');
  const derived = skeleton(`${stackName}-${logicalId}`);
  const actual = skeleton(name);
  if (actual === derived) return true;
  if (stackInstanceId !== undefined) {
    const suffixed = /^(.*)[-_]([0-9a-f]{12})$/.exec(name.toLowerCase());
    if (suffixed !== null) {
      const base = skeleton(suffixed[1]!);
      const through = Math.min(
        generations?.through ?? (currentNameGeneration(logicalId) ?? 0) + 1,
        MAX_RECOGNIZED_GENERATION
      );
      for (let g = 0; g <= through; g++) {
        if (suffixed[2] !== stackInstanceNameSuffix(stackInstanceId, logicalId, g)) continue;
        if (base.length > 0 && derived.startsWith(base)) return true;
      }
    }
  }
  const truncated = /^(.*)[-_]([0-9a-f]{8})$/.exec(name.toLowerCase());
  if (!truncated) return false;
  const prefix = skeleton(truncated[1]!);
  return prefix.length > 0 && derived.startsWith(prefix);
}

export function generateResourceNameWithFallback(
  userSuppliedName: string | undefined,
  logicalId: string,
  options: Omit<ResourceNameOptions, 'userSupplied'>
): string {
  if (userSuppliedName !== undefined && userSuppliedName !== '') {
    return generateResourceName(userSuppliedName, { ...options, userSupplied: true });
  }
  return generateResourceName(logicalId, { ...options, userSupplied: false });
}

function isDeclaredName(value: unknown): boolean {
  return value !== undefined && value !== '';
}

/**
 * Decide by whether a name was ever declared, never by how the recorded name looks. Keeping never
 * permits claiming or deleting a resource.
 */
export function recordedGeneratedNameKept(input: {
  recorded: string;
  derived: string;
  declaredName: unknown;
  previousDeclaredName: unknown;
}): boolean {
  if (input.recorded === '' || input.derived === input.recorded) return false;
  return !isDeclaredName(input.declaredName) && !isDeclaredName(input.previousDeclaredName);
}
