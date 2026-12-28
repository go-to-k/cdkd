/**
 * go-to-k/cdkd#9464: `destroyUnsettled.markedAt` stamps each suspect with when a delete of it was
 * last sent, and a `cdkd rollback` re-run settles a restored copy only when that stamp predates the
 * journal segment. One table drives every marker writer over every prior shape, read back by every
 * reader; a fence over `src/` makes a new marker writer name how it stamps.
 */
import { describe, it, expect } from 'vite-plus/test';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript-v6';
import {
  destroySuspectsOf,
  markedAtOf,
  markedNoLaterThan,
  markerAfterRemovals,
  markerWithRemovals,
  markerWithout,
} from '../../../src/state/destroy-unsettled.js';
import { destroyMarkerNow } from '../../../src/cli/commands/destroy-runner/unsettled-marker.js';
import {
  DESTROY_SETTLE_WINDOW_MS,
  reconcileDestroyUnsettled,
} from '../../../src/deployment/deploy-engine/deploy-flow/destroy-unsettled.js';
import type { StackState } from '../../../src/types/state.js';

type Marker = StackState['destroyUnsettled'];

/** The segment was written at 2; the prior deploy marked at 1; this writer runs at 4. */
const SEGMENT = 2;
const NOW = 4;

const bad = (value: unknown): number => value as number;

/** Prior shapes over suspects A (held) and X (deleted again by some writers), with the stamps each holds as read: written out by hand. */
const SHAPES: Record<string, { marker: Marker; valid: Record<string, number> }> = {
  absent: { marker: undefined, valid: {} },
  'no markedAt': { marker: { since: 1, inFlight: ['A', 'X'], by: 'deploy' }, valid: {} },
  'partial markedAt': {
    marker: { since: 1, inFlight: ['A', 'X'], by: 'deploy', markedAt: { A: 1 } },
    valid: { A: 1 },
  },
  'full markedAt': {
    marker: { since: 1, inFlight: ['A', 'X'], by: 'deploy', markedAt: { A: 1, X: 1 } },
    valid: { A: 1, X: 1 },
  },
  'stale id': {
    marker: { since: 1, inFlight: ['A'], by: 'deploy', markedAt: { A: 1, Gone: 1 } },
    valid: { A: 1 },
  },
  'NaN and a string': {
    marker: { since: 1, inFlight: ['A', 'X'], by: 'deploy', markedAt: { A: bad('x'), X: Number.NaN } },
    valid: {},
  },
  'null and a numeric string': {
    marker: { since: 1, inFlight: ['A', 'X'], by: 'deploy', markedAt: { A: bad(null), X: bad('1') } },
    valid: {},
  },
  'negative and fractional': {
    marker: { since: 1, inFlight: ['A', 'X'], by: 'deploy', markedAt: { A: -1, X: 1.5 } },
    valid: {},
  },
  'markedAt not an object': {
    marker: { since: 1, inFlight: ['A', 'X'], by: 'deploy', markedAt: bad([1]) as never },
    valid: {},
  },
  'all suspect': { marker: { since: 1 }, valid: {} },
  'prototype-named ids, unstamped': {
    marker: { since: 1, inFlight: ['__proto__', 'constructor', 'toString'], by: 'deploy' },
    valid: {},
  },
  'prototype-named ids, stamped': {
    marker: {
      since: 1,
      inFlight: ['__proto__', 'constructor', 'toString'],
      by: 'deploy',
      markedAt: JSON.parse('{"__proto__":1,"constructor":1,"toString":1}') as Record<string, number>,
    },
    valid: JSON.parse('{"__proto__":1,"constructor":1,"toString":1}') as Record<string, number>,
  },
};

/** Built from JSON: a `__proto__` key in a literal would set the prototype instead. */
const resources = JSON.parse('{"A":{},"X":{},"__proto__":{},"constructor":{},"toString":{}}') as Record<
  string,
  unknown
>;

const PROTO = ['__proto__', 'constructor', 'toString'];
const ALL_FIVE = ['A', 'X', ...PROTO];
/** The ids each writer leaves named, per prior shape: written out by hand. */
const EXPECTED_IDS: Record<string, Record<string, string[] | 'all'>> = {
  markerWithRemovals: {
    absent: ['X'],
    'stale id': ['A', 'X'],
    'all suspect': 'all',
    'prototype-named ids, unstamped': ['X', ...PROTO],
    'prototype-named ids, stamped': ['X', ...PROTO],
  },
  'markerAfterRemovals X': {
    absent: ['X'],
    'stale id': ['A', 'X'],
    'all suspect': 'all',
    'prototype-named ids, unstamped': ['X', ...PROTO],
    'prototype-named ids, stamped': ['X', ...PROTO],
  },
  'markerAfterRemovals none': {
    absent: [],
    'stale id': ['A'],
    'all suspect': 'all',
    'prototype-named ids, unstamped': PROTO,
    'prototype-named ids, stamped': PROTO,
  },
  markerWithout: {
    absent: [],
    'stale id': ['A'],
    'all suspect': 'all',
    'prototype-named ids, unstamped': PROTO,
    'prototype-named ids, stamped': PROTO,
  },
  destroyMarkerNow: {
    absent: ['X'],
    'stale id': ['A', 'X'],
    'all suspect': ALL_FIVE,
    'prototype-named ids, unstamped': ['X', ...PROTO],
    'prototype-named ids, stamped': ['X', ...PROTO],
  },
};
/** Every other shape names A and X. */
const AX_IDS: Record<string, string[]> = {
  markerWithRemovals: ['A', 'X'],
  'markerAfterRemovals X': ['A', 'X'],
  'markerAfterRemovals none': ['A', 'X'],
  markerWithout: ['A'],
  destroyMarkerNow: ['A', 'X'],
};

/** Each writer, and the ids it sends a delete for (stamped `NOW`). */
const WRITERS: Record<string, { key: string; write: (prior: Marker) => Marker; sends: string[] }> = {
  'removal start / replacement / rollback mark (markerWithRemovals)': {
    key: 'markerWithRemovals',
    write: (prior) => markerWithRemovals(prior, ['X'], NOW) ?? prior,
    sends: ['X'],
  },
  'removal end or force-quit flush, X deleted again (markerAfterRemovals)': {
    key: 'markerAfterRemovals X',
    write: (prior) => markerAfterRemovals(prior, ['X'], resources, NOW),
    sends: ['X'],
  },
  'removal end with nothing still deleting (markerAfterRemovals)': {
    key: 'markerAfterRemovals none',
    write: (prior) => markerAfterRemovals(prior, [], resources, NOW),
    sends: [],
  },
  'a settle or a rollback re-create (markerWithout)': {
    key: 'markerWithout',
    write: (prior) => markerWithout(prior, ['X']),
    sends: [],
  },
  'destroy interrupted with only X deleting (destroyMarkerNow)': {
    key: 'destroyMarkerNow',
    write: (prior) =>
      destroyMarkerNow(
        NOW,
        destroySuspectsOf(prior === undefined ? {} : { destroyUnsettled: prior }),
        resources as never,
        { inFlight: new Set(['X']), settled: new Set(), notGone: new Set() },
        markedAtOf(prior)
      ),
    sends: ['X'],
  },
};

function namedIds(marker: Marker): string[] | 'all' {
  if (marker === undefined) return [];
  const ids = (marker as { inFlight?: unknown }).inFlight;
  return Array.isArray(ids) ? (ids as string[]) : 'all';
}

describe('every marker writer over every prior shape (#9464)', () => {
  for (const [writerName, writer] of Object.entries(WRITERS)) {
    for (const [shapeName, shape] of Object.entries(SHAPES)) {
      it(`${writerName} over ${shapeName}`, () => {
        const after = writer.write(structuredClone(shape.marker));
        const ids = namedIds(after);
        const handIds = EXPECTED_IDS[writer.key]![shapeName] ?? AX_IDS[writer.key]!;
        expect(ids).toEqual(handIds);
        const expected: Record<string, number> = Object.create(null) as Record<string, number>;
        if (handIds !== 'all') {
          for (const id of handIds) {
            if (writer.sends.includes(id)) expected[id] = NOW;
            else if (Object.hasOwn(shape.valid, id)) expected[id] = shape.valid[id]!;
          }
        }
        const read = markedAtOf(after);
        expect(Object.entries(read).sort()).toEqual(Object.entries(expected).sort());
        // A marker the writer rebuilt holds no stamp the reader would drop; one it left as read is unchanged.
        const raw = (after as { markedAt?: Record<string, unknown> } | undefined)?.markedAt;
        const rebuilt = JSON.stringify(after) !== JSON.stringify(shape.marker);
        if (rebuilt && raw !== undefined) {
          expect(Object.entries(raw).sort()).toEqual(Object.entries(expected).sort());
        }
        // Reader: the rollback re-run settles only an id last deleted before the segment.
        for (const id of ['A', 'X', ...PROTO]) {
          const settles = markedNoLaterThan(after, id, SEGMENT);
          expect(settles, id).toBe(Object.hasOwn(expected, id) && expected[id]! <= SEGMENT);
          if (writer.sends.includes(id)) expect(settles).toBe(false);
        }
      });
    }
  }

  const readAll = (state: StackState, now: number) =>
    reconcileDestroyUnsettled(
      {
        providerRegistry: {
          getProviderFor: () => ({ provider: { readCurrentState: async () => ({}) } }),
        } as never,
        childState: async () => undefined,
        logger: { info: () => undefined, warn: () => undefined },
        now: () => now,
      },
      'S',
      state
    );
  const stateWith = (marker: Marker): StackState =>
    ({
      stackName: 'S',
      resources: {
        A: { resourceType: 'AWS::SNS::Topic', physicalId: 'a' },
        X: { resourceType: 'AWS::SNS::Topic', physicalId: 'x' },
      },
      ...(marker !== undefined && { destroyUnsettled: marker }),
    }) as unknown as StackState;

  it("the deploy's read (and `cdkd diff`, which runs it read-only) keeps the stamps of what it keeps", async () => {
    for (const [shapeName, shape] of Object.entries(SHAPES)) {
      const state = stateWith(structuredClone(shape.marker));
      await readAll(state, 2);
      const ids = namedIds(state.destroyUnsettled);
      const expected =
        ids === 'all'
          ? {}
          : Object.fromEntries(ids.filter((id) => Object.hasOwn(shape.valid, id)).map((id) => [id, shape.valid[id]!]));
      expect(markedAtOf(state.destroyUnsettled), shapeName).toEqual(expected);
    }
  });

  it("a suspect deleted again gets a full settle window from its own delete, the marker's since unchanged", async () => {
    const lastSent = DESTROY_SETTLE_WINDOW_MS - 1;
    const state = stateWith({ since: 1, inFlight: ['A', 'X'], by: 'deploy', markedAt: { A: 1, X: lastSent } });
    await readAll(state, DESTROY_SETTLE_WINDOW_MS + 1);
    expect(state.destroyUnsettled).toEqual({
      since: 1,
      inFlight: ['X'],
      checkedAt: DESTROY_SETTLE_WINDOW_MS + 1,
      by: 'deploy',
      markedAt: { X: lastSent },
    });
    await readAll(state, lastSent + DESTROY_SETTLE_WINDOW_MS);
    expect(state).not.toHaveProperty('destroyUnsettled');
  });

  it('a suspect named like an Object.prototype member keeps its window right after the destroy', async () => {
    const state = {
      stackName: 'S',
      resources: JSON.parse(
        '{"__proto__":{"resourceType":"AWS::SNS::Topic","physicalId":"p"},"constructor":{"resourceType":"AWS::SNS::Topic","physicalId":"c"},"toString":{"resourceType":"AWS::SNS::Topic","physicalId":"t"}}'
      ),
      destroyUnsettled: { since: 10, inFlight: ['__proto__', 'constructor', 'toString'] },
    } as unknown as StackState;
    await readAll(state, 11);
    expect(state.destroyUnsettled?.inFlight).toEqual(['__proto__', 'constructor', 'toString']);
  });

  it('an unstamped suspect keeps the window from the marker, as before', async () => {
    const state = stateWith({ since: 1, inFlight: ['A'], by: 'deploy' });
    await readAll(state, DESTROY_SETTLE_WINDOW_MS);
    expect(state.destroyUnsettled?.inFlight).toEqual(['A']);
    await readAll(state, DESTROY_SETTLE_WINDOW_MS + 1);
    expect(state).not.toHaveProperty('destroyUnsettled');
  });
});

/**
 * Every write of `destroyUnsettled` in `src/`, by the value it writes. A write cannot omit the
 * property name: an assignment (dotted or bracketed), an object-literal entry (plain, quoted or
 * computed) or a shorthand entry names it. A marker built anywhere else reaches state only through
 * one of these sites, so a value that is not an audited helper call or carried marker fails here.
 * A helper rebuilding a marker by spread names `inFlight` or `markedAt` to change its suspects, so
 * every object-literal entry with either name is audited too. Not seen: a rebuild that sets only
 * `since`, `checkedAt` or `by`, and a write through a variable holding the property name.
 */
const AUDITED_WRITES: Record<string, string> = {
  'src/types/state/helpers.ts: destroyUnsettled: previous.destroyUnsettled': 'carries the marker as read',
  'src/cli/commands/destroy-runner/under-lock.ts: destroyUnsettled: unsettledMarker':
    "the destroy's marker: the loaded one, destroyUnsettledMarker(Date.now()) (names no id) or destroyMarkerNow",
  'src/deployment/deploy-engine/nested-cleanup.ts: destroyUnsettled: fresh.state.destroyUnsettled':
    'carries the marker as read',
  'src/deployment/deploy-engine/nested-cleanup.ts: next.destroyUnsettled = marker':
    "RemovalMarking's marker (markerWithRemovals / markerAfterRemovals)",
  'src/deployment/deploy-engine/deploy-flow/destroy-unsettled.ts: state.destroyUnsettled = destroyUnsettledMarker(since, waiting, now, byDeploy, stamps)':
    'carries markedAtOf for the suspects it keeps',
  'src/deployment/deploy-engine/replacement/delete-marker.ts: host.destroyUnsettled = marker':
    'markerWithRemovals over the run start, markerWithout on a settle',
  'src/deployment/deploy-engine/execute/removal-marker.ts: host.destroyUnsettled = marker':
    'markerWithRemovals at the start, markerAfterRemovals after',
};

/** The destroy's marker variable, written into state above: each assignment to it. */
const AUDITED_DESTROY_MARKER_ASSIGNMENTS = [
  'unsettledMarker = destroyUnsettledMarker(Date.now())',
  'unsettledMarker = destroyMarkerNow(Date.now(), priorSuspects, remainingResources, deleteProgress, priorStamps)',
  'unsettledMarker = destroyMarkerNow(Date.now(), priorSuspects, remainingResources, deleteProgress, priorStamps)',
];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith('.ts') ? [path] : [];
  });
}

const squash = (text: string): string =>
  text.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/,? \)/g, ')').trim();

/** The name a property-name node spells literally, if it does. */
function literalName(name: ts.Node): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text;
  if (ts.isComputedPropertyName(name) && ts.isStringLiteralLike(name.expression)) {
    return name.expression.text;
  }
  return undefined;
}

function markerWrites(
  rel: string,
  text: string
): { writes: string[]; destroyAssignments: string[]; shapes: string[] } {
  const writes: string[] = [];
  const destroyAssignments: string[] = [];
  const shapes: string[] = [];
  const source = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const left = node.left;
      const name = ts.isPropertyAccessExpression(left)
        ? left.name.text
        : ts.isElementAccessExpression(left) && ts.isStringLiteralLike(left.argumentExpression)
          ? left.argumentExpression.text
          : undefined;
      if (name === 'destroyUnsettled') writes.push(`${rel}: ${squash(node.getText(source))}`);
    }
    if (
      (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
      ts.isObjectLiteralExpression(node.parent)
    ) {
      const name = literalName(node.name);
      if (name === 'destroyUnsettled') writes.push(`${rel}: ${squash(node.getText(source))}`);
      if (name === 'inFlight' || name === 'markedAt') shapes.push(`${rel}: ${squash(node.getText(source))}`);
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left) &&
      node.left.text === 'unsettledMarker'
    ) {
      destroyAssignments.push(squash(node.getText(source)));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { writes, destroyAssignments, shapes };
}

/** Every object-literal `inFlight` / `markedAt` entry in `src/` that is not a marker. */
const AUDITED_SHAPES = new Set([
  'src/cli/commands/destroy-runner/unsettled-marker.ts: inFlight: new Set()',
  'src/deployment/deploy-engine/execute/cleanup-removals.ts: inFlight: new Set()',
  'src/deployment/deploy-engine/execute/force-quit-flush.ts: inFlight',
  'src/deployment/stack-records-scope.ts: inFlight',
  'src/local/ecs-task-runner/types.ts: inFlight: undefined',
]);
/** Cloud Control's `inFlight` option objects: a handler's in-flight request, not a marker. */
const CC_IN_FLIGHT = 'src/provisioning/cloud-control/write-only-delete-parameters/final-snapshot-deletes.ts: inFlight: {';

describe('marker write sites (#9464)', () => {
  const root = join(__dirname, '../../..');
  const scan = (): { writes: string[]; destroyAssignments: string[]; shapes: string[] } => {
    const writes: string[] = [];
    const destroyAssignments: string[] = [];
    const shapes: string[] = [];
    for (const file of sourceFiles(join(root, 'src'))) {
      const rel = relative(root, file).split('\\').join('/');
      if (rel === 'src/state/destroy-unsettled.ts') continue;
      const body = readFileSync(file, 'utf8');
      if (!/destroyUnsettled|unsettledMarker|inFlight|markedAt/.test(body)) continue;
      const found = markerWrites(rel, body);
      writes.push(...found.writes);
      destroyAssignments.push(...found.destroyAssignments);
      shapes.push(...found.shapes);
    }
    return { writes, destroyAssignments, shapes };
  };

  it('every write of destroyUnsettled in src/ is an audited helper result or a carried marker', () => {
    const { writes, destroyAssignments, shapes } = scan();
    expect(writes.length).toBeGreaterThanOrEqual(7);
    expect([...new Set(writes)].sort()).toEqual(Object.keys(AUDITED_WRITES).sort());
    expect(destroyAssignments.sort()).toEqual([...AUDITED_DESTROY_MARKER_ASSIGNMENTS].sort());
    const unaudited = shapes.filter((site) => !AUDITED_SHAPES.has(site) && !site.startsWith(CC_IN_FLIGHT));
    expect(shapes.length).toBeGreaterThanOrEqual(AUDITED_SHAPES.size);
    expect(unaudited).toEqual([]);
  });

  it('sees a marker built in an object literal, by a bracket or computed name, or rebuilt by a spread', () => {
    const probes = [
      "Object.assign(state, { destroyUnsettled: { ...marker!, inFlight: ['A'] } });",
      'const next = { ...marker, inFlight }; host.destroyUnsettled = next;',
      'const destroyUnsettled = x; save({ ...s, destroyUnsettled });',
      "state['destroyUnsettled'] = next;",
      "save({ ...s, ['destroyUnsettled']: next });",
    ];
    for (const probe of probes) {
      const found = markerWrites('probe.ts', probe).writes;
      expect(found, probe).toHaveLength(1);
      expect(Object.keys(AUDITED_WRITES)).not.toContain(found[0]);
    }
    // A helper rebuilding a marker by spread, with no `destroyUnsettled` token at all.
    const rebuilt = markerWrites('probe.ts', 'function add(m, id) { return { ...m, inFlight: [...m.inFlight, id] }; }');
    expect(rebuilt.shapes).toHaveLength(1);
    expect(AUDITED_SHAPES.has(rebuilt.shapes[0]!)).toBe(false);
  });
});
