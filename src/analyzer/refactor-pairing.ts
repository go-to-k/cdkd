import { subTarget } from '../utils/sub-target.js';
import type { CloudFormationTemplate } from '../types/resource.js';
import { cdkdRemedy } from '../utils/pasteable-command.js';
import { dynamicReferenceTokens, SECRET_MASK } from '../deployment/secret-redaction.js';

const UNPAIRABLE_TYPES: ReadonlySet<string> = new Set([
  'AWS::CDK::Metadata',
  // A nested child's state key embeds the parent row's logical id, so renaming the row orphans the
  // child.
  'AWS::CloudFormation::Stack',
]);

export function isPairableType(resourceType: string): boolean {
  return !UNPAIRABLE_TYPES.has(resourceType);
}

export interface RefactorCreateSide {
  logicalId: string;
  resourceType: string;
  properties: Record<string, unknown>;
}

export interface RefactorDeleteSide {
  logicalId: string;
  resourceType: string;
  properties: Record<string, unknown>;
}

export interface ProposedRename {
  from: string;
  to: string;
  resourceType: string;
  source: 'detected' | 'override';
}

export interface AmbiguousGroup {
  resourceType: string;
  from: string[];
  to: string[];
}

export interface RefusedOverride {
  from: string;
  to: string;
  reason: string;
}

export interface PairingProposal {
  renames: ProposedRename[];
  ambiguous: AmbiguousGroup[];
  refusedOverrides: RefusedOverride[];
}

export function proposeRenames(
  creates: readonly RefactorCreateSide[],
  deletes: readonly RefactorDeleteSide[],
  overrides: ReadonlyArray<{ from: string; to: string }> = []
): PairingProposal {
  const createById = new Map(creates.map((c) => [c.logicalId, c]));
  const deleteById = new Map(deletes.map((d) => [d.logicalId, d]));
  const renames: ProposedRename[] = [];
  const refusedOverrides: RefusedOverride[] = [];
  const takenFrom = new Set<string>();
  const takenTo = new Set<string>();

  for (const { from, to } of overrides) {
    const d = deleteById.get(from);
    const c = createById.get(to);
    let reason: string | undefined;
    if (d === undefined) {
      reason = `${from} is not a resource this stack's state holds and its template no longer declares`;
    } else if (c === undefined) {
      reason = `${to} is not a resource this stack's template declares and its state does not hold`;
    } else if (d.resourceType !== c.resourceType) {
      reason = `the types differ (${d.resourceType} and ${c.resourceType})`;
    } else if (!isPairableType(d.resourceType)) {
      reason = `cdkd refactor cannot rename a ${d.resourceType} resource`;
    } else if (takenFrom.has(from) || takenTo.has(to)) {
      reason = 'the mapping names one of these logical IDs more than once';
    }
    if (reason !== undefined) {
      refusedOverrides.push({ from, to, reason });
      continue;
    }
    takenFrom.add(from);
    takenTo.add(to);
    renames.push({ from, to, resourceType: d!.resourceType, source: 'override' });
  }

  const ambiguous: AmbiguousGroup[] = [];
  const types = new Set(creates.map((c) => c.resourceType));
  for (const resourceType of [...types].sort()) {
    if (!isPairableType(resourceType)) continue;
    const typeCreates = creates.filter(
      (c) => c.resourceType === resourceType && !takenTo.has(c.logicalId)
    );
    const typeDeletes = deletes.filter(
      (d) => d.resourceType === resourceType && !takenFrom.has(d.logicalId)
    );
    if (typeCreates.length === 0 || typeDeletes.length === 0) continue;
    if (typeCreates.length === 1 && typeDeletes.length === 1) {
      renames.push({
        from: typeDeletes[0]!.logicalId,
        to: typeCreates[0]!.logicalId,
        resourceType,
        source: 'detected',
      });
      continue;
    }
    const candidatesOf = new Map<string, string[]>();
    const reverse = new Map<string, string[]>();
    for (const c of typeCreates) {
      const matches = typeDeletes
        .filter((d) => looselyEqual(c.properties, d.properties))
        .map((d) => d.logicalId);
      candidatesOf.set(c.logicalId, matches);
      for (const from of matches) reverse.set(from, [...(reverse.get(from) ?? []), c.logicalId]);
    }
    const groupFrom = new Set<string>();
    const groupTo = new Set<string>();
    for (const c of typeCreates) {
      const matches = candidatesOf.get(c.logicalId) ?? [];
      if (matches.length === 0) continue;
      if (matches.length === 1 && (reverse.get(matches[0]!) ?? []).length === 1) {
        renames.push({ from: matches[0]!, to: c.logicalId, resourceType, source: 'detected' });
        continue;
      }
      groupTo.add(c.logicalId);
      for (const from of matches) groupFrom.add(from);
    }
    if (groupTo.size > 0) {
      ambiguous.push({ resourceType, from: [...groupFrom].sort(), to: [...groupTo].sort() });
    }
  }

  return { renames, ambiguous, refusedOverrides };
}

export function referencedLogicalIds(
  template: CloudFormationTemplate,
  logicalId: string
): Set<string> {
  const out = new Set<string>();
  const resources = template.Resources ?? {};
  if (!Object.hasOwn(resources, logicalId)) return out;
  const resource = resources[logicalId] as { Properties?: unknown; DependsOn?: unknown };
  const dependsOn = resource.DependsOn;
  for (const id of Array.isArray(dependsOn) ? dependsOn : [dependsOn]) {
    if (typeof id === 'string') out.add(id);
  }
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (value === null || typeof value !== 'object') return;
    for (const [key, arg] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'Ref' && typeof arg === 'string') out.add(arg);
      else if (key === 'Fn::GetAtt') {
        if (Array.isArray(arg) && typeof arg[0] === 'string') out.add(arg[0]);
        else if (typeof arg === 'string') out.add(arg.split('.')[0]!);
      } else if (key === 'Fn::Sub') {
        const text = typeof arg === 'string' ? arg : Array.isArray(arg) ? arg[0] : undefined;
        const vars: unknown = Array.isArray(arg) ? arg[1] : undefined;
        const bound =
          vars !== null && typeof vars === 'object' ? new Set(Object.keys(vars)) : undefined;
        if (typeof text === 'string') {
          for (const match of text.matchAll(/\$\{([^}]*)\}/g)) {
            const target = subTarget(match[1]!, bound);
            if (target) out.add(target);
          }
        }
      }
      walk(arg);
    }
  };
  walk(resource.Properties);
  return out;
}

/**
 * A changed dependency makes a new resource (Lambda version, API deployment); renaming onto it
 * skips the create.
 */
export function changedDependencyOf(
  template: CloudFormationTemplate,
  logicalId: string,
  isChanged: (logicalId: string) => boolean
): string | undefined {
  const resources = template.Resources ?? {};
  const seen = new Set([logicalId]);
  const queue = [logicalId];
  while (queue.length > 0) {
    for (const dep of [...referencedLogicalIds(template, queue.shift()!)].sort()) {
      if (seen.has(dep) || !Object.hasOwn(resources, dep)) continue;
      seen.add(dep);
      if (isChanged(dep)) return dep;
      queue.push(dep);
    }
  }
  return undefined;
}

export function changedReferenceInDiff(
  template: CloudFormationTemplate,
  logicalId: string,
  changes: ReadonlyMap<string, { changeType: string }>
): string | undefined {
  return changedDependencyOf(template, logicalId, (id) => {
    const change = changes.get(id);
    return change !== undefined && change.changeType !== 'NO_CHANGE';
  });
}

const REFERENCE_PATH_PREFIX = 'the resource it references, ';

export function changedReferencePath(reference: string): string {
  return `${REFERENCE_PATH_PREFIX}${reference}`;
}

export function differingRemedy(paths: readonly string[]): string {
  return paths.some((p) => p.startsWith(REFERENCE_PATH_PREFIX))
    ? 'As cdk refactor does, cdkd treats it as a new resource (a Lambda version or an API ' +
        'Gateway deployment after a change is one). If it was renamed, revert that change, run ' +
        `${cdkdRemedy('cdkd refactor')}, then deploy the change.`
    : 'cdkd refactor keeps only an unchanged resource: revert the property change, run ' +
        `${cdkdRemedy('cdkd refactor')}, then deploy the change.`;
}

export function changedReferenceReason(reference: string): string {
  return (
    `it references ${reference}, which the next deploy changes, so cdkd treats it as a new ` +
    `resource, as cdk refactor does (a Lambda version or an API Gateway deployment after a ` +
    `change is one). If it is a renamed one, revert the change to ${reference}, run ` +
    `${cdkdRemedy('cdkd refactor')}, then deploy the change`
  );
}

export function propertiesChangedReason(paths: readonly string[]): string {
  return (
    `its properties also changed (${paths.join(', ')}); cdkd refactor keeps only an ` +
    `unchanged resource. Revert the property change, run ${cdkdRemedy('cdkd refactor')}, then deploy the change`
  );
}

function isIntrinsic(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'));
}

const ANY_TEXT = Symbol('any text');

type TextPattern = Array<string | typeof ANY_TEXT>;

/** A `{{resolve:...}}` reference is recorded resolved, so it matches any text. */
function literalPattern(text: string): TextPattern {
  const pattern: TextPattern = [];
  let rest = text;
  for (const token of dynamicReferenceTokens(text)) {
    const at = rest.indexOf(token);
    pattern.push(rest.slice(0, at), ANY_TEXT);
    rest = rest.slice(at + token.length);
  }
  pattern.push(rest);
  return pattern;
}

function mayDropFromList(part: unknown): boolean {
  return (
    isIntrinsic(part) &&
    ('Fn::If' in (part as object) || (part as { Ref?: unknown }).Ref === 'AWS::NoValue')
  );
}

function stringPattern(value: unknown): TextPattern | undefined {
  if (typeof value === 'string') return literalPattern(value);
  if (typeof value === 'number' || typeof value === 'boolean') return [String(value)];
  if (!isIntrinsic(value)) return undefined;
  const [fn, args] = Object.entries(value as Record<string, unknown>)[0]!;
  if (fn === 'Fn::Join') {
    if (!Array.isArray(args) || args.length !== 2) return [ANY_TEXT];
    const [delimiter, parts] = args as [unknown, unknown];
    if (typeof delimiter !== 'string' || !Array.isArray(parts)) return [ANY_TEXT];
    // A dropped `Fn::Join` element takes its delimiter with it, so the shape is not fixed.
    if (parts.some(mayDropFromList)) return [ANY_TEXT];
    return parts.flatMap((part, i) => [
      ...(i > 0 ? literalPattern(delimiter) : []),
      ...(stringPattern(part) ?? [ANY_TEXT]),
    ]);
  }
  if (fn === 'Fn::Sub') {
    const body = Array.isArray(args) ? args[0] : args;
    if (typeof body !== 'string') return [ANY_TEXT];
    return body
      .split(/(\$\{[^}]*\})/)
      .flatMap((piece) =>
        !piece.startsWith('${')
          ? literalPattern(piece)
          : piece.startsWith('${!')
            ? literalPattern('${' + piece.slice(3))
            : [ANY_TEXT]
      );
  }
  return [ANY_TEXT];
}

/** Not a RegExp: several wildcards backtrack exponentially on a long record. */
function matchesPattern(pattern: TextPattern, text: string): boolean {
  const runs: string[] = [''];
  for (const token of pattern) {
    if (token === ANY_TEXT) runs.push('');
    else runs[runs.length - 1] += token;
  }
  if (runs.length === 1) return text === runs[0];
  const first = runs[0]!;
  const last = runs[runs.length - 1]!;
  if (first.length + last.length > text.length) return false;
  if (!text.startsWith(first) || !text.endsWith(last)) return false;
  let at = first.length;
  const end = text.length - last.length;
  for (const run of runs.slice(1, -1)) {
    const found = text.indexOf(run, at);
    if (found < 0 || found + run.length > end) return false;
    at = found + run.length;
  }
  return true;
}

function textMatches(desired: unknown, text: string): boolean {
  const fnIf = isIntrinsic(desired) && (desired as Record<string, unknown>)['Fn::If'];
  if (Array.isArray(fnIf) && fnIf.length === 3) {
    return textMatches(fnIf[1], text) || textMatches(fnIf[2], text);
  }
  const pattern = stringPattern(desired);
  return pattern === undefined || matchesPattern(pattern, text);
}

export function looselyEqual(desired: unknown, recorded: unknown): boolean {
  if (isIntrinsic(desired)) {
    const [fn, args] = Object.entries(desired as Record<string, unknown>)[0]!;
    if (fn === 'Fn::If' && Array.isArray(args) && args.length === 3) {
      return args
        .slice(1)
        .some(
          (arm: unknown) =>
            looselyEqual(arm, recorded) ||
            (typeof arm === 'string' && typeof recorded === 'string' && textMatches(arm, recorded))
        );
    }
    if (typeof recorded !== 'string' || recorded.includes(SECRET_MASK)) return true;
    if (fn === 'Fn::Base64') {
      const text = Buffer.from(recorded, 'base64').toString('utf8');
      // Not readable text: nothing to compare the argument with.
      if (Buffer.from(text, 'utf8').toString('base64') !== recorded) return true;
      if (text.includes(SECRET_MASK)) return true;
      return textMatches(args, text);
    }
    return textMatches(desired, recorded);
  }
  if (Array.isArray(desired)) {
    return (
      Array.isArray(recorded) &&
      desired.length === recorded.length &&
      desired.every((item, i) => looselyEqual(item, recorded[i]))
    );
  }
  if (desired !== null && typeof desired === 'object') {
    if (recorded === null || typeof recorded !== 'object' || Array.isArray(recorded)) return false;
    const want = Object.entries(desired).filter(([, v]) => v !== undefined);
    const have = Object.entries(recorded).filter(([, v]) => v !== undefined);
    if (want.length !== have.length) return false;
    const recordedMap = new Map(have);
    return want.every(
      ([key, value]) => recordedMap.has(key) && looselyEqual(value, recordedMap.get(key))
    );
  }
  if (desired === recorded) return true;
  const scalar = (v: unknown): boolean =>
    typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
  return scalar(desired) && scalar(recorded) && String(desired) === String(recorded);
}

export interface MappingEnvironment {
  account: string;
  region: string;
  resources: Record<string, string>;
}

/** Errors never echo a value that could not be read. */
export function parseMappingFile(text: string): MappingEnvironment[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('The mapping file is not valid JSON');
  }
  const environments = (parsed as { environments?: unknown } | null)?.environments;
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray(environments)) {
    throw new Error('The mapping file must be an object with an "environments" array');
  }
  return environments.map((env, i) => {
    if (env === null || typeof env !== 'object' || Array.isArray(env)) {
      throw new Error(`environments[${i}] must be an object`);
    }
    const { account, region, resources } = env as Record<string, unknown>;
    if (typeof account !== 'string' || typeof region !== 'string') {
      throw new Error(`environments[${i}] must have string "account" and "region" fields`);
    }
    if (resources === null || typeof resources !== 'object' || Array.isArray(resources)) {
      throw new Error(`environments[${i}].resources must be an object`);
    }
    const out: Record<string, string> = {};
    const destinations = new Set<string>();
    for (const [from, to] of Object.entries(resources)) {
      if (typeof to !== 'string') {
        throw new Error(`environments[${i}].resources values must be strings`);
      }
      splitLocation(from);
      splitLocation(to);
      if (destinations.has(to)) {
        throw new Error(`environments[${i}].resources names one destination more than once`);
      }
      destinations.add(to);
      Object.defineProperty(out, from, {
        value: to,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return { account, region, resources: out };
  });
}

export interface MappingPair {
  fromStack: string;
  from: string;
  toStack: string;
  to: string;
}

export function mappingPairs(resources: Record<string, string>, revert: boolean): MappingPair[] {
  const pairs: MappingPair[] = [];
  for (const [rawFrom, rawTo] of Object.entries(resources)) {
    const [fromLoc, toLoc] = revert ? [rawTo, rawFrom] : [rawFrom, rawTo];
    const from = splitLocation(fromLoc);
    const to = splitLocation(toLoc);
    pairs.push({
      fromStack: from.stack,
      from: from.logicalId,
      toStack: to.stack,
      to: to.logicalId,
    });
  }
  return pairs;
}

function splitLocation(location: string): { stack: string; logicalId: string } {
  const dot = location.lastIndexOf('.');
  if (dot <= 0 || dot === location.length - 1) {
    throw new Error(
      'A mapping location must be "<StackName>.<LogicalId>"; one entry is not in that form'
    );
  }
  return { stack: location.slice(0, dot), logicalId: location.slice(dot + 1) };
}
