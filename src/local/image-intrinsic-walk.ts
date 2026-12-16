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
 * - `Fn::Sub` reports each `${...}` placeholder of its body and walks its
 *   variable map.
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

export function walkImageIntrinsic(node: unknown, visit: ImageIntrinsicVisitor): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkImageIntrinsic(item, visit);
    return;
  }
  const obj = node as Record<string, unknown>;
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
    if (Array.isArray(arg) && arg.length === 2 && Array.isArray(arg[1])) {
      const index = staticIndex(arg[0]);
      if (index !== undefined) {
        // Out of range selects nothing, as the resolver reads it.
        if (index >= 0 && index < arg[1].length) walkImageIntrinsic(arg[1][index], visit);
        return;
      }
    }
    walkImageIntrinsic(arg, visit);
    return;
  }
  if ('Fn::Sub' in obj) {
    const arg = obj['Fn::Sub'];
    const body = typeof arg === 'string' ? arg : Array.isArray(arg) ? arg[0] : undefined;
    if (typeof body === 'string') {
      for (const m of body.matchAll(/\$\{([^}!][^}]*)\}/g)) visit.placeholder?.(m[1]!);
    }
    if (Array.isArray(arg)) walkImageIntrinsic(arg[1], visit);
    return;
  }
  for (const value of Object.values(obj)) walkImageIntrinsic(value, visit);
}
