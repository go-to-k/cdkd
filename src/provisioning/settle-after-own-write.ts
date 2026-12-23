/**
 * Re-read eventually consistent policies only on the afterOwnWrite capture, never drift/import,
 * where real changes must report.
 */
import { coerceCfnBoolean } from './config-shape.js';
import {
  isAmbiguousOutcomeError,
  isThrottlingError,
  isTransientServerError,
} from '../deployment/retryable-errors.js';
import { safeMsg } from '../utils/display-safe.js';
import { cdkdRemedy, proseQuoted } from '../utils/pasteable-command.js';
import { accountKey, policyContentKey } from './policy-document-content.js';
import { OMITTED_POLICY_VERSION } from '../analyzer/drift-verbatim-paths.js';
import { deadlineSleep } from '../deployment/resource-deadline.js';

export const OWN_WRITE_REREAD_DELAYS_MS: readonly number[] = [500, 1000, 2000];

export async function reReadUntilSettled<T>(
  read: () => Promise<T>,
  settled: (answer: T) => boolean,
  delaysMs: readonly number[]
): Promise<{ answer: T; settled: boolean }> {
  let answer = await read();
  for (const delayMs of delaysMs) {
    if (settled(answer)) return { answer, settled: true };
    await deadlineSleep(delayMs);
    answer = await read();
  }
  return { answer, settled: settled(answer) };
}

export type MemberRead<T> = { value: T } | 'absent' | 'failed' | 'refused';

/**
 * Not isRetryableTransientError: its patterns treat `not authorized to perform` as IAM
 * propagation.
 */
export function memberReadFailure(err: unknown): 'failed' | 'refused' {
  return isThrottlingError(err) || isTransientServerError(err) || isAmbiguousOutcomeError(err)
    ? 'failed'
    : 'refused';
}

export async function settleDeclaredMember<T>(
  first: MemberRead<T>,
  read: () => Promise<MemberRead<T>>,
  matches: (value: T) => boolean,
  declared: T,
  delaysMs: readonly number[],
  unsettled: () => void
): Promise<MemberRead<T>> {
  const settled = (answer: MemberRead<T>): boolean =>
    typeof answer === 'object' && matches(answer.value);
  if (first === 'refused' || settled(first)) return first;
  let newest = first;
  for (const delayMs of delaysMs) {
    await deadlineSleep(delayMs);
    let answer: MemberRead<T>;
    try {
      answer = await read();
    } catch (err) {
      answer = memberReadFailure(err);
    }
    if (answer === 'refused') break;
    if (answer !== 'failed') newest = answer;
    if (settled(newest)) return newest;
  }
  if (newest !== 'failed') unsettled();
  return newest === 'absent' ? { value: declared } : newest;
}

export function warnUnsettledMember(
  logger: { warn: (message: string) => void },
  logicalId: string,
  resourceType: string,
  memberKey: string
): void {
  logger.warn(
    safeMsg`${resourceType} ${logicalId}: the read right after the write never showed ${memberKey} as the write left it (a declared value missing, or a removed one still present), so its drift baseline may not match the live resource; run ${proseQuoted(cdkdRemedy('cdkd state refresh-observed'))} on the stack to re-capture it`
  );
}

export function declaredMemberDocument(value: unknown): unknown {
  if (typeof value === 'string') {
    if (value === '') return undefined;
    try {
      return JSON.parse(value) as unknown;
    } catch {
      return value;
    }
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;
}

export const KMS_DEFAULT_KEY_POLICY_ID = 'key-default-1';

const EFS_FILE_SYSTEM_ARN =
  /^arn:[a-z-]+:elasticfilesystem:[a-z0-9-]+:\d{12}:file-system\/fs-[0-9a-f]+$/;

/**
 * EFS adds the file system ARN as `Resource` to a statement declaring none; `Resource: "*"` is
 * stored as sent.
 */
export function efsPolicyMatchesDeclared(
  answer: unknown,
  declared: unknown,
  fileSystemId?: string
): boolean {
  return policyDocumentMatchesDeclared(
    withoutAddedResource(answer, declared, fileSystemId),
    declared
  );
}

/** `aws` without the `Resource` EFS added where `baseline` holds a statement without one. */
export function withoutEfsAddedResource(
  resourceType: string,
  baseline: Record<string, unknown>,
  aws: Record<string, unknown>,
  fileSystemId?: string
): Record<string, unknown> {
  const answer = aws['FileSystemPolicy'];
  if (resourceType !== 'AWS::EFS::FileSystem' || typeof answer !== 'object' || answer === null) {
    return aws;
  }
  return {
    ...aws,
    FileSystemPolicy: withoutAddedResource(answer, baseline['FileSystemPolicy'], fileSystemId),
  };
}

function withoutAddedResource(
  answer: unknown,
  declared: unknown,
  fileSystemId: string | undefined
): unknown {
  const read = parsedDocument(answer);
  const want = parsedDocument(declared);
  const statements = (doc: unknown): unknown[] | undefined => {
    if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return undefined;
    const s = (doc as Record<string, unknown>)['Statement'];
    return s === undefined ? undefined : Array.isArray(s) ? s : [s];
  };
  const readStatements = statements(read);
  const wantStatements = statements(want);
  if (readStatements === undefined || wantStatements === undefined) return answer;
  return {
    ...(read as Record<string, unknown>),
    Statement: readStatements.map((entry, index) => {
      const wanted = wantStatements[index];
      if (
        typeof entry !== 'object' ||
        entry === null ||
        typeof wanted !== 'object' ||
        wanted === null ||
        Object.prototype.hasOwnProperty.call(wanted, 'Resource')
      ) {
        return entry;
      }
      const resource = (entry as Record<string, unknown>)['Resource'];
      if (
        typeof resource !== 'string' ||
        !EFS_FILE_SYSTEM_ARN.test(resource) ||
        (fileSystemId !== undefined && !resource.endsWith(`:file-system/${fileSystemId}`))
      ) {
        return entry;
      }
      const { Resource: _added, ...rest } = entry as Record<string, unknown>;
      return rest;
    }),
  };
}

export function declaredPolicyDocument(properties: unknown): unknown {
  if (typeof properties !== 'object' || properties === null || Array.isArray(properties)) {
    return undefined;
  }
  const doc = (properties as Record<string, unknown>)['PolicyDocument'];
  if (typeof doc === 'string') return doc === '' ? undefined : doc;
  return typeof doc === 'object' && doc !== null && !Array.isArray(doc) ? doc : undefined;
}

/**
 * SQS stores a one-element condition list as a scalar; several services add `Version: 2008-10-17`
 * to policies that omit it.
 */
export function policyDocumentMatchesDeclared(
  answer: unknown,
  declared: unknown,
  partition?: string
): boolean {
  if (answer === undefined) return false;
  const [read, want] = contentKeys(answer, declared, partition);
  return read === want;
}

/** The same, with each list of actions, resources, principals or condition values in any order. */
export function policyDocumentMeansDeclared(answer: unknown, declared: unknown): boolean {
  if (answer === undefined) return false;
  const [read, want] = contentKeys(answer, declared).map(withoutListOrder);
  return read === want;
}

function contentKeys(answer: unknown, declared: unknown, partition?: string): [string, string] {
  return [
    policyContentKey(
      foldConditionValues(withoutOmittedVersionDefault(answer, declared)),
      partition
    ),
    policyContentKey(foldConditionValues(declared), partition),
  ];
}

function withoutListOrder(contentKey: string): string {
  const isScalar = (v: unknown): boolean => typeof v !== 'object' || v === null;
  try {
    return JSON.stringify(JSON.parse(contentKey), (_key, value: unknown) =>
      Array.isArray(value) && value.every(isScalar) ? [...new Set<unknown>(value)].sort() : value
    );
  } catch {
    return contentKey;
  }
}

function withoutOmittedVersionDefault(answer: unknown, declared: unknown): unknown {
  const read = parsedDocument(answer);
  const want = parsedDocument(declared);
  if (
    typeof read !== 'object' ||
    read === null ||
    Array.isArray(read) ||
    typeof want !== 'object' ||
    want === null ||
    Array.isArray(want) ||
    Object.prototype.hasOwnProperty.call(want, 'Version') ||
    (read as Record<string, unknown>)['Version'] !== OMITTED_POLICY_VERSION
  ) {
    return answer;
  }
  const { Version: _default, ...rest } = read as Record<string, unknown>;
  return rest;
}

function parsedDocument(document: unknown): unknown {
  if (typeof document !== 'string') return document;
  try {
    return JSON.parse(document) as unknown;
  } catch {
    return document;
  }
}

function foldConditionValues(document: unknown): unknown {
  let doc = document;
  if (typeof doc === 'string') {
    try {
      doc = JSON.parse(doc) as unknown;
    } catch {
      return document;
    }
  }
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return doc;
  const statement = (doc as Record<string, unknown>)['Statement'];
  if (statement === undefined) return doc;
  const statements = Array.isArray(statement) ? statement : [statement];
  return {
    ...(doc as Record<string, unknown>),
    Statement: statements.map((entry: unknown) => {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return entry;
      const condition = (entry as Record<string, unknown>)['Condition'];
      if (typeof condition !== 'object' || condition === null || Array.isArray(condition)) {
        return entry;
      }
      // Null prototypes keep a `__proto__` operator or condition key as a compared own key.
      const folded = Object.create(null) as Record<string, unknown>;
      for (const [operator, block] of Object.entries(condition as Record<string, unknown>)) {
        if (typeof block !== 'object' || block === null || Array.isArray(block)) {
          folded[operator] = block;
          continue;
        }
        const values = Object.create(null) as Record<string, unknown>;
        for (const [key, value] of Object.entries(block as Record<string, unknown>)) {
          values[key] = Array.isArray(value) && value.length === 1 ? value[0] : value;
        }
        folded[operator] = values;
      }
      return { ...(entry as Record<string, unknown>), Condition: folded };
    }),
  };
}

/**
 * SNS's default topic policy Id: reading it after a TopicPolicy write means the write is not yet
 * visible.
 */
export const SNS_DEFAULT_POLICY_ID = '__default_policy_ID';

export const LAMBDA_PERMISSION_STATEMENT_KEYS = [
  'Action',
  'Principal',
  'SourceArn',
  'SourceAccount',
  'PrincipalOrgID',
  'EventSourceToken',
  'FunctionUrlAuthType',
  'InvokedViaFunctionUrl',
] as const;

/**
 * An account principal reads back as its root ARN, and `InvokedViaFunctionUrl: false` reads back
 * absent.
 */
export function lambdaPermissionMatchesDeclared(
  read: Record<string, unknown>,
  declared: Record<string, unknown>
): boolean {
  return LAMBDA_PERMISSION_STATEMENT_KEYS.every((key) => {
    if (key === 'InvokedViaFunctionUrl') {
      return (read[key] === true) === (coerceCfnBoolean(declared[key]) === true);
    }
    const want = declared[key];
    const got = read[key];
    if (want === undefined || want === null || want === '') return got === undefined;
    return key === 'Principal' ? accountKey(got) === accountKey(want) : got === want;
  });
}
