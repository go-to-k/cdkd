/**
 * go-to-k/cdkd#7291: the #7061 schema redaction invariant
 * (`schema-redaction-invariant-7061.test.ts`) over a provenance it never
 * seeds — a secret a PARENT stack hands down through nested-stack parameters
 * — and, from the issue's comment (go-to-k/cdkd#7303), a template LITERAL that
 * merely contains a secret's plaintext.
 *
 * The population is the #7061 one (`schema-redaction-cases.ts`: every
 * write-only, secret-named and map-value path of every registry type), bounded
 * by the same floor and cap.
 *
 * Nested hand-down. The secret takes three forms at the root row: WHOLE (a
 * `secretsmanager` reference), EMBEDDED in text (`pre:<ref>:post`), and SHORT
 * (a 2-character secret framed as `p:<ref>`, under the scan's
 * `MIN_NEEDLE_LENGTH`, so only the `sub-floor` evidence carries it). It goes
 * down through 1, 2 and 3 parameter hops; each hop passes it through
 * (`{ Ref }`) or re-wraps it with a prefix (`Fn::Join` or `Fn::Sub`). The leaf
 * stack reads it at the case's path by `{ Ref }`, by `Fn::Select` of
 * `Fn::Split` (the piece that IS the secret), and embedded by `Fn::Join` /
 * `Fn::Sub`. Everything runs the REAL path: the resolver, the row carry
 * (`recordNestedStackParameterExpressions`), the child bag
 * (`inheritNestedStackParameterAssociations`, `inheritedSecrets`, the
 * `sub-floor` mark) and the persist walk, through the #7289 harness
 * (`nested-hand-down-harness.ts`).
 *
 * Asserted at every depth: no plaintext in any row's record, nor in the leaf's
 * record after either save walk (both walks persist the same record); and an
 * unchanged redeploy plans no change: the diff side's leaf, resolved with its
 * parameter bound as the deploy diff binds it (`redactParametersForDiff`'s
 * `redactInheritedParameterValue`, references left unresolved), equals the
 * persisted one. A leaf persisted as `***` is the exception the deploy diff
 * settles by the record's masked-key fingerprints (#4451 / #7288), so it is
 * held to the plaintext property alone, and counted.
 *
 * Sampling rule. The hop spellings are a cross product (3 + 9 + 27 chains per
 * form), so each path takes ONE chain per form and depth, rotated by the
 * path's index, read all four ways; the whole cross product (every form,
 * chain and read) runs at the first path of each shape. The redaction reads
 * values and provenance, never a property's path, so the path dimension
 * guards against path-specific logic landing later.
 *
 * Literal containing a secret. Per path, the leaf is a template literal
 * holding a recorded secret's plaintext as a prefix, a suffix and in the
 * middle, beside a sibling that reads the secret. Through the writer choke
 * point (`scrubResourceRecord`) under both writer claims, and in a child stack
 * whose parent handed the secret down: the persisted leaf is the literal, in
 * `properties` and the readback, nothing else holds the plaintext, and an
 * unchanged redeploy plans no change. The `secret-substring-literal` integ
 * failure (#7303) is not a walk's answer: a deploy healed a legacy spelling in
 * memory and its no-change plan never saved it, which
 * `deploy-engine-template-literal-legacy-repair-6303.test.ts` pins.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import {
  recordResolvedPair,
  scrubResourceRecord,
  type RecordedSecretValues,
} from '../../../src/deployment/secret-redaction.js';
import { MIN_NEEDLE_LENGTH } from '../../../src/deployment/secret-redaction/rules.js';
import { redactInheritedParameterValue } from '../../../src/deployment/secret-redaction/nested-stack/inherited-parameters.js';
import { CONTENDED_CASE_TIMEOUT_MS } from '../../contended-case-timeout.js';
import { MAP_KEY, PLACED_MAP_KEY, at, casesOf, placed, type Case, type Shape } from './schema-redaction-cases.js';
import { childResourcePersist, contextFor, deployRow } from './nested-hand-down-harness.js';

const LONG = 'Lng7291Pl4intextValue';
const SHORT = 'Zq';
const LONG_ID = 'inv7291-long';
const SHORT_ID = 'inv7291-short';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn(async () => ({ Account: '123456789012' })) },
    secretsManager: {
      send: vi.fn(async (command: { input?: { SecretId?: string } }) => {
        const id = command.input?.SecretId;
        if (id === LONG_ID) return { SecretString: JSON.stringify({ v: LONG }) };
        if (id === SHORT_ID) return { SecretString: JSON.stringify({ v: SHORT }) };
        const notFound = new Error("Secrets Manager can't find the specified secret.");
        notFound.name = 'ResourceNotFoundException';
        throw notFound;
      }),
    },
  }),
}));

const { resetAccountInfoCache, IntrinsicFunctionResolver } = await import(
  '../../../src/deployment/intrinsic-function-resolver.js'
);

beforeEach(() => {
  resetAccountInfoCache();
});

/** A literal floor and cap the generator does not read, as #7061's. */
const MIN_CASES = 2000;
const MAX_CASES = 6000;

const tokenOf = (id: string): string => `{{resolve:secretsmanager:${id}:SecretString:v}}`;

type Form = 'whole' | 'embedded' | 'short';
const FORMS: readonly Form[] = ['whole', 'embedded', 'short'];
const FORM: Record<Form, { root: string; plaintext: string; framed: boolean }> = {
  whole: { root: tokenOf(LONG_ID), plaintext: LONG, framed: false },
  embedded: { root: `pre:${tokenOf(LONG_ID)}:post`, plaintext: LONG, framed: true },
  short: { root: `p:${tokenOf(SHORT_ID)}`, plaintext: SHORT, framed: true },
};

/** How one hop spells the value it hands down. */
type Hop = 'ref' | 'join' | 'sub';
const HOPS: readonly Hop[] = ['ref', 'join', 'sub'];
const DEPTHS = [1, 2, 3] as const;

/** How the leaf reads the parameter. */
type Read = 'ref' | 'select' | 'join' | 'sub';
const READS: readonly Read[] = ['ref', 'select', 'join', 'sub'];

/** Every hop spelling of `depth` hops, in a fixed order. */
function chainsOf(depth: number): Hop[][] {
  if (depth === 0) return [[]];
  return chainsOf(depth - 1).flatMap((rest) => HOPS.map((hop) => [...rest, hop]));
}

/**
 * The row's spelling of `P` for one hop: the root row's own value, or a read
 * of the parent's `P`, passed through or re-wrapped with the prefix `h<n>:`.
 */
function hopSpelling(hop: Hop, n: number, rootValue: string | undefined): unknown {
  const inner = rootValue ?? { Ref: 'P' };
  if (hop === 'ref') return inner;
  if (hop === 'join') return { 'Fn::Join': ['', [`h${n}:`, inner]] };
  return rootValue === undefined ? { 'Fn::Sub': `h${n}:\${P}` } : { 'Fn::Sub': `h${n}:${rootValue}` };
}

interface Row {
  bag: RecordedSecretValues;
  value: string;
  record: unknown;
}

/** The rows of a chain, root first, built once per (form, chain prefix). */
const rowMemo = new Map<string, Promise<Row[]>>();
function rowsOf(form: Form, chain: readonly Hop[]): Promise<Row[]> {
  const key = `${form} ${chain.join(',')}`;
  const hit = rowMemo.get(key);
  if (hit) return hit;
  const built = (async (): Promise<Row[]> => {
    const n = chain.length;
    const above = n === 1 ? [] : await rowsOf(form, chain.slice(0, -1));
    const parent = above[above.length - 1];
    const row =
      parent === undefined
        ? await deployRow({ P: hopSpelling(chain[0]!, 1, FORM[form].root) })
        : await deployRow({ P: hopSpelling(chain[n - 1]!, n, undefined) }, { P: parent.value }, parent.bag);
    return [...above, { bag: row.bag, value: row.resolved.Parameters['P'] as string, record: row.record }];
  })();
  rowMemo.set(key, built);
  return built;
}

/** The leaf's template node for `read`; the `Fn::Select` index is where the secret's piece sits. */
function leafNode(read: Read, form: Form, chain: readonly Hop[]): unknown {
  if (read === 'ref') return { Ref: 'P' };
  if (read === 'join') return { 'Fn::Join': ['', ['gc-', { Ref: 'P' }]] };
  if (read === 'sub') return { 'Fn::Sub': 'gc-${P}' };
  const index = chain.filter((hop) => hop !== 'ref').length + (FORM[form].framed ? 1 : 0);
  return { 'Fn::Select': [index, { 'Fn::Split': [':', { Ref: 'P' }] }] };
}

/** The diff side's leaf: the template resolved with `P` bound as the deploy diff binds it. */
async function desiredOf(row: Row, source: Record<string, unknown>): Promise<unknown> {
  const bound = redactInheritedParameterValue(row.bag, 'P', row.value);
  if (typeof bound !== 'string') return undefined;
  const resolver = new IntrinsicFunctionResolver('us-east-1');
  return resolver.resolve(source, {
    ...contextFor({ P: bound }, new Map(), row.bag),
    skipDynamicReferences: true,
  } as never);
}

interface Outcome {
  failures: string[];
  masked: number;
  ran: number;
}

async function handDownCase(c: Case, form: Form, chain: readonly Hop[], read: Read, out: Outcome): Promise<void> {
  const key = `${c.type} ${c.path.join('/')} ${form} ${chain.join('>')} ${read}`;
  const plaintext = FORM[form].plaintext;
  const rows = await rowsOf(form, chain);
  const leafRow = rows[rows.length - 1]!;
  const problems: string[] = [];
  // Premise: the value handed to the leaf carries the secret.
  if (!leafRow.value.includes(plaintext)) problems.push('premise: the leaf value lacks the secret');
  rows.forEach((row, i) => {
    if (JSON.stringify(row.record).includes(plaintext)) problems.push(`plaintext in the depth-${i + 1} row record`);
  });
  const source = placed(c.path, leafNode(read, form, chain));
  let persisted: Record<string, unknown> | undefined;
  try {
    persisted = await childResourcePersist(leafRow.bag, leafRow.value, source, 'P');
  } catch (error) {
    problems.push(`persist failed: ${String(error)}`);
  }
  out.ran++;
  if (persisted !== undefined) {
    if (JSON.stringify(persisted).includes(plaintext)) problems.push('plaintext persisted');
    const leaf = at(persisted, c.path);
    if (leaf === '***') {
      out.masked++;
      // Only a secret under the scan's floor has no spelling to persist.
      if (form !== 'short') problems.push('a secret above the needle floor masked whole');
    } else {
      const desired = await desiredOf(leafRow, source);
      if (JSON.stringify(desired) !== JSON.stringify(persisted)) {
        problems.push(`an unchanged redeploy plans a change (${JSON.stringify(at(desired, c.path))} vs ${JSON.stringify(leaf)})`);
      }
    }
  }
  if (problems.length > 0) out.failures.push(`${key}: ${problems.join(', ')}`);
}

/** The first case of each shape: where the whole cross product runs. */
function representatives(cases: readonly Case[]): Case[] {
  const shapes: Shape[] = ['top-level', 'nested', 'array-item', 'map-value', 'create-only'];
  return shapes.map((shape) => cases.find((c) => c.shapes.includes(shape))!).filter(Boolean);
}

/** Literals holding the secret's plaintext as a prefix, a suffix and in the middle. */
const literalsOf = (plaintext: string): Array<[string, string]> => [
  ['prefix', `${plaintext}-tail-literal`],
  ['suffix', `head-literal-${plaintext}`],
  ['middle', `head-${plaintext}-tail`],
];
const HOLDER = 'SecretHolder7291';

/** `bag` without the leaf at `path` (the literal, which holds the plaintext by design). */
function withoutLeaf(bag: unknown, path: readonly string[]): unknown {
  const copy = structuredClone(bag) as Record<string, unknown>;
  let cursor: unknown = copy;
  for (let i = 0; i < path.length - 1; i++) {
    const segment = path[i]!;
    cursor =
      segment === '*'
        ? (cursor as unknown[])[1]
        : (cursor as Record<string, unknown>)[segment === MAP_KEY ? PLACED_MAP_KEY : segment];
  }
  const last = path[path.length - 1]!;
  if (last === '*') (cursor as unknown[])[1] = '<literal>';
  else (cursor as Record<string, unknown>)[last === MAP_KEY ? PLACED_MAP_KEY : last] = '<literal>';
  return copy;
}

describe('schema redaction invariant, nested hand-down (go-to-k/cdkd#7291)', { timeout: CONTENDED_CASE_TIMEOUT_MS * 6 }, () => {
  const cases = casesOf();

  it('the population is between its floor and cap, and the premises hold', () => {
    expect(cases.length).toBeGreaterThanOrEqual(MIN_CASES);
    expect(cases.length).toBeLessThanOrEqual(MAX_CASES);
    expect(representatives(cases)).toHaveLength(5);
    expect(SHORT.length).toBeLessThan(MIN_NEEDLE_LENGTH);
    expect(LONG.length).toBeGreaterThanOrEqual(MIN_NEEDLE_LENGTH);
    // The short secret's text occurs in no path, token or frame, so a hit is a leak.
    const text = JSON.stringify([cases.map((c) => c.path), FORMS.map((f) => FORM[f].root), tokenOf(LONG_ID), tokenOf(SHORT_ID), 'gc-', 'h1:h2:h3:', HOLDER]);
    expect(text.includes(SHORT)).toBe(false);
    expect(text.includes(LONG)).toBe(false);
  });

  it('every path, form, depth and read: no plaintext persisted, and an unchanged redeploy plans no change', async () => {
    const out: Outcome = { failures: [], masked: 0, ran: 0 };
    for (const [index, c] of cases.entries()) {
      for (const [f, form] of FORMS.entries()) {
        for (const depth of DEPTHS) {
          const chains = chainsOf(depth);
          const chain = chains[(index + f) % chains.length]!;
          for (const read of READS) await handDownCase(c, form, chain, read, out);
        }
      }
    }
    expect(out.ran).toBe(cases.length * FORMS.length * DEPTHS.length * READS.length);
    expect(out.failures.slice(0, 40)).toEqual([]);
    // The masked arm is exercised, and only by the short form's reads.
    expect(out.masked).toBeGreaterThan(0);
  });

  it('the whole cross product of forms, chains and reads at the first path of each shape', async () => {
    const out: Outcome = { failures: [], masked: 0, ran: 0 };
    for (const c of representatives(cases)) {
      for (const form of FORMS) {
        for (const depth of DEPTHS) {
          for (const chain of chainsOf(depth)) for (const read of READS) await handDownCase(c, form, chain, read, out);
        }
      }
    }
    expect(out.ran).toBe(5 * FORMS.length * (3 + 9 + 27) * READS.length);
    expect(out.failures.slice(0, 40)).toEqual([]);
  });

  it('probe: a leaf persisted as resolved fails on every case', async () => {
    // The plaintext check sees what a writer that skips the walk would store.
    const rows = await rowsOf('whole', ['ref']);
    const leafRow = rows[0]!;
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    for (const c of representatives(cases)) {
      const resolved = await resolver.resolve(placed(c.path, { Ref: 'P' }), contextFor({ P: leafRow.value }, new Map(), leafRow.bag) as never);
      expect(JSON.stringify(resolved).includes(LONG)).toBe(true);
    }
  });
});

describe('schema redaction invariant, a literal containing a secret (go-to-k/cdkd#7291, #7303)', { timeout: CONTENDED_CASE_TIMEOUT_MS * 2 }, () => {
  const cases = casesOf();
  const TOKEN = tokenOf(LONG_ID);

  it('every path and position, under both writer claims: the leaf persists as the literal', () => {
    const failures: string[] = [];
    for (const c of cases) {
      for (const [position, literal] of literalsOf(LONG)) {
        for (const claims of ['unclaimed', 'same-generation'] as const) {
          const key = `${c.type} ${c.path.join('/')} ${position} ${claims}`;
          const secrets: RecordedSecretValues = new Map([[LONG, TOKEN]]);
          recordResolvedPair(secrets, TOKEN, LONG);
          const source = { ...placed(c.path, literal), [HOLDER]: TOKEN };
          const resolved = { ...placed(c.path, literal), [HOLDER]: LONG };
          const record = { properties: structuredClone(resolved), attributes: {}, observedProperties: structuredClone(resolved) };
          const claim =
            claims === 'same-generation' ? ({ properties: 'same-generation', observed: 'same-generation' } as const) : {};
          const persisted = scrubResourceRecord(record, secrets, source, undefined, claim) as {
            properties: Record<string, unknown>;
            observedProperties?: Record<string, unknown>;
          };
          const problems: string[] = [];
          if (at(persisted.properties, c.path) !== literal) problems.push(`properties leaf ${JSON.stringify(at(persisted.properties, c.path))}`);
          if (at(persisted.observedProperties, c.path) !== literal) {
            problems.push(`observed leaf ${JSON.stringify(at(persisted.observedProperties, c.path))}`);
          }
          if (persisted.properties[HOLDER] !== TOKEN) problems.push('the reading sibling is not its reference');
          const rest = [withoutLeaf(persisted.properties, c.path), withoutLeaf(persisted.observedProperties, c.path)];
          if (JSON.stringify(rest).includes(LONG)) problems.push('plaintext persisted outside the literal');
          if (JSON.stringify(persisted.properties) !== JSON.stringify(source)) problems.push('an unchanged redeploy plans a change');
          if (problems.length > 0) failures.push(`${key}: ${problems.join(', ')}`);
        }
      }
    }
    expect(failures.slice(0, 40)).toEqual([]);
  });

  it('every path and position in a child stack whose parent handed the secret down', async () => {
    const failures: string[] = [];
    const [row] = await rowsOf('whole', ['ref']);
    for (const c of cases) {
      for (const [position, literal] of literalsOf(LONG)) {
        const source = { ...placed(c.path, literal), [HOLDER]: { Ref: 'P' } };
        const persisted = await childResourcePersist(row!.bag, row!.value, source, 'P');
        const problems: string[] = [];
        if (at(persisted, c.path) !== literal) problems.push(`leaf ${JSON.stringify(at(persisted, c.path))}`);
        if (JSON.stringify(withoutLeaf(persisted, c.path)).includes(LONG)) problems.push('plaintext persisted outside the literal');
        const desired = await desiredOf(row!, source);
        if (JSON.stringify(desired) !== JSON.stringify(persisted)) problems.push('an unchanged redeploy plans a change');
        if (problems.length > 0) failures.push(`${c.type} ${c.path.join('/')} ${position}: ${problems.join(', ')}`);
      }
    }
    expect(failures.slice(0, 40)).toEqual([]);
  });
});
