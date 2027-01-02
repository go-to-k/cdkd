import {
  holdsMaskLeaf,
  mentionsDynamicReference,
} from '../deployment/secret-redaction/recorded-secrecy.js';
import {
  canonicalizeIdArraysDeep,
  canonicalizeTagListsDeep,
  canonicalizeUnorderedArraysAtPaths,
  matchesPathPrefix,
  orderSignificantIdArrayPaths,
} from './drift-normalize.js';
import { defineOwnKey, hasPlainPrototype } from '../utils/own-keys.js';
import { isCapturedEmpty } from '../provisioning/undeclared-unset-recapture.js';
import { registryDriftUnorderedPaths } from '../provisioning/registry-unordered-paths.js';
import { stripArrayElementMembers } from './drift-array-element-members.js';
import {
  sameScalarTextAt,
  scalarChildNode as childNode,
  scalarItemNode,
  type ScalarNode,
  type ScalarNodeTree,
} from './drift-scalar-text.js';
import { namedMember } from '../provisioning/schema-scalar-coerce.js';
import { parseDocumentText, parseJsonDocument } from './drift-json-document.js';
import { alignAwsSpellings, pathsSentEmpty, withoutFilledOnRead } from './drift-aws-spellings.js';
import { withoutVpnTunnelDefaults } from './drift-vpn-tunnels.js';
import { alignMaskedElements } from './drift-masked-elements.js';
import { alignRespelledDocuments } from './drift-respelled-documents.js';
import { canonicalPolicyDocument, isPolicyDocument } from './drift-unordered-policy-normalize.js';
import {
  NOT_A_POLICY_PATH,
  alignPolicySpellings,
  canonicalPolicyFoldForm,
  policyFoldLeafEqual,
  isOmittedVersionDefault,
  isVerbatimStatementPath,
} from './drift-verbatim-paths.js';

// Bucket strings (including nested filters and tag values) never carry JSON documents.
const LITERAL_STRING_TYPES = new Set([
  'AWS::S3::Bucket',
  'AWS::S3Express::DirectoryBucket',
  'AWS::S3Outposts::Bucket',
]);

export interface PropertyDrift {
  path: string;
  /**
   * Set when a key contains a dot (API Gateway `method.request.header.X`), since `path` joins keys
   * with `.`.
   */
  keys?: readonly string[];
  stateValue: unknown;
  awsValue: unknown;
}

/**
 * unionWalkObjects is safe only with an observed baseline; pass resourceType, or reordered
 * order-significant lists compare equal.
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
    sentScalarTypes?: ScalarNodeTree | undefined;
    /** The schema's own tree, where `sentScalarTypes` lacks it or also names the keys of a map. */
    schemaTypes?: ScalarNodeTree | undefined;
    /** ARNs of the resource itself: they name the account and Region a bare name means. */
    ownArns?: readonly string[];
  }
): PropertyDrift[] {
  const drifts: PropertyDrift[] = [];
  const ignorePaths = options?.ignorePaths ?? [];
  const ignore = [
    ...ignorePaths,
    ...unreadContainers(options?.resourceType, stateProperties, awsProperties, ignorePaths),
  ];
  const union = options?.unionWalkObjects ?? false;
  const schemaUnordered =
    options?.resourceType === undefined ? [] : registryDriftUnorderedPaths(options.resourceType);
  const unordered =
    schemaUnordered.length === 0
      ? (options?.unorderedPaths ?? [])
      : [...new Set([...(options?.unorderedPaths ?? []), ...schemaUnordered])];
  const unionPaths = [
    ...(options?.unionWalkPaths ?? []),
    ...pathsSentEmpty(options?.resourceType ?? '', stateProperties),
  ];
  const orderedIdPaths = orderSignificantIdArrayPaths(options?.resourceType);
  // Must run before the sorts below, so both sides of an unordered list sort on the same members.
  if (options?.resourceType !== undefined) {
    stateProperties = alignRespelledDocuments(options.resourceType, stateProperties, awsProperties);
    awsProperties = alignAwsSpellings(
      options.resourceType,
      stateProperties,
      awsProperties,
      options.ownArns
    );
    stateProperties = stripArrayElementMembers(
      stateProperties,
      options.resourceType,
      options.declaredProperties
    );
    awsProperties = withoutFilledOnRead(
      options.resourceType,
      stateProperties,
      stripArrayElementMembers(awsProperties, options.resourceType, options.declaredProperties)
    );
    awsProperties = withoutVpnTunnelDefaults(options.resourceType, stateProperties, awsProperties);
    awsProperties = alignPolicySpellings(options.resourceType, stateProperties, awsProperties);
  }
  const schemaTypes = options?.schemaTypes ?? options?.sentScalarTypes;
  const sorted = (side: Record<string, unknown>): Record<string, unknown> =>
    canonicalizeUnorderedArraysAtPaths(
      canonicalizeIdArraysDeep(canonicalizeTagListsDeep(side, orderedIdPaths), orderedIdPaths),
      unordered,
      options?.sentScalarTypes
    ) as Record<string, unknown>;
  const declared = stateProperties;
  for (const key of Object.keys(declared)) {
    const kept = withoutEmptiesLeftOut(
      declared[key],
      new ReadPool([awsProperties[key]]),
      childNode(schemaTypes, key),
      false
    );
    if (kept === declared[key]) continue;
    if (stateProperties === declared) stateProperties = { ...declared };
    defineOwnKey(stateProperties, key, kept);
  }
  const reported = stateProperties === declared ? undefined : sorted(declared);
  stateProperties = sorted(stateProperties);
  awsProperties = sorted(awsProperties);
  awsProperties = alignMaskedElements(stateProperties, awsProperties, {
    unordered,
    orderedIds: orderedIdPaths,
    equal: equalModuloMask,
  });
  // Top level stays state-keys-only even in union mode: AWS returns many unfiltered read-only
  // fields there.
  for (const key of Object.keys(stateProperties)) {
    if (isIgnoredPath(key, ignore) || leftOutEmpty(stateProperties[key], awsProperties[key]))
      continue;
    diffAt(
      key,
      [key],
      stateProperties[key],
      awsProperties[key],
      drifts,
      ignore,
      union,
      unionPaths,
      childNode(options?.sentScalarTypes, key),
      childNode(schemaTypes, key),
      LITERAL_STRING_TYPES.has(options?.resourceType ?? '') ? Object.is : undefined
    );
  }
  if (reported === undefined) return drifts;
  // A masked list stays in the form that compares equal to the read but for its masks.
  return drifts.map((drift) =>
    Array.isArray(drift.stateValue) && !holdsMaskLeaf(drift.stateValue)
      ? { ...drift, stateValue: memberAt(reported, drift.keys ?? drift.path.split('.')) }
      : drift
  );
}

function memberAt(value: unknown, keys: readonly string[]): unknown {
  return keys.reduce<unknown>((at, key) => (isPlainObject(at) ? at[key] : undefined), value);
}

/**
 * Sibling resources fill these after capture, so comparing them is phantom drift and --revert
 * would strip their config.
 */
export function undeclaredEmptyObservedKeys(
  observed: Record<string, unknown>,
  declared: Record<string, unknown>,
  comparedKeys: readonly string[] = []
): string[] {
  const keys: string[] = [];
  for (const key of Object.keys(observed)) {
    if (comparedKeys.includes(key)) continue;
    if (Object.hasOwn(declared, key)) continue;
    if (isCapturedEmpty(observed[key])) keys.push(key);
  }
  return keys;
}

function isIgnoredPath(path: string, ignorePaths: readonly string[]): boolean {
  return matchesPathPrefix(path, ignorePaths);
}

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
  schemaNode: ScalarNode,
  stringLeafEqual: ((a: string, b: string) => boolean) | undefined,
  shadow?: { readonly state: unknown; readonly aws: unknown }
): void {
  // JSON form so a readback `Date` equals the baseline's ISO string; pushed values stay the
  // originals.
  let stateForm = jsonForm(stateValue);
  let awsForm = jsonForm(awsValue);
  if (isVerbatimStatementPath(path, unionWalkPaths)) {
    stateForm = asStatementList(stateForm, awsForm);
    awsForm = asStatementList(awsForm, stateForm);
  }
  if (deepEqual(stateForm, awsForm, stringLeafEqual, scalarNode)) return;
  if (
    !unionWalkObjects &&
    Array.isArray(stateForm) &&
    Array.isArray(awsForm) &&
    deepEqual(withoutEmptyLists(stateForm), withoutEmptyLists(awsForm), stringLeafEqual, scalarNode)
  ) {
    return;
  }
  if (shadow === undefined && isPolicyDocument(stateForm) && isPolicyDocument(awsForm)) {
    shadow = { state: canonicalPolicyDocument(stateForm), aws: canonicalPolicyDocument(awsForm) };
  } else if (shadow !== undefined && deepEqual(shadow.state, shadow.aws, undefined, scalarNode)) {
    return;
  }
  if (policyFoldsEqual(path, stateForm, awsForm, unionWalkPaths)) return;

  // An unresolved `{{resolve:...}}` expression cannot be compared with AWS's plaintext.
  if (typeof stateValue === 'string' && mentionsDynamicReference(stateValue)) return;

  if (
    isPlainObject(stateForm) &&
    isPlainObject(awsForm) &&
    !Array.isArray(stateForm) &&
    !Array.isArray(awsForm)
  ) {
    const keys =
      unionWalkObjects || matchesPathPrefix(path, unionWalkPaths)
        ? new Set([...Object.keys(stateForm), ...Object.keys(awsForm)])
        : Object.keys(stateForm);
    for (const key of keys) {
      const childPath = `${path}.${key}`;
      if (isIgnoredPath(childPath, ignorePaths)) continue;
      if (
        !unionWalkObjects &&
        stateForm[key] === undefined &&
        Object.keys(stateForm).length > 0 &&
        isOmittedVersionDefault(childPath, awsForm[key], unionWalkPaths)
      ) {
        continue;
      }
      if (isSchemaMember(schemaNode, key) && leftOutEmpty(stateForm[key], awsForm[key])) {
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
        childNode(schemaNode, key),
        stringLeafEqual,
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

/** Never `{}`: AWS uses an empty object as a marker that turns a setting on. */
function isEmptyValue(value: unknown): boolean {
  return value === '' || (Array.isArray(value) && value.length === 0);
}

function leftOutEmpty(sent: unknown, read: unknown): boolean {
  return (read === undefined || read === null) && isEmptyValue(sent);
}

/** Not a key of a map: an environment variable set to `''` differs from one that is gone. */
function isSchemaMember(node: ScalarNode, key: string): boolean {
  return typeof node === 'object' && namedMember(node, key) !== undefined;
}

/** What the read holds at one place of every element of a list, worked out once per place. */
class ReadPool {
  private readonly members = new Map<string, ReadPool>();
  private listed: ReadPool | undefined;
  private empty: boolean | undefined;

  private readonly values: readonly unknown[];

  constructor(values: readonly unknown[]) {
    this.values = values;
  }

  at(key: string): ReadPool {
    let pool = this.members.get(key);
    if (pool === undefined) {
      pool = new ReadPool(this.values.filter(isPlainObject).map((value) => value[key]));
      this.members.set(key, pool);
    }
    return pool;
  }

  elements(): ReadPool {
    return (this.listed ??= new ReadPool(this.values.filter(Array.isArray).flat()));
  }

  holdsNothing(): boolean {
    return this.values.length === 0;
  }

  holdsEmpty(): boolean {
    return (this.empty ??= this.values.some(isEmptyValue));
  }
}

/**
 * Without a list element's empty members that no element of the read holds empty. Returns `sent`
 * itself when there is none.
 */
function withoutEmptiesLeftOut(
  sent: unknown,
  read: ReadPool,
  node: ScalarNode,
  inList: boolean
): unknown {
  if (Array.isArray(sent)) {
    const pool = read.elements();
    if (pool.holdsNothing()) return sent;
    const itemNode = scalarItemNode(node);
    const items = sent.map((item) => withoutEmptiesLeftOut(item, pool, itemNode, true));
    return items.some((item, i) => item !== sent[i]) ? items : sent;
  }
  if (!isPlainObject(sent) || !hasPlainPrototype(sent)) return sent;
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [key, member] of Object.entries(sent)) {
    if (inList && isEmptyValue(member) && isSchemaMember(node, key) && !read.at(key).holdsEmpty()) {
      changed = true;
      continue;
    }
    const kept =
      typeof member === 'object' && member !== null
        ? withoutEmptiesLeftOut(member, read.at(key), childNode(node, key), inList)
        : member;
    changed ||= kept !== member;
    defineOwnKey(out, key, kept);
  }
  return changed ? out : sent;
}

function withoutEmptyLists(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutEmptyLists);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, member]) => !Array.isArray(member) || member.length > 0)
      .map(([key, member]) => [key, withoutEmptyLists(member)])
  );
}

/**
 * Containers a read omits when it can read none of their members. Elsewhere an omitted container
 * was removed in AWS, such as a deleted `LoginProfile`.
 */
const OMITTED_WHEN_UNREADABLE: Readonly<Record<string, readonly string[]>> = {
  'AWS::Lambda::Function': ['Code'],
};

function unreadContainers(
  resourceType: string | undefined,
  state: Record<string, unknown>,
  aws: Record<string, unknown>,
  ignorePaths: readonly string[]
): string[] {
  return (OMITTED_WHEN_UNREADABLE[resourceType ?? ''] ?? []).filter((key) => {
    const sent = state[key];
    if (aws[key] !== undefined || !isPlainObject(sent) || Array.isArray(sent)) return false;
    const members = definedKeys(sent);
    return (
      members.length > 0 &&
      members.every((member) => isIgnoredPath(`${key}.${member}`, ignorePaths))
    );
  });
}

/**
 * Folds only `toJSON` carriers. Do not add a plain-prototype guard to the comparators: a typed
 * array must equal its persisted index-key form.
 */
function jsonForm(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || hasPlainPrototype(value)) return value;
  const toJSON = (value as { toJSON?: unknown }).toJSON;
  return typeof toJSON === 'function' ? (toJSON.call(value) as unknown) : value;
}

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
  if (typeof a === 'string' && typeof b === 'object') {
    const aDoc = parseDocumentText(a);
    return aDoc !== undefined && deepEqual(aDoc, b, stringLeafEqual);
  }
  if (typeof b === 'string' && typeof a === 'object') {
    const bDoc = parseDocumentText(b);
    return bDoc !== undefined && deepEqual(a, bDoc, stringLeafEqual);
  }
  if (sameScalarTextAt(a, b, scalarNode)) return true;
  if (typeof a !== typeof b) return false;
  if (typeof a !== 'object') return false;

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    const items = scalarItemNode(scalarNode);
    return a.every((v, i) => deepEqual(v, b[i], stringLeafEqual, items));
  }

  let aObj = a as Record<string, unknown>;
  let bObj = b as Record<string, unknown>;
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

function jsonDocumentStringsEqual(a: string, b: string): boolean {
  const aDoc = parseJsonDocument(a);
  if (aDoc === undefined) return false;
  const bDoc = parseJsonDocument(b);
  return bDoc !== undefined && deepEqual(aDoc, bDoc);
}

/** Parses the side that is the text of a document the other side holds as an object. */
function documentPair(a: unknown, b: unknown, mask: string): [unknown, unknown] {
  const isObject = (value: unknown): boolean => typeof value === 'object' && value !== null;
  if (typeof a === 'string' && a !== mask && isObject(b)) return [parseDocumentText(a) ?? a, b];
  if (typeof b === 'string' && isObject(a)) return [a, parseDocumentText(b) ?? b];
  return [a, b];
}

/**
 * A mask matches any present non-null value of any type; arrays stay positional so a reorder
 * cannot hide an edit.
 */
export function equalModuloMask(state: unknown, aws: unknown, mask: string): boolean {
  const [a, b] = documentPair(jsonForm(state), jsonForm(aws), mask);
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

export function equalModuloMarkedMask(
  state: unknown,
  aws: unknown,
  mask: string,
  coordinate: readonly (string | number)[],
  isMarked: (coordinate: readonly (string | number)[]) => boolean,
  isWithinMarked: (coordinate: readonly (string | number)[]) => boolean = isMarked
): boolean {
  const [a, b] = documentPair(jsonForm(state), jsonForm(aws), mask);
  if (isMarked(coordinate) && b !== undefined && b !== null) {
    if (a === mask) return true;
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

/** An `undefined`-valued key counts as missing: JSON drops it, so --accept could never converge. */
function definedKeys(obj: Record<string, unknown>): string[] {
  return Object.keys(obj).filter((k) => obj[k] !== undefined);
}

function asStatementList(statement: unknown, other: unknown): unknown {
  return isPlainObject(statement) && !Array.isArray(statement) && Array.isArray(other)
    ? [statement]
    : statement;
}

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
