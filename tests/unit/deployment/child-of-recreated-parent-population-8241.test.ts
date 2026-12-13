/**
 * go-to-k/cdkd#8241: the "lost with its re-created parent" table
 * (`CHILD_STORED_IN_PARENT`, #4411 / #8229) held to a population read from
 * `@aws-cdk/aws-service-spec`, not to the children someone happened to probe.
 *
 * A child can be stored inside (or attached to) a parent only if it NAMES the
 * parent, so a CANDIDATE pair (child C, parent P) is one where a top-level
 * property of C names P: a `relationshipRefs` entry for P, or, within P's
 * service, a property spelled `<P>` / `<P>s` / `<P>Id` / `<P>Name` / `<P>Arn`
 * (and plurals), or P's one primary identifier.
 *
 * Every candidate carries a verdict: a table entry (`mayBeStoredIn`), a
 * {@link REVIEWED} reason, a mechanical verdict ({@link mechanicalVerdict}), or
 * a line of {@link BASELINE_FILE}, which only shrinks. Classifying one takes
 * the #8229 probe (delete the parent, re-create it at once under the same
 * name, read for the child); a documentation quote is not enough. A spec bump
 * that adds a candidate fails here until someone classifies it.
 */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vite-plus/test';
import {
  childEntryProvenance,
  mayBeStoredIn,
} from '../../../src/deployment/child-of-recreated-parent.js';
import { isNonProvisionable } from '../../../src/provisioning/unsupported-types.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const BASELINE_FILE = 'scripts/child-of-recreated-parent-unreviewed-baseline.txt';
const BASELINE_CEILING = 1233;

interface SpecProperty {
  readonly relationshipRefs?: ReadonlyArray<{ readonly cloudFormationType: string }>;
}
interface SpecResource {
  readonly cloudFormationType: string;
  readonly primaryIdentifier?: readonly string[];
  readonly properties: Record<string, SpecProperty>;
}

const RESOURCES: readonly SpecResource[] = (
  createRequire(import.meta.url)('@aws-cdk/aws-service-spec') as {
    loadAwsServiceSpecSync: () => { all(kind: 'resource'): readonly SpecResource[] };
  }
)
  .loadAwsServiceSpecSync()
  .all('resource')
  .filter((r) => !r.cloudFormationType.startsWith('AWS::Serverless::'));
const BY_TYPE = new Map(RESOURCES.map((r) => [r.cloudFormationType, r]));

/** Member names too common to say one type names another. */
const GENERIC = new Set(['Tags', 'Name', 'Description', 'Id', 'Arn', 'Type', 'Status', 'Region']);
const REFERENCE_SUFFIX = /^(Ids?|Names?|Arns?|ARNs?|Identifiers?)?$/;
const service = (type: string): string => type.split('::').slice(0, 2).join('::');
const shortName = (type: string): string => type.split('::')[2] ?? '';

/** C's top-level properties that name P. */
function linkProperties(child: SpecResource, parent: SpecResource): string[] {
  const p = parent.cloudFormationType;
  const s = shortName(p);
  const ids = parent.primaryIdentifier ?? [];
  return Object.entries(child.properties)
    .filter(([key, prop]) => {
      if ((prop.relationshipRefs ?? []).some((r) => r.cloudFormationType === p)) return true;
      if (service(p) !== service(child.cloudFormationType)) return false;
      return (
        (key.startsWith(s) && REFERENCE_SUFFIX.test(key.slice(s.length))) ||
        key === `${s}s` ||
        (ids.length === 1 && ids[0] === key && !GENERIC.has(key))
      );
    })
    .map(([key]) => key);
}

function deriveCandidates(): Set<string> {
  const byService = new Map<string, string[]>();
  for (const r of RESOURCES) {
    const list = byService.get(service(r.cloudFormationType)) ?? [];
    list.push(r.cloudFormationType);
    byService.set(service(r.cloudFormationType), list);
  }
  const out = new Set<string>();
  for (const child of RESOURCES) {
    const c = child.cloudFormationType;
    const parents = new Set(byService.get(service(c)) ?? []);
    for (const prop of Object.values(child.properties)) {
      for (const ref of prop.relationshipRefs ?? []) parents.add(ref.cloudFormationType);
    }
    parents.delete(c);
    for (const p of parents) {
      const parent = BY_TYPE.get(p);
      if (parent !== undefined && linkProperties(child, parent).length > 0) out.add(`${c} ${p}`);
    }
  }
  return out;
}

/**
 * A verdict read from the spec and the code, not reviewed by hand:
 *  - cdkd refuses to create the child or the parent (`isNonProvisionable`);
 *  - the parent's identity is minted by AWS (no primary identifier member is
 *    a property, and it has no `*Name` property): a re-create never keeps its
 *    physical id, so the child's reference changes and takes the ordinary
 *    replacement, which this table exists to bypass.
 */
function mechanicalVerdict(pair: string): string | undefined {
  const [child, parent] = pair.split(' ') as [string, string];
  if (isNonProvisionable(child) || isNonProvisionable(parent)) return 'not provisionable';
  const p = BY_TYPE.get(parent)!;
  const settable = (p.primaryIdentifier ?? []).some((m) => Object.hasOwn(p.properties, m));
  if (!settable && !Object.keys(p.properties).some((k) => k.endsWith('Name'))) {
    return 'parent identity minted by AWS: a re-create gets a new physical id';
  }
  return undefined;
}

/** Candidates decided by a measurement or an API reference, and NOT in the table. */
const REVIEWED: Readonly<Record<string, string>> = {
  'AWS::Lambda::EventInvokeConfig AWS::Lambda::Function':
    'measured (#8229): survives DeleteFunction and stays on the function re-created under the name',
  'AWS::Lambda::EventInvokeConfig AWS::Lambda::Version':
    "measured (#8229): a version's config survives DeleteFunction too",
  'AWS::Lambda::EventSourceMapping AWS::Lambda::Function':
    'DeleteFunction does not delete it (Lambda API reference: "use DeleteEventSourceMapping")',
  'AWS::Lambda::EventSourceMapping AWS::Lambda::Alias':
    'DeleteFunction does not delete it (Lambda API reference: "use DeleteEventSourceMapping")',
  'AWS::Lambda::EventSourceMapping AWS::Lambda::Version':
    'DeleteFunction does not delete it (Lambda API reference: "use DeleteEventSourceMapping")',
  'AWS::Lambda::Url AWS::Lambda::Function':
    'deleted asynchronously with the function, and a function re-created at once may inherit the old URL, so a re-create can collide (child-of-recreated-parent.ts)',
};

function readBaseline(): string[] {
  return readFileSync(resolve(REPO, BASELINE_FILE), 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
}

const CANDIDATES = deriveCandidates();
const inTable = (pair: string): boolean => {
  const [child, parent] = pair.split(' ') as [string, string];
  return mayBeStoredIn(child, parent);
};

describe('child-of-recreated-parent: one verdict per spec-derived candidate (#8241)', () => {
  it('derives a non-trivial population that holds every table entry', () => {
    expect(CANDIDATES.size).toBeGreaterThan(1000);
    const missed = childEntryProvenance().flatMap((entry) =>
      entry.parentTypes
        .map((parent) => `${entry.childType} ${parent}`)
        .filter((pair) => !CANDIDATES.has(pair))
    );
    expect(missed, 'a table pair the spec signal does not reach: widen linkProperties').toEqual([]);
  });

  it('every reviewed pair is a current candidate outside the table', () => {
    for (const pair of Object.keys(REVIEWED)) {
      expect(CANDIDATES.has(pair), pair).toBe(true);
      expect(inTable(pair), pair).toBe(false);
    }
  });

  it('every candidate has a verdict', () => {
    const baseline = new Set(readBaseline());
    const unclassified = [...CANDIDATES]
      .filter((pair) => !inTable(pair) && !Object.hasOwn(REVIEWED, pair))
      .filter((pair) => mechanicalVerdict(pair) === undefined)
      .filter((pair) => !baseline.has(pair))
      .sort();
    expect(
      unclassified,
      'a child naming a parent has no verdict: probe a same-name delete-then-re-create of the ' +
        'parent (#8229) and add a CHILD_STORED_IN_PARENT entry (src/deployment/' +
        `child-of-recreated-parent.ts) or a REVIEWED reason here (never a line of ${BASELINE_FILE})`
    ).toEqual([]);
  });
});

describe(`${BASELINE_FILE} (#8241)`, () => {
  it('holds only unclassified current candidates, once each, and only shrinks', () => {
    const baseline = readBaseline();
    const stale = baseline.filter(
      (pair) =>
        !CANDIDATES.has(pair) ||
        inTable(pair) ||
        Object.hasOwn(REVIEWED, pair) ||
        mechanicalVerdict(pair) !== undefined
    );
    expect(stale, `remove the classified or vanished lines from ${BASELINE_FILE}`).toEqual([]);
    expect(new Set(baseline).size, `${BASELINE_FILE} lists an entry twice`).toBe(baseline.length);
    expect(baseline.length, 'lower BASELINE_CEILING with the baseline').toBe(BASELINE_CEILING);
  });
});
