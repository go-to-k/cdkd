import { hasPlainPrototype, nullPrototypeRecord } from '../utils/own-keys.js';
import { isDeepStrictEqual } from 'node:util';
import { parseJsonDocument } from './drift-json-document.js';
import {
  canonicalPolicyDocument,
  isPolicyDocument,
  sortPolicyValues,
} from './drift-unordered-policy-normalize.js';

/**
 * Add a type only after measuring that its readback adds no key except the default of an omitted
 * `Version`. Name a nested document by its path, and the block holding it only
 * if that block holds nothing AWS may add.
 */
const VERBATIM_ECHO_DRIFT_KEYS: Readonly<Record<string, readonly string[]>> = {
  'AWS::IAM::Role': ['AssumeRolePolicyDocument'],
  'AWS::IAM::Policy': ['PolicyDocument'],
  'AWS::IAM::ManagedPolicy': ['PolicyDocument'],
  'AWS::IAM::RolePolicy': ['PolicyDocument'],
  'AWS::IAM::UserPolicy': ['PolicyDocument'],
  'AWS::IAM::GroupPolicy': ['PolicyDocument'],
  'AWS::S3::BucketPolicy': ['PolicyDocument'],
  'AWS::SQS::QueuePolicy': ['PolicyDocument'],
  'AWS::SNS::TopicPolicy': ['PolicyDocument'],
  'AWS::KMS::Key': ['KeyPolicy'],
  'AWS::SecretsManager::ResourcePolicy': ['ResourcePolicy'],
  'AWS::ECR::Repository': ['RepositoryPolicyText'],
  'AWS::EFS::FileSystem': ['FileSystemPolicy'],
  'AWS::Events::EventBus': ['Policy'],
  'AWS::EC2::VPCEndpoint': ['PolicyDocument'],
  'AWS::Logs::LogGroup': ['ResourcePolicyDocument'],
  'AWS::Logs::DeliveryDestination': [
    'DeliveryDestinationPolicy',
    'DeliveryDestinationPolicy.DeliveryDestinationPolicy',
  ],
  'AWS::OpenSearchService::Domain': ['AccessPolicies'],
  'AWS::S3::AccessPoint': ['Policy'],
  'AWS::S3Express::BucketPolicy': ['PolicyDocument'],
  'AWS::S3Tables::TableBucketPolicy': ['ResourcePolicy'],
  'AWS::S3Vectors::VectorBucketPolicy': ['Policy'],
  'AWS::Backup::BackupVault': ['AccessPolicy'],
  'AWS::CodeArtifact::Domain': ['PermissionsPolicyDocument'],
  'AWS::CodeArtifact::Repository': ['PermissionsPolicyDocument'],
  'AWS::EventSchemas::RegistryPolicy': ['Policy'],
  'AWS::Kinesis::ResourcePolicy': ['ResourcePolicy'],
  'AWS::VpcLattice::AuthPolicy': ['Policy'],
  'AWS::ApiGateway::RestApi': ['Policy'],
  'AWS::DynamoDB::Table': [
    'ResourcePolicy',
    'ResourcePolicy.PolicyDocument',
    'StreamSpecification.ResourcePolicy.PolicyDocument',
  ],
};

const NONE: readonly string[] = [];

export function verbatimEchoDriftKeys(resourceType: string): readonly string[] {
  return Object.hasOwn(VERBATIM_ECHO_DRIFT_KEYS, resourceType)
    ? VERBATIM_ECHO_DRIFT_KEYS[resourceType]!
    : NONE;
}

export function isVerbatimStatementPath(path: string, verbatimKeys: readonly string[]): boolean {
  return verbatimKeys.some((key) => path === `${key}.Statement`);
}

export const OMITTED_POLICY_VERSION = '2008-10-17';

export function isOmittedVersionDefault(
  path: string,
  value: unknown,
  verbatimKeys: readonly string[]
): boolean {
  return value === OMITTED_POLICY_VERSION && verbatimKeys.some((key) => path === `${key}.Version`);
}

/** Each fold is a service respelling measured on a real readback; comparison only. */
const POLICY_LIST_KEYS = new Set(['Action', 'NotAction', 'Resource', 'NotResource']);
const POLICY_PRINCIPAL_KEYS = new Set(['Principal', 'NotPrincipal']);
const BARE_ACCOUNT_ID = /^\d{12}$/;
const ACCOUNT_ROOT_PRINCIPAL = /^arn:aws(?:-[a-z]+)*:iam::(\d{12}):root$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mapRecord(
  value: Record<string, unknown>,
  fn: (key: string, member: unknown) => unknown
): Record<string, unknown> {
  const out = nullPrototypeRecord();
  for (const key of Object.keys(value)) out[key] = fn(key, value[key]);
  return out;
}

function unwrapOneElementList(value: unknown): unknown {
  return Array.isArray(value) && value.length === 1 ? value[0] : value;
}

/** Only under `AWS`: a 12-digit `Service`, `Federated` or `CanonicalUser` value names no account. */
function accountPrincipalForm(value: unknown): unknown {
  // NUL prefix cannot collide with a real principal: IAM refuses NUL.
  return typeof value === 'string' && BARE_ACCOUNT_ID.test(value)
    ? `${BARE_ACCOUNT_MARK}${value}`
    : value;
}

const BARE_ACCOUNT_MARK = '\u0000account:';

export function policyFoldLeafEqual(a: string, b: string): boolean {
  if (a === b) return true;
  const [bare, other] = a.startsWith(BARE_ACCOUNT_MARK) ? [a, b] : [b, a];
  if (!bare.startsWith(BARE_ACCOUNT_MARK)) return false;
  const root = ACCOUNT_ROOT_PRINCIPAL.exec(other);
  return root !== null && root[1] === bare.slice(BARE_ACCOUNT_MARK.length);
}

/** Do not unwrap one-element lists here: the IAM types, compared by path alone, echo them as sent. */
function conditionValueForm(value: unknown): unknown {
  const scalar = (v: unknown): unknown =>
    typeof v === 'number' || typeof v === 'boolean' ? String(v) : v;
  return Array.isArray(value) ? value.map(scalar) : scalar(value);
}

function statementFieldForm(field: readonly string[], value: unknown): unknown {
  const [head, second, third, ...rest] = field;
  if (head === undefined) {
    return isRecord(value) ? mapRecord(value, (k, v) => statementFieldForm([k], v)) : value;
  }
  if (rest.length > 0) return value;
  if (POLICY_LIST_KEYS.has(head)) {
    return second === undefined ? sortPolicyValues(unwrapOneElementList(value)) : value;
  }
  if (head === 'Effect') {
    return second === undefined && typeof value === 'string' ? value.toLowerCase() : value;
  }
  if (POLICY_PRINCIPAL_KEYS.has(head)) {
    if (second === undefined) {
      return isRecord(value) ? mapRecord(value, (k, v) => statementFieldForm([head, k], v)) : value;
    }
    if (third !== undefined) return value;
    const unwrapped = unwrapOneElementList(value);
    if (second !== 'AWS') return sortPolicyValues(unwrapped);
    return Array.isArray(unwrapped)
      ? sortPolicyValues(unwrapped.map(accountPrincipalForm), accountSortKey)
      : accountPrincipalForm(unwrapped);
  }
  if (head === 'Condition') {
    if (second === undefined) {
      return isRecord(value)
        ? mapRecord(value, (op, v) => statementFieldForm([head, op], v))
        : value;
    }
    if (third === undefined) {
      return isRecord(value)
        ? mapRecord(value, (k, v) => statementFieldForm([head, second, k], v))
        : value;
    }
    return sortPolicyValues(conditionValueForm(value));
  }
  return value;
}

function accountSortKey(value: string): string {
  if (value.startsWith(BARE_ACCOUNT_MARK)) return value.slice(BARE_ACCOUNT_MARK.length);
  const root = ACCOUNT_ROOT_PRINCIPAL.exec(value);
  return root !== null ? root[1]! : value;
}

/** A Condition key may contain dots, so everything after the operator is one segment. */
function statementFieldSegments(rest: string): string[] {
  const segments = rest.split('.');
  return segments[0] === 'Condition' && segments.length > 3
    ? [segments[0], segments[1]!, segments.slice(2).join('.')]
    : segments;
}

export const NOT_A_POLICY_PATH: unique symbol = Symbol('not a policy path');

export function canonicalPolicyFoldForm(
  path: string,
  value: unknown,
  verbatimKeys: readonly string[]
): unknown {
  for (const key of verbatimKeys) {
    const statementPath = `${key}.Statement`;
    if (path === statementPath) {
      return Array.isArray(value)
        ? value.map((s) => statementFieldForm([], s))
        : statementFieldForm([], value);
    }
    if (path.startsWith(`${statementPath}.`)) {
      return statementFieldForm(
        statementFieldSegments(path.slice(statementPath.length + 1)),
        value
      );
    }
  }
  return NOT_A_POLICY_PATH;
}

function policyFormsEqual(a: unknown, b: unknown): boolean {
  if (typeof a === 'string' && typeof b === 'string') return policyFoldLeafEqual(a, b);
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => policyFormsEqual(item, b[i]));
  }
  if (!isRecord(a) || !isRecord(b)) return isDeepStrictEqual(a, b);
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && policyFormsEqual(a[key], b[key]))
  );
}

function documentForm(document: Record<string, unknown>): Record<string, unknown> {
  const statement = document['Statement'];
  return {
    Version: OMITTED_POLICY_VERSION,
    ...document,
    Statement: (Array.isArray(statement) ? statement : [statement]).map((s) =>
      mapRecord(statementFieldForm([], s) as Record<string, unknown>, (key, member) =>
        key === 'Condition' ? withConditionValuesUnwrapped(member) : member
      )
    ),
  };
}

function withConditionValuesUnwrapped(condition: unknown): unknown {
  if (!isRecord(condition)) return condition;
  return mapRecord(condition, (_operator, block) =>
    isRecord(block) ? mapRecord(block, (_key, value) => unwrapOneElementList(value)) : block
  );
}

/** Properties holding a policy below a typed member of another name. */
const POLICY_HOLDERS = new Set(['Replicas', 'StreamSpecification']);

/**
 * `read` with every policy document that says what `sent` says there, in the service's spelling,
 * as `sent` spells it. The IAM types return a policy as sent, so theirs stay as read, and so does
 * a property not named as a policy: free-form JSON may take a policy's shape.
 */
export function alignPolicySpellings(
  resourceType: string,
  sent: Record<string, unknown>,
  read: Record<string, unknown>
): Record<string, unknown> {
  if (resourceType.startsWith('AWS::IAM::')) return read;
  return mapRecord(read, (key, member) =>
    Object.hasOwn(sent, key) && (/Polic(y|ies)/.test(key) || POLICY_HOLDERS.has(key))
      ? alignPolicies(sent[key], member)
      : member
  );
}

function alignPolicies(sent: unknown, read: unknown): unknown {
  if (Array.isArray(sent) && Array.isArray(read)) {
    const inRegion = (region: unknown): unknown =>
      sent.find((item) => isRecord(item) && item['Region'] === region);
    return read.map((item: unknown, i) =>
      isRecord(item) && item['Region'] !== undefined
        ? alignPolicies(inRegion(item['Region']), item)
        : sent.length === read.length
          ? alignPolicies(sent[i], item)
          : item
    );
  }
  if (!isRecord(sent) || !isRecord(read) || !hasPlainPrototype(read)) return read;
  if (isPolicyDocument(sent) && isPolicyDocument(read)) {
    return policyFormsEqual(documentForm(sent), documentForm(read)) ? sent : read;
  }
  return mapRecord(read, (key, member) =>
    Object.hasOwn(sent, key) ? alignPolicies(sent[key], member) : member
  );
}

/** Policies held as JSON text, where AWS unwraps a one-element list of principals. */
export const POLICY_TEXT_KEYS: Readonly<Record<string, readonly string[]>> = {
  'AWS::Logs::ResourcePolicy': ['PolicyDocument'],
};

export function samePolicyText(sent: unknown, read: unknown): boolean {
  if (typeof sent !== 'string' || typeof read !== 'string') return false;
  const [a, b] = [policyTextForm(sent), policyTextForm(read)];
  return a !== undefined && b !== undefined && isDeepStrictEqual(a, b);
}

function policyTextForm(text: string): unknown {
  const document = parseJsonDocument(text);
  if (!isPolicyDocument(document)) return undefined;
  const sorted = canonicalPolicyDocument(document);
  const statements = sorted['Statement'];
  if (!Array.isArray(statements)) return sorted;
  return { ...sorted, Statement: statements.map(withPrincipalsUnwrapped) };
}

function withPrincipalsUnwrapped(statement: unknown): unknown {
  if (!isRecord(statement)) return statement;
  return mapRecord(statement, (key, value) =>
    POLICY_PRINCIPAL_KEYS.has(key) && isRecord(value)
      ? mapRecord(value, (_kind, names) => unwrapOneElementList(names))
      : value
  );
}
