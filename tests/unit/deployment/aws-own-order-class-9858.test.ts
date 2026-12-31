import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { orderSignificantIdArrayPaths } from '../../../src/analyzer/drift-normalize.js';
import { orderableBefore, withAwsOrder } from '../../../src/cli/commands/drift/revert-own-order.js';
import { sentDiffPaths } from '../../../src/cli/commands/drift/revert-verify.js';
import { markUnappliedSentKeys } from '../../../src/deployment/deploy-engine/observed-capture-unapplied.js';
import { baselineAfterRevert } from '../../../src/deployment/rollback-executor/replay-revert-unapplied.js';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { orderedPathsOf } from '../../../src/provisioning/positional-list-classification.js';
import { registryDriftUnorderedPaths } from '../../../src/provisioning/registry-unordered-paths.js';
import type { ResourceState } from '../../../src/types/state.js';
import shapes from '../../fixtures/cfn-registry-property-shapes.json' with { type: 'json' };
import readOnly from '../../fixtures/cfn-registry-read-only-paths.json' with { type: 'json' };

/**
 * go-to-k/cdkd#9858: AWS answers a list in an order of its own, and no table says so. Generated
 * from every list the registry schemas hold that no table names, so none has to be measured first.
 */

type Bag = Record<string, unknown>;
interface Row {
  type: string;
  path: string;
}
const provider = new CloudControlProvider();
/** No update sends these. */
const isReadOnly = ({ type, path }: Row): boolean =>
  ((readOnly.types as Record<string, string[][]>)[type] ?? []).some((segments) =>
    isUnder(path, segments.filter((segment) => segment !== '*').join('.'))
  );
const rows: Row[] = Object.entries(shapes.types as Record<string, Record<string, string>>)
  .sort(([a], [b]) => (a < b ? -1 : 1))
  .flatMap(([type, paths]) =>
    Object.keys(paths)
      .filter((path) => paths[path] === 'array' && !path.includes('<') && !path.includes('*'))
      .map((path) => ({ type, path: path.replaceAll('[]', '') }))
      .filter((row) => !isReadOnly(row))
  );
/** Merged or compared by a rule of its own, whatever the order. */
const isTags = ({ path }: Row): boolean => /(^|\.)\w*Tags?(\.|$)/i.test(path);
const ordered = (type: string): readonly string[] => [
  ...orderSignificantIdArrayPaths(type),
  ...orderedPathsOf(type),
];
function isUnder(path: string, entry: string): boolean {
  if (entry.endsWith('[]')) return path === entry.slice(0, -2);
  return path === entry || path.startsWith(`${entry}.`);
}
const isOrdered = ({ type, path }: Row): boolean => ordered(type).some((e) => isUnder(path, e));
const isListed = ({ type, path }: Row): boolean =>
  registryDriftUnorderedPaths(type).includes(`${path}[]`);
const unnamed = rows.filter((row) => !isTags(row) && !isOrdered(row) && !isListed(row));

const element = (name: string): Bag => ({ Zz: name, Yy: `${name}-setting` });
const [B, C, A, Z] = ['bravo', 'charlie', 'alpha', 'zulu'].map(element) as [Bag, Bag, Bag, Bag];
const bagWith = (path: string, list: unknown[]): Bag =>
  path
    .split('.')
    .reduceRight<unknown>((value, segment) => ({ [segment]: value }), list) as Bag;

const record = (type: string, properties: Bag, observedProperties: Bag): ResourceState => ({
  physicalId: 'physical-id',
  resourceType: type,
  provisionedBy: 'cc-api',
  properties,
  observedProperties,
});
const quiet = { warn: () => {}, debug: () => {} };

async function marksOf(row: Row, before: unknown[], sent: unknown[], live: unknown[]) {
  const [was, now, read] = [before, sent, live].map((list) => bagWith(row.path, list));
  const after = record(row.type, now!, read!);
  await markUnappliedSentKeys(quiet, { provider }, 'R', after, record(row.type, was!, was!), read!);
  return [...(after.sentUnshownKeys ?? []), ...(after.unsettledProperties ?? [])];
}
function revertOf({ type, path }: Row, before: unknown[], sent: unknown[], live: unknown[]) {
  const key = path.split('.')[0]!;
  const [held, baseline, read] = [before, sent, live].map((list) => bagWith(path, list));
  const state = record(type, baseline!, baseline!);
  const own = orderableBefore(state, [key], held!)!;
  return {
    differs: sentDiffPaths(baseline!, read!, [key], provider, type, baseline!, undefined, undefined, undefined, own),
    baseline: withAwsOrder(state, read!, own).observedProperties,
  };
}
async function rollbackOf({ type, path }: Row, undone: unknown[], restored: unknown[], live: unknown[]) {
  const [was, now, read] = [undone, restored, live].map((list) => bagWith(path, list));
  const { baseline } = await baselineAfterRevert({
    logicalId: 'R',
    record: record(type, now!, now!),
    earlier: now,
    proof: now,
    reverted: [was],
    converged: new Set(),
    read: read!,
    provider,
    logger: quiet,
  });
  return baseline;
}

const failing = async (of: readonly Row[], holds: (row: Row) => Promise<boolean>) => {
  const out: string[] = [];
  for (const row of of) if (!(await holds(row))) out.push(`${row.type} ${row.path}`);
  return out;
};
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const SENT = [B, C, A];
const SHOWN = [A, B, C];

describe('a list no table names, answered in an order of AWS', () => {
  beforeEach(() => vi.stubEnv('CDKD_NO_WAIT', ''));
  afterEach(() => vi.unstubAllEnvs());

  const everyTenth = unnamed.filter((_, i) => i % 10 === 0);

  it('covers the lists of the registry', () => {
    expect(unnamed.length).toBeGreaterThan(3000);
    expect(new Set(unnamed.map((row) => row.type)).size).toBeGreaterThan(400);
  });

  it('is the value a deploy sent, and nothing is marked', { timeout: 60_000 }, async () => {
    const wrong = await failing(unnamed, async (row) => (await marksOf(row, [B], SENT, SHOWN)).length === 0);
    expect(wrong).toEqual([]);
  });

  it('stays marked where AWS lacks what was sent', { timeout: 60_000 }, async () => {
    const wrong = await failing(everyTenth, async (row) => (await marksOf(row, [B], SENT, [A, B, Z])).length > 0);
    expect(wrong).toEqual([]);
  });

  it('is what a revert sent, and the baseline takes the order', { timeout: 60_000 }, async () => {
    const wrong = await failing(unnamed, async (row) => {
      const { differs, baseline } = revertOf(row, [A, B, Z], SENT, SHOWN);
      return differs.length === 0 && same(baseline, bagWith(row.path, SHOWN));
    });
    expect(wrong).toEqual([]);
  });

  it('is what a rollback restored, and the baseline takes the order', { timeout: 60_000 }, async () => {
    const wrong = await failing(unnamed, async (row) =>
      same(await rollbackOf(row, [Z], SENT, SHOWN), bagWith(row.path, SHOWN))
    );
    expect(wrong).toEqual([]);
  });

  it('is not taken as applied where the write changed only the order', { timeout: 60_000 }, async () => {
    const wrong = await failing(everyTenth, async (row) => {
      const reverted = revertOf(row, SHOWN, SENT, SHOWN);
      return (
        (await marksOf(row, SHOWN, SENT, SHOWN)).length > 0 &&
        reverted.differs.length > 0 &&
        same(reverted.baseline, bagWith(row.path, SENT)) &&
        same(await rollbackOf(row, SHOWN, SENT, SHOWN), bagWith(row.path, SENT))
      );
    });
    expect(wrong).toEqual([]);
  });

  it('is not sent again where the template only reorders it', { timeout: 60_000 }, async () => {
    const wrong = await failing(everyTenth, async (row) => {
      const [was, now, read] = [[C, A, B], [B, C, A], SHOWN].map((l) => bagWith(row.path, l));
      const after = record(row.type, now!, read!);
      await markUnappliedSentKeys(quiet, { provider }, 'R', after, record(row.type, was!, read!), read!);
      return after.unsettledProperties === undefined && same(after.observedProperties, read);
    });
    expect(wrong).toEqual([]);
  });

  it('keeps comparing a list AWS acts on in order', { timeout: 60_000 }, async () => {
    const lists = rows.filter((row) => !isTags(row) && isOrdered(row) && !isListed(row));
    expect(lists.length).toBeGreaterThan(20);
    const wrong = await failing(lists, async (row) => {
      const reverted = revertOf(row, [A, B, Z], SENT, SHOWN);
      return (
        (await marksOf(row, [B], SENT, SHOWN)).length > 0 &&
        reverted.differs.length > 0 &&
        same(reverted.baseline, bagWith(row.path, SENT)) &&
        same(await rollbackOf(row, [Z], SENT, SHOWN), bagWith(row.path, SENT))
      );
    });
    expect(wrong).toEqual([]);
  });
});
