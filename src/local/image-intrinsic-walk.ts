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
 * which never reads the variable map. A caller hands the walk the one-key
 * top-level intrinsic ({@link imageIntrinsicRoot}); a multi-key image object
 * is never walked ({@link isMultiKeyImage}).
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

/** Which command resolves the image: they read different intrinsics. */
export type ImageConsumer = 'run-task' | 'invoke-agentcore';

/**
 * A MULTI-KEY image object (more than one key, e.g. `Fn::Join` beside
 * `Fn::Sub`): invalid CloudFormation that CDK never synthesizes. It engages
 * none of this PR's repository-record machinery (no added state or account
 * need, no record-sourced pseudo parameters, no `repositoryImageGap`
 * refusal) and goes to cdk-local unchanged, as before go-to-k/cdkd#8440.
 */
export function isMultiKeyImage(image: unknown): boolean {
  return (
    !!image && typeof image === 'object' && !Array.isArray(image) && Object.keys(image).length > 1
  );
}

/**
 * Whether the PR's image machinery can read `image` fully: a plain string
 * with no `${` placeholder, or an object with exactly ONE key that is
 * `Fn::GetAtt`, `Fn::Join` or `Fn::Sub` (go-to-k/cdkd#8440). Any other image
 * (a multi-key object, a plain string holding a placeholder) is computed as
 * before the PR, where its resolution happened only incidentally.
 */
export function isRecognizedImage(image: unknown): boolean {
  if (image === undefined) return true;
  if (typeof image === 'string') return !image.includes('${');
  if (!image || typeof image !== 'object' || Array.isArray(image)) return false;
  const keys = Object.keys(image);
  return keys.length === 1 && ['Fn::GetAtt', 'Fn::Join', 'Fn::Sub'].includes(keys[0]!);
}

/**
 * The top-level image intrinsic its consumer's resolver reads, or
 * `undefined`; a multi-key object ({@link isMultiKeyImage}) is returned as is
 * and the walk reads nothing of it:
 * - `run-task` (`parseContainerImage`): `Fn::GetAtt`, `Fn::Join`, or an
 *   `Fn::Sub` whose template is a non-empty string (`extractImageString`);
 * - `invoke-agentcore` (cdk-local `resolveImageUri` ~5152-5168): `Fn::Join`
 *   or such an `Fn::Sub`; a `Fn::GetAtt` is never read.
 */
export function imageIntrinsicRoot(
  image: unknown,
  consumer: ImageConsumer
): Record<string, unknown> | undefined {
  if (!image || typeof image !== 'object' || Array.isArray(image)) return undefined;
  // A multi-key object comes back too, and asks nothing: the walk reads only
  // a one-key intrinsic (`walkImageIntrinsic`).
  const obj = image as Record<string, unknown>;
  if ('Fn::Join' in obj) return obj;
  if ('Fn::GetAtt' in obj) return consumer === 'run-task' ? obj : undefined;
  const sub = obj['Fn::Sub'];
  const template = typeof sub === 'string' ? sub : Array.isArray(sub) ? sub[0] : undefined;
  return typeof template === 'string' && template.length > 0 ? obj : undefined;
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
