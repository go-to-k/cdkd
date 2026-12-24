import { describe, it, expect } from 'vite-plus/test';
import fc from 'fast-check';
import { sendWithEmptyKeyRetry } from '../../../src/provisioning/cc-model-validation-empty-key-retry.js';
import { refusalText } from '../../../src/provisioning/cc-up-front-removal-fallback.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

// go-to-k/cdkd#8708 class closure (the #8145 / #8482 / #8708 class: a handler
// refuses the #8078 up-front removal of an undeclared empty member without
// naming it). Generated over read models with empty members at any depth and
// over refusal codes: whatever the handler's text, a refusal it can be (a
// content or NotUpdatable code) that no other retry takes always reaches the
// pre-#8078 request, the caller's patch alone, in exactly one more send; any
// other failure is never re-sent.

const CHANGE: JsonPatchOp = { op: 'replace', path: '/Changed', value: 2 };
const KEYS = ['Alpha', 'Beta', 'Gamma', 'Delta'] as const;

const empty = fc.constantFrom<unknown>('', []);
const leaf = fc.oneof(empty, fc.constantFrom<unknown>('set', 7, true, ['x']));
const model: fc.Arbitrary<Record<string, unknown>> = fc
  .dictionary(
    fc.constantFrom(...KEYS),
    fc.oneof(leaf, fc.dictionary(fc.constantFrom(...KEYS), leaf, { maxKeys: 3 })),
    { maxKeys: 4 }
  )
  .map((m) => ({ ...m, Changed: 1 }));

const RETRYABLE = ['InvalidRequest', 'GeneralServiceException', 'NotUpdatable', undefined] as const;
const OTHER = ['AccessDenied', 'Throttling', 'ServiceInternalError', 'NotFound'] as const;
// Texts that name no member: none of KEYS spelled as a word.
const text = fc.constantFrom(
  'Invalid update request',
  'is not updatable with parameters provided.',
  'Cannot invoke java.util.List.isEmpty() because the value is null'
);

function refusal(message: string, code: string | undefined): Error {
  return Object.assign(new Error(`UPDATE failed for R: ${message}`), {
    name: 'CloudControlOperationFailedError',
    ccOperation: 'UPDATE',
    ...(code !== undefined && { ccErrorCode: code }),
  });
}

async function sendsFor(live: Record<string, unknown>, first: Error): Promise<Array<readonly JsonPatchOp[]>> {
  const sends: Array<readonly JsonPatchOp[]> = [];
  await sendWithEmptyKeyRetry({
    patch: [CHANGE],
    desired: { Changed: 2 },
    removable: () => Promise.resolve(() => true),
    send: (ops) => {
      sends.push(ops);
      return sends.length === 1 ? Promise.reject(first) : Promise.resolve('ok');
    },
    readLiveModel: () => Promise.resolve(live),
    onRetry: () => undefined,
  }).catch(() => undefined);
  return sends;
}

describe('an unnamed refusal of up-front removals falls back to the caller patch (go-to-k/cdkd#8708)', () => {
  it('re-sends the caller patch alone, once, whenever anything was removed up front', async () => {
    let withRemovals = 0;
    await fc.assert(
      fc.asyncProperty(model, text, fc.constantFrom(...RETRYABLE), async (live, message, code) => {
        const sends = await sendsFor(live, refusal(message, code));
        if (sends[0]!.length === 1) {
          expect(sends).toHaveLength(1);
          return;
        }
        withRemovals++;
        expect(sends).toHaveLength(2);
        expect(sends[1]).toEqual([CHANGE]);
      }),
      { numRuns: 300 }
    );
    // Floor: the generator must reach the removal arm.
    expect(withRemovals).toBeGreaterThan(50);
  });

  it('never re-sends any other failure', async () => {
    await fc.assert(
      fc.asyncProperty(model, text, fc.constantFrom(...OTHER), async (live, message, code) => {
        expect(await sendsFor(live, refusal(message, code))).toHaveLength(1);
      }),
      { numRuns: 100 }
    );
  });
});

// go-to-k/cdkd#9103, a recurrence of #8708: the handler answers any of the removals by naming ONE
// member as empty, so keeping that member alone never helps. Whatever it names, and whichever
// removals it refuses, the caller's patch alone is reached, no send repeats, and a removal the
// handler never refused is not what stops the update.
describe('a refusal that keeps naming a kept member falls back to the caller patch (go-to-k/cdkd#9103)', () => {
  const texts = [
    (name: string) =>
      `Invalid request provided: 1 validation error detected: Value '[]' at '${name}' failed to satisfy constraint: Member must have length greater than or equal to 1`,
    (name: string) => `${name} cannot be changed`,
  ];

  const DROP_OLD: JsonPatchOp = { op: 'remove', path: '/Old' };
  const base = [CHANGE, DROP_OLD];

  /** The handler names one member per refusal, cycling through `named`. */
  async function run(
    model: Record<string, unknown>,
    named: readonly string[],
    refusedKeys: readonly string[],
    textOf: (name: string) => string,
    codes: ReadonlyArray<string | undefined>
  ) {
    // Each named member is one cdkd removes, as OpenSearch's AppConfigs was.
    const live = { ...model, ...Object.fromEntries(named.map((key) => [key, []])), Old: 'x' };
    const sends: Array<readonly JsonPatchOp[]> = [];
    const outcome = await sendWithEmptyKeyRetry({
      patch: base,
      desired: { Changed: 2 },
      removable: () => Promise.resolve(() => true),
      send: (ops) => {
        const at = sends.length;
        sends.push(ops);
        const bad = ops.some(
          (op) => op.op === 'remove' && refusedKeys.some((key) => op.path.split('/').includes(key))
        );
        const member = named[at % named.length]!;
        const name = member[0]!.toLowerCase() + member.slice(1);
        return bad
          ? Promise.reject(refusal(textOf(name), codes[Math.min(at, codes.length - 1)]))
          : Promise.resolve('ok');
      },
      readLiveModel: () => Promise.resolve(live),
      onRetry: () => undefined,
    }).catch((error: unknown) => error);
    return { sends, outcome };
  }

  it('for every read model, sequence of named members and set of refused removals', async () => {
    let repeated = 0;
    await fc.assert(
      fc.asyncProperty(
        model,
        fc.uniqueArray(fc.constantFrom(...KEYS), { minLength: 1, maxLength: 3 }),
        fc.constantFrom(...texts),
        fc.subarray([...KEYS]),
        async (model, named, textOf, others) => {
          const { sends, outcome } = await run(model, named, [...named, ...others], textOf, [
            'InvalidRequest',
          ]);
          expect(outcome).toBe('ok');
          expect(new Set(sends.map((ops) => JSON.stringify(ops))).size).toBe(sends.length);
          for (const ops of sends) expect(ops.slice(0, base.length)).toEqual(base);
          if (sends.length > 2) repeated++;
        }
      ),
      { numRuns: 500 }
    );
    // Floor: the generator must reach the member-named-twice arm.
    expect(repeated).toBeGreaterThan(5);
  });

  it("ends with AWS's refusal when the template's own patch is refused as well", async () => {
    const own: JsonPatchOp[] = [{ op: 'replace', path: '/Changed', value: [] }];
    const live = { Alpha: [], Beta: [], Changed: ['x'] };
    const sends: Array<readonly JsonPatchOp[]> = [];
    const last = refusal(texts[0]!('changed'), 'InvalidRequest');
    const announced: string[] = [];
    const outcome = await sendWithEmptyKeyRetry({
      patch: own,
      desired: { Changed: [] },
      removable: () => Promise.resolve(() => true),
      send: (ops) => {
        sends.push(ops);
        if (!ops.some((op) => op.op === 'replace')) return Promise.resolve('ok');
        const removes = ops.some((op) => op.op === 'remove');
        return Promise.reject(removes ? refusal(texts[0]!('alpha'), 'InvalidRequest') : last);
      },
      readLiveModel: () => Promise.resolve(live),
      onRetry: () => announced.push('rewritten'),
    }).catch((error: unknown) => error);
    expect(announced).toEqual([]);
    for (const name of ['changed', 'alpha']) {
      expect((outcome as Error).message).toContain(texts[0]!(name));
    }
    expect(sends.at(-1)).toEqual(own);
    expect(sends).toHaveLength(3);
  });

  // AWS names Alpha whatever it refuses; only the request `accepts` describes goes through.
  async function until(
    live: Record<string, unknown>,
    accepts: (removed: readonly string[]) => boolean,
    refuse: (removed: readonly string[]) => Error,
    resourceType = 'AWS::Test::Thing'
  ) {
    const sends: string[][] = [];
    const outcome = await sendWithEmptyKeyRetry({
      patch: [CHANGE],
      desired: { Changed: 2 },
      resourceType,
      retryNamedUndeclaredMembers: true,
      removable: () => Promise.resolve(() => true),
      namedRemovable: () => Promise.resolve(undefined),
      replaceable: () => Promise.resolve(undefined),
      readModelSchema: () => Promise.resolve({ removable: () => true, hasMembers: () => true }),
      send: (ops: readonly JsonPatchOp[]) => {
        expect(ops[0]).toEqual(CHANGE);
        const removed = ops.slice(1).map((op) => op.path.slice(1));
        sends.push(removed);
        return accepts(removed) ? Promise.resolve('ok') : Promise.reject(refuse(removed));
      },
      readLiveModel: () => Promise.resolve(live),
      onRetry: () => undefined,
    } as Parameters<typeof sendWithEmptyKeyRetry<string>>[0]).catch((error: unknown) => error);
    return { outcome, sends };
  }
  const names = (key: string) => refusal(texts[1]!(key.toLowerCase()), 'InvalidRequest');
  const same = (removed: readonly string[], want: readonly string[]) =>
    [...removed].sort().join() === [...want].sort().join();

  it("keeps the retries that leave the template's operations alone (a filled-in undeclared member)", async () => {
    const live = { Alpha: '', Beta: [], Sse: { On: true, Kms: {} }, Changed: 1 };
    const { outcome, sends } = await until(live, (r) => same(r, ['Sse']), () => names('Alpha'));
    expect(outcome).toBe('ok');
    expect(new Set(sends.map(String)).size).toBe(sends.length);
  });

  it("then drops the one empty member AWS names once the template's patch is alone", async () => {
    const live = { Alpha: '', Beta: [], Tags: [], Changed: 1 };
    const { outcome } = await until(live, (r) => same(r, ['Tags']), (r) =>
      r.length === 0 ? refusal(texts[0]!('tags'), 'InvalidRequest') : names('Alpha')
    );
    expect(outcome).toBe('ok');
  });

  it("ends with the retries of the refusal before the template's patch was alone", async () => {
    const live = { Alpha: '', Beta: [], Sse: { On: true, Kms: {} }, Changed: 1 };
    const { outcome } = await until(live, (r) => same(r, ['Beta', 'Sse']), () => names('Alpha'));
    expect(outcome).toBe('ok');
  });

  it("leads with AWS's first refusal when the member put back made the model invalid", async () => {
    const live = { Alpha: '', Beta: [], Changed: 1 };
    const invalid = 'Model validation failed (#/Beta: expected minimum item count: 1, found: 0)';
    const { outcome } = await until(live, () => false, (r) =>
      r.length === 0 ? refusal(invalid, 'InvalidRequest') : names('Alpha')
    );
    const lead = refusalText(outcome);
    expect(lead?.startsWith(refusalText(names('Alpha'))!)).toBe(true);
    expect(lead).toContain(invalid);
  });

  it("names the refusal of the template's own patch when a later retry fails differently", async () => {
    const live = { Alpha: [], Beta: [], Gamma: [], Changed: 1 };
    const own = 'Model validation failed (#/Beta: expected minimum item count: 1, found: 0)';
    const { outcome } = await until(live, () => false, (r) => {
      if (r.length === 0) return Object.assign(new Error(own), { name: 'ValidationException' });
      return same(r, ['Beta']) ? refusal('something else', 'InvalidRequest') : names('Alpha');
    });
    for (const said of [own, refusalText(names('Alpha'))!]) {
      expect((outcome as Error).message).toContain(said);
    }
  });

  it.each(['AccessDenied', 'Throttling'])("goes on to main's retries when the template's own patch gets a %s", async (code) => {
    const live = { Description: '', Tags: [], SseSpecification: { On: true }, Changed: 1 };
    const { outcome } = await until(
      live,
      (r) => same(r, ['Tags', 'SseSpecification']),
      (r) => (r.length === 0 ? refusal('denied', code) : names('Description')),
      'AWS::EC2::VerifiedAccessEndpoint'
    );
    expect(outcome).toBe('ok');
  });

  it("leaves a throttled call's own text, which the engine classifies, alone", async () => {
    const slow = Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
    const texts = ["Value null at 'alpha' failed: Member must not be null", 'alpha is held'];
    const { outcome } = await until({ Alpha: '', Beta: [], Changed: 1 }, () => false, (r) =>
      r.length === 0 ? slow : refusal(texts[2 - r.length]!, 'InvalidRequest')
    );
    expect(outcome).toBe(slow);
    expect(slow.message).toBe('Rate exceeded');
  });

  it("does not add the template's own refusal to a throttle that ends the retries", async () => {
    const live = { Alpha: [], Beta: [], Gamma: [], Changed: 1 };
    const length = refusal(texts[0]!('alpha'), 'InvalidRequest').message;
    const slow = refusal('Rate exceeded', 'Throttling');
    const { outcome, sends } = await until(live, () => false, (r) => {
      if (same(r, ['Alpha', 'Gamma'])) return slow;
      if (same(r, ['Alpha', 'Beta', 'Gamma'])) return names('Alpha');
      if (same(r, ['Beta', 'Gamma'])) return names('Beta');
      if (same(r, ['Alpha'])) return refusal('held', 'InvalidRequest');
      return refusal(texts[0]!('alpha'), 'InvalidRequest');
    });
    expect(outcome).toBe(slow);
    expect(sends).toHaveLength(6);
    expect(slow.message).not.toContain(length.slice('UPDATE failed for R: '.length));
  });

  it("sends nothing more when the template's own patch may still run", async () => {
    const live = { Alpha: '', Beta: [], Sse: { On: true, Kms: {} }, Changed: 1 };
    const timeout = new Error('timed out');
    const { outcome, sends } = await until(live, () => false, (r) =>
      r.length === 0 ? timeout : names('Alpha')
    );
    expect(outcome).toBe(timeout);
    expect(sends.at(-1)).toEqual([]);
  });

  it.each([...OTHER, 'timeout'])('surfaces a %s in the middle of the later retries, and sends no more', async (code) => {
    const TYPE = 'AWS::EC2::VerifiedAccessEndpoint';
    const live = { Description: '', Tags: [], SseSpecification: { On: true, Kms: {} }, Changed: 1 };
    const stop = code === 'timeout' ? new Error('timed out') : refusal('stopped', code);
    const { outcome, sends } = await until(
      live,
      () => false,
      (r) => (same(r, ['Tags', 'SseSpecification']) ? stop : names('Description')),
      TYPE
    );
    expect(outcome).toBe(stop);
    expect(same(sends.at(-1)!, ['Tags', 'SseSpecification'])).toBe(true);
  });

  it.each(OTHER)("still sends the template's own patch after a %s of the kept-undeclared re-send", async (code) => {
    const live = { Tags: [], SseSpecification: { On: true }, Changed: 1 };
    const { outcome, sends } = await until(
      live,
      (r) => r.length === 0,
      (r) =>
        r.includes('SseSpecification')
          ? refusal('denied', code)
          : refusal('Invalid update request', 'InvalidRequest'),
      'AWS::EC2::VerifiedAccessEndpoint'
    );
    expect(outcome).toBe('ok');
    expect(sends).toHaveLength(3);
  });

  it('sends nothing over a later retry that may still run', async () => {
    const live = {
      Description: '',
      Tags: [],
      SseSpecification: { On: true },
      Doc: { On: true, Kms: {} },
      Changed: 1,
    };
    const timeout = new Error('timed out');
    const { outcome, sends } = await until(
      live,
      () => false,
      (r) => (same(r, ['Tags', 'SseSpecification']) ? timeout : names('Description')),
      'AWS::EC2::VerifiedAccessEndpoint'
    );
    expect(outcome).toBe(timeout);
    expect(timeout.message).toBe('timed out');
    expect(same(sends.at(-1)!, ['Tags', 'SseSpecification'])).toBe(true);
  });

  it('stops when the refusal turns into another failure', async () => {
    const model = { Alpha: [], Beta: [], Changed: 1 };
    for (const code of OTHER) {
      const { sends, outcome } = await run(model, ['Alpha'], ['Alpha', 'Beta'], texts[1]!, [
        'InvalidRequest',
        code,
      ]);
      expect(sends).toHaveLength(2);
      expect((outcome as { ccErrorCode?: string }).ccErrorCode).toBe(code);
    }
  });
});
