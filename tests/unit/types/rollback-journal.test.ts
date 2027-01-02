import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

// A stable double, so the parse failure's `debug` line is assertable.
const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({ ...loggerMock, child: () => loggerMock }),
}));

beforeEach(() => {
  for (const fn of Object.values(loggerMock)) fn.mockClear();
});
import {
  ROLLBACK_JOURNAL_VERSION,
  parseRollbackJournal,
  isMarkFor,
  retainedOldPhysicalId,
  splitImportedOps,
  UnknownRollbackJournalVersionError,
  type RollbackJournal,
} from '../../../src/types/rollback-journal.js';

describe('parseRollbackJournal', () => {
  const valid: RollbackJournal = {
    journalVersion: ROLLBACK_JOURNAL_VERSION,
    stackName: 'MyStack',
    region: 'us-east-1',
    segments: [
      {
        runId: '20260101T000000000Z-abc',
        timestamp: 1234567890,
        reason: 'no-rollback-failure',
        initialDeploy: true,
        cdkdVersion: '0.262.2',
        operations: [
          { logicalId: 'B', changeType: 'CREATE', resourceType: 'AWS::S3::Bucket', physicalId: 'p' },
        ],
      },
    ],
  };

  it('round-trips a valid journal', () => {
    const parsed = parseRollbackJournal(JSON.stringify(valid), 'MyStack');
    expect(parsed).toEqual(valid);
  });

  it('throws UnknownRollbackJournalVersionError on a newer version', () => {
    const body = JSON.stringify({ ...valid, journalVersion: ROLLBACK_JOURNAL_VERSION + 1 });
    expect(() => parseRollbackJournal(body, 'MyStack')).toThrow(UnknownRollbackJournalVersionError);
  });

  it('throws on invalid JSON', () => {
    expect(() => parseRollbackJournal('{not json', 'MyStack')).toThrow(/not valid JSON/);
  });

  it('throws when segments is missing', () => {
    const body = JSON.stringify({ journalVersion: 1, stackName: 'X' });
    expect(() => parseRollbackJournal(body, 'X')).toThrow(/segments/);
  });

  it('throws when journalVersion is missing, and SAYS it is missing', () => {
    // The word, not the `<unrenderable>` placeholder: `displaySafe` renders
    // `undefined` empty, so without an explicit mapping a MISSING field would
    // print exactly like an unrenderable one -- the present/absent distinction
    // the placeholder exists to keep.
    const body = JSON.stringify({ stackName: 'X', segments: [] });
    expect(() => parseRollbackJournal(body, 'X')).toThrow(
      "has an invalid 'journalVersion' (undefined)"
    );
  });
});

/**
 * Issue [#3064](https://github.com/go-to-k/cdkd/issues/3064): every value this
 * parser interpolates is attacker-writable. `rollback-journal.json` is a
 * sibling of `state.json` in the same bucket, so anyone with `s3:PutObject`
 * writes it, and the STACK NAME arrives as an S3 key segment.
 *
 * Two dimensions per site, and the second is the one a control-character
 * fixture cannot see. The HOLE is the guard being dropped; the CLASS is
 * `asciiOnly` being swapped for the denylist, which still removes a newline
 * but leaves the invisible formatters (`U+200B`-`U+200D`, `U+FEFF`) and the
 * bidi marks -- `display-safe.ts` names them as the denylist's residual. A
 * zero-width space is what discriminates them; a control byte is in BOTH
 * classes and tells them apart in neither direction.
 *
 * `formatError` prints a non-`CdkdError`'s `message` RAW -- only `cause` is
 * sanitized there (issue #3003) -- so nothing downstream catches these.
 */
describe('parseRollbackJournal refuses to forge a line (issue #3064)', () => {
  const CTRL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
  const INVISIBLE = /[\u200b-\u200f\ufeff]/;

  const messageOf = (body: string, stackName: string): string => {
    try {
      parseRollbackJournal(body, stackName);
    } catch (e) {
      return (e as Error).message;
    }
    throw new Error('expected parseRollbackJournal to throw');
  };

  it('quotes none of the BODY BYTES V8 quotes in its invalid-JSON message (issue #5247)', () => {
    // An ARRAY opener, deliberately: V8 quotes the offending input only in the
    // `Unexpected token 'X', "..."` form, and an object-shaped truncation takes
    // the position-only `SyntaxError` instead, which quotes nothing and makes
    // the case vacuous. The invisible sits EARLY because that quote is
    // truncated at ~18 units.
    const body = '[1,2,\n  Phys\u200bicalID: arn:forged]';
    const message = messageOf(body, 'S');

    expect(message).not.toMatch(CTRL);
    expect(message).not.toMatch(INVISIBLE);
    expect(message).not.toContain('Phys');
    expect(message).toBe(
      `Rollback journal for 'S' is not valid JSON: invalid JSON; ${Buffer.byteLength(body, 'utf8')} byte(s) read`
    );
  });

  it('names no secret-like token from the body in the message or a cause (issue #5247)', () => {
    const body = '{"password":hunter2SECRET,"x":1}';
    // Premise: V8 itself quotes the token for this body, so the absence below
    // is the fix's doing and not the fixture's.
    let v8: unknown;
    try {
      JSON.parse(body);
    } catch (e) {
      v8 = e;
    }
    expect((v8 as Error).message).toContain('hunter2');

    let caught: unknown;
    try {
      parseRollbackJournal(body, 'S');
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    const chain: string[] = [];
    for (let e: unknown = caught; e instanceof Error; e = e.cause) {
      chain.push(e.message, String(e.stack));
    }
    expect(chain.join('\n')).not.toContain('hunter2');
    expect((caught as Error).message).toMatch(/is not valid JSON: invalid JSON; \d+ byte\(s\) read$/);
    // V8's text is at `debug` and nowhere louder.
    const logged = (fn: { mock: { calls: unknown[][] } }): string =>
      fn.mock.calls.map((c) => c.map(String).join(' ')).join('\n');
    expect(logged(loggerMock.debug)).toContain('hunter2');
    for (const fn of [loggerMock.info, loggerMock.warn, loggerMock.error]) {
      expect(logged(fn)).not.toContain('hunter2');
    }
  });

  it('keeps V8 text on the debug line flattened through the allowlist (issues #3003, #5247)', () => {
    messageOf('[1,2,\n  Phys\u200bicalID: arn:forged]', 'S');

    const line = loggerMock.debug.mock.calls
      .map((c: unknown[]) => String(c[0]))
      .find((m: string) => m.startsWith("Rollback journal for 'S' failed to parse:"));
    // `Phys ical` can only have come FROM the body, so the line is not vacuous.
    expect(line).toContain('Phys ical');
    expect(line).not.toMatch(CTRL);
    expect(line).not.toMatch(INVISIBLE);
  });

  it('flattens the STACK NAME, which is an S3 key segment', () => {
    const message = messageOf('{not json', 'Gho\u200bst\n  PhysicalID: arn:forged');

    expect(message).not.toMatch(CTRL);
    expect(message).not.toMatch(INVISIBLE);
    // Three spaces: the zero-width, the newline, and the journal's own two
    // literal ones all flatten to one space each.
    expect(message).toContain('Gho st   PhysicalID: arn:forged');
  });

  it('flattens the journalVersion VALUE it echoes back', () => {
    const body = JSON.stringify({
      journalVersion: '0\n  Forged\u200bRow: yes',
      stackName: 'S',
      segments: [],
    });
    const message = messageOf(body, 'S');

    expect(message).not.toMatch(CTRL);
    expect(message).not.toMatch(INVISIBLE);
    expect(message).toContain('Forged Row: yes');
  });

  it('reports a null journalVersion as `null`, not as absent', () => {
    // `null` is mapped to its word before `displaySafe` sees it: the sanitiser
    // renders `null` empty, so without the mapping the refusal would print
    // `(<unrenderable>)` -- a present, wrong field shown as if it had nothing
    // to show.
    const body = JSON.stringify({ journalVersion: null, stackName: 'S', segments: [] });

    expect(messageOf(body, 'S')).toContain("'journalVersion' (null)");
  });

  it('still says something when the body is nothing but control bytes', () => {
    const message = messageOf('\u0000\u0001', 'S');

    expect(message).not.toMatch(CTRL);
    expect(message).toMatch(/is not valid JSON: invalid JSON( at code-unit position \d+)?; 2 byte\(s\) read$/);
  });

  it('flattens the stack name in the newer-version refusal too, and keeps the PROPERTY raw', () => {
    // The fifth throw arm, missed by the first round: it goes through the
    // error CLASS rather than a template literal in the parser. The message
    // is what a terminal renders and is sanitized; the `stackName` property
    // is a value a caller may key on and stays exactly what was passed.
    const hostile = 'Gho\u200bst\n  PhysicalID: arn:forged';
    const body = JSON.stringify({
      journalVersion: ROLLBACK_JOURNAL_VERSION + 1,
      stackName: 'X',
      segments: [],
    });
    let caught: unknown;
    try {
      parseRollbackJournal(body, hostile);
    } catch (e) {
      caught = e;
    }

    expect(caught).toBeInstanceOf(UnknownRollbackJournalVersionError);
    const err = caught as UnknownRollbackJournalVersionError;
    expect(err.message).not.toMatch(CTRL);
    expect(err.message).not.toMatch(INVISIBLE);
    expect(err.message).toContain("'Gho st   PhysicalID: arn:forged'");
    expect(err.stackName).toBe(hostile);
  });

  it('refuses a journalVersion whose coercion THROWS, instead of throwing a raw TypeError', () => {
    // `{"toString": null}` is reachable through `JSON.parse` of a hand-edited
    // journal. `String(v)` on it throws `TypeError: Cannot convert object to
    // primitive value`, which used to escape the parser in place of the
    // refusal (issue #2947). `displaySafe` absorbs it; the refusal stands.
    const body = '{"journalVersion":{"toString":null},"stackName":"S","segments":[]}';
    const message = messageOf(body, 'S');

    // The positive needle alone discriminates: with `String(v)` restored the
    // `TypeError` escapes `parseRollbackJournal` and `messageOf` returns ITS
    // message, `Cannot convert object to primitive value`, which lacks the
    // needle. (A `not.toContain('TypeError')` was here and was vacuous -- the
    // class name lives on `.name`, never in `.message`.)
    expect(message).toContain("has an invalid 'journalVersion'");
  });

  it('renders a journalVersion that sanitizes to NOTHING as the placeholder', () => {
    // All invisibles: `String(v)` keeps it, the allowlist removes every
    // character, and without the fallback the message would read
    // `('journalVersion' ()` -- a present, wrong field shown as absent.
    const body = JSON.stringify({ journalVersion: '\u200b\u200c', stackName: 'S', segments: [] });

    expect(messageOf(body, 'S')).toContain("'journalVersion' (<unrenderable>)");
  });

  it('flattens the stack name in the two SHAPE refusals as well', () => {
    const hostile = 'Gho\u200bst\n  PhysicalID: arn:forged';

    for (const body of [JSON.stringify(7), JSON.stringify({ journalVersion: 1, stackName: 'X' })]) {
      const message = messageOf(body, hostile);
      expect(message).not.toMatch(CTRL);
      expect(message).not.toMatch(INVISIBLE);
    }
  });
});

/**
 * Issue [#3140](https://github.com/go-to-k/cdkd/issues/3140): the executor
 * keys every lookup on `op.logicalId`, and the parser used to validate no
 * per-op field. A planted non-string id either coerced at each lookup (`123`
 * found the record named `'123'`) or threw a raw `TypeError` at the first one
 * (`{"toString": null}`, the issue #2947 shape). Refused here, once.
 *
 * The refusal names the INDEX and the TYPE, never the value: the last case
 * pins that a hostile value never reaches the message at all, which is a
 * stronger property than "sanitized".
 */
describe('parseRollbackJournal refuses a malformed operation (issue #3140)', () => {
  const op = { logicalId: 'B', changeType: 'CREATE', resourceType: 'AWS::S3::Bucket', physicalId: 'p' };
  const journalWith = (ops: unknown[], failed?: unknown[]): string =>
    JSON.stringify({
      journalVersion: 1,
      stackName: 'S',
      region: 'us-east-1',
      segments: [
        {
          timestamp: 1,
          reason: 'no-rollback-failure',
          initialDeploy: false,
          operations: ops,
          ...(failed && { failedOperations: failed }),
        },
      ],
    });
  const messageOf = (body: string): string => {
    try {
      parseRollbackJournal(body, 'S');
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
    return '';
  };

  it('accepts every legitimate operation shape, physicalId present or absent', () => {
    // The shapes cdkd's own writers emit: a CREATE with and without a
    // physical id, an UPDATE carrying `previousState` / `provisionedBy` /
    // `oldResourceRetained`, and a failed op with `attemptedProperties`.
    const { physicalId: _omit, ...withoutPhysical } = op;
    const update = {
      ...op,
      changeType: 'UPDATE',
      provisionedBy: 'sdk',
      oldResourceRetained: false,
      previousState: {
        physicalId: 'p-old',
        resourceType: 'AWS::S3::Bucket',
        properties: { a: 1 },
        attributes: {},
        dependencies: [],
      },
    };
    const failed = { ...op, changeType: 'UPDATE', attemptedProperties: {} };
    const parsed = parseRollbackJournal(journalWith([op, withoutPhysical, update], [failed]), 'S');
    expect(parsed.segments[0]!.operations).toHaveLength(3);
    expect(parsed.segments[0]!.failedOperations).toHaveLength(1);
  });

  it('names the way out in every refusal', () => {
    for (const body of [journalWith([7]), journalWith([{ ...op, logicalId: 1 }]), journalWith('x' as never)]) {
      expect(messageOf(body)).toContain(
        "Remove the stack's rollback-journal.json (next to its state.json) to discard it."
      );
    }
  });

  it.each([
    ['a number', 123, 'number'],
    ['null', null, 'null'],
    ['an object whose toString is not callable', { toString: null }, 'object'],
    ['an array', ['B'], 'array'],
    ['an empty string', '', 'string'],
  ])('refuses a logicalId that is %s, naming the index and the type', (_label, id, kind) => {
    const message = messageOf(journalWith([op, { ...op, logicalId: id }]));
    expect(message).toContain('segments[0].operations[1].logicalId must be a non-empty string');
    expect(message).toContain(`(got ${kind})`);
  });

  it('refuses a MISSING logicalId, saying undefined', () => {
    const { logicalId: _omit, ...noId } = op;
    expect(messageOf(journalWith([noId]))).toContain(
      'segments[0].operations[0].logicalId must be a non-empty string (got undefined)'
    );
  });

  it('refuses a non-string resourceType, changeType, and a present non-string physicalId', () => {
    expect(messageOf(journalWith([{ ...op, resourceType: 7 }]))).toContain(
      'operations[0].resourceType must be a string (got number)'
    );
    expect(messageOf(journalWith([{ ...op, changeType: ['CREATE'] }]))).toContain(
      'operations[0].changeType must be a string (got array)'
    );
    expect(messageOf(journalWith([{ ...op, physicalId: null }]))).toContain(
      'operations[0].physicalId must be a string when present (got null)'
    );
  });

  it('checks failedOperations with the same rule, at their own index', () => {
    expect(messageOf(journalWith([op], [op, { ...op, logicalId: 5 }]))).toContain(
      'segments[0].failedOperations[1].logicalId must be a non-empty string (got number)'
    );
    expect(messageOf(journalWith([op], 'nope' as unknown as unknown[]))).toContain(
      'segments[0].failedOperations must be an array when present (got string).'
    );
  });

  it('refuses an operation that is not an object, naming its type', () => {
    // Without this arm a `null` op would throw a raw TypeError at the first
    // property read, and a `7` would be refused under the wrong field.
    expect(messageOf(journalWith([op, null]))).toContain(
      'segments[0].operations[1] must be an object (got null).'
    );
    expect(messageOf(journalWith([7]))).toContain(
      'segments[0].operations[0] must be an object (got number).'
    );
    expect(messageOf(journalWith([['B']]))).toContain(
      'segments[0].operations[0] must be an object (got array).'
    );
  });

  it.each([
    ['a string', 'x', 'string'],
    ['a number', 7, 'number'],
    ['null', null, 'null'],
    ['an array', [], 'array'],
  ])('refuses a previousState that is %s (issue go-to-k/cdkd#3149)', (_label, prev, k) => {
    // A non-object `previousState` loses the whole desired bag, and every arm
    // coalesces (`desiredProps ?? {}`), so the provider is handed an EMPTY
    // desired bag over a LIVE resource: no handling makes that correct.
    expect(messageOf(journalWith([{ ...op, previousState: prev }]))).toContain(
      `segments[0].operations[0].previousState must be an object when present (got ${k}).`
    );
  });

  it('refuses the nested fields the executor dereferences, each TYPE-when-present', () => {
    const withPrev = (over: Record<string, unknown>): string =>
      journalWith([{ ...op, previousState: { physicalId: 'p', resourceType: 'T', ...over } }]);
    expect(messageOf(withPrev({ physicalId: 7 }))).toContain(
      'previousState.physicalId must be a string when present (got number).'
    );
    expect(messageOf(withPrev({ resourceType: null }))).toContain(
      'previousState.resourceType must be a string when present (got null).'
    );
    // A STRING bag would be handed to the provider verbatim.
    expect(messageOf(withPrev({ properties: 'abc' }))).toContain(
      'previousState.properties must be an object when present (got string).'
    );
    expect(messageOf(withPrev({ properties: [] }))).toContain(
      'previousState.properties must be an object when present (got array).'
    );
    expect(messageOf(withPrev({ properties: null }))).toContain(
      'previousState.properties must be an object when present (got null).'
    );
    expect(messageOf(journalWith([op], [{ ...op, attemptedProperties: 'abc' }]))).toContain(
      'segments[0].failedOperations[0].attemptedProperties must be an object when present (got string).'
    );
    // An ARRAY is the shape `?? current.properties` would pass through as
    // truthy, handing a provider a list where a bag belongs.
    expect(messageOf(journalWith([op], [{ ...op, attemptedProperties: [] }]))).toContain(
      'segments[0].failedOperations[0].attemptedProperties must be an object when present (got array).'
    );
    expect(messageOf(journalWith([op], [{ ...op, attemptedProperties: null }]))).toContain(
      'segments[0].failedOperations[0].attemptedProperties must be an object when present (got null).'
    );
    for (const [bad, k] of [
      ['abc', 'string'],
      [[], 'array'],
      [null, 'null'],
    ] as const) {
      expect(messageOf(journalWith([op], [{ ...op, attemptedReferenceProvenance: bad }]))).toContain(
        `segments[0].failedOperations[0].attemptedReferenceProvenance must be an object when present (got ${k}).`
      );
    }
    // `properties` is the completed-op twin, same provider argument position.
    for (const [bad, k] of [
      ['abc', 'string'],
      [[], 'array'],
      [null, 'null'],
    ] as const) {
      expect(messageOf(journalWith([{ ...op, properties: bad }]))).toContain(
        `segments[0].operations[0].properties must be an object when present (got ${k}).`
      );
      // go-to-k/cdkd#8726: the revert's re-send reads it as a bag too.
      expect(messageOf(journalWith([{ ...op, forwardUnsettledValues: bad }]))).toContain(
        `segments[0].operations[0].forwardUnsettledValues must be an object when present (got ${k}).`
      );
    }
    // `oldResourceRetained` selects the readopt arm through `??`, so a truthy
    // non-boolean skips the re-create and re-points state at the old id.
    expect(messageOf(journalWith([{ ...op, oldResourceRetained: 'no' }]))).toContain(
      'oldResourceRetained must be a boolean when present (got string).'
    );
  });

  // go-to-k/cdkd#5064 phase 2: a rollback writes it into the restored record's
  // high-water mark, so only a non-negative integer is read.
  it('refuses a nameGeneration that is not a non-negative integer, on either op list', () => {
    for (const [bad, k] of [
      ['1', 'string'],
      [-1, 'number'],
      [1.5, 'number'],
      [null, 'null'],
    ] as const) {
      expect(messageOf(journalWith([{ ...op, nameGeneration: bad }]))).toContain(
        `segments[0].operations[0].nameGeneration must be a non-negative integer when present (got ${k}).`
      );
      expect(messageOf(journalWith([], [{ ...op, nameGeneration: bad }]))).toContain(
        `segments[0].failedOperations[0].nameGeneration must be a non-negative integer when present (got ${k}).`
      );
    }
    expect(() =>
      parseRollbackJournal(journalWith([{ ...op, nameGeneration: 3 }]), 'MyStack')
    ).not.toThrow();
  });

  // go-to-k/cdkd#1710: both select a `--revert-failed` delete arm for a
  // resource no state record holds; a misspelled policy would fall to Delete.
  it('refuses a planted physicalIdRecoveredFromError or deletionPolicy on a failed op', () => {
    const failed = { ...op, changeType: 'CREATE', physicalIdRecoveredFromError: true };
    expect(
      messageOf(journalWith([], [{ ...failed, physicalIdRecoveredFromError: 'true' }]))
    ).toContain('physicalIdRecoveredFromError must be a boolean when present (got string).');
    expect(messageOf(journalWith([], [{ ...failed, deletionPolicy: 'retain' }]))).toContain(
      'deletionPolicy must be one of Delete, Retain, Snapshot, RetainExceptOnCreate when present (got string).'
    );
    expect(
      messageOf(journalWith([], [{ ...failed, changeType: 'UPDATE' }]))
    ).toContain('physicalIdRecoveredFromError is only valid on a CREATE (got changeType string).');
    const parsed = parseRollbackJournal(
      journalWith([], [{ ...failed, deletionPolicy: 'Retain' }, { ...failed, physicalIdRecoveredFromError: false }]),
      'S'
    );
    expect(parsed.segments[0]!.failedOperations).toHaveLength(2);
  });

  // go-to-k/cdkd#3252: the token is sent to Cloud Control and a SUCCESS makes
  // the op a proven orphan, so it is valid only on a CREATE naming nothing yet.
  it('accepts a pending Cloud Control request on a CREATE with no physical id, and refuses one elsewhere', () => {
    const { physicalId: _p, ...noId } = op;
    const pendingOp = {
      ...noId,
      changeType: 'CREATE',
      pendingCloudControlRequest: { requestToken: 'a1b2-c3', abandonedAt: 1 },
    };
    const parsed = parseRollbackJournal(journalWith([], [pendingOp]), 'S');
    expect(parsed.segments[0]!.failedOperations![0]!.pendingCloudControlRequest).toEqual({
      requestToken: 'a1b2-c3',
      abandonedAt: 1,
    });
    for (const bad of [
      'tok',
      null,
      { requestToken: 'a b', abandonedAt: 1 },
      { requestToken: 'x'.repeat(129), abandonedAt: 1 },
      { requestToken: 'ok', abandonedAt: 'now' },
      { abandonedAt: 1 },
    ]) {
      expect(
        messageOf(journalWith([], [{ ...pendingOp, pendingCloudControlRequest: bad }]))
      ).toContain('pendingCloudControlRequest must be an object with a Cloud Control requestToken');
    }
    for (const misplaced of [
      { ...pendingOp, changeType: 'UPDATE' },
      { ...pendingOp, physicalId: 'p' },
      { ...pendingOp, physicalIdRecoveredFromError: true, physicalId: 'p' },
      // The recovered flag alone, with no physical id.
      { ...pendingOp, physicalIdRecoveredFromError: false },
    ]) {
      expect(messageOf(journalWith([], [misplaced]))).toContain(
        'pendingCloudControlRequest is only valid on a CREATE with no physicalId.'
      );
    }
  });

  // go-to-k/cdkd#8770: the record a replacement's pending CREATE replaces,
  // valid only beside the pending request.
  it('accepts pendingReplacementOf beside a pending request, and refuses it alone or malformed', () => {
    const { physicalId: _p, ...noId } = op;
    const pendingOp = {
      ...noId,
      changeType: 'CREATE',
      pendingCloudControlRequest: { requestToken: 'a1b2-c3', abandonedAt: 1 },
      pendingReplacementOf: { physicalId: 'old', resourceType: 'AWS::SQS::Queue', deleted: true },
    };
    expect(
      parseRollbackJournal(journalWith([], [pendingOp]), 'S').segments[0]!.failedOperations![0]!
        .pendingReplacementOf
    ).toEqual({ physicalId: 'old', resourceType: 'AWS::SQS::Queue', deleted: true });
    const { pendingCloudControlRequest: _t, ...alone } = pendingOp;
    expect(messageOf(journalWith([], [alone]))).toContain(
      'pendingReplacementOf is only valid beside pendingCloudControlRequest.'
    );
    for (const bad of [
      'old',
      null,
      { physicalId: '', resourceType: 'AWS::SQS::Queue' },
      { physicalId: 'old' },
      { physicalId: 'old', resourceType: 'AWS::SQS::Queue', deleted: false },
    ]) {
      expect(messageOf(journalWith([], [{ ...pendingOp, pendingReplacementOf: bad }]))).toContain(
        'pendingReplacementOf must be an object with a non-empty physicalId and resourceType'
      );
    }
  });

  // go-to-k/cdkd#3252: lets a delete skip the identity proof, so only on a
  // Cloud Control proven orphan.
  it('accepts createdIdentifierUnique on a Cloud Control proven orphan only', () => {
    const orphan = {
      ...op,
      changeType: 'CREATE',
      provisionedBy: 'cc-api',
      physicalIdRecoveredFromError: true,
      createdIdentifierUnique: true,
    };
    expect(
      parseRollbackJournal(journalWith([], [orphan]), 'S').segments[0]!.failedOperations![0]!
        .createdIdentifierUnique
    ).toBe(true);
    expect(messageOf(journalWith([], [{ ...orphan, createdIdentifierUnique: 'yes' }]))).toContain(
      'createdIdentifierUnique must be a boolean when present'
    );
    for (const misplaced of [
      { ...orphan, provisionedBy: 'sdk' },
      { ...orphan, physicalIdRecoveredFromError: undefined },
    ]) {
      expect(messageOf(journalWith([], [misplaced]))).toContain(
        'createdIdentifierUnique is only valid on a Cloud Control CREATE carrying physicalIdRecoveredFromError.'
      );
    }
  });

  // go-to-k/cdkd#7367: advice that says nothing was created, so only on a
  // CREATE that recorded no resource.
  it('accepts nameTakenAtCreate / nameHeldBy on a CREATE with no physical id only', () => {
    const taken = { ...op, changeType: 'CREATE', physicalId: undefined, nameTakenAtCreate: true, nameHeldBy: 'TableA' };
    expect(parseRollbackJournal(journalWith([], [taken]), 'S').segments[0]!.failedOperations![0]).toMatchObject({
      nameTakenAtCreate: true,
      nameHeldBy: 'TableA',
    });
    expect(messageOf(journalWith([], [{ ...taken, nameTakenAtCreate: 'yes' }]))).toContain(
      'nameTakenAtCreate must be true when present (got string).'
    );
    expect(messageOf(journalWith([], [{ ...taken, nameHeldBy: 7 }]))).toContain(
      'nameHeldBy must be a non-empty string when present (got number).'
    );
    expect(messageOf(journalWith([], [{ ...taken, nameTakenAtCreate: undefined }]))).toContain(
      'nameHeldBy is only valid beside nameTakenAtCreate.'
    );
    for (const misplaced of [
      { ...taken, changeType: 'UPDATE' },
      { ...taken, physicalId: 'my-named-table' },
      { ...taken, pendingCloudControlRequest: { requestToken: 'tok', abandonedAt: 1 } },
    ]) {
      expect(messageOf(journalWith([], [misplaced]))).toContain(
        'nameTakenAtCreate is only valid on a CREATE with no physicalId.'
      );
    }
  });

  // go-to-k/cdkd#8662: it makes --revert-failed re-create a gone resource, so
  // only `true` on an UPDATE; absent (an older journal) parses unchanged.
  it('accepts ownUpdateMarked: true on an UPDATE only, and parses a journal without it', () => {
    const update = { ...op, changeType: 'UPDATE', previousState: { physicalId: 'p' } };
    const parsed = (failed: unknown): unknown =>
      parseRollbackJournal(journalWith([], [failed]), 'S').segments[0]!.failedOperations![0];
    expect(parsed({ ...update, ownUpdateMarked: true })).toMatchObject({ ownUpdateMarked: true });
    expect(parsed(update)).not.toHaveProperty('ownUpdateMarked');
    for (const planted of ['yes', false, 1]) {
      expect(messageOf(journalWith([], [{ ...update, ownUpdateMarked: planted }]))).toContain(
        'ownUpdateMarked must be true when present'
      );
    }
    for (const changeType of ['CREATE', 'DELETE']) {
      expect(
        messageOf(journalWith([], [{ ...update, changeType, ownUpdateMarked: true }]))
      ).toContain('ownUpdateMarked is only valid on an UPDATE.');
    }
  });

  it('accepts acceptedWrite: true on an UPDATE only, and parses a journal without it', () => {
    const update = { ...op, changeType: 'UPDATE', previousState: { physicalId: 'p' } };
    const parsed = (failed: unknown): unknown =>
      parseRollbackJournal(journalWith([], [failed]), 'S').segments[0]!.failedOperations![0];
    expect(parsed({ ...update, acceptedWrite: true })).toMatchObject({ acceptedWrite: true });
    expect(parsed(update)).not.toHaveProperty('acceptedWrite');
    for (const planted of ['yes', false, 1]) {
      expect(messageOf(journalWith([], [{ ...update, acceptedWrite: planted }]))).toContain(
        'acceptedWrite must be true when present'
      );
    }
    for (const changeType of ['CREATE', 'DELETE']) {
      expect(
        messageOf(journalWith([], [{ ...update, changeType, acceptedWrite: true }]))
      ).toContain('acceptedWrite is only valid on an UPDATE.');
    }
  });

  it('accepts updatedViaSdk: true on an UPDATE only', () => {
    const update = { ...op, changeType: 'UPDATE', previousState: { physicalId: 'p' } };
    expect(
      parseRollbackJournal(journalWith([], [{ ...update, updatedViaSdk: true }]), 'S').segments[0]!
        .failedOperations![0]
    ).toMatchObject({ updatedViaSdk: true });
    expect(messageOf(journalWith([], [{ ...update, updatedViaSdk: 'yes' }]))).toContain(
      'updatedViaSdk must be true when present'
    );
    expect(
      messageOf(journalWith([], [{ ...update, changeType: 'CREATE', updatedViaSdk: true }]))
    ).toContain('updatedViaSdk is only valid on an UPDATE.');
  });

  it('accepts sentAsChanged as a list of names on an UPDATE only', () => {
    const update = { ...op, changeType: 'UPDATE', previousState: { physicalId: 'p' } };
    expect(
      parseRollbackJournal(journalWith([], [{ ...update, sentAsChanged: ['A'] }]), 'S').segments[0]!
        .failedOperations![0]
    ).toMatchObject({ sentAsChanged: ['A'] });
    for (const sentAsChanged of ['A', [1]]) {
      expect(messageOf(journalWith([], [{ ...update, sentAsChanged }]))).toContain(
        'sentAsChanged must be a list of strings when present'
      );
    }
    expect(
      messageOf(journalWith([], [{ ...update, changeType: 'CREATE', sentAsChanged: [] }]))
    ).toContain('sentAsChanged is only valid on an UPDATE.');
  });

  it('accepts cutOffMarks as an object on an UPDATE only', () => {
    const update = { ...op, changeType: 'UPDATE', previousState: { physicalId: 'p' } };
    const cutOffMarks = { unsettledProperties: ['Tags'] };
    expect(
      parseRollbackJournal(journalWith([], [{ ...update, cutOffMarks }]), 'S').segments[0]!
        .failedOperations![0]
    ).toMatchObject({ cutOffMarks });
    for (const bad of ['A', ['A'], null]) {
      expect(messageOf(journalWith([], [{ ...update, cutOffMarks: bad }]))).toContain(
        'cutOffMarks must be an object when present'
      );
    }
    expect(
      messageOf(journalWith([], [{ ...update, changeType: 'CREATE', cutOffMarks }]))
    ).toContain('cutOffMarks is only valid on an UPDATE.');
  });

  // go-to-k/cdkd#4604: the pair lets the classifier delete an orphan beside
  // the record it names, so a value outside the engine's shape is planted.
  it('refuses a planted replacedPhysicalId / replacedResourceType pair', () => {
    const orphan = {
      ...op,
      changeType: 'CREATE',
      physicalId: 'new',
      physicalIdRecoveredFromError: true,
      replacedPhysicalId: 'old',
      replacedResourceType: 'AWS::S3::Bucket',
    };
    expect(parseRollbackJournal(journalWith([], [orphan]), 'S').segments[0]!.failedOperations).toHaveLength(1);
    expect(
      parseRollbackJournal(journalWith([], [{ ...orphan, physicalIdRecoveredFromError: false }]), 'S')
        .segments[0]!.failedOperations
    ).toHaveLength(1);
    expect(messageOf(journalWith([], [{ ...orphan, replacedPhysicalId: 7 }]))).toContain(
      'replacedPhysicalId must be a non-empty string beside replacedResourceType (got number).'
    );
    expect(messageOf(journalWith([], [{ ...orphan, replacedPhysicalId: '' }]))).toContain(
      'replacedPhysicalId must be a non-empty string beside replacedResourceType (got string).'
    );
    expect(messageOf(journalWith([], [{ ...orphan, replacedResourceType: '' }]))).toContain(
      'replacedResourceType must be a non-empty string beside replacedPhysicalId (got string).'
    );
    expect(messageOf(journalWith([], [{ ...orphan, replacedResourceType: undefined }]))).toContain(
      'replacedResourceType must be a non-empty string beside replacedPhysicalId (got undefined).'
    );
    expect(
      messageOf(
        journalWith([], [{ ...orphan, changeType: 'UPDATE', physicalIdRecoveredFromError: undefined }])
      )
    ).toContain('replacedPhysicalId is only valid on a CREATE carrying physicalIdRecoveredFromError.');
    expect(
      messageOf(journalWith([], [{ ...orphan, physicalIdRecoveredFromError: undefined }]))
    ).toContain('replacedPhysicalId is only valid on a CREATE carrying physicalIdRecoveredFromError.');
    expect(
      parseRollbackJournal(journalWith([], [{ ...orphan, replacedResourceDeleted: true }]), 'S')
        .segments[0]!.failedOperations
    ).toHaveLength(1);
    expect(messageOf(journalWith([], [{ ...orphan, replacedResourceDeleted: false }]))).toContain(
      'replacedResourceDeleted must be true when present (got boolean).'
    );
    const { replacedPhysicalId: _id, replacedResourceType: _type, ...plain } = orphan;
    expect(messageOf(journalWith([], [{ ...plain, replacedResourceDeleted: true }]))).toContain(
      'replacedResourceDeleted is only valid beside replacedPhysicalId.'
    );
    expect(messageOf(journalWith([], [{ ...orphan, replacedPhysicalId: 'new' }]))).toContain(
      "replacedPhysicalId must differ from the op's own physicalId."
    );
  });

  // go-to-k/cdkd#4655: compared with the live identity before a settle's delete.
  it('accepts a createdResourceIdentity string beside the proof and refuses any other shape', () => {
    const orphan = {
      ...op,
      changeType: 'CREATE',
      physicalId: 'stream',
      physicalIdRecoveredFromError: true,
      createdResourceIdentity: 'arn:aws:kinesis:us-east-1:1:stream/stream@1',
    };
    const parsed = parseRollbackJournal(journalWith([], [orphan]), 'S').segments[0]!.failedOperations!;
    expect(parsed[0]!.createdResourceIdentity).toBe('arn:aws:kinesis:us-east-1:1:stream/stream@1');
    expect(
      parseRollbackJournal(journalWith([], [{ ...orphan, physicalIdRecoveredFromError: false }]), 'S')
        .segments[0]!.failedOperations
    ).toHaveLength(1);
    expect(messageOf(journalWith([], [{ ...orphan, createdResourceIdentity: 7 }]))).toContain(
      'createdResourceIdentity must be a non-empty string when present (got number).'
    );
    expect(messageOf(journalWith([], [{ ...orphan, createdResourceIdentity: '' }]))).toContain(
      'createdResourceIdentity must be a non-empty string when present (got string).'
    );
    expect(
      messageOf(journalWith([], [{ ...orphan, physicalIdRecoveredFromError: undefined }]))
    ).toContain('createdResourceIdentity is only valid on a CREATE carrying physicalIdRecoveredFromError.');
  });

  // go-to-k/cdkd#4604: it turns the failed UPDATE's force-revert off.
  it('refuses a planted replacementOrphaned', () => {
    const update = { ...op, changeType: 'UPDATE', replacementOrphaned: 'delete-first' };
    expect(parseRollbackJournal(journalWith([], [update]), 'S').segments[0]!.failedOperations).toHaveLength(1);
    expect(messageOf(journalWith([], [{ ...update, replacementOrphaned: 'yes' }]))).toContain(
      'replacementOrphaned must be create-first or delete-first when present (got string).'
    );
    expect(messageOf(journalWith([], [{ ...update, changeType: 'CREATE' }]))).toContain(
      'replacementOrphaned is only valid on an UPDATE.'
    );
  });

  // go-to-k/cdkd#4615: it picks the in-place revert arm.
  it('refuses a nothingSent other than true', () => {
    expect(messageOf(journalWith([{ ...op, changeType: 'UPDATE', nothingSent: false }]))).toContain(
      'nothingSent must be true when present'
    );
    expect(
      parseRollbackJournal(journalWith([{ ...op, changeType: 'UPDATE', nothingSent: true }]), 'S')
        .segments[0]!.operations[0]
    ).toMatchObject({ nothingSent: true });
  });

  it('refuses a non-boolean wasReplaced', () => {
    expect(messageOf(journalWith([{ ...op, changeType: 'UPDATE', wasReplaced: 'false' }]))).toContain(
      'wasReplaced must be a boolean when present (got string).'
    );
    expect(
      parseRollbackJournal(journalWith([{ ...op, changeType: 'UPDATE', wasReplaced: false }]), 'S')
        .segments[0]!.operations[0]
    ).toMatchObject({ wasReplaced: false });
  });

  // go-to-k/cdkd#6120: it picks the in-place revert arm over the re-create.
  it('refuses an oldPhysicalIdLeftForCleanup other than true', () => {
    expect(
      messageOf(journalWith([{ ...op, changeType: 'UPDATE', oldPhysicalIdLeftForCleanup: false }]))
    ).toContain('oldPhysicalIdLeftForCleanup must be true when present (got boolean).');
    expect(
      parseRollbackJournal(
        journalWith([{ ...op, changeType: 'UPDATE', oldPhysicalIdLeftForCleanup: true }]),
        'S'
      ).segments[0]!.operations[0]
    ).toMatchObject({ oldPhysicalIdLeftForCleanup: true });
  });

  it('refuses an oldPhysicalIdDeleteSent other than true', () => {
    expect(
      messageOf(journalWith([{ ...op, changeType: 'UPDATE', oldPhysicalIdDeleteSent: false }]))
    ).toContain('oldPhysicalIdDeleteSent must be true when present (got boolean).');
    expect(
      parseRollbackJournal(
        journalWith([{ ...op, changeType: 'UPDATE', oldPhysicalIdDeleteSent: true }]),
        'S'
      ).segments[0]!.operations[0]
    ).toMatchObject({ oldPhysicalIdDeleteSent: true });
  });

  // go-to-k/cdkd#4690: a truthy non-boolean would delete the live new resource
  // before the re-create.
  it('refuses a non-boolean oldDeletedBeforeCreate', () => {
    expect(
      messageOf(journalWith([{ ...op, changeType: 'UPDATE', oldDeletedBeforeCreate: 'no' }]))
    ).toContain('oldDeletedBeforeCreate must be a boolean when present (got string).');
    expect(
      parseRollbackJournal(
        journalWith([{ ...op, changeType: 'UPDATE', oldDeletedBeforeCreate: true }]),
        'S'
      ).segments[0]!.operations[0]
    ).toMatchObject({ oldDeletedBeforeCreate: true });
  });

  // go-to-k/cdkd#9625: a rollback tags its re-create with it and later trusts the tag as proof.
  it('takes a recreateToken only as a non-empty string', () => {
    const failed = (recreateToken: unknown): string =>
      JSON.stringify({
        journalVersion: 1,
        stackName: 'S',
        region: 'us-east-1',
        segments: [
          {
            timestamp: 1,
            operations: [],
            failedOperations: [
              { ...op, changeType: 'UPDATE', oldDeletedBeforeCreate: true, recreateToken },
            ],
          },
        ],
      });
    for (const bad of ['', null, 0, true, {}, ['t']]) {
      expect(() => parseRollbackJournal(failed(bad), 'S')).toThrow(/recreateToken/);
    }
    expect(parseRollbackJournal(failed('t'), 'S').segments[0]!.failedOperations![0]).toMatchObject({
      recreateToken: 't',
    });
    expect(() => parseRollbackJournal(failed(undefined), 'S')).not.toThrow();
  });

  // go-to-k/cdkd#2631: it sends the replay to an AWS read of the old resource.
  // go-to-k/cdkd#6374 adds `'deferred'`: a delete left for the cleanup phase.
  it('refuses an oldResourceMaySurvive outside its three verdicts', () => {
    for (const planted of ['yes', true, 'Deferred']) {
      expect(
        messageOf(journalWith([{ ...op, changeType: 'UPDATE', oldResourceMaySurvive: planted }]))
      ).toContain('oldResourceMaySurvive must be kept, unconfirmed or deferred when present');
    }
    for (const verdict of ['kept', 'unconfirmed', 'deferred']) {
      expect(
        parseRollbackJournal(
          journalWith([{ ...op, changeType: 'UPDATE', oldResourceMaySurvive: verdict }]),
          'S'
        ).segments[0]!.operations[0]
      ).toMatchObject({ oldResourceMaySurvive: verdict });
    }
  });

  // go-to-k/cdkd#6621: the generation a re-adopt must find; absent is valid.
  it('round-trips an oldResourceIdentity and refuses a non-string or empty one', () => {
    const identity = 'us-east-1|2026-11-01T01:02:03.000Z';
    const deferred = { ...op, changeType: 'UPDATE', oldResourceMaySurvive: 'deferred' };
    expect(
      parseRollbackJournal(journalWith([{ ...deferred, oldResourceIdentity: identity }]), 'S')
        .segments[0]!.operations[0]
    ).toMatchObject({ oldResourceIdentity: identity });
    expect(
      parseRollbackJournal(journalWith([deferred]), 'S').segments[0]!.operations[0]
    ).not.toHaveProperty('oldResourceIdentity');
    for (const planted of [42, '', { at: 1 }]) {
      expect(messageOf(journalWith([{ ...deferred, oldResourceIdentity: planted }]))).toContain(
        'oldResourceIdentity must be a non-empty string when present'
      );
    }
  });

  it('TOLERATES what the state boundary tolerates: an absent nested field, and any provisionedBy', () => {
    // `previousState` is forwarded verbatim from the state record, which
    // `parseStateBody` deliberately does not validate (`s3-state-backend.ts`,
    // the placement decision go-to-k/cdkd#2947 recorded and go-to-k/cdkd#3018
    // owns the consequences of). Requiring PRESENCE here, or refusing the
    // `provisionedBy` enum, would refuse a journal cdkd itself wrote from a
    // record the read boundary accepts. An unrecognised `provisionedBy`
    // routes to the SDK provider (`=== 'cc-api'` is the only test any
    // consumer makes) and is then written into state.json BY the rollback --
    // not, as an earlier draft of this comment said, "already held" there.
    // Nothing throws and nothing is mis-provisioned.
    const parsed = parseRollbackJournal(
      journalWith([
        { ...op, previousState: {} },
        { ...op, previousState: { physicalId: 'p' } },
        { ...op, provisionedBy: 'not-a-route' },
        { ...op, provisionedBy: 7 },
        // The sibling fields no check names. `updateReplacePolicy` is read at
        // `rollback-executor/plan.ts`'s `?? prev.updateReplacePolicy === 'Retain'`,
        // so a future tightening there would be silent without this row.
        { ...op, previousState: { updateReplacePolicy: 9, attributes: 'x' } },
      ]),
      'S'
    );
    const ops = parsed.segments[0]!.operations as unknown as Record<string, unknown>[];
    expect(ops).toHaveLength(5);
    // FORWARDED verbatim, not merely accepted. This pins a DECISION -- the
    // parser is a validator, not a normaliser -- rather than the tolerance
    // argument, which is about lockout and which normalising would not
    // break. Keeping it honest about what it costs: today a journal's
    // `provisionedBy` WINS over the state record's at
    // `rollback-executor/replay-failed.ts`'s `op.provisionedBy ?? current.provisionedBy`,
    // so a planted value beats a `cc-api` record and routes to the SDK. A
    // later change that wants to normalise here must decide that precedence
    // at the same time, which is exactly why this is pinned rather than left
    // to be discovered.
    expect(ops.map((o) => o['provisionedBy'])).toEqual([
      undefined,
      undefined,
      'not-a-route',
      7,
      undefined,
    ]);
    expect(ops[0]!['previousState']).toEqual({});
    expect(ops[1]!['previousState']).toEqual({ physicalId: 'p' });
    expect(ops[4]!['previousState']).toEqual({ updateReplacePolicy: 9, attributes: 'x' });
  });

  it('refuses a segment that is not an object and an operations that is not an array', () => {
    const seg = (segments: unknown): string =>
      JSON.stringify({ journalVersion: 1, stackName: 'S', region: 'us-east-1', segments });
    expect(messageOf(seg([7]))).toContain('segments[0] must be an object (got number).');
    expect(messageOf(seg([{ timestamp: 1, reason: 'interrupted', initialDeploy: false }]))).toContain(
      'segments[0].operations must be an array (got undefined).'
    );
    expect(messageOf(seg([{ timestamp: 1, operations: { length: 1 } }]))).toContain(
      'segments[0].operations must be an array (got object).'
    );
  });

  it('never carries the planted value into the message', () => {
    // Not "sanitized": ABSENT. A logicalId that is a number carrying a forged
    // line in its string form (an object with a hostile `toString` cannot even
    // be stringified) -- the message names the index and `number`, nothing
    // else, so there is no rendering step to get wrong.
    const message = messageOf(journalWith([{ ...op, logicalId: 424242 }]));
    expect(message).not.toContain('424242');
    expect(message).toMatch(/\(got number\)\. Remove the stack's rollback-journal\.json/);
  });

  it('is refused BEFORE the executor could key a lookup on it -- the same body a round-5 review planted', () => {
    // `{"toString": null}` used to escape as `TypeError: Cannot convert object
    // to primitive value` from the first `stateResources[op.logicalId]`, after
    // the lock was taken. The parser now refuses it with its own wording.
    const body = journalWith([{ ...op, logicalId: { toString: null } }]);
    expect(() => parseRollbackJournal(body, 'S')).toThrow(/is malformed: segments\[0\]\.operations\[0\]\.logicalId/);
  });
});

describe('parseRollbackJournal — the nested-child fields (issue #3754)', () => {
  const body = (segment: Record<string, unknown>): string =>
    JSON.stringify({
      journalVersion: ROLLBACK_JOURNAL_VERSION,
      stackName: 'P~C',
      region: 'us-east-1',
      segments: [{ timestamp: 0, reason: 'nested-pending-parent', initialDeploy: false, operations: [], ...segment }],
    });

  it('round-trips a pending segment with its previous outputs', () => {
    const segment = {
      runId: 'r',
      previousOutputs: { outputs: { Url: 'u' }, exportNames: ['E'] },
    };
    expect(parseRollbackJournal(body(segment), 'P~C').segments[0]).toMatchObject(segment);
  });

  // go-to-k/cdkd#7746: the ids a popped newer segment's replay moved.
  it('round-trips restoredMoves whose ids read as constructor / prototype', () => {
    const restoredMoves = { constructor: { prototype: 'r0-bprime' } };
    expect(parseRollbackJournal(body({ restoredMoves }), 'S').segments[0]).toMatchObject({ restoredMoves });
  });

  it('round-trips regeneratedSecrets and refuses another shape', () => {
    const regeneratedSecrets = ['s'];
    expect(parseRollbackJournal(body({ regeneratedSecrets }), 'S').segments[0]).toMatchObject({
      regeneratedSecrets,
    });
    expect(() => parseRollbackJournal(body({ regeneratedSecrets: 's' }), 'S')).toThrow(
      /regeneratedSecrets must be an array/
    );
  });

  it('round-trips restoredMoves', () => {
    const restoredMoves = { R0: { 'r0-b': 'r0-bprime' } };
    expect(parseRollbackJournal(body({ restoredMoves }), 'S').segments[0]).toMatchObject({ restoredMoves });
  });

  it.each([
    ['an array', [['r0-b', 'r0-bprime']]],
    ['a non-string target', { R0: { 'r0-b': 7 } }],
    ['an empty target', { R0: { 'r0-b': '' } }],
    ['an empty source', { R0: { '': 'r0-bprime' } }],
    ['a __proto__ source', JSON.parse('{"R0":{"__proto__":"x"}}')],
  ])('refuses restoredMoves as %s, which would move a reader onto a wrong id', (_what, value) => {
    expect(() => parseRollbackJournal(body({ restoredMoves: value }), 'S')).toThrow(
      /segments\[0\]\.restoredMoves must map logical ids/
    );
    // go-to-k/cdkd#9446: re-create evidence is read the same way.
    expect(() => parseRollbackJournal(body({ recreatedCopies: value }), 'S')).toThrow(
      /segments\[0\]\.recreatedCopies must map logical ids/
    );
  });

  it('round-trips heldCopies and refuses another shape (#9446)', () => {
    const heldCopies = { R0: ['r0-b'] };
    expect(parseRollbackJournal(body({ heldCopies }), 'S').segments[0]).toMatchObject({ heldCopies });
    for (const bad of [['r0-b'], { R0: 'r0-b' }, { R0: [''] }, JSON.parse('{"__proto__":["x"]}')]) {
      expect(() => parseRollbackJournal(body({ heldCopies: bad }), 'S')).toThrow(
        /segments\[0\]\.heldCopies must map logical ids to arrays of physical ids/
      );
      expect(() => parseRollbackJournal(body({ leftCopies: bad }), 'S')).toThrow(
        /segments\[0\]\.leftCopies must map logical ids to arrays of physical ids/
      );
    }
    expect(parseRollbackJournal(body({ leftCopies: {} }), 'S').segments[0]).toMatchObject({ leftCopies: {} });
  });

  it('round-trips recreatedCopies', () => {
    const recreatedCopies = { R0: { 'r0-b': 'r0-bprime' } };
    expect(parseRollbackJournal(body({ recreatedCopies }), 'S').segments[0]).toMatchObject({
      recreatedCopies,
    });
  });

  // go-to-k/cdkd#4402: the ids a removed newer segment superseded.
  it('round-trips supersededLogicalIds', () => {
    expect(
      parseRollbackJournal(body({ supersededLogicalIds: ['Rule', 'Other'] }), 'S').segments[0]
    ).toMatchObject({ supersededLogicalIds: ['Rule', 'Other'] });
  });

  it.each([
    ['a string', 'Rule'],
    ['an array holding a non-string', ['Rule', 7]],
  ])('refuses supersededLogicalIds as %s, which would silently supersede nothing', (_what, value) => {
    expect(() => parseRollbackJournal(body({ supersededLogicalIds: value }), 'S')).toThrow(
      /segments\[0\]\.supersededLogicalIds must be an array of strings when present/
    );
  });

  // go-to-k/cdkd#9838: the newer failed updates a rollback left as AWS holds them.
  it('round-trips leftAttempts', () => {
    const leftAttempts = [
      { logicalId: 'Q', physicalId: 'q-1', resourceType: 'AWS::SQS::Queue', provisionedBy: 'sdk', keys: ['V'], reads: ['R'] },
      { logicalId: 'T', physicalId: 't-1', resourceType: 'AWS::SNS::Topic', keys: '*', reads: '*' },
    ];
    expect(parseRollbackJournal(body({ leftAttempts }), 'S').segments[0]).toMatchObject({ leftAttempts });
  });

  it.each([
    ['an object', { logicalId: 'Q' }],
    ['an entry without a physical id', [{ logicalId: 'Q', resourceType: 'T', keys: '*', reads: '*' }]],
    ['an entry with an empty logical id', [{ logicalId: '', physicalId: 'q', resourceType: 'T', keys: '*', reads: '*' }]],
    ['keys as a string other than *', [{ logicalId: 'Q', physicalId: 'q', resourceType: 'T', keys: 'V', reads: '*' }]],
    ['reads holding a non-string', [{ logicalId: 'Q', physicalId: 'q', resourceType: 'T', keys: ['V'], reads: [7] }]],
    ['keys missing', [{ logicalId: 'Q', physicalId: 'q', resourceType: 'T', reads: '*' }]],
  ])('refuses leftAttempts as %s, which would guard nothing', (_what, value) => {
    expect(() => parseRollbackJournal(body({ leftAttempts: value }), 'S')).toThrow(
      /segments\[0\]\.leftAttempts must be an array of/
    );
  });

  // go-to-k/cdkd#4523: the resources `cdkd import` adopted after the segment.
  it('round-trips importedResources', () => {
    const marks = [{ logicalId: 'Bucket', physicalId: 'my-bucket', resourceType: 'AWS::S3::Bucket' }];
    expect(
      parseRollbackJournal(body({ importedResources: marks }), 'S').segments[0]
    ).toMatchObject({ importedResources: marks });
  });

  it.each([
    ['a string', 'Bucket'],
    ['an array holding a bare id', ['Bucket']],
    ['a mark without a physical id', [{ logicalId: 'Bucket', resourceType: 'T' }]],
    ['a mark with a non-string physical id', [{ logicalId: 'Bucket', physicalId: 7, resourceType: 'T' }]],
    ['a mark without a resource type', [{ logicalId: 'Bucket', physicalId: 'b' }]],
  ])('refuses importedResources as %s, which would leave nothing alone', (_what, value) => {
    expect(() => parseRollbackJournal(body({ importedResources: value }), 'S')).toThrow(
      /segments\[0\]\.importedResources must be an array of \{ logicalId, physicalId, resourceType \} strings when present/
    );
  });

  it('splitImportedOps: adopted = same logical id, physical id AND type; any other op of a marked id is displaced', () => {
    const T1 = 'AWS::Old::Type';
    const T2 = 'AWS::New::Type';
    const ops = [
      { logicalId: 'A', physicalId: 'a', resourceType: T2 },
      { logicalId: 'B', physicalId: 'b', resourceType: T2 },
      // Same logical id, another physical resource: displaced.
      { logicalId: 'B', physicalId: 'b-old', resourceType: T2 },
      // Same logical AND physical id, the OLD type of a Type change: displaced.
      { logicalId: 'B', physicalId: 'b', resourceType: T1 },
      // No physical id recorded (a failed create): displaced too.
      { logicalId: 'B', resourceType: T2 },
    ];
    const segment = { importedResources: [{ logicalId: 'B', physicalId: 'b', resourceType: T2 }] };
    expect(splitImportedOps(ops, segment)).toEqual({
      replay: [ops[0]],
      imported: [ops[1]],
      displaced: [ops[2], ops[3], ops[4]],
    });
    // `--orphan B` keeps every op of B in the replay.
    expect(splitImportedOps(ops, segment, new Set(['B'])).replay).toEqual(ops);
    expect(splitImportedOps(ops, {})).toEqual({ replay: ops, imported: [], displaced: [] });
  });

  it('isMarkFor reads a DELETE by its previous record, and a replacement only by its OWN resource', () => {
    const mark = { logicalId: 'B', physicalId: 'b', resourceType: 'T' };
    // A DELETE carries no physicalId: its identity is the record it removed.
    expect(isMarkFor(mark, { logicalId: 'B', resourceType: 'T', changeType: 'DELETE', previousState: { physicalId: 'b' } })).toBe(true);
    expect(isMarkFor(mark, { logicalId: 'B', resourceType: 'T', changeType: 'DELETE', previousState: { physicalId: 'x' } })).toBe(false);
    // Only a DELETE falls back to the previous record for its OWN id.
    expect(isMarkFor(mark, { logicalId: 'B', resourceType: 'T', changeType: 'CREATE', previousState: { physicalId: 'b' } })).toBe(false);
    // A replacement UPDATE is its NEW resource only: the old one is not adopted.
    const replacement = { logicalId: 'B', resourceType: 'T', changeType: 'UPDATE', physicalId: 'new', previousState: { physicalId: 'b' } };
    expect(isMarkFor(mark, replacement)).toBe(false);
    expect(isMarkFor({ ...mark, physicalId: 'new' }, replacement)).toBe(true);
  });

  it('retainedOldPhysicalId names a replacement\'s kept OLD resource only', () => {
    const replacement = { logicalId: 'B', resourceType: 'T', changeType: 'UPDATE', physicalId: 'new', previousState: { physicalId: 'old' } };
    expect(retainedOldPhysicalId({ ...replacement, oldResourceRetained: true })).toBe('old');
    expect(retainedOldPhysicalId({ ...replacement, oldResourceRetained: false })).toBeUndefined();
    // go-to-k/cdkd#2631: a delete the deploy did not confirm may have kept it.
    expect(
      retainedOldPhysicalId({ ...replacement, oldResourceRetained: false, oldResourceMaySurvive: 'unconfirmed' })
    ).toBe('old');
    // X3: an explicit verdict wins over any recorded policy (`??`, never `||`).
    expect(
      retainedOldPhysicalId({ ...replacement, oldResourceRetained: false, previousState: { physicalId: 'old', updateReplacePolicy: 'Retain' } } as never)
    ).toBeUndefined();
    // X2: NO verdict (a failed op, or a journal that predates it) counts as
    // kept, whatever the stale policy read says — warn, never adopt silently.
    expect(retainedOldPhysicalId(replacement)).toBe('old');
    expect(retainedOldPhysicalId({ ...replacement, previousState: { physicalId: 'old', updateReplacePolicy: 'Delete' } } as never)).toBe('old');
    // In place (same id), or not an UPDATE: nothing kept.
    expect(retainedOldPhysicalId({ ...replacement, physicalId: 'old', oldResourceRetained: true })).toBeUndefined();
    expect(retainedOldPhysicalId({ ...replacement, changeType: 'CREATE', oldResourceRetained: true })).toBeUndefined();
    // X1: a Type change that KEPT its name-based id is still a distinct old
    // resource (the old type's), via the stamped type or the recorded one.
    const typeChange = { ...replacement, physicalId: 'old', resourceType: 'New' };
    expect(retainedOldPhysicalId({ ...typeChange, previousResourceType: 'Old', oldResourceRetained: true })).toBe('old');
    expect(retainedOldPhysicalId({ ...typeChange, previousState: { physicalId: 'old', resourceType: 'Old' }, oldResourceRetained: true })).toBe('old');
    expect(retainedOldPhysicalId({ ...typeChange, previousResourceType: 'Old', oldResourceRetained: false })).toBeUndefined();
    // Same id AND same type: in place, nothing kept.
    expect(retainedOldPhysicalId({ ...typeChange, resourceType: 'T', previousResourceType: 'T', oldResourceRetained: true })).toBeUndefined();
  });

  it('refuses a non-string runId, which a nested revert selects segments by', () => {
    expect(() => parseRollbackJournal(body({ runId: 7 }), 'P~C')).toThrow(
      /segments\[0\]\.runId must be a string when present \(got number\)/
    );
  });

  // Issue #4018: the flag picks the name a re-create SENDS, so a truthy
  // non-boolean (the string "false") must never reach `withSkipPrefix`.
  it('round-trips a boolean skipPrefix, and refuses any other type', () => {
    expect(parseRollbackJournal(body({ skipPrefix: false }), 'P~C').segments[0]?.skipPrefix).toBe(false);
    expect(parseRollbackJournal(body({ skipPrefix: true }), 'P~C').segments[0]?.skipPrefix).toBe(true);
    expect(parseRollbackJournal(body({}), 'P~C').segments[0]?.skipPrefix).toBeUndefined();
    expect(() => parseRollbackJournal(body({ skipPrefix: 'false' }), 'P~C')).toThrow(
      /segments\[0\]\.skipPrefix must be a boolean when present \(got string\)/
    );
    expect(() => parseRollbackJournal(body({ skipPrefix: 1 }), 'P~C')).toThrow(
      /segments\[0\]\.skipPrefix must be a boolean when present \(got number\)/
    );
    expect(() => parseRollbackJournal(body({ skipPrefix: null }), 'P~C')).toThrow(
      /segments\[0\]\.skipPrefix must be a boolean when present \(got null\)/
    );
  });

  it.each(['previousDependencies', 'templateDependencies'])(
    'round-trips %s, and refuses anything but logical ids to string arrays (go-to-k/cdkd#6314)',
    (field) => {
      const lists = { A: ['B'], C: [] };
      expect(parseRollbackJournal(body({ [field]: lists }), 'P~C').segments[0]).toMatchObject({
        [field]: lists,
      });
      for (const bad of [['A'], 'x', null, { A: 'B' }, { A: [1] }]) {
        expect(() => parseRollbackJournal(body({ [field]: bad }), 'P~C')).toThrow(
          new RegExp(`segments\\[0\\]\\.${field} must map logical ids to string arrays when present`)
        );
      }
    }
  );

  it('round-trips previousNestedStackTags, and refuses anything but rows to string maps (go-to-k/cdkd#9538)', () => {
    for (const tags of [{}, { D: { team: 'a' } }, { D: {} }]) {
      expect(
        parseRollbackJournal(body({ previousNestedStackTags: tags }), 'P~C').segments[0]
      ).toMatchObject({ previousNestedStackTags: tags });
    }
    expect(parseRollbackJournal(body({}), 'P~C').segments[0]).not.toHaveProperty(
      'previousNestedStackTags'
    );
    for (const bad of ['x', null, [], { D: 'a' }, { D: null }, { D: [] }, { D: { team: 1 } }]) {
      expect(() => parseRollbackJournal(body({ previousNestedStackTags: bad }), 'P~C')).toThrow(
        /segments\[0\]\.previousNestedStackTags must map logical ids to string maps when present/
      );
    }
  });

  it('round-trips previousConditionVerdicts, and refuses anything but names to { verdict, fingerprint } (go-to-k/cdkd#9538)', () => {
    const verdicts = { A: { verdict: true, fingerprint: 'sha256:x' } };
    expect(
      parseRollbackJournal(body({ previousConditionVerdicts: verdicts }), 'P~C').segments[0]
    ).toMatchObject({ previousConditionVerdicts: verdicts });
    for (const bad of ['x', null, [], { A: true }, { A: { verdict: 'yes', fingerprint: 'f' } }, { A: { verdict: true } }]) {
      expect(() => parseRollbackJournal(body({ previousConditionVerdicts: bad }), 'P~C')).toThrow(
        /segments\[0\]\.previousConditionVerdicts must map condition names to \{ verdict, fingerprint \} when present/
      );
    }
  });

  it('round-trips previousCrossStackReads, and refuses a non-object or a non-array list', () => {
    const reads = { imports: [{ exportName: 'E' }], outputReads: [] };
    expect(
      parseRollbackJournal(body({ previousCrossStackReads: reads }), 'P~C').segments[0]
    ).toMatchObject({ previousCrossStackReads: reads });
    expect(() => parseRollbackJournal(body({ previousCrossStackReads: 'x' }), 'P~C')).toThrow(
      /previousCrossStackReads must be an object \(got string\)/
    );
    expect(() =>
      parseRollbackJournal(body({ previousCrossStackReads: { imports: {} } }), 'P~C')
    ).toThrow(/previousCrossStackReads\.imports must be an array when present \(got object\)/);
    expect(() =>
      parseRollbackJournal(body({ previousCrossStackReads: { outputReads: 1 } }), 'P~C')
    ).toThrow(/previousCrossStackReads\.outputReads must be an array when present/);
    expect(() =>
      parseRollbackJournal(body({ previousCrossStackReads: { imports: [null] } }), 'P~C')
    ).toThrow(/previousCrossStackReads\.imports\[0\] must be an object \(got null\)/);
    expect(() =>
      parseRollbackJournal(
        body({ previousCrossStackReads: { outputReads: [{ sourceRegion: 7 }] } }),
        'P~C'
      )
    ).toThrow(/outputReads\[0\]\.sourceRegion must be a string when present \(got number\)/);
  });

  it('refuses previousOutputs whose outputs is not an object, and a non-string exportNames', () => {
    expect(() => parseRollbackJournal(body({ previousOutputs: { outputs: 'x' } }), 'P~C')).toThrow(
      /previousOutputs\.outputs must be an object \(got string\)/
    );
    expect(() => parseRollbackJournal(body({ previousOutputs: [] }), 'P~C')).toThrow(
      /previousOutputs\.outputs must be an object \(got undefined\)/
    );
    expect(() =>
      parseRollbackJournal(body({ previousOutputs: { outputs: {}, exportNames: [1] } }), 'P~C')
    ).toThrow(/previousOutputs\.exportNames must be a string array/);
  });
});
