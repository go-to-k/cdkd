/**
 * go-to-k/cdkd#8803 (recurrence of #8059 and #8534): the class-closure test
 * for "a create refused while its role, created in this deploy, propagates".
 *
 * The wording table missed one service sentence per audit; the fix retries on
 * PROVENANCE instead (`fresh-principal-provenance.ts`). So the invariants are
 * stated over the class's whole input space -- ANY message text, every error
 * shape a provider throws, any principal age -- never over the known
 * wordings:
 *
 *  1. Text independence: a refusal of a write that references a principal
 *     this deploy created inside the window is retried, whatever it says,
 *     unless it is one of the exclusions (3).
 *  2. Without that provenance (none, only an UPDATE of the principal, or a
 *     principal past the window) the retry is exactly what it was before.
 *  3. Never retried by provenance: an explicit deny / `ExternalId` refusal, a
 *     name collision, a refusal of the request's own shape (#9056), a failure that may have made a resource (a Cloud
 *     Control CREATE with no remnant id and no refuse-first code, the
 *     created-before-failure and auxiliary marks), a Cloud Control DELETE,
 *     and any error that is no AWS client fault (cdkd's own refusal, a 5xx).
 *  4. Bounded: a refusal that never clears ends after the IAM-propagation
 *     budget.
 *  5. The provenance itself: a consumer carries a created-at time iff it
 *     references (Ref / GetAtt / Sub, at any depth) a principal whose own
 *     change is a CREATE and that this deploy wrote.
 */
import fc from 'fast-check';
import { describe, it, expect } from 'vite-plus/test';
import {
  IAM_PROPAGATION_INITIAL_DELAY_MS,
  IAM_PROPAGATION_MAX_DELAY_MS,
  IAM_PROPAGATION_MAX_RETRIES,
  withRetry,
} from '../../../src/deployment/retry.js';
import {
  isRetryableTransientError,
  retryClassificationText,
} from '../../../src/deployment/retryable-errors.js';
import {
  FRESH_PRINCIPAL_OPAQUE_WINDOW_MS,
  FRESH_PRINCIPAL_TYPES,
  FreshPrincipalWrites,
  type ProvenanceChange,
} from '../../../src/deployment/retryable-errors/fresh-principal-provenance.js';
import { markAuxiliaryFailure, markCreatedBeforeFailure } from '../../../src/provisioning/auxiliary-failure.js';
import { TemplateParser } from '../../../src/analyzer/template-parser.js';
import { CloudControlWaitAbandonedError } from '../../../src/provisioning/cloud-control/shared.js';
import { markReplayMayCollide } from '../../../src/deployment/retryable-errors/name-collision.js';
import { MAX_CAUSE_CHAIN_DEPTH } from '../../../src/deployment/retryable-errors/marks.js';

const NOW = 10_000_000;

/** Every shape a provider's failure takes, and whether provenance may retry it. */
const SHAPES = {
  // An SDK provider's own call refused by the service.
  sdk4xx: { safe: true, make: (m: string, s: number) => sdk(m, 400 + (s % 100)) },
  // A Cloud Control create the handler refused before making anything.
  ccCreateRefused: {
    safe: true,
    make: (m: string, s: number) =>
      cc(m, 'CREATE', ['InvalidRequest', 'AccessDenied', 'InvalidCredentials', 'NotFound'][s % 4]!),
  },
  // A Cloud Control create whose FAILED event named the remnant (deleted before the retry).
  ccCreateNamedRemnant: {
    safe: true,
    make: (m: string, s: number) => cc(m, 'CREATE', ['GeneralServiceException', 'NotStabilized'][s % 2]!, 'g-1'),
  },
  ccUpdate: { safe: true, make: (m: string, s: number) => cc(m, 'UPDATE', ['InvalidRequest', 'GeneralServiceException'][s % 2]!) },
  // Wrapped by a provider (the cause chain).
  wrapped4xx: {
    safe: true,
    make: (m: string, s: number) => Object.assign(new Error(`Failed to create G: ${m}`), { cause: sdk(m, 400 + (s % 100)) }),
  },
  // May have made a resource: no remnant id, no refuse-first code.
  ccCreateUnnamed: {
    safe: false,
    make: (m: string, s: number) => cc(m, 'CREATE', ['GeneralServiceException', 'NotStabilized', 'ServiceInternalError'][s % 3]!),
  },
  ccDelete: { safe: false, make: (m: string) => cc(m, 'DELETE', 'InvalidRequest') },
  // The remnant a collision names is kept (it may not be ours).
  ccCreateCollision: {
    safe: false,
    make: (m: string, s: number) => cc(m, 'CREATE', ['AlreadyExists', 'ResourceConflict'][s % 2]!, 'g-1'),
  },
  // cdkd stopped waiting; AWS may still apply the create / update.
  ccWaitAbandoned: {
    safe: false,
    make: (m: string, s: number) =>
      new CloudControlWaitAbandonedError(m, 'AWS::X::Y', 'G', 'tok', (['CREATE', 'UPDATE'] as const)[s % 2]!, s % 3 === 0 ? undefined : 'g-1'),
  },
  // An earlier attempt of the same call may have made it.
  replayMayCollide: { safe: false, make: (m: string, s: number) => markReplayMayCollide(sdk(m, 400 + (s % 100))) },
  // A refusal wrapped deeper than the marker walks read.
  wrappedPastMarks: {
    safe: false,
    make: (m: string, s: number) => {
      let e: Error = sdk(m, 400 + (s % 100));
      for (let i = 0; i < MAX_CAUSE_CHAIN_DEPTH; i++) e = Object.assign(new Error(`wrap ${i}`), { cause: e });
      return e;
    },
  },
  // No AWS answer about the role.
  sdk5xx: { safe: false, make: (m: string, s: number) => sdk(m, 500 + (s % 4)) },
  cdkdOwn: { safe: false, make: (m: string) => new Error(m) },
  createdBeforeFailure: {
    safe: false,
    make: (m: string, s: number) => markCreatedBeforeFailure(sdk(m, 400 + (s % 100)), 'G', 'AWS::X::Y', 'g-made'),
  },
  auxiliary: { safe: false, make: (m: string, s: number) => markAuxiliaryFailure(sdk(m, 400 + (s % 100)), 'G') },
} as const;
type Shape = keyof typeof SHAPES;

function sdk(message: string, status: number): Error {
  return Object.assign(new Error(message), { name: 'ValidationException', $metadata: { httpStatusCode: status } });
}

function cc(message: string, op: string, code: string, physicalId?: string): Error {
  return Object.assign(new Error(`${op} failed for G: ${message}`), {
    name: 'CloudControlOperationFailedError',
    ccOperation: op,
    ccErrorCode: code,
    logicalId: 'G',
    ...(physicalId !== undefined && { physicalId }),
  });
}

interface Outcome {
  ok: boolean;
  calls: number;
  slept: number;
}

/** `failures` refusals, then success, with the principal created `ageMs` before the first attempt. */
async function run(error: () => Error, failures: number, createdAgeMs: number | undefined): Promise<Outcome> {
  let calls = 0;
  let slept = 0;
  const outcome = (ok: boolean): Outcome => ({ ok, calls, slept });
  return withRetry(
    async () => {
      calls++;
      if (calls <= failures) throw error();
      return 'done';
    },
    'G',
    {
      // As the deploy engine passes them: a created principal is a written one.
      ...(createdAgeMs !== undefined && {
        freshPrincipalAtMs: () => NOW - createdAgeMs,
      }),
      now: () => NOW + slept,
      sleep: async (ms) => {
        slept += ms;
      },
      logger: { debug: () => {}, warn: () => {} },
    }
  ).then(
    () => outcome(true),
    () => outcome(false)
  );
}

const words = fc
  .array(
    fc.oneof(
      fc.stringMatching(/^[A-Za-z]{1,12}$/),
      fc.constantFrom('role', 'Role', 'stream', 'provided', 'Unable', 'validate', 'invalid', 'permission', '.', ':')
    ),
    { minLength: 0, maxLength: 12 }
  )
  .map((ws) => ws.join(' '));
const shapes = fc.constantFrom(...(Object.keys(SHAPES) as Shape[]));
const seeds = fc.nat({ max: 1_000 });
// The whole window: a principal created just inside it still gets its first retry.
const ages = fc.integer({ min: 0, max: FRESH_PRINCIPAL_OPAQUE_WINDOW_MS - 1 });

/** A failure the wording tables do not retry on their own (the class this test is about). */
function unmatched(error: Error): boolean {
  return !isRetryableTransientError(error, retryClassificationText(error));
}

const EXCLUDED = /\bexplicit(?:ly)?\s+den(?:y|ied)\b|\bExternalId\b|already exists?\b|AlreadyExists/i;

describe('fresh-principal refusal class (#8803): retried on provenance, whatever the text', () => {
  it('1 + 3: a refusal is retried iff its shape is replay-safe and it is not excluded', async () => {
    await fc.assert(
      fc.asyncProperty(words, shapes, seeds, ages, async (message, shape, seed, age) => {
        const make = (): Error => SHAPES[shape].make(message, seed);
        fc.pre(unmatched(make()));
        const r = await run(make, 1, age);
        const expected = SHAPES[shape].safe && !EXCLUDED.test(message);
        expect(r.ok).toBe(expected);
        expect(r.calls).toBe(expected ? 2 : 1);
      }),
      { numRuns: 400 }
    );
  });

  it('2: without provenance, or past the window, the retry is exactly the wording tables\'', async () => {
    await fc.assert(
      fc.asyncProperty(words, shapes, seeds, fc.boolean(), async (message, shape, seed, aged) => {
        const make = (): Error => SHAPES[shape].make(message, seed);
        const age = aged ? FRESH_PRINCIPAL_OPAQUE_WINDOW_MS + 1 : undefined;
        expect(await run(make, 3, age)).toEqual(await run(make, 3, undefined));
      }),
      { numRuns: 200 }
    );
  });

  it.each([
    'User is not authorized to perform: iam:PassRole with an explicit deny in an identity-based policy',
    'Access denied: the trust policy requires an ExternalId',
    'Resource g already exists',
    // The request's own shape (#9056).
    "1 validation error detected: Value at 'environment.variables' failed to satisfy constraint: Map keys must satisfy constraint: [Member must satisfy regular expression pattern: [a-zA-Z]([a-zA-Z0-9_])+]",
    "1 validation error detected: Value at 'tags' failed to satisfy constraint: Map value must satisfy constraint: [Member must have length less than or equal to 256]",
    "2 validation errors detected: Value '' at 'description' failed to satisfy constraint: Member must have length greater than or equal to 1; Value 'x' at 'mode' failed to satisfy constraint: Member must satisfy enum value set: [A, B]",
    "1 validation error detected: Value null at 'roleArn' failed to satisfy constraint: Member must not be null",
    // The sent model against the resource schema (#9369).
    'CREATE failed for JB: Model validation failed (#/ProfileConfiguration/DatasetStatisticsConfiguration/Overrides: expected minimum item count: 1, found: 0)',
    'Model validation failed (#: required key [RoleArn] not found)',
    'Model validation failed (#/RoleArn: failed validation constraint for keyword [pattern])',
  ])('3: provenance adds no retry to "%s"', async (message) => {
    const make = (): Error => sdk(message, 400);
    expect(await run(make, 3, 0)).toEqual(await run(make, 3, undefined));
  });

  it.each(['wrapped4xx', 'ccCreateRefused', 'ccUpdate'] as const)(
    '3: a request-shape refusal in a %s failure ends on the first answer (#9056)',
    async (shape) => {
      const make = (): Error =>
        SHAPES[shape].make(
          "1 validation error detected: Value 'q' at 'name' failed to satisfy constraint: Member must have length greater than or equal to 2",
          0
        );
      expect(await run(make, 3, 0)).toMatchObject({ ok: false, calls: 1 });
    }
  );

  it.each([undefined, 'cannot be assumed'])(
    '3: a body the service could not read ends on the first answer (#9604), quoted text: %s',
    async (quoted) => {
      const refused = Object.assign(sdk(quoted ?? 'NUMBER_VALUE can not be converted to a String', 400), {
        name: 'SerializationException',
      });
      for (const error of [refused, Object.assign(new Error('Failed to create G'), { cause: refused })]) {
        expect(await run(() => error, 3, 0)).toMatchObject({ ok: false, calls: 1 });
      }
    }
  );

  it.each([
    ['InvalidDefinition', "Invalid State Machine Definition: 'MISSING_TRANSITION_TARGET at /StartAt'"],
    // The definition is quoted, and may spell a wording that is retried.
    ['InvalidDefinition', "Invalid State Machine Definition: 'cannot be assumed'"],
    ['InvalidEventPatternException', 'Event pattern is not valid. Reason: Filter is not an object'],
    ['InvalidDocumentContent', 'Unknown action: aws:nope'],
  ])('3: a document the service rejects ends on the first answer (#9783): %s, %s', async (name, message) => {
    const refused = Object.assign(sdk(message, 400), { name });
    for (const error of [refused, Object.assign(new Error('Failed to create G'), { cause: refused })]) {
      for (const age of [0, undefined]) {
        expect(await run(() => error, 3, age)).toMatchObject({ ok: false, calls: 1 });
      }
    }
  });

  it.each([
    [
      'AccessDeniedException',
      'Neither the global service principal states.amazonaws.com, nor the regional one is authorized to assume the provided role.',
    ],
    ['ValidationException', "Provided role 'r' cannot be assumed by principal 'events.amazonaws.com'."],
    ['MalformedPolicyDocumentException', 'Policy contains a statement with one or more invalid principals.'],
  ])('1: a refusal over the role itself is still retried: %s', async (name, message) => {
    const refused = Object.assign(sdk(message, 400), { name });
    expect(await run(() => refused, 3, 0)).toMatchObject({ ok: true });
  });

  it.each(['execution role', 'the bucket does not exist', 'cannot be assumed'])(
    '3: a value the refusal quotes ("%s") does not make a shape refusal retryable (#9056)',
    async (value) => {
      const make = (): Error =>
        sdk(
          `1 validation error detected: Value '${value}' at 'name' failed to satisfy constraint: Member must have length less than or equal to 3`,
          400
        );
      for (const age of [0, undefined]) {
        expect(await run(make, 3, age)).toMatchObject({ ok: false, calls: 1 });
      }
    }
  );

  it.each([
    "1 validation error detected: Value 'arn' at 'grantee' failed to satisfy constraint: 'Grantee not known yet'",
    '1 validation error detected: the target cannot be used',
    'Invalid request provided: Member must be in the account',
    "Value 'x' at 'y' failed to satisfy constraint: Member must be in the account",
  ])('1: a validation refusal that is not the request shape is still retried: "%s"', async (message) => {
    const make = (): Error => sdk(message, 400);
    expect(unmatched(make())).toBe(true);
    expect(await run(make, 2, 0)).toMatchObject({ ok: true, calls: 3 });
  });

  it('4: a refusal that never clears ends within the IAM-propagation budget', async () => {
    await fc.assert(
      fc.asyncProperty(words, seeds, async (message, seed) => {
        const make = (): Error => SHAPES.sdk4xx.make(message, seed);
        fc.pre(unmatched(make()) && !EXCLUDED.test(message));
        const r = await run(make, Infinity, 0);
        expect(r.ok).toBe(false);
        expect(r.calls).toBe(IAM_PROPAGATION_MAX_RETRIES + 1);
        let budget = 0;
        for (let a = 0; a < IAM_PROPAGATION_MAX_RETRIES; a++) {
          budget += Math.min(IAM_PROPAGATION_INITIAL_DELAY_MS * 2 ** a, IAM_PROPAGATION_MAX_DELAY_MS);
        }
        expect(r.slept).toBe(budget);
      }),
      { numRuns: 30 }
    );
  });

  it('a Ground Station-shaped refusal no table lists is retried on provenance alone', async () => {
    // The #8803 sentence itself is in the wording table (the rollback replay
    // needs it); a sibling sentence the table does not list proves the path.
    const groundStation = (): Error =>
      cc('Unable to validate provided Kinesis Firehose delivery target. (Service: GroundStation, Status Code: 431)', 'CREATE', 'InvalidRequest');
    expect(unmatched(groundStation())).toBe(true);
    expect(await run(groundStation, 2, 1_000)).toMatchObject({ ok: true, calls: 3 });
    expect(await run(groundStation, 2, undefined)).toMatchObject({ ok: false, calls: 1 });
  });
});

describe('fresh-principal refusal class (#8803): the provenance a consumer carries', () => {
  const parser = new TemplateParser();
  const refs = (value: unknown): ReadonlySet<string> => parser.extractReferences(value);
  const REFERENCE_SHAPES = [
    (id: string) => ({ 'Fn::GetAtt': [id, 'Arn'] }),
    (id: string) => ({ Ref: id }),
    (id: string) => ({ 'Fn::Sub': `\${${id}.Arn}` }),
    (id: string) => ({ Nested: [{ RoleArn: { 'Fn::GetAtt': [id, 'Arn'] } }] }),
  ];
  const CHANGE_TYPES = ['CREATE', 'UPDATE', 'NO_CHANGE'] as const;

  it('5: carries the newest time the provider CREATED a principal it references, and nothing else', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            type: fc.constantFrom(...FRESH_PRINCIPAL_TYPES, 'AWS::S3::Bucket'),
            // The planned change: a replacement's new copy is an UPDATE the provider CREATES.
            change: fc.constantFrom(...CHANGE_TYPES),
            write: fc.constantFrom('none', 'create', 'update', 'create+update'),
            referenced: fc.boolean(),
            shape: fc.nat({ max: REFERENCE_SHAPES.length - 1 }),
            // A policy-shaped principal attaching to an earlier one (refreshes its write time only).
            attachTo: fc.option(fc.nat({ max: 4 }), { nil: undefined }),
          }),
          { minLength: 1, maxLength: 5 }
        ),
        fc.constantFrom('CREATE', 'UPDATE'),
        (producers, consumerChange) => {
          const map = new Map<string, ProvenanceChange>();
          const props: Record<string, unknown> = {};
          producers.forEach((p, i) => {
            const attach = p.attachTo !== undefined && p.attachTo < i ? { Roles: [{ Ref: `P${p.attachTo}` }] } : {};
            map.set(`P${i}`, { resourceType: p.type, changeType: p.change, desiredProperties: attach });
            if (p.referenced) props[`R${i}`] = REFERENCE_SHAPES[p.shape]!(`P${i}`);
          });
          map.set('C', { resourceType: 'AWS::SageMaker::Image', changeType: consumerChange, desiredProperties: props });
          let t = 0;
          const writes = new FreshPrincipalWrites(refs, () => t);
          const createdAt = new Map<string, number>();
          producers.forEach((p, i) => {
            for (const kind of p.write === 'none' ? [] : (p.write.split('+') as Array<'create' | 'update'>)) {
              t += 10;
              writes.noteWrite(map, `P${i}`, kind);
              if (kind === 'create' && FRESH_PRINCIPAL_TYPES.has(p.type) && !createdAt.has(`P${i}`)) {
                createdAt.set(`P${i}`, t);
              }
            }
          });
          let expected: number | undefined;
          producers.forEach((p, i) => {
            const at = createdAt.get(`P${i}`);
            if (p.referenced && at !== undefined && (expected === undefined || at > expected)) expected = at;
          });
          expect(writes.writtenAtReferencedBy(map, 'C', { createdOnly: true })).toBe(expected);
        }
      ),
      { numRuns: 400 }
    );
  });
});
