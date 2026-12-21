/**
 * go-to-k/cdkd#8106: an opaque Cloud Control handler failure is retried only
 * when the failing create / update references an IAM principal THIS deploy
 * wrote within the window. The text alone never decides (it is shared by every
 * failure of the handler). Here provenance alone never decides either: this
 * file passes `freshPrincipalWrittenAtMs` only. go-to-k/cdkd#8803 retries an
 * informative refusal too when the principal was CREATED in this deploy
 * (`freshPrincipalCreatedAtMs`), tested in
 * `fresh-principal-refusal-class-8803.test.ts`.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi } from 'vite-plus/test';
import { withRetry } from '../../../src/deployment/retry.js';
import { TemplateParser } from '../../../src/analyzer/template-parser.js';
import {
  FRESH_PRINCIPAL_OPAQUE_MAX_DELAY_MS,
  FRESH_PRINCIPAL_OPAQUE_MAX_RETRIES,
  FRESH_PRINCIPAL_OPAQUE_WINDOW_MS,
  FRESH_PRINCIPAL_TYPES,
  FreshPrincipalWrites,
  isOpaqueHandlerFailure,
  isOpaqueHandlerText,
  type ProvenanceChange,
} from '../../../src/deployment/retryable-errors/fresh-principal-provenance.js';

/** The handler sentences the #8059 audit measured (us-east-1, 2026-12-11/12). */
export const MEASURED_OPAQUE_TEXTS: readonly (readonly [type: string, text: string])[] = [
  ['AWS::MediaPackage::PackagingGroup', "Error occurred during operation 'AWS::MediaPackage::PackagingGroup'."],
  ['AWS::MediaPackage::PackagingGroup', 'Error occurred during operation (AWS::MediaPackage::PackagingGroup).'],
  [
    'AWS::MediaPackage::PackagingConfiguration',
    "Error occurred during operation 'AWS::MediaPackage::PackagingConfiguration'.",
  ],
  [
    'AWS::SageMaker::Image',
    "Error occurred during operation 'AWS::SageMaker::Image [arn:aws:sagemaker:us-east-1:111122223333:image/l-img] failed to create.'",
  ],
  ['AWS::SageMaker::ProcessingJob', 'Invalid request provided: CREATE'],
  // `progressEventFailureText` for an empty StatusMessage.
  ['(any)', 'ErrorCode:InternalFailure (the Cloud Control handler returned no message).'],
  ['(any)', 'the Cloud Control handler returned no message and no error code'],
];

/** Clauses that make a failure INFORMATIVE: each must turn every opaque text into a terminal one. */
const INFORMATIVE_CLAUSES: readonly string[] = [
  'Property validation failure: [#/Id: failed validation constraint for keyword [pattern]]',
  'The specified bucket does not exist',
  'Role arn is invalid',
  'Secret not found',
  'Quota exceeded for ml.t3.medium',
  'AccessDenied',
  'ResourceLimitExceeded',
  'Image l-img already exists',
  'Model validation failed (#: required key [RoleArn] not found)',
  'User is not authorized to perform: iam:PassRole',
];

const ccFailure = (
  text: string,
  op = 'CREATE',
  code: string | undefined = 'GeneralServiceException'
): Error =>
  Object.assign(new Error(`${op} failed for G: ${text}`), {
    name: 'CloudControlOperationFailedError',
    ccOperation: op,
    ccErrorCode: code,
    logicalId: 'G',
    // The identifier the FAILED event named: the provider deleted that remnant.
    physicalId: 'g-remnant',
  });

describe('isOpaqueHandlerText / isOpaqueHandlerFailure (#8106)', () => {
  it.each(MEASURED_OPAQUE_TEXTS)('%s: "%s" is opaque', (_type, text) => {
    expect(isOpaqueHandlerText(text)).toBe(true);
    expect(isOpaqueHandlerFailure(ccFailure(text))).toBe(true);
  });

  // Generated over every measured text x every informative clause x before/after.
  const informative = MEASURED_OPAQUE_TEXTS.flatMap(([, text]) =>
    INFORMATIVE_CLAUSES.flatMap((clause) => [
      [`${text} ${clause}`] as const,
      [`${clause}: ${text}`] as const,
    ])
  );
  it.each(informative)('"%s" is informative', (text) => {
    expect(isOpaqueHandlerText(text)).toBe(false);
    expect(isOpaqueHandlerFailure(ccFailure(text))).toBe(false);
  });

  it('reads the handler failure through a provider wrap (cause chain)', () => {
    const wrapped = Object.assign(new Error('Failed to create G'), {
      cause: ccFailure('Invalid request provided: CREATE', 'CREATE', 'InvalidRequest'),
    });
    expect(isOpaqueHandlerFailure(wrapped)).toBe(true);
  });

  it.each(['DELETE', 'READ', undefined])('a %s handler failure is never opaque-retryable', (op) => {
    for (const code of ['GeneralServiceException', 'InvalidRequest']) {
      const error = Object.assign(new Error("x failed for G: Error occurred during operation 'AWS::A::B'."), {
        ccOperation: op,
        ccErrorCode: code,
        physicalId: 'g-remnant',
      });
      expect(isOpaqueHandlerFailure(error)).toBe(false);
    }
  });

  it.each(['GeneralServiceException', 'InternalFailure', 'NotStabilized', undefined])(
    'a %s failure that may have made a resource the FAILED event did not name is not replayed',
    (code) => {
      const error = Object.assign(ccFailure("Error occurred during operation 'AWS::A::B'.", 'CREATE', code), {
        physicalId: undefined,
      });
      expect(isOpaqueHandlerFailure(error)).toBe(false);
    }
  );

  it('InvalidRequest made nothing, so it needs no identifier', () => {
    const error = Object.assign(ccFailure('Invalid request provided: CREATE', 'CREATE', 'InvalidRequest'), {
      physicalId: undefined,
    });
    expect(isOpaqueHandlerFailure(error)).toBe(true);
  });

  it('a reason inside brackets is a reason; a bracketed identifier is not', () => {
    expect(isOpaqueHandlerText("Error occurred during operation 'AWS::A::B [arn:aws:x:y:1:z/a]'.")).toBe(true);
    expect(isOpaqueHandlerText('Error occurred during operation [Role is not trusted].')).toBe(false);
  });

  it.each(['AlreadyExists', 'ServiceLimitExceeded', 'NotFound', 'AccessDenied', 'ResourceConflict'])(
    'a %s code explains the failure, whatever the text',
    (code) => {
      expect(isOpaqueHandlerFailure(ccFailure('Invalid request provided: CREATE', 'CREATE', code))).toBe(
        false
      );
    }
  );

  it('an SDK error with the same sentence is not a Cloud Control handler failure', () => {
    expect(isOpaqueHandlerFailure(new Error('Invalid request provided: CREATE'))).toBe(false);
  });
});

const parser = new TemplateParser();
const refs = (value: unknown): ReadonlySet<string> => parser.extractReferences(value);

function changes(
  entries: Record<string, [type: string, props?: Record<string, unknown>, changeType?: string]>
): Map<string, ProvenanceChange> {
  return new Map(
    Object.entries(entries).map(([id, [resourceType, desiredProperties, changeType]]) => [
      id,
      { resourceType, desiredProperties, changeType: changeType ?? 'CREATE' },
    ])
  );
}

describe('FreshPrincipalWrites (#8106)', () => {
  const REFERENCE_SHAPES: readonly (readonly [string, unknown])[] = [
    ['GetAtt', { 'Fn::GetAtt': ['Role', 'Arn'] }],
    ['GetAtt string', { 'Fn::GetAtt': 'Role.Arn' }],
    ['Ref', { Ref: 'Role' }],
    ['Sub', { 'Fn::Sub': '${Role.Arn}' }],
    ['Join', { 'Fn::Join': ['', [{ 'Fn::GetAtt': ['Role', 'Arn'] }]] }],
    ['nested', { Authorization: { SecretsRoleArn: { 'Fn::GetAtt': ['Role', 'Arn'] } } }],
    ['array item', [{ RoleArn: { 'Fn::GetAtt': ['Role', 'Arn'] } }]],
  ];

  for (const principal of [...FRESH_PRINCIPAL_TYPES]) {
    it.each(REFERENCE_SHAPES)(`a consumer of a fresh ${principal} by %s carries its write time`, (_n, ref) => {
      const map = changes({ Role: [principal, {}], C: ['AWS::SageMaker::Image', { X: ref }] });
      const writes = new FreshPrincipalWrites(refs, () => 1_000);
      writes.noteWrite(map, 'Role');
      expect(writes.writtenAtReferencedBy(map, 'C')).toBe(1_000);
    });
  }

  it('a consumer referencing no fresh principal carries none', () => {
    const map = changes({
      Role: ['AWS::IAM::Role', {}],
      Bucket: ['AWS::S3::Bucket', {}],
      C: ['AWS::SageMaker::Image', { X: { Ref: 'Bucket' }, Y: 'arn:aws:iam::111122223333:role/r' }],
    });
    const writes = new FreshPrincipalWrites(refs, () => 1);
    writes.noteWrite(map, 'Role');
    writes.noteWrite(map, 'Bucket');
    expect(writes.writtenAtReferencedBy(map, 'C')).toBeUndefined();
  });

  it('a role this deploy did not write (NO_CHANGE) gives its consumer no provenance', () => {
    const map = changes({
      Role: ['AWS::IAM::Role', {}, 'NO_CHANGE'],
      C: ['AWS::MediaPackage::PackagingGroup', { R: { 'Fn::GetAtt': ['Role', 'Arn'] } }],
    });
    const writes = new FreshPrincipalWrites(refs, () => 1);
    expect(writes.writtenAtReferencedBy(map, 'C')).toBeUndefined();
  });

  it.each([
    ['AWS::IAM::Policy', 'Roles', [{ Ref: 'Role' }]],
    ['AWS::IAM::ManagedPolicy', 'Roles', [{ Ref: 'Role' }]],
    ['AWS::IAM::InstanceProfile', 'Roles', [{ Ref: 'Role' }]],
    ['AWS::IAM::RolePolicy', 'RoleName', { Ref: 'Role' }],
  ])('a %s write refreshes the role it attaches to through %s', (type, key, value) => {
    const map = changes({
      Role: ['AWS::IAM::Role', {}, 'NO_CHANGE'],
      P: [type, { [key]: value }],
      C: ['AWS::SageMaker::Image', { ImageRoleArn: { 'Fn::GetAtt': ['Role', 'Arn'] } }],
    });
    const writes = new FreshPrincipalWrites(refs, () => 7);
    writes.noteWrite(map, 'P');
    expect(writes.writtenAtReferencedBy(map, 'C')).toBe(7);
  });

  it("a policy document's references are not principals", () => {
    const map = changes({
      Role: ['AWS::IAM::Role', {}, 'NO_CHANGE'],
      Bucket: ['AWS::S3::Bucket', {}, 'NO_CHANGE'],
      P: [
        'AWS::IAM::Policy',
        {
          Roles: [{ Ref: 'Role' }],
          PolicyDocument: { Statement: [{ Resource: { 'Fn::GetAtt': ['Bucket', 'Arn'] } }] },
        },
      ],
      C: ['AWS::SageMaker::Image', { X: { 'Fn::GetAtt': ['Bucket', 'Arn'] } }],
    });
    const writes = new FreshPrincipalWrites(refs, () => 7);
    writes.noteWrite(map, 'P');
    expect(writes.writtenAtReferencedBy(map, 'C')).toBeUndefined();
  });

  it('takes the NEWEST write among the references', () => {
    const map = changes({
      Role: ['AWS::IAM::Role', {}],
      P: ['AWS::IAM::Policy', { Roles: [{ Ref: 'Role' }] }],
      C: ['AWS::SageMaker::Image', { R: { 'Fn::GetAtt': ['Role', 'Arn'] } }],
    });
    let t = 10;
    const writes = new FreshPrincipalWrites(refs, () => t);
    writes.noteWrite(map, 'Role');
    t = 50;
    writes.noteWrite(map, 'P');
    expect(writes.writtenAtReferencedBy(map, 'C')).toBe(50);
  });

  it.each([
    ['Custom::Thing', 'CREATE'],
    ['AWS::CloudFormation::CustomResource', 'CREATE'],
    ['AWS::CloudFormation::Stack', 'UPDATE'],
    ['AWS::SageMaker::Image', 'DELETE'],
    ['AWS::SageMaker::Image', 'NO_CHANGE'],
  ])('a %s %s gets no provenance (custom resources, nested stacks and deletes stay out)', (type, changeType) => {
    const map = changes({
      Role: ['AWS::IAM::Role', {}],
      C: [type, { R: { 'Fn::GetAtt': ['Role', 'Arn'] } }, changeType],
    });
    const writes = new FreshPrincipalWrites(refs, () => 1);
    writes.noteWrite(map, 'Role');
    expect(writes.writtenAtReferencedBy(map, 'C')).toBeUndefined();
  });

  it("forgets the previous deploy's writes when handed a new change map", () => {
    const first = changes({ Role: ['AWS::IAM::Role', {}] });
    const writes = new FreshPrincipalWrites(refs, () => 1);
    writes.noteWrite(first, 'Role');
    const second = changes({
      Role: ['AWS::IAM::Role', {}, 'NO_CHANGE'],
      C: ['AWS::SageMaker::Image', { R: { 'Fn::GetAtt': ['Role', 'Arn'] } }],
    });
    expect(writes.writtenAtReferencedBy(second, 'C')).toBeUndefined();
  });

  it('an empty change map (destroy, or any caller outside a deploy) gives none', () => {
    const writes = new FreshPrincipalWrites(refs, () => 1);
    expect(writes.writtenAtReferencedBy(new Map(), 'C')).toBeUndefined();
  });
});

describe('withRetry: the provenance-gated opaque retry (#8106)', () => {
  const opaque = (): Error =>
    ccFailure("Error occurred during operation 'AWS::MediaPackage::PackagingGroup'.");

  function run(
    failures: number,
    writtenAtMs: number | undefined,
    error: () => Error = opaque,
    clockStepMs = 0
  ): Promise<{ calls: number; slept: number; warns: string[]; ok: boolean }> {
    let calls = 0;
    let slept = 0;
    let clock = 1_000_000;
    const warns: string[] = [];
    const op = vi.fn(async () => {
      calls++;
      clock += clockStepMs;
      if (calls <= failures) throw error();
      return 'done';
    });
    return withRetry(op, 'G', {
      ...(writtenAtMs !== undefined && { freshPrincipalWrittenAtMs: writtenAtMs }),
      now: () => clock + slept,
      sleep: async (ms) => {
        slept += ms;
      },
      logger: { debug: () => {}, warn: (m: string) => warns.push(m) },
    }).then(
      () => ({ calls, slept, warns, ok: true }),
      () => ({ calls, slept, warns, ok: false })
    );
  }

  it('retries an opaque failure against a fresh principal until the create succeeds', async () => {
    const r = await run(2, 1_000_000);
    expect(r).toMatchObject({ ok: true, calls: 3 });
    expect(r.slept).toBe(5_000 + 10_000);
  });

  it('never retries an opaque DELETE against a fresh principal (a replacement delete-first runs on the UPDATE row)', async () => {
    const r = await run(1, 1_000_000, () => ccFailure("Error occurred during operation 'AWS::A::B'.", 'DELETE'));
    const none = await run(1, undefined, () => ccFailure("Error occurred during operation 'AWS::A::B'.", 'DELETE'));
    expect(r).toEqual(none);
  });

  it('never retries it without provenance', async () => {
    expect(await run(1, undefined)).toMatchObject({ ok: false, calls: 1, slept: 0 });
  });

  it('never retries it when the principal is older than the window (negative control)', async () => {
    const r = await run(1, 1_000_000 - FRESH_PRINCIPAL_OPAQUE_WINDOW_MS);
    expect(r).toMatchObject({ ok: false, calls: 1, slept: 0 });
  });

  // Some clauses are retried by the existing tables (a missing bucket, an
  // unauthorized call): provenance must add NOTHING to what those decide.
  it.each(INFORMATIVE_CLAUSES)('provenance adds no retry to an informative refusal "%s"', async (clause) => {
    const fail = (): Error => ccFailure(clause, 'CREATE', 'InvalidRequest');
    const fresh = await run(Infinity, 1_000_000, fail);
    const none = await run(Infinity, undefined, fail);
    expect(fresh).toEqual(none);
  });

  it('stops retrying once the principal passes the window, and says why it gave up', async () => {
    // Each attempt takes 30 s, so the window, not the cap, ends the sequence.
    const r = await run(Infinity, 1_000_000, opaque, 30_000);
    expect(r.ok).toBe(false);
    expect(r.calls).toBeLessThan(FRESH_PRINCIPAL_OPAQUE_MAX_RETRIES + 1);
    expect(r.warns.some((w) => /seconds old/.test(w))).toBe(true);
  });

  it('bounds a permanent opaque failure: at most the cap of retries and 95 s of backoff', async () => {
    const r = await run(Infinity, 1_000_000);
    expect(r).toMatchObject({ ok: false, calls: FRESH_PRINCIPAL_OPAQUE_MAX_RETRIES + 1 });
    expect(r.slept).toBe(5_000 + 10_000 + 4 * FRESH_PRINCIPAL_OPAQUE_MAX_DELAY_MS);
    expect(r.slept).toBeLessThan(FRESH_PRINCIPAL_OPAQUE_WINDOW_MS);
  });
});

/**
 * Where the retry applies, decided and fenced: ONLY the deploy engine's own
 * `withRetry` wrapper computes the provenance, so it applies to a deploy's
 * creates and updates (including a replacement's new copy) and never to
 * `cdkd destroy`, a deploy's deletes, or a rollback replay (whose executor
 * calls `retry.ts` directly with no provenance: it writes back toward the
 * previous template, where a role this run wrote is the exception).
 */
describe('#8106 provenance reaches withRetry from the deploy engine alone', () => {
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? files(path) : path.endsWith('.ts') ? [path] : [];
    });

  it('names freshPrincipalWrittenAtMs / writtenAtReferencedBy only in retry.ts, the engine and the module', () => {
    const users = files(join(repo, 'src'))
      .filter((path) => /freshPrincipalWrittenAtMs|writtenAtReferencedBy/.test(readFileSync(path, 'utf8')))
      .map((path) => relative(repo, path))
      .sort();
    expect(users).toEqual([
      'src/deployment/deploy-engine.ts',
      'src/deployment/retry.ts',
      'src/deployment/retryable-errors/fresh-principal-provenance.ts',
    ]);
  });
});
