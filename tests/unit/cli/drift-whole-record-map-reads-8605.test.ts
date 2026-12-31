import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseSync } from 'vite-plus';
import { describe, expect, it } from 'vite-plus/test';

/**
 * go-to-k/cdkd#8605: drift's sibling-writer decisions must see the writers
 * other stacks record, not only the drifted stack's own records. In #8611 four
 * places read the stack's WHOLE record map (`<x>.state.resources`) to answer
 * "who writes this resource" and missed the other stacks; review found them
 * one at a time.
 *
 * THE POPULATION: every read of a whole `state.resources` map under
 * `src/cli/commands/drift/` (and `drift.ts` and the loader of the other stacks), parsed with a real parser, keyed
 * `<file>#<enclosing function>#<source text>` and pinned by count. An index
 * read (`state.resources[id]`, `state.resources?.[id]`) is one record, not the
 * map, and is outside. A NEW whole-map read fails here until it is classified:
 * a question about which resources may write another one goes through
 * `siblingRecordEntries` (or the report's `crossStackWriters`), never the map;
 * anything else is pinned with its reason.
 *
 * BOUNDS: a map reached through another name (`const r = report.state;
 * r.resources`), destructured (`const { resources } = report.state`), read by a
 * computed key (`state['resources']`) or handed out of this directory is not
 * followed; none of those shapes is in these files today.
 */

type Node = { type: string; start: number; end: number; [k: string]: unknown };

const ROOT = join(import.meta.dirname, '..', '..', '..');
const DIRS = ['src/cli/commands/drift'];
const FILES = ['src/cli/commands/drift.ts', 'src/deployment/cross-stack-writers.ts'];

const NOT_A_WRITER_QUESTION = 'not a question about which resources write another one';
const PINNED: Readonly<Record<string, { count: number; why: string }>> = {
  'src/cli/commands/drift/revert-sibling.ts#siblingRecordEntries#report.state.resources': {
    count: 1,
    why: 'THE writer list: the stack\'s other records, then the other stacks\' writers',
  },
  'src/cli/commands/drift/revert-sibling.ts#stackResourceTypes#report.state.resources': {
    count: 1,
    why: 'own-stack presence for unreviewed writers; other stacks count through otherStackTypesNaming',
  },
  'src/cli/commands/drift/revert-sibling.ts#otherStackTypesNaming#report.state.resources': {
    count: 1,
    why: 'reads the resource\'s own record by id',
  },
  'src/cli/commands/drift/revert-sibling.ts#customWriterRevertRefusal#report.state.resources': {
    count: 1,
    why: 'own-stack custom resources by dependency edge; other stacks are checked beside it through crossStackWriters',
  },
  'src/cli/commands/drift/revert-sibling.ts#unattributableIngressRevertRefusal#state.resources': {
    count: 1,
    why: 'reads the resource\'s own record by id; the writers come from the read context, other stacks included',
  },
  'src/deployment/cross-stack-writers.ts#createCrossStackWriterLoader#state.resources': {
    count: 2,
    why: 'whether the stack holds a type some writer can write into (the loader gate), and whether it holds a type of a global service',
  },
  'src/deployment/cross-stack-writers.ts#loadCrossStackWriters#state.resources': {
    count: 1,
    why: 'the same loader gate, asked before the stacks are listed',
  },
  'src/deployment/cross-stack-writers.ts#load#result?.state?.resources': {
    count: 1,
    why: 'reads ANOTHER stack\'s map to load its writers (the source of the other-stack population)',
  },
  'src/cli/commands/drift/compare.ts#warnIfPreV10BaselineGap#state.resources': { count: 1, why: NOT_A_WRITER_QUESTION },
  'src/cli/commands/drift/detect.ts#runDriftForStack#state.resources': {
    count: 5,
    why: `${NOT_A_WRITER_QUESTION}; an RDS member's cluster is looked up in its own stack on purpose, since only that stack's drift reports it`,
  },
  'src/cli/commands/drift/revert-apply.ts#applyRevertUpdate#args.report.state.resources': {
    count: 1,
    why: 'the stack-records scope a provider update consults for this stack\'s own live records',
  },
  'src/cli/commands/drift/revert-apply.ts#applyRevertUpdateInScope#report.state.resources': {
    count: 1,
    why: 'an RDS member\'s cluster in the same stack, which the member\'s revert can move as well, and whose row is then checked; no other stack\'s record is judged',
  },
  'src/cli/commands/drift/revert-deleted-refs.ts#deletedResourceIds#report.state.resources': {
    count: 2,
    why: 'a deleted row\'s own record by id, and every live record of the run (other stacks\' writers beside it through crossStackWriters) holding an id that is then not the deleted one\'s (go-to-k/cdkd#8655)',
  },
  'src/cli/commands/drift/revert-deleted-refs.ts#deletedValuesReaderMayName#report.state.resources': {
    count: 1,
    why: 'reads the reader\'s own record by id for its recorded dependency edges',
  },
  'src/cli/commands/drift/revert-deleted-refs.ts#deletedResourcesNamedByRevert#report.state.resources': {
    count: 1,
    why: 'reads the reverted resource\'s own record by id for the values its revert sends',
  },
  'src/cli/commands/drift/accept.ts#runAccept#report.state.resources': { count: 3, why: NOT_A_WRITER_QUESTION },
  'src/cli/commands/drift/revert.ts#runRevert#report.state.resources': { count: 4, why: NOT_A_WRITER_QUESTION },
  'src/cli/commands/drift/revert-own-order.ts#saveAwsOrder#loaded?.state.resources': { count: 1, why: NOT_A_WRITER_QUESTION },
  'src/cli/commands/drift/revert-own-order.ts#saveAwsOrder#loaded.state.resources': { count: 1, why: NOT_A_WRITER_QUESTION },
  'src/cli/commands/drift/revert-attestation.ts#writeAheadRevertAttestations#report.state.resources': {
    count: 1,
    why: NOT_A_WRITER_QUESTION,
  },
  'src/cli/commands/drift/revert-outcome.ts#revertDriftedOutcome#report.state.resources': {
    count: 2,
    why: 'physical-id needles for masking, and the same-stack managed policies this run did not compare (other stacks\' policies are siblings, stripped like same-stack ones)',
  },
  'src/cli/commands/drift/report-json.ts#unsettledRowsOf#report.state.resources': { count: 1, why: NOT_A_WRITER_QUESTION },
};

function tsFiles(dir: string): string[] {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    const rel = join(dir, name);
    if (statSync(join(ROOT, rel)).isDirectory()) return tsFiles(rel);
    return rel.endsWith('.ts') ? [rel] : [];
  });
}

const isNode = (v: unknown): v is Node =>
  typeof v === 'object' && v !== null && typeof (v as Node).type === 'string';

/** `<file>#<function>#<source>` of each whole-map read in `file`. */
function wholeMapReads(file: string): string[] {
  const text = readFileSync(join(ROOT, file), 'utf8');
  const parsed = parseSync(file, text);
  if (parsed.errors.length > 0) throw new Error(`${file}: ${parsed.errors[0]!.message}`);
  const out: string[] = [];
  const walk = (node: Node, fn: string, parent: Node | undefined): void => {
    let name = fn;
    if (node.type === 'FunctionDeclaration' || node.type === 'MethodDefinition') {
      const id = (node['id'] ?? node['key']) as Node | undefined;
      if (id && typeof id['name'] === 'string') name = id['name'];
    } else if (node.type === 'VariableDeclarator') {
      const id = node['id'] as Node;
      const init = node['init'] as Node | undefined;
      if (init && /Function/.test(init.type) && typeof id['name'] === 'string') name = id['name'];
    }
    if (node.type === 'MemberExpression' && !node['computed']) {
      const property = node['property'] as Node;
      const object = node['object'] as Node;
      const indexed = parent?.type === 'MemberExpression' && parent['object'] === node && parent['computed'];
      if (property['name'] === 'resources' && /(^|\.)state$/.test(text.slice(object.start, object.end)) && !indexed) {
        out.push(`${file}#${name}#${text.slice(node.start, node.end).replace(/\s+/g, '')}`);
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) for (const v of value) isNode(v) && walk(v, name, node);
      else if (isNode(value)) walk(value, name, node);
    }
  };
  walk(parsed.program as unknown as Node, '<anonymous>', undefined);
  return out;
}

describe('whole record-map reads in drift (go-to-k/cdkd#8605)', () => {
  const files = [...DIRS.flatMap(tsFiles), ...FILES];
  const counts = new Map<string, number>();
  for (const key of files.flatMap(wholeMapReads)) counts.set(key, (counts.get(key) ?? 0) + 1);

  it('finds reads at all (the walk sees its input)', () => {
    expect(files.length).toBeGreaterThan(20);
    expect(counts.size).toBeGreaterThan(5);
  });

  it('every read is pinned with its count, and no pin is stale', () => {
    const problems: string[] = [];
    for (const [key, n] of counts) {
      const pin = PINNED[relative(ROOT, join(ROOT, key))];
      if (pin === undefined) problems.push(`unclassified: ${key} (x${n})`);
      else if (pin.count !== n) problems.push(`count: ${key} is ${n}, pinned ${pin.count}`);
    }
    for (const key of Object.keys(PINNED)) if (!counts.has(key)) problems.push(`stale pin: ${key}`);
    expect(problems).toEqual([]);
  });

});
