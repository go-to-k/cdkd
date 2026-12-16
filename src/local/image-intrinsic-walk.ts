/**
 * The ONE walk over a container image intrinsic that every image needs probe
 * shares (go-to-k/cdkd#8440): the state need, the pseudo-parameter and
 * account needs (`ecs-task-resolver/needs.ts`) and the same-stack repository
 * reference (`image-repo-pseudo.ts`). It follows the selection the image
 * resolver makes, so an arm the resolver never evaluates asks for nothing:
 *
 * - `Fn::Select` with a static index (a number or an integer string, as
 *   cdk-local's image walk reads it) over a literal list visits only the
 *   selected element; any other `Fn::Select` (a computed index, or a list
 *   built by `Fn::Split` / `Fn::GetAtt`) visits its whole argument, since the
 *   element is only known once it is built.
 * - `Fn::If` visits both arms: conditions are not evaluated here, and the
 *   image resolver does not reduce `Fn::If` at all, so neither arm resolves.
 * - `Fn::Sub` reports each `${...}` placeholder of its body (`${!Literal}` is
 *   an escape). How its variable map binds is the CONSUMER's rule, passed as
 *   {@link IntrinsicWalkRules}: the image resolver ignores the map, the env
 *   substitution reads the bound variables.
 *
 * Cross-stack references are NOT probed here: cdk-local pre-resolves every
 * nested `Fn::ImportValue` / `Fn::GetStackOutput` of a value, selected or
 * not (`resolveNestedCrossStack`), so that need keeps its own whole-tree walk.
 */

export interface ImageIntrinsicVisitor {
  /** A `Ref` (pseudo parameters included). */
  ref?(name: string): void;
  /** A `Fn::GetAtt` in either spelling. */
  getAtt?(logicalId: string, attr: string): void;
  /** A `${key}` placeholder of an `Fn::Sub` body (`AWS::Region`, `Repo`, `Repo.Arn`). */
  placeholder?(key: string): void;
}

/** The index cdk-local's image walk accepts for `Fn::Select`. */
function staticIndex(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isInteger(raw)) return raw;
  if (typeof raw === 'string' && /^-?\d+$/.test(raw)) return Number.parseInt(raw, 10);
  return undefined;
}

/** How a walk reads `Fn::Select` and an `Fn::Sub` variable map: its consumer's rules. */
export interface IntrinsicWalkRules {
  /** `static`: a static index over a literal list visits only that element; `all`: every element. */
  select: 'static' | 'all';
  /** `ignored`: every body placeholder is a template reference, the map is never read; `referenced`: a bound placeholder reads its variable. */
  subVariables: 'ignored' | 'referenced';
}

/**
 * cdk-local 0.174.1's IMAGE resolver (`dist/local-studio-C6_8lHG-.js`):
 * `resolveImageIntrinsicAny` picks the static `Fn::Select` element (~3436) and
 * reads only an `Fn::Sub` TEMPLATE (~3469-3476, and `resolveImageUri` ~5156-5158
 * for `invoke-agentcore`), handing it to `substituteImagePlaceholders` (~3479),
 * which never reads the variable map. cdkd's own top-level `Fn::Sub` image
 * (`extractImageString`) takes the template the same way.
 */
export const IMAGE_RESOLVER_RULES: IntrinsicWalkRules = {
  select: 'static',
  subVariables: 'ignored',
};

/**
 * cdk-local 0.174.1's ENV substitution (`substituteAgainstState`):
 * `resolveSelect` resolves its whole list (~4405) and `resolveSub` resolves a
 * placeholder bound in the map from that variable (~4304), a bare one as a
 * template reference.
 */
export const ENV_SUBSTITUTION_RULES: IntrinsicWalkRules = {
  select: 'all',
  subVariables: 'referenced',
};

export function walkImageIntrinsic(
  node: unknown,
  visit: ImageIntrinsicVisitor,
  /** The consumer's rules, pinned at each call site. */
  rules: IntrinsicWalkRules
): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkImageIntrinsic(item, visit, rules);
    return;
  }
  const obj = node as Record<string, unknown>;
  // An intrinsic has exactly one key: both resolvers refuse any other object
  // without reading it (`resolveImageIntrinsicAny` ~3375, `substituteAgainstState`
  // ~4159), so a name -> value map is never an expression. A caller holding
  // such a map walks its values ({@link forEachIntrinsicValue}).
  if (Object.keys(obj).length !== 1) return;
  if (typeof obj['Ref'] === 'string') {
    visit.ref?.(obj['Ref']);
    return;
  }
  if ('Fn::GetAtt' in obj) {
    const arg = obj['Fn::GetAtt'];
    if (Array.isArray(arg) && typeof arg[0] === 'string' && typeof arg[1] === 'string') {
      visit.getAtt?.(arg[0], arg[1]);
    } else if (typeof arg === 'string') {
      const dot = arg.indexOf('.');
      if (dot > 0) visit.getAtt?.(arg.slice(0, dot), arg.slice(dot + 1));
    }
    return;
  }
  if ('Fn::Select' in obj) {
    const arg = obj['Fn::Select'];
    if (
      rules.select === 'static' &&
      Array.isArray(arg) &&
      arg.length === 2 &&
      Array.isArray(arg[1])
    ) {
      const index = staticIndex(arg[0]);
      if (index !== undefined) {
        // Out of range selects nothing, as the resolver reads it.
        if (index >= 0 && index < arg[1].length) walkImageIntrinsic(arg[1][index], visit, rules);
        return;
      }
    }
    walkImageIntrinsic(arg, visit, rules);
    return;
  }
  if ('Fn::Sub' in obj) {
    const arg = obj['Fn::Sub'];
    const body = typeof arg === 'string' ? arg : Array.isArray(arg) ? arg[0] : undefined;
    const vars =
      Array.isArray(arg) && arg[1] && typeof arg[1] === 'object' && !Array.isArray(arg[1])
        ? (arg[1] as Record<string, unknown>)
        : {};
    if (typeof body === 'string') {
      // `${!Literal}` is an escape, not a reference.
      for (const m of body.matchAll(/\$\{([^}!][^}]*)\}/g)) {
        const key = m[1]!;
        if (rules.subVariables === 'referenced' && Object.hasOwn(vars, key)) {
          walkImageIntrinsic(vars[key], visit, rules);
        } else {
          visit.placeholder?.(key);
        }
      }
    }
    return;
  }
  for (const value of Object.values(obj)) walkImageIntrinsic(value, visit, rules);
}

/**
 * Every intrinsic VALUE inside a property structure (a name -> value map, a
 * list, a nested property object), handed to `visit` one at a time, as
 * cdk-local substitutes them: the env map key by key (~4799-4805), an
 * authorizer's or an artifact's leaves one by one. A structure is never read
 * as an expression, whatever its keys are named (an env key `Ref` is a name).
 */
export function forEachIntrinsicValue(node: unknown, visit: (value: unknown) => void): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) forEachIntrinsicValue(item, visit);
    return;
  }
  const keys = Object.keys(node);
  if (keys.length === 1 && (keys[0] === 'Ref' || keys[0]!.startsWith('Fn::'))) {
    visit(node);
    return;
  }
  for (const value of Object.values(node as Record<string, unknown>)) {
    forEachIntrinsicValue(value, visit);
  }
}
