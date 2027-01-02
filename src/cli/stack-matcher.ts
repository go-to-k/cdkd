import { withNestedDescendants, type NestedStackOrigin } from 'cdk-local/internal';
import { displayIdent, STACK_REF_MAX_CODE_POINTS } from '../utils/display-safe.js';
import { globMatches, pathGlobMatches } from '../utils/glob-match.js';
import { CdkdError } from '../utils/error-handler.js';
import { injectiveKey } from '../state/record-keys.js';
import { stackForPathFormTarget } from './cdk-path.js';

export interface StackLike {
  stackName: string;
  displayName?: string;
  nestedStack?: NestedStackOrigin | undefined;
  template?: { Resources?: Record<string, unknown> } | undefined;
  stagePath?: string | undefined;
}

export interface MatchStacksOptions {
  dedupe?: 'stackName' | 'identity';
}

export function matchStacks<T extends StackLike>(
  stacks: T[],
  patterns: string[],
  options: MatchStacksOptions = {}
): T[] {
  if (patterns.length === 0) return [];

  const selected = new Set<T>();
  for (const pattern of patterns) {
    for (const stack of stacksForPattern(stacks, pattern)) selected.add(stack);
  }
  if (options.dedupe === 'identity') return stacks.filter((s) => selected.has(s));
  const seen = new Set<string>();
  return stacks.filter((s) => selected.has(s) && !seen.has(s.stackName) && seen.add(s.stackName));
}

export function stackNameRegionCollisions<T extends StackLike & { account?: string | undefined }>(
  stacks: readonly T[],
  regionOf: (stack: T) => string | undefined,
  selected: ReadonlySet<T> = new Set(stacks)
): T[][] {
  const byNameRegion = new Map<string, T[]>();
  for (const stack of stacks) {
    const key = injectiveKey(stack.stackName, regionOf(stack) ?? '');
    const group = byNameRegion.get(key);
    if (group) group.push(stack);
    else byNameRegion.set(key, [stack]);
  }
  const sameAccountPossible = (a: T, b: T): boolean =>
    a.account === undefined || b.account === undefined || a.account === b.account;
  const groups: T[][] = [];
  for (const group of byNameRegion.values()) {
    const chosen = group.filter((s) => selected.has(s));
    if (chosen.length === 0) continue;
    const colliding = group.filter(
      (s) => selected.has(s) || chosen.some((c) => sameAccountPossible(c, s))
    );
    if (colliding.length > 1) groups.push(colliding);
  }
  return groups;
}

/** What identifies a stack in the cloud assembly; a `stackName` can be shared by two Regions. */
export interface StackWithDependencies {
  artifactId: string;
  stagePath?: string | undefined;
  outerStagePaths?: readonly string[] | undefined;
  dependencyIds: readonly string[];
}

/** The stacks of `pool` that `dependent` declares a dependency on in the cloud assembly. */
export function declaredDependencies<T extends StackWithDependencies>(
  dependent: StackWithDependencies,
  pool: readonly T[]
): T[] {
  if (dependent.dependencyIds.length === 0) return [];
  const ids = new Set(dependent.dependencyIds);
  // A Stage is its own assembly: the same artifact id in another Stage is another stack.
  const assembly = assemblyOf(dependent);
  return pool.filter((s) => ids.has(s.artifactId) && assemblyOf(s) === assembly);
}

/** The outer Stages too: a manifest without display names repeats a nested Stage's id. */
function assemblyOf(stack: StackWithDependencies): string {
  return JSON.stringify([...(stack.outerStagePaths ?? []), stack.stagePath ?? null]);
}

export function renderStackNameRegionCollision(
  groups: readonly (readonly (StackLike & {
    account?: string | undefined;
    region?: string | undefined;
  })[])[],
  regionOf: (stack: StackLike) => string | undefined
): string {
  const ident = (v: string): string =>
    displayIdent(v, { maxCodePoints: STACK_REF_MAX_CODE_POINTS });
  const lines = groups.map((group) => {
    const region = regionOf(group[0]!);
    const where =
      region === undefined
        ? 'and neither sets env.region, so they deploy to the same region'
        : `in region ${ident(region)}`;
    const accounts = [...new Set(group.flatMap((s) => (s.account ? [s.account] : [])))];
    const accountNote =
      accounts.length > 1
        ? ` (their accounts ${accounts.map(ident).join(', ')} differ, but one run deploys every selected stack under its own account)`
        : '';
    return (
      `${group.map(describeStack).join(', ')} share the physical stack name ` +
      `${ident(group[0]!.stackName)} ${where}${accountNote}`
    );
  });
  return (
    `Selected stacks address the same CloudFormation stack: ${lines.join('; ')}. ` +
    `Give each a distinct stackName or env.region, or select only one of them by its CDK path.` +
    (groups.some((g) => g.some((s) => s.region === undefined && regionOf(s) !== undefined))
      ? ` A stack without env.region takes the run's region: pin that Stage's region, or set ` +
        `AWS_REGION to another region for this run.`
      : '')
  );
}

/** Do not pass unselected env-agnostic stacks: where they are deployed is unknown. */
export function refuseStackNameRegionCollisions<
  T extends StackLike & { account?: string | undefined; region?: string | undefined },
>(
  stacks: readonly T[],
  regionOf: (stack: T) => string | undefined,
  selected?: ReadonlySet<T>
): void {
  const groups = stackNameRegionCollisions(stacks, regionOf, selected);
  if (groups.length > 0) {
    throw new CdkdError(
      renderStackNameRegionCollision(groups, (s) => regionOf(s as T)),
      'STACK_NAME_REGION_COLLISION'
    );
  }
}

export type TargetStackSelection<T> =
  | { kind: 'found'; stack: T }
  | { kind: 'no-prefix' }
  | { kind: 'not-found'; pattern: string }
  | { kind: 'ambiguous'; pattern: string; matched: T[] };

/** Ties mean a shared physical name; the reversed lookup detects that as ambiguous. */
export function selectTargetStack<T extends StackLike>(
  parsed: { stackPattern: string | null; pathOrId: string; isPath: boolean },
  target: string,
  stacks: readonly T[]
): TargetStackSelection<T> {
  const selection = selectNamedStack(parsed, target, stacks);
  return selection.kind === 'found'
    ? { kind: 'found', stack: nestedOwnerOfLogicalId(parsed, selection.stack, stacks) }
    : selection;
}

export function nestedOwnerOfLogicalId<T extends StackLike>(
  parsed: { pathOrId: string; isPath: boolean },
  stack: T,
  stacks: readonly T[]
): T {
  const has = (s: T): boolean =>
    s.template?.Resources !== undefined && Object.hasOwn(s.template.Resources, parsed.pathOrId);
  if (parsed.isPath || stack.template === undefined || has(stack)) return stack;
  const owners = withNestedDescendants([stack], stacks).filter((s) => s !== stack && has(s));
  return owners.length === 1 ? owners[0]! : stack;
}

function selectNamedStack<T extends StackLike>(
  parsed: { stackPattern: string | null; pathOrId: string; isPath: boolean },
  target: string,
  stacks: readonly T[]
): TargetStackSelection<T> {
  if (parsed.stackPattern === null) {
    const top = stacks.filter((s) => s.nestedStack === undefined);
    return top.length === 1 ? { kind: 'found', stack: top[0]! } : { kind: 'no-prefix' };
  }
  const byPrefix = stackForPathFormTarget(parsed, target, stacks);
  if (byPrefix) {
    if (stackForPathFormTarget(parsed, target, [...stacks].reverse()) === byPrefix) {
      return { kind: 'found', stack: byPrefix };
    }
    return {
      kind: 'ambiguous',
      pattern: byPrefix.stackName,
      matched: stacks.filter((s) => s.stackName === byPrefix.stackName),
    };
  }
  const matched = matchStacks([...stacks], [parsed.stackPattern], { dedupe: 'identity' });
  if (matched.length === 1) return { kind: 'found', stack: matched[0]! };
  if (matched.length === 0) return { kind: 'not-found', pattern: parsed.stackPattern };
  return { kind: 'ambiguous', pattern: parsed.stackPattern, matched };
}

export function renderAmbiguousTargetStack(pattern: string, matched: readonly StackLike[]): string {
  const sharedName = matched.length > 1 && matched.every((s) => s.stackName === pattern);
  const example = matched.find((s) => s.displayName && s.displayName !== s.stackName)?.displayName;
  const hint =
    example !== undefined &&
    displayIdent(example, { maxCodePoints: STACK_REF_MAX_CODE_POINTS }) === example
      ? ` (e.g. '${example}/<construct path>')`
      : '';
  return (
    `Stack pattern ${renderPatternList([pattern])} matched ${matched.length} stacks: ` +
    `${matched.map(describeStack).join(', ')}` +
    (sharedName ? ', which share that physical stack name' : '') +
    (example !== undefined
      ? `. Name one stack by its CDK path, shown in parentheses${hint}.`
      : '. Use a more specific pattern.')
  );
}

/**
 * Physical name only when no id matches: a union could make `destroy` delete a stack the user did
 * not mean.
 */
function stacksForPattern<T extends StackLike>(stacks: readonly T[], pattern: string): T[] {
  const byId = stacks.filter((s) => pathGlobMatches(pattern, s.displayName ?? s.stackName));
  return byId.length > 0 ? byId : stacks.filter((s) => s.stackName === pattern);
}

/** Assembly names are untrusted: `displayIdent` stops them from erasing or forging terminal lines. */
export function describeStack(stack: StackLike): string {
  const name = displayIdent(stack.stackName, { maxCodePoints: STACK_REF_MAX_CODE_POINTS });
  if (stack.displayName && stack.displayName !== stack.stackName) {
    const display = displayIdent(stack.displayName, {
      maxCodePoints: STACK_REF_MAX_CODE_POINTS,
    });
    return `${name} (${display})`;
  }
  return name;
}

export function renderNoStackMatch(
  patterns: readonly string[],
  available: readonly StackLike[]
): string {
  return patterns.length > 0
    ? `No stacks matching ${patterns.join(', ')} found in assembly. ` +
        (available.length > 0
          ? `Available: ${available.map(describeStack).join(', ')}`
          : 'The assembly has no stacks')
    : 'No stacks found in assembly';
}

export function unmatchedPatterns<T extends StackLike>(
  stacks: readonly T[],
  patterns: readonly string[],
  isPresent: (stack: T) => boolean = () => true
): string[] {
  return [...new Set(patterns)].filter((p) => !stacksForPattern(stacks, p).some(isPresent));
}

export function renderUnmatchedPatternsWarning(
  unmatched: readonly string[],
  where: string
): string {
  const verb = unmatched.length === 1 ? 'was' : 'were';
  return `${renderPatternList(unmatched)} matched no stack ${where} and ${verb} skipped.`;
}

export function renderNotInAppWarning(names: readonly string[]): string {
  const one = names.length === 1;
  return (
    `${renderPatternList(names)} ${one ? 'is' : 'are'} in state but ${one ? 'is not a stack' : 'are not stacks'} ` +
    `of this app and ${one ? 'was' : 'were'} skipped. A nested stack is destroyed with its parent; ` +
    `another app's stack, with that app or by name through cdkd state destroy.`
  );
}

function renderPatternList(patterns: readonly string[]): string {
  return patterns
    .map((p) => displayIdent(p, { maxCodePoints: STACK_REF_MAX_CODE_POINTS, listMember: true }))
    .join(', ');
}

export function stackMatchesPattern(stack: StackLike, pattern: string): boolean {
  return (
    pathGlobMatches(pattern, stack.displayName ?? stack.stackName) || pattern === stack.stackName
  );
}

export function partitionTopLevel<T extends StackLike>(
  stacks: readonly T[]
): { topLevel: T[]; inStages: T[] } {
  const topLevel: T[] = [];
  const inStages: T[] = [];
  for (const stack of stacks) (stack.stagePath === undefined ? topLevel : inStages).push(stack);
  return { topLevel, inStages };
}

export function renderAllLeftOutStageStacks(inStages: readonly StackLike[]): string {
  const n = inStages.length;
  return (
    `--all selects top-level stacks only; ${n} stack${n === 1 ? '' : 's'} inside a CDK Stage ` +
    `${n === 1 ? 'was' : 'were'} left out (${inStages.map(describeStack).join(', ')}). ` +
    renderStagePatternAdvice(inStages)
  );
}

function renderStagePatternAdvice(inStages: readonly StackLike[]): string {
  const stagePatterns = [
    ...new Set(
      inStages
        .map((s) => s.stagePath)
        .filter(
          (p): p is string =>
            p !== undefined && displayIdent(p, { maxCodePoints: STACK_REF_MAX_CODE_POINTS }) === p
        )
    ),
  ].map((p) => `'${p}/*'`);
  return stagePatterns.length > 0
    ? `Name them with ${stagePatterns.join(', ')}, or select every stack with '**'.`
    : `Select them with '**'.`;
}

export function stacksNoLongerSelected<T extends StackLike>(
  stacks: readonly T[],
  patterns: readonly string[],
  selected: ReadonlySet<string>
): { stacks: T[]; patterns: string[] } {
  const oldRule = (p: string, s: StackLike) =>
    globMatches(p, p.includes('/') ? (s.displayName ?? s.stackName) : s.stackName);
  const dropped = stacks.filter(
    (s) => !selected.has(s.stackName) && patterns.some((p) => oldRule(p, s))
  );
  return {
    stacks: dropped,
    patterns: [...new Set(patterns)].filter((p) => dropped.some((s) => oldRule(p, s))),
  };
}

export function renderStacksNoLongerSelected(
  patterns: readonly string[],
  dropped: readonly StackLike[]
): string {
  const n = dropped.length;
  const one = patterns.length === 1;
  const inStages = dropped.filter((s) => s.stagePath !== undefined);
  const direct = (s: StackLike) =>
    s.stagePath !== undefined &&
    (s.displayName ?? s.stackName).split('/').length === s.stagePath.split('/').length + 1;
  return (
    `${renderPatternList(patterns)} now ${one ? 'matches' : 'match'} the CDK path, with * inside ` +
    `one segment, and no longer ${one ? 'selects' : 'select'} ${n} stack${n === 1 ? '' : 's'} ` +
    `${one ? 'it' : 'they'} used to (${dropped.map(describeStack).join(', ')}). ` +
    (inStages.length === dropped.length && inStages.every(direct)
      ? renderStagePatternAdvice(inStages)
      : inStages.length > 0
        ? "Name each by the CDK path shown in parentheses, or select every stack with '**'."
        : 'Name each by the CDK path shown in parentheses.')
  );
}

export function renderAllNoTopLevelStacks(inStages: readonly StackLike[]): string {
  return (
    `--all selects top-level stacks only, and this app has none: every stack is inside a ` +
    `CDK Stage (${inStages.map(describeStack).join(', ')}). ` +
    renderStagePatternAdvice(inStages)
  );
}
