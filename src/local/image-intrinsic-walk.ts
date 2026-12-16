/**
 * The ONE walk over a container image intrinsic that the image STATE need
 * (`ecs-task-resolver/needs.ts`) and the same-stack repository reference
 * (`image-repo-pseudo.ts`) share (go-to-k/cdkd#8440). It follows the
 * selection the image resolver makes, so an arm the resolver never evaluates
 * loads no state:
 *
 * - `Fn::Select` with a static index (a number or an integer string, as
 *   cdk-local's image walk reads it) over a literal list visits only the
 *   selected element; any other `Fn::Select` (a computed index, or a list
 *   built by `Fn::Split` / `Fn::GetAtt`) visits its whole argument, since the
 *   element is only known once it is built.
 * - `Fn::If` visits both arms: conditions are not evaluated here, and the
 *   image resolver does not reduce `Fn::If` at all, so neither arm resolves.
 * - `Fn::Sub` reports each `${...}` placeholder of its TEMPLATE (`${!Literal}`
 *   is an escape); the image resolver never reads its variable map.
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

/**
 * cdk-local 0.174.1's IMAGE resolver (`dist/local-studio-C6_8lHG-.js`), which
 * this walk mirrors: `resolveImageIntrinsicAny` reads only a one-key intrinsic
 * (~3375), picks the static `Fn::Select` element (~3435), and reads only an
 * `Fn::Sub` TEMPLATE (~3469-3476; `resolveImageUri` ~5156-5158 for
 * `invoke-agentcore`), handing it to `substituteImagePlaceholders` (~3479),
 * which never reads the variable map. The TOP-LEVEL image is read by key
 * whatever its other keys (`tryResolveImageFnJoin` ~3293, `resolveImageUri`):
 * a caller hands the walk those intrinsics ({@link imageIntrinsicRoots}).
 *
 * It answers the STATE need, which must mirror the resolver: over-asking it
 * refuses a run. The ACCOUNT need does not use it ({@link mentionsAccountId}).
 */
export function walkImageIntrinsic(node: unknown, visit: ImageIntrinsicVisitor): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkImageIntrinsic(item, visit);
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
      // `${!Literal}` is an escape, not a reference.
      for (const m of body.matchAll(/\$\{([^}!][^}]*)\}/g)) {
        const key = m[1]!;
        visit.placeholder?.(key);
      }
    }
    return;
  }
  for (const value of Object.values(obj)) walkImageIntrinsic(value, visit);
}

/** Which command resolves the image: each reads a multi-key top-level image in its own order. */
export type ImageConsumer = 'run-task' | 'invoke-agentcore';

/**
 * The intrinsics a TOP-LEVEL image may be read as, whatever its other keys,
 * in the order its consumer's resolver tries them, each one included only
 * while the resolver can still fall through to the next:
 * - `run-task` (`parseContainerImage`, `ecs-task-resolver/image.ts`, the same
 *   order as cdk-local's ~8968-8975): a `Fn::GetAtt` naming a repository's
 *   `RepositoryUri` or `Arn` (`tryResolveImageGetAtt`; any other is
 *   skipped); then a
 *   `Fn::Join`, which falls through only as `not-applicable`: an element
 *   unresolved and no `Ref` / `Fn::GetAtt` object to a repository in it
 *   (cdk-local `tryResolveImageFnJoin` ~3315; a malformed Join, or one of
 *   literal elements only, is final);
 *   then the `Fn::Sub` template (`extractImageString` ~9078-9080).
 * - `invoke-agentcore` (cdk-local `resolveImageUri` ~5152-5168): a non-empty
 *   `Fn::Sub` template, else `Fn::Join`; a `Fn::GetAtt` is never read.
 */
export function imageIntrinsicRoots(
  image: unknown,
  consumer: ImageConsumer,
  resources: Record<string, { Type?: string }>
): Array<Record<string, unknown>> {
  if (!image || typeof image !== 'object' || Array.isArray(image)) return [];
  const obj = image as Record<string, unknown>;
  const sub = obj['Fn::Sub'];
  const hasSub =
    (typeof sub === 'string' && sub.length > 0) ||
    (Array.isArray(sub) && typeof sub[0] === 'string');
  if (consumer === 'invoke-agentcore') {
    if (hasSub) return [{ 'Fn::Sub': sub }];
    return 'Fn::Join' in obj ? [{ 'Fn::Join': obj['Fn::Join'] }] : [];
  }
  const roots: Array<Record<string, unknown>> = [];
  // A repository `Fn::GetAtt` is final for the needs: an `Arn` the resolver
  // cannot build falls through to an image the same unresolved repository
  // record and account would have to serve, so nothing more is asked.
  if (repositoryGetAtt(obj['Fn::GetAtt'], resources)) return [{ 'Fn::GetAtt': obj['Fn::GetAtt'] }];
  if ('Fn::Join' in obj) {
    const join = obj['Fn::Join'];
    roots.push({ 'Fn::Join': join });
    const wellFormed = Array.isArray(join) && join.length === 2 && Array.isArray(join[1]);
    // Final unless an element may fail to resolve (only an intrinsic can).
    const literalElements =
      wellFormed && (join[1] as unknown[]).every((e) => e === null || typeof e !== 'object');
    if (!wellFormed || literalElements || holdsRepositoryObjectRef(join, resources)) return roots;
  }
  if (hasSub) roots.push({ 'Fn::Sub': sub });
  return roots;
}

/**
 * Whether any `Ref` / `Fn::GetAtt` OBJECT under `node` names a repository, in
 * every arm: cdk-local's `findEcrRepositoryRefInTree`, which makes a Join
 * final (never `not-applicable`) and refuses it without a state record.
 */
export function holdsRepositoryObjectRef(
  node: unknown,
  resources: Record<string, { Type?: string }>
): boolean {
  const isRepo = (lid: unknown) =>
    typeof lid === 'string' && resources[lid]?.Type === 'AWS::ECR::Repository';
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some((n) => holdsRepositoryObjectRef(n, resources));
  const o = node as Record<string, unknown>;
  if (typeof o['Ref'] === 'string') return isRepo(o['Ref']);
  const getAtt = o['Fn::GetAtt'];
  if (getAtt !== undefined) {
    return isRepo(
      Array.isArray(getAtt)
        ? getAtt[0]
        : typeof getAtt === 'string'
          ? getAtt.split('.')[0]
          : undefined
    );
  }
  return Object.values(o).some((v) => holdsRepositoryObjectRef(v, resources));
}

/** `tryResolveImageGetAtt`'s filter: a repository's `RepositoryUri` or `Arn`. */
function repositoryGetAtt(arg: unknown, resources: Record<string, { Type?: string }>): boolean {
  let lid: unknown;
  let attr: unknown;
  if (Array.isArray(arg) && arg.length === 2) [lid, attr] = arg;
  else if (typeof arg === 'string' && arg.indexOf('.') > 0) {
    lid = arg.slice(0, arg.indexOf('.'));
    attr = arg.slice(arg.indexOf('.') + 1);
  }
  if (typeof lid !== 'string' || resources[lid]?.Type !== 'AWS::ECR::Repository') return false;
  return attr === 'RepositoryUri' || attr === 'Arn';
}

/**
 * Whether `node` names `${AWS::AccountId}` ANYWHERE: a `Ref: AWS::AccountId`
 * object or a string holding `${AWS::AccountId}`, in any value, arm or
 * `Fn::Sub` variable, read or not (go-to-k/cdkd#8440). Key NAMES are not
 * scanned: no resolver substitutes a key. The ACCOUNT need is a
 * deliberate over-approximation: a missing account breaks a value, an extra
 * STS call only costs time, and the resolvers read more than any one shape
 * (multi-key `Fn::GetStackOutput` arguments, an import inside an unused
 * variable resolved ahead of the template). No intrinsic is interpreted.
 */
export function mentionsAccountId(node: unknown): boolean {
  if (typeof node === 'string') return node.includes('${AWS::AccountId}');
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(mentionsAccountId);
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === 'Ref' && value === 'AWS::AccountId') return true;
    if (mentionsAccountId(value)) return true;
  }
  return false;
}
