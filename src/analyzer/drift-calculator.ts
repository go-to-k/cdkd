/**
 * Drift detection between cdkd state-recorded properties and AWS-current
 * properties.
 *
 * cdkd does not go through CloudFormation, so CFn-style drift detection
 * doesn't apply. Instead, the drift command asks each provider for its
 * `readCurrentState` snapshot and this module compares it against the
 * `properties` field saved in state.
 *
 * Comparison rules:
 *
 *   - Only keys present in **state** are compared. AWS reports many
 *     managed-by-AWS fields (timestamps, generated identifiers, account-
 *     wide defaults, etc.) that cdkd never set; treating those as drift
 *     would fire false positives on every resource. Mirrors the diff
 *     calculator's "keys-only-in-old-side ignored" rule, but applied in
 *     the opposite direction (state is now the authoritative side). Nested
 *     objects follow the same rule unless `unionWalkObjects` or a declared
 *     `unionWalkPaths` subtree says otherwise (see below).
 *   - Nested objects are compared structurally — a property change deep
 *     inside (`VersioningConfiguration.Status`) surfaces with the dotted
 *     path so the CLI output points at exactly the leaf that drifted.
 *   - Arrays compare by element-wise structural equality. Re-ordered or
 *     resized arrays surface as a single drift entry on the parent path
 *     (we do not synthesize per-index drift entries — that's not useful
 *     output).
 *   - With `sentScalarTypes` (the state side is a template or a payload cdkd
 *     sent, never a read; the value is the type's registry scalar tree), a
 *     string and a number or boolean with the same text are one value at a
 *     position the schema types as ONE scalar (`drift-scalar-text.ts`,
 *     go-to-k/cdkd#8430): the API stores one typed value for both spellings.
 *     Anywhere else (two reads, a free-form JSON document such as a state
 *     machine's `Pass.Result`) leaf equality is strict (#6852).
 */
import { mentionsDynamicReference } from '../deployment/secret-redaction/recorded-secrecy.js';
import {
  canonicalizeIdArraysDeep,
  canonicalizeTagListsDeep,
  canonicalizeUnorderedArraysAtPaths,
  matchesPathPrefix,
  orderSignificantIdArrayPaths,
} from './drift-normalize.js';
import { hasPlainPrototype } from '../utils/own-keys.js';
import { isCapturedEmpty } from '../provisioning/undeclared-unset-recapture.js';
import { registryDriftUnorderedPaths } from '../provisioning/registry-unordered-paths.js';
import { stripArrayElementMembers } from './drift-array-element-members.js';
import {
  sameScalarTextAt,
  scalarChildNode as childNode,
  type ScalarNode,
} from './drift-scalar-text.js';
import type { ScalarTypeTree } from '../provisioning/schema-scalar-coerce.js';
import { alignRespelledDocuments } from './drift-respelled-documents.js';
import { canonicalPolicyDocument, isPolicyDocument } from './drift-unordered-policy-normalize.js';
import {
  NOT_A_POLICY_PATH,
  canonicalPolicyFoldForm,
  policyFoldLeafEqual,
  isOmittedVersionDefault,
  isVerbatimStatementPath,
} from './drift-verbatim-paths.js';

/**
 * A single property-level drift between state and AWS-current.
 *
 * `path` uses dot-notation for nested objects (`A.B.C`); array indices
 * are not appended since whole-array drifts are reported as a single
 * entry on the parent path.
 */
export interface PropertyDrift {
  path: string;
  /**
   * The keys `path` names, level by level, set only when one of them holds a
   * dot (go-to-k/cdkd#8692): `path` joins keys with `.`, so such a key (API
   * Gateway's `method.request.header.X`) cannot be read back out of it.
   */
  keys?: readonly string[];
  stateValue: unknown;
  awsValue: unknown;
}

/**
 * Compare cdkd state-recorded properties against AWS-current properties
 * and produce a flat list of property-level drifts.
 *
 * Default key-walk strategy: only descend into keys present in
 * `stateProperties`. Any key in `awsProperties` that does not have a
 * counterpart in state is silently ignored — those are the AWS-managed
 * fields cdkd never set, and surfacing them would fire false-positive
 * drift on every clean run (Lambda's `LastUpdateStatus`, S3's
 * `CreationDate`, etc., even after the wire-layer strip pass).
 *
 * `options.unionWalkObjects: true` flips the strategy to walk the union
 * of `stateValue`'s and `awsValue`'s keys when both sides are plain
 * objects. This is what lets a console-side **key add** to a map-shaped
 * property surface as drift — e.g. `Lambda::Function.Environment.Variables`
 * gaining `EXTRA: 'hacked'` in the AWS console after a deploy that only
 * templated `FOO`. Safe to enable when `stateProperties` is the
 * deploy-time AWS snapshot stored in `ResourceState.observedProperties`
 * (= "what AWS actually had at deploy time", which already includes any
 * AWS-managed defaults — those will match between baseline and current
 * unless they genuinely changed). NOT safe to enable when the baseline is
 * the user-templated `properties` field (the v2 fallback path) — there the
 * baseline is "user intent only" and AWS-side defaults the user did not
 * template would be reported as drift on every run.
 *
 * `options.ignorePaths` is supplied by the provider (via
 * `getDriftUnknownPaths`) for state keys it can never read back from AWS
 * (e.g. Lambda `Code`, Secrets Manager `SecretString`). A path matches when
 * it is exactly equal to the entry, or when the entry is a prefix followed
 * by `.` — so `'Code'` excludes the whole `Code` subtree, and
 * `'VpcConfig.SubnetIds'` excludes only that leaf.
 *
 * `options.unorderedPaths` is supplied by the provider (via
 * `getDriftUnorderedPaths`) for arrays that are semantically UNORDERED sets —
 * of plain strings (FSx `WindowsConfiguration.Aliases`) or of OBJECTS (ELBv2
 * `TargetGroup.Targets`, issue #1620, ordered by a key-order-independent
 * canonical serialization). Those are sorted on BOTH sides before comparison
 * so an AWS-side reorder is not phantom drift. Path matching uses the same
 * prefix rule as `ignorePaths`. With `options.resourceType`, every array the
 * type's registry schema marks `insertionOrder: false` is added to them
 * (`registryDriftUnorderedPaths`, go-to-k/cdkd#7271, #7274), whichever
 * provider reads the record: CloudFormation drift detection compares those
 * lists as sets on every type.
 *
 * `options.unionWalkPaths` names subtrees walked by the key UNION even when
 * `unionWalkObjects` is off: properties whose readback echoes the template
 * verbatim (`verbatimEchoDriftKeys`, go-to-k/cdkd#6622), where a key only AWS
 * holds can only have been added out of band. Same prefix rule. At
 * `<entry>.Statement` a statement object equals a one-element list holding it
 * (go-to-k/cdkd#6624), and at and under it the measured policy-statement folds
 * apply (`canonicalPolicyFoldForm`, go-to-k/cdkd#6852), so entries must be
 * `verbatimEchoDriftKeys` values: a non-verbatim entry would take the folds too.
 *
 * `options.resourceType` keeps that type's ORDER-SIGNIFICANT id/ARN lists
 * (Lambda `Layers`, go-to-k/cdkd#6761) out of the id/ARN sort, on both sides.
 * A caller comparing a resource type should always pass it: without it a
 * reordered list compares equal. Two IAM policy documents, of any type, in
 * either form and at any depth, compare with their unordered lists as sets
 * (`deepEqual`, go-to-k/cdkd#7264, #7761).
 *
 * With `options.resourceType`, a list element's read-only members (registry
 * schema) and its measured AWS-filled defaults leave every element on both
 * sides first (`stripArrayElementMembers`, go-to-k/cdkd#8077): a list element
 * is compared whole, so one such member made the whole list drift.
 * `options.declaredProperties` (the template's properties) keeps a read-only
 * member the template declares compared.
 */
export function calculateResourceDrift(
  stateProperties: Record<string, unknown>,
  awsProperties: Record<string, unknown>,
  options?: {
    ignorePaths?: readonly string[];
    unionWalkObjects?: boolean;
    unorderedPaths?: readonly string[];
    unionWalkPaths?: readonly string[];
    resourceType?: string;
    declaredProperties?: Record<string, unknown>;
    sentScalarTypes?: ScalarTypeTree | undefined;
  }
): PropertyDrift[] {
  const drifts: PropertyDrift[] = [];
  const ignore = options?.ignorePaths ?? [];
  const union = options?.unionWalkObjects ?? false;
  const schemaUnordered =
    options?.resourceType === undefined ? [] : registryDriftUnorderedPaths(options.resourceType);
  const unordered =
    schemaUnordered.length === 0
      ? (options?.unorderedPaths ?? [])
      : [...new Set([...(options?.unorderedPaths ?? []), ...schemaUnordered])];
  const unionPaths = options?.unionWalkPaths ?? [];
  const orderedIdPaths = orderSignificantIdArrayPaths(options?.resourceType);
  // go-to-k/cdkd#8077: BEFORE the sorts below, so both sides of an unordered
  // list sort on the same members.
  if (options?.resourceType !== undefined) {
    // go-to-k/cdkd#8183: a measured key the read model respells compares by
    // parsed document, on whichever baseline (template or read-back).
    stateProperties = alignRespelledDocuments(options.resourceType, stateProperties, awsProperties);
    stateProperties = stripArrayElementMembers(
      stateProperties,
      options.resourceType,
      options.declaredProperties
    );
    awsProperties = stripArrayElementMembers(
      awsProperties,
      options.resourceType,
      options.declaredProperties
    );
  }
  // Canonicalize tag lists and AWS resource-id/ARN arrays on BOTH sides before
  // any comparison. AWS does not guarantee element ordering across reads, so a
  // reorder between the deploy-time observedProperties snapshot and a later
  // drift read would otherwise surface as phantom drift (the deepEqual walk
  // below compares arrays positionally). See drift-normalize.ts.
  stateProperties = canonicalizeUnorderedArraysAtPaths(
    canonicalizeIdArraysDeep(canonicalizeTagListsDeep(stateProperties), orderedIdPaths),
    unordered,
    options?.sentScalarTypes
  ) as Record<string, unknown>;
  awsProperties = canonicalizeUnorderedArraysAtPaths(
    canonicalizeIdArraysDeep(canonicalizeTagListsDeep(awsProperties), orderedIdPaths),
    unordered,
    options?.sentScalarTypes
  ) as Record<string, unknown>;
  // Top-level walk is intentionally state-keys-only even with union mode:
  // the top-level shape is fully described by what `provider.create()`
  // takes, and AWS surfaces a long tail of read-only top-level fields
  // (FunctionArn, RevisionId, ...) that the provider's wire-layer strip
  // doesn't bother filtering. Union-walk only makes sense one level
  // deeper, on map-shaped values (Environment.Variables, etc.).
  for (const key of Object.keys(stateProperties)) {
    if (isIgnoredPath(key, ignore)) continue;
    diffAt(
      key,
      [key],
      stateProperties[key],
      awsProperties[key],
      drifts,
      ignore,
      union,
      unionPaths,
      childNode(options?.sentScalarTypes, key)
    );
  }
  return drifts;
}

/**
 * Top-level keys of an `observedProperties` drift baseline that must NOT be
 * compared: keys the user never declared in the template (`declared` is the
 * state record's `properties` — the template intent) whose captured value was
 * EMPTY (absent container / `null` / `[]` / `{}`) at deploy time.
 *
 * WHY (issue #1498): the observed snapshot is captured per-resource right
 * after THAT resource settles, which is structurally BEFORE dependent sibling
 * resources run. A parent property that a separate resource type materializes
 * later — `AWS::ECS::ClusterCapacityProviderAssociations` populating
 * `Cluster.CapacityProviders`, `AWS::AutoScaling::LifecycleHook` populating
 * the ASG's `LifecycleHookSpecificationList`, standalone
 * `AWS::EC2::SecurityGroupIngress` rules populating the group's ingress list —
 * is therefore captured empty and later populated, producing PERMANENT
 * phantom drift on a fresh, untouched stack. Worse, `drift --revert` then
 * strips that sibling-managed configuration from AWS. AWS services author the
 * same shape asynchronously (ECS attaches the `AmazonECSManaged` tag + its
 * managed draining hook when a capacity provider binds an ASG).
 *
 * CloudFormation's drift detection only compares property values explicitly
 * set in the template, so none of this class fires there. Skipping exactly
 * the "undeclared AND captured-empty" keys restores that parity for the
 * phantom class while keeping the observed baseline's extra power: an
 * undeclared key captured with a REAL value (an AWS-side default such as a
 * cluster setting) is still compared, so a console-side change to it still
 * surfaces as drift.
 *
 * The caller compares a key from this list anyway when the unset-at-capture
 * predicate does (go-to-k/cdkd#8568, `unsetAtCaptureDriftKeys`): no sibling
 * type writes it and AWS holds a non-empty, non-default value there.
 *
 * A DECLARED key is compared, so a group's non-empty inline rule list is not
 * skipped here: the rules a sibling `AWS::EC2::SecurityGroupIngress` /
 * `SecurityGroupEgress` owns are dropped from it instead
 * (`provisioning/sg-sibling-rules.ts`, go-to-k/cdkd#6418).
 *
 * Returned keys are fed into `calculateResourceDrift`'s `ignorePaths`, so
 * they are excluded as whole subtrees from detection — and therefore from
 * `--revert` / `--accept`, which operate on the detected changes.
 *
 * A later in-place update re-reads such a key with whatever another writer
 * set there; the record then names it in `undeclaredWrittenKeys` and drift
 * still skips it (go-to-k/cdkd#8255, `provisioning/undeclared-unset-recapture.ts`).
 *
 * `comparedKeys` names undeclared keys that are compared even when captured
 * empty: keys of this resource type that no other resource or AWS fills, so
 * a value appearing there was added outside cdkd (go-to-k/cdkd#6651). The
 * caller supplies them from the per-type table
 * `undeclaredEmptyComparedDriftKeys` (`cli/commands/drift/baseline-keys.ts`).
 */
export function undeclaredEmptyObservedKeys(
  observed: Record<string, unknown>,
  declared: Record<string, unknown>,
  comparedKeys: readonly string[] = []
): string[] {
  const keys: string[] = [];
  for (const key of Object.keys(observed)) {
    if (comparedKeys.includes(key)) continue;
    // `Object.hasOwn`, not `in` (issue #3515). `in` read an inherited
    // `Object.prototype` member name as DECLARED, so a captured-empty
    // undeclared key of that name was COMPARED instead of skipped: phantom
    // drift, which `drift --revert` then acts on by stripping the value. No
    // cdkd-written baseline carries such a top-level key (they are schema
    // property names); only a hand-edited state.json could.
    if (Object.hasOwn(declared, key)) continue;
    // The spelling a re-capture keeps too (go-to-k/cdkd#8255).
    if (isCapturedEmpty(observed[key])) keys.push(key);
  }
  return keys;
}

/**
 * Thin alias over the shared {@link matchesPathPrefix} rule, kept as a named
 * function because "ignored" is what the path list means at these call sites.
 * Sharing the implementation with `getDriftUnorderedPaths` is deliberate: both
 * lists are provider-declared and documented as reading the same way, so they
 * must not be able to drift apart.
 */
function isIgnoredPath(path: string, ignorePaths: readonly string[]): boolean {
  return matchesPathPrefix(path, ignorePaths);
}

/**
 * Recursive worker. Pushes drift entries into `out` rather than
 * returning them so nested calls share a single accumulator and the
 * common case of "no drift" allocates nothing.
 */
function diffAt(
  path: string,
  pathKeys: readonly string[],
  stateValue: unknown,
  awsValue: unknown,
  out: PropertyDrift[],
  ignorePaths: readonly string[],
  unionWalkObjects: boolean,
  unionWalkPaths: readonly string[],
  scalarNode: ScalarNode,
  shadow?: { readonly state: unknown; readonly aws: unknown }
): void {
  // Compared and DESCENDED in JSON form (issue #3121 follow-up): a `Date` the
  // raw SDK readback carries now survives the canonicalizers by identity, and
  // the persisted baseline holds its ISO string, so without the fold run 2
  // compared `'2026-...'` against a `Date` -- `typeof` mismatch, drift
  // forever. The PUSHED values stay the originals: `--accept` serializes the
  // Date to the same ISO string, and a caller inspecting `awsValue` sees what
  // AWS returned.
  let stateForm = jsonForm(stateValue);
  let awsForm = jsonForm(awsValue);
  // go-to-k/cdkd#6624: a verbatim-echo document's `Statement` object and the
  // one-element list a service returns it as are one value. Compared as two
  // lists from here, so a key added inside the live statement still differs.
  if (isVerbatimStatementPath(path, unionWalkPaths)) {
    stateForm = asStatementList(stateForm, awsForm);
    awsForm = asStatementList(awsForm, stateForm);
  }
  if (deepEqual(stateForm, awsForm, undefined, scalarNode)) return;
  // go-to-k/cdkd#7761: below two policy documents the walk carries their
  // canonical copies (set lists sorted) as a SHADOW, and a child whose shadows
  // are equal is no drift, so a real change beside a reorder reports only
  // itself. The pushed values stay the originals.
  if (shadow === undefined && isPolicyDocument(stateForm) && isPolicyDocument(awsForm)) {
    shadow = { state: canonicalPolicyDocument(stateForm), aws: canonicalPolicyDocument(awsForm) };
  } else if (shadow !== undefined && deepEqual(shadow.state, shadow.aws, undefined, scalarNode)) {
    return;
  }
  // go-to-k/cdkd#6852: inside a verbatim-echo document's `Statement`, the
  // spellings a service returns for what the template sent (a one-element
  // list as its scalar, an account id as its root ARN, `Effect` case, a
  // Condition number as its string) are one value. Folded for this
  // comparison only: on a difference the walk below continues over the
  // original forms, so a report and `--revert` carry what each side holds.
  if (policyFoldsEqual(path, stateForm, awsForm, unionWalkPaths)) return;

  // FALLBACK for a state leaf whose `{{resolve:...}}` dynamic reference could
  // not be resolved (GHSA fix: cdkd persists the expression, not the resolved
  // secret). An expression cannot be compared against the AWS readback, which
  // returns the resolved plaintext (or nothing, for a write-only secret), so
  // comparing reports phantom drift on every secret-bearing property.
  //
  // This is no longer the mechanism that normally handles a secret-bearing
  // leaf. `cdkd drift` — the only caller of `calculateResourceDrift` — now
  // re-resolves its baseline before comparing (issue #1914), so a resolvable
  // reference arrives here as plaintext on BOTH sides and is compared properly;
  // it was the blanket skip here that made a console edit of such a property
  // undetectable and unrevertible. What still reaches this line is the case
  // that has no better answer: a deleted secret, a rotated-away version, a
  // least-privilege role without `secretsmanager:GetSecretValue`, or a
  // reference spelling cdkd cannot resolve at all. `runDriftForStack` warns
  // per-resource and falls back to the unresolved baseline for exactly those,
  // and this line is what then keeps the resource's other properties comparable
  // instead of drowning them in phantom drift.
  if (typeof stateValue === 'string' && mentionsDynamicReference(stateValue)) return;

  if (
    isPlainObject(stateForm) &&
    isPlainObject(awsForm) &&
    !Array.isArray(stateForm) &&
    !Array.isArray(awsForm)
  ) {
    // Recurse into nested object. With unionWalkObjects on, walk the
    // union of state + aws keys so console-side key additions to a
    // map-shaped property (e.g. Lambda Environment.Variables) surface as
    // drift; without it, only state's keys are walked (preserves the
    // pre-unionWalkObjects behavior for the v2-state-fallback baseline),
    // except under a declared verbatim-echo path (go-to-k/cdkd#6622).
    const keys =
      unionWalkObjects || matchesPathPrefix(path, unionWalkPaths)
        ? new Set([...Object.keys(stateForm), ...Object.keys(awsForm)])
        : Object.keys(stateForm);
    for (const key of keys) {
      const childPath = `${path}.${key}`;
      if (isIgnoredPath(childPath, ignorePaths)) continue;
      // go-to-k/cdkd#6624: on the template-only baseline, the `2008-10-17`
      // a service writes into a document the template submitted without a
      // `Version` -- what the omission means. An observed baseline captured
      // that write, so it compares as usual.
      if (
        !unionWalkObjects &&
        stateForm[key] === undefined &&
        isOmittedVersionDefault(childPath, awsForm[key], unionWalkPaths)
      ) {
        continue;
      }
      diffAt(
        childPath,
        [...pathKeys, key],
        stateForm[key],
        awsForm[key],
        out,
        ignorePaths,
        unionWalkObjects,
        unionWalkPaths,
        childNode(scalarNode, key),
        shadow === undefined ? undefined : childShadow(shadow, key)
      );
    }
    return;
  }

  out.push(
    pathKeys.some((key) => key.includes('.'))
      ? { path, keys: pathKeys, stateValue, awsValue }
      : { path, stateValue, awsValue }
  );
}

/**
 * The form `JSON.stringify` would serialize a value as, for the ONE shape the
 * comparator's "JSON-roundtrip equality" contract did not cover: a NON-PLAIN
 * object carrying `toJSON` (a `Date`, which serializes as its ISO string; a
 * `Buffer`, whose prototype `toJSON` yields `{type, data}`). Every other value
 * is returned untouched. What the comparator then does with an untouched
 * non-plain object is what it does with a plain one -- it walks the OWN keys
 * (`deepEqual` below, and `diffAt`'s descend gate, test `typeof === 'object'`
 * and nothing about the prototype) -- so a `Uint8Array` compares by its
 * index keys (the persisted `{"0":1,"1":2}` equals the readback typed array,
 * the convergence this fold exists for) and a keyless `Map` / class instance
 * compares equal to `{}` and to any other keyless one. That last case is
 * PRE-EXISTING and is not what the canonicalizers' identity return protects:
 * they keep a non-plain node from being REBUILT as `{}`, and this fold keeps
 * the JSON-carrying ones from drifting forever against their persisted form;
 * neither adds a prototype guard here, because a bare `hasPlainPrototype`
 * gate would break the typed-array convergence (PR #3148 delta review).
 */
function jsonForm(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || hasPlainPrototype(value)) return value;
  const toJSON = (value as { toJSON?: unknown }).toJSON;
  return typeof toJSON === 'function' ? (toJSON.call(value) as unknown) : value;
}

/**
 * Structural equality used by the drift comparator. Identical to a
 * plain `JSON.stringify`-roundtrip equality except it tolerates
 * undefined-vs-missing-key gaps the same way (both serialize away).
 * `Date`s (and anything else non-plain with `toJSON`) are compared in their
 * JSON form via {@link jsonForm}, so the persisted ISO string of an accepted
 * readback equals the `Date` the next readback returns.
 */
function deepEqual(
  a: unknown,
  b: unknown,
  stringLeafEqual?: (a: string, b: string) => boolean,
  scalarNode: ScalarNode = undefined
): boolean {
  a = jsonForm(a);
  b = jsonForm(b);
  if (a === b) return true;
  if (stringLeafEqual && typeof a === 'string' && typeof b === 'string') {
    return stringLeafEqual(a, b);
  }
  if (typeof a === 'string' && typeof b === 'string') return jsonDocumentStringsEqual(a, b);
  if (a === null || b === null || a === undefined || b === undefined) {
    return a === b;
  }
  // go-to-k/cdkd#7878: a `[string, object]` property spelled as a JSON string
  // on one side and read back as the document on the other (ECS
  // `HookDetails`: template string, AWS object) is the same value.
  if (typeof a === 'string' && typeof b === 'object') {
    const aDoc = parseJsonDocument(a);
    return aDoc !== undefined && deepEqual(aDoc, b, stringLeafEqual);
  }
  if (typeof b === 'string' && typeof a === 'object') {
    const bDoc = parseJsonDocument(b);
    return bDoc !== undefined && deepEqual(a, bDoc, stringLeafEqual);
  }
  // go-to-k/cdkd#8430: at a schema-typed scalar position of a sent side, a
  // `"604800"` and the read's `604800` are one value (`drift-scalar-text.ts`);
  // a differing text stays drift. Elsewhere #6852's strict leaf equality.
  if (sameScalarTextAt(a, b, scalarNode)) return true;
  if (typeof a !== typeof b) return false;
  if (typeof a !== 'object') return false;

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    const items = childNode(scalarNode, '[]');
    return a.every((v, i) => deepEqual(v, b[i], stringLeafEqual, items));
  }

  let aObj = a as Record<string, unknown>;
  let bObj = b as Record<string, unknown>;
  // go-to-k/cdkd#7264, #7761: two IAM policy documents (a parsed JSON string
  // lands here too, via jsonDocumentStringsEqual) compare with their
  // unordered lists sorted: services return a Principal list in a varying
  // order. Decided by shape, for every type; the copies are compared only.
  if (isPolicyDocument(aObj) && isPolicyDocument(bObj)) {
    aObj = canonicalPolicyDocument(aObj);
    bObj = canonicalPolicyDocument(bObj);
  }
  const aKeys = definedKeys(aObj);
  if (aKeys.length !== definedKeys(bObj).length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bObj, key)) return false;
    if (!deepEqual(aObj[key], bObj[key], stringLeafEqual, childNode(scalarNode, key))) {
      return false;
    }
  }
  return true;
}

/**
 * True when two different strings are both a JSON object or array document
 * with the same content (go-to-k/cdkd#7496): a property carried as a JSON
 * STRING (an ECR lifecycle policy, a policy document) that the console or
 * another tool rewrote with other whitespace or key order is the same value.
 * CloudFormation's drift detection compares such a string by content too.
 * Array order still counts, and a string that is not a JSON object or array
 * (a scalar, or text that does not parse) keeps the exact comparison, and so
 * does a document holding a run of 16+ digits or a 3-digit exponent:
 * `JSON.parse` rounds an integer past 2^53 and takes `1e400` / `1e-400` to
 * `Infinity` / `0`, which would make two different values compare equal. Parsed only
 * on a mismatch, so an equal string costs nothing.
 */
function jsonDocumentStringsEqual(a: string, b: string): boolean {
  const aDoc = parseJsonDocument(a);
  if (aDoc === undefined) return false;
  const bDoc = parseJsonDocument(b);
  return bDoc !== undefined && deepEqual(aDoc, bDoc);
}

function parseJsonDocument(text: string): unknown {
  const first = text.trimStart()[0];
  if (first !== '{' && first !== '[') return undefined;
  if (/\d{16}|\d[eE][+-]?\d{3}/.test(text)) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * {@link deepEqual}, except that a `mask` STRING on the state side matches any
 * STRING on the AWS side (issue
 * [#3595](https://github.com/go-to-k/cdkd/issues/3595)).
 *
 * Answers "do these two differ ANYWHERE other than at a masked position?" —
 * the question that separates a baseline cdkd could not certify from real
 * drift beside it. Positional and shape-strict on purpose: an array whose
 * length changed or whose elements AWS reordered is NOT equal, because a mask
 * cannot say which element it stood for, and treating a reorder as equal would
 * hide an edit. A mask matches any PRESENT, non-null live value: the redaction
 * masks string leaves, the rendered Step Functions definition arm (issue
 * [#5315](https://github.com/go-to-k/cdkd/issues/5315)) number and boolean
 * leaves too, and a definition whose KEY holds a secret is masked WHOLE (issue
 * [#5333](https://github.com/go-to-k/cdkd/issues/5333)), so its live object
 * must match the scalar mask too. The cost, for every mask and not only that
 * arm's: a live value at a masked position that changed TYPE (a string become
 * a number or a container) is no longer seen as a difference there; the
 * position is one cdkd cannot name anyway.
 */
export function equalModuloMask(state: unknown, aws: unknown, mask: string): boolean {
  const a = jsonForm(state);
  const b = jsonForm(aws);
  if (a === mask && b !== null && b !== undefined) return true;
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return a === b;
  if (typeof a !== typeof b || typeof a !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => equalModuloMask(v, b[i], mask));
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = definedKeys(aObj);
  if (aKeys.length !== definedKeys(bObj).length) return false;
  return aKeys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(bObj, key) && equalModuloMask(aObj[key], bObj[key], mask)
  );
}

/**
 * {@link equalModuloMask} for the coordinates a record's `noEchoLeaves` names
 * (go-to-k/cdkd#4043): at a MARKED coordinate, a state side that is `mask` (or
 * a container whose every leaf is `mask`) matches ANY present live value — a
 * string, a number, a boolean, a list or an object — because a `NoEcho`
 * parameter's value is persisted as the mask whatever its type. Everywhere
 * else the comparison is {@link equalModuloMask}'s, unchanged.
 *
 * `coordinate` is the segment path of `state` within the record's
 * `properties`; `isMarked` answers whether a coordinate is (inside) a marked
 * one. Arrays are compared positionally, as the comparator compares them.
 */
export function equalModuloMarkedMask(
  state: unknown,
  aws: unknown,
  mask: string,
  coordinate: readonly (string | number)[],
  isMarked: (coordinate: readonly (string | number)[]) => boolean,
  isWithinMarked: (coordinate: readonly (string | number)[]) => boolean = isMarked
): boolean {
  const a = jsonForm(state);
  const b = jsonForm(aws);
  if (isMarked(coordinate) && b !== undefined && b !== null) {
    if (a === mask) return true;
    // AT or INSIDE a marked coordinate the whole value is the NoEcho value,
    // whatever shape it now has. At a strict ANCESTOR (a list masked whole
    // because no identity field paired it) only the masked leaves are
    // opaque: the live value must still have the shape the state recorded.
    if (isWithinMarked(coordinate) ? isWhollyMask(a, mask) : sameJson(a, wholeMaskOf(b, mask))) {
      return holdsMask(a, mask);
    }
  }
  if (a === mask && (typeof b === 'string' || typeof b === 'number' || typeof b === 'boolean')) {
    return true;
  }
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return a === b;
  if (typeof a !== typeof b || typeof a !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) =>
      equalModuloMarkedMask(v, b[i], mask, [...coordinate, i], isMarked, isWithinMarked)
    );
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = definedKeys(aObj);
  if (aKeys.length !== definedKeys(bObj).length) return false;
  return aKeys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(bObj, key) &&
      equalModuloMarkedMask(
        aObj[key],
        bObj[key],
        mask,
        [...coordinate, key],
        isMarked,
        isWithinMarked
      )
  );
}

/**
 * The live value masked whole, the way the writer masks it (`maskWholeValue`):
 * every scalar becomes `mask`, while `null` and the containers' shape stay.
 * A marked container in state matches the live value only when it equals this
 * — so a wholly masked `[{Key: '***', Value: null}]` matches any live
 * `[{Key: <x>, Value: null}]`, but a `null` that became a value, an element
 * added to a list, or a public sibling that changed is still drift.
 */
function wholeMaskOf(value: unknown, mask: string): unknown {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map((v) => wholeMaskOf(v, mask));
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, wholeMaskOf(v, mask)])
    );
  }
  return mask;
}

/**
 * Is `value` the mask, or a container holding at least one masked leaf whose
 * every other leaf is NEUTRAL (`null`, or an empty container)? `maskWholeValue`
 * keeps `null` and empty containers as they are, so a wholly masked list such
 * as `[{Key: '***', Value: null}]` is still the mask of the whole value.
 */
function isWhollyMask(value: unknown, mask: string): boolean {
  const walk = (node: unknown): boolean => {
    if (node === mask || node === null) return true;
    if (Array.isArray(node)) return node.every(walk);
    if (isPlainObject(node)) return Object.values(node).every(walk);
    return false;
  };
  return walk(value) && holdsMask(value, mask);
}

function holdsMask(value: unknown, mask: string): boolean {
  if (value === mask) return true;
  if (Array.isArray(value)) return value.some((v) => holdsMask(v, mask));
  if (isPlainObject(value)) return Object.values(value).some((v) => holdsMask(v, mask));
  return false;
}

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => sameJson(v, b[i]));
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const keys = definedKeys(aObj);
  return (
    keys.length === definedKeys(bObj).length &&
    keys.every((k) => Object.prototype.hasOwnProperty.call(bObj, k) && sameJson(aObj[k], bObj[k]))
  );
}

/**
 * The own keys every comparator here counts: an `undefined`-valued key is a
 * missing one, at every depth. Persisted state cannot hold it (JSON drops it),
 * so counting it reports drift `--accept` cannot converge (go-to-k/cdkd#5727).
 */
function definedKeys(obj: Record<string, unknown>): string[] {
  return Object.keys(obj).filter((k) => obj[k] !== undefined);
}

/**
 * `statement` as a one-element list when it is a single statement object and
 * `other` is a list; otherwise `statement` itself. The wrapped object then
 * equals only a ONE-element list holding an equal statement, so a list of two
 * (or none) against one object is a statement added or removed, which stays
 * drift.
 */
function asStatementList(statement: unknown, other: unknown): unknown {
  return isPlainObject(statement) && !Array.isArray(statement) && Array.isArray(other)
    ? [statement]
    : statement;
}

/**
 * True when `path` lies in a verbatim-echo policy statement and the two values
 * are equal under the measured policy folds (`canonicalPolicyFoldForm`).
 */
function policyFoldsEqual(
  path: string,
  stateForm: unknown,
  awsForm: unknown,
  verbatimKeys: readonly string[]
): boolean {
  const state = canonicalPolicyFoldForm(path, stateForm, verbatimKeys);
  if (state === NOT_A_POLICY_PATH) return false;
  return deepEqual(
    state,
    canonicalPolicyFoldForm(path, awsForm, verbatimKeys),
    policyFoldLeafEqual
  );
}

/** The shadow pair one key down (a side that is no object yields `undefined`). */
function childShadow(
  shadow: { readonly state: unknown; readonly aws: unknown },
  key: string
): { readonly state: unknown; readonly aws: unknown } | undefined {
  const at = (v: unknown): unknown =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? (v as Record<string, unknown>)[key]
      : undefined;
  return { state: at(shadow.state), aws: at(shadow.aws) };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
