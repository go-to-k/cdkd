/** The scan of what `readCurrentState` builds below the top level, on small providers. */
import ts from 'typescript-v6';
import { describe, expect, it } from 'vite-plus/test';
import { ReadMembers, memberProblems, memberRow } from '../../../scripts/drift-readback-members.js';

const SDK = `
  export interface Rule { Name?: string; Prefix?: string; Tags?: { Key?: string; Value?: string }[] }
  export interface Output { Rules?: Rule[]; Attributes?: Record<string, unknown> }
  export declare function send(): Promise<Output>;
`;
const TYPE = 'AWS::Test::Thing';

function rowOf(body: string, paths: string[], more: { companion?: string; notReadable?: string[] } = {}) {
  const files: Record<string, string> = {
    '/sdk.d.ts': SDK,
    '/provider.ts': `import { send } from './sdk';
      import * as part from './part';
      export class ThingProvider { ${body} }`,
    '/part.ts': `import { send } from './sdk'; ${more.companion ?? 'export const none = 0;'}`,
  };
  const options: ts.CompilerOptions = {
    ...{ strict: true, target: ts.ScriptTarget.ES2022 },
    ...{ module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler },
  };
  const host = ts.createCompilerHost(options);
  const [sourceOf, onDisk, readDisk] = [host.getSourceFile, host.fileExists, host.readFile];
  host.fileExists = (name) => name in files || onDisk(name);
  host.readFile = (name) => files[name] ?? readDisk(name);
  host.directoryExists = () => true;
  host.getSourceFile = (name, target) =>
    name in files ? ts.createSourceFile(name, files[name]!, target, true) : sourceOf(name, target);
  const scan = new ReadMembers(ts.createProgram(['/provider.ts', '/part.ts'], options, host));
  const of = { file: '/provider.ts', className: 'ThingProvider', companionFiles: ['/part.ts'], type: TYPE };
  const split = (all: string[]): string[][] => all.map((path) => path.split('.'));
  return memberRow(scan, of, split(paths), split(more.notReadable ?? []));
}
const read = (body: string): string => `async readCurrentState(id: string, _l: string, resourceType: string) { ${body} }`;
const RULES = ['Rules.Name', 'Rules.Prefix', 'Rules.Tags', 'Rules.Tags.Key'];

describe('the members a read can return', () => {
  it.each([
    ['an SDK answer handed on', 'const { Rules } = await send(); return { Rules };', ''],
    ['a literal that names them all', 'const o = await send(); return { Rules: o.Rules?.map((r) => ({ Name: r.Name, Prefix: r.Prefix, Tags: r.Tags })) };', ''],
    ['a literal without one', 'const o = await send(); return { Rules: o.Rules?.map((r) => ({ Name: r.Name, Tags: r.Tags })) };', 'Rules.Prefix'],
    [
      'the mapper of Array.from without one',
      'const o = await send(); return { Rules: Array.from(o.Rules ?? [], (r) => ({ Name: r.Name, Tags: r.Tags })) };',
      'Rules.Prefix',
    ],
    [
      'the mapper of Array.from that adds one',
      "const o = await send(); const base = (o.Rules ?? []).map((r) => ({ Name: r.Name, Tags: r.Tags })); return { Rules: Array.from(base, (r) => ({ ...r, Prefix: 'p' })) };",
      '',
    ],
    [
      'a key that a case narrows',
      "const o = await send(); const key = (['Rules', 'Other'] as const)[o.Rules ? 0 : 1]; const out: Record<string, unknown> = {}; switch (key) { case 'Rules': out[key] = [{ Name: 'n', Tags: [{ Key: 'k' }] }]; break; case 'Other': out[key] = [{ Prefix: 'p' }]; break; } return out;",
      'Rules.Prefix',
    ],
    ['the rest of an SDK member', 'const o = await send(); return { Rules: o.Rules?.map(({ Prefix: _p, ...rest }) => ({ ...rest })) };', 'Rules.Prefix'],
    ['the rest as the mapper of Array.from', 'const o = await send(); return { Rules: Array.from(o.Rules ?? [], ({ Tags: _t, ...rest }) => rest) };', 'Rules.Tags'],
    ['a member with parts, left out once', 'const o = await send(); return { Rules: o.Rules?.map((r) => ({ Name: r.Name, Prefix: r.Prefix })) };', 'Rules.Tags'],
    [
      'a member written later',
      "const o = await send(); const out: Record<string, unknown> = {}; const one: Record<string, unknown> = { Name: 'a' }; one['Tags'] = o.Rules![0]!.Tags; out['Rules'] = [one]; return out;",
      'Rules.Prefix',
    ],
    ['the branch of another type', `const o = await send(); if (resourceType === 'AWS::Test::Other') return { Rules: o.Rules }; return { Rules: [{ Name: 'a', Tags: o.Rules![0]!.Tags }] };`, 'Rules.Prefix'],
  ])('%s', (_name, body, left) => {
    const row = rowOf(read(body), RULES);
    expect(row.undecided).toEqual({});
    expect(row.left.join()).toBe(left);
  });

  it('follows a function of a companion file that takes this', () => {
    const companion = `export async function readCurrentState(this: object) { const o = await send(); return { Rules: o.Rules?.map(named) }; }
      const named = (r: { Name?: string }) => ({ Name: r.Name });`;
    expect(rowOf('', RULES, { companion }).left).toEqual(['Rules.Prefix', 'Rules.Tags']);
  });

  it.each([
    ['a computed key', "const out: Record<string, unknown> = {}; out[id] = 1; return { Rules: out };"],
    ['parsed JSON', 'return { Rules: JSON.parse(id) };'],
    ['an untyped map', 'const o = await send(); return { Rules: o.Attributes };'],
    ['a property the scan never sees', 'return {};'],
  ])('%s is undecided, never left out', (_name, body) => {
    const row = rowOf(read(body), RULES);
    expect(row.left).toEqual([]);
    expect(row.undecided).toEqual({ Rules: ['Name', 'Prefix', 'Tags', 'Tags.Key'] });
  });

  it('a member the schema calls read-only needs no row', () => {
    const row = rowOf(read("return { Rules: [{ Name: 'a' }] };"), RULES, { notReadable: ['Rules.Tags'] });
    expect(row).toMatchObject({ read: 1, notReadable: 2, left: ['Rules.Prefix'] });
  });

  it('a class without a read is an error, not a clean row', () => {
    expect(() => rowOf('', RULES)).toThrow('no readCurrentState');
  });
});

describe('the baseline', () => {
  const row = { resourceType: TYPE, read: 1, notReadable: 0, left: ['Rules.Prefix'], undecided: { Tags: ['Key'] }, why: { Tags: 'computed key' } };
  const baseline = { left: { [TYPE]: [['why', 'Rules.Prefix'] as const] }, undecided: { [TYPE]: { Tags: 1 } } };

  it('is quiet where it matches', () => {
    expect(memberProblems([row], baseline)).toEqual([]);
  });

  it('fails on a member it does not hold', () => {
    const problems = memberProblems([row], { left: {}, undecided: {} });
    expect(problems.map((one) => one.split(':')[0])).toEqual(['left out', 'undecided']);
    expect(problems[1]).toContain('(computed key)');
  });

  it('fails on a row that is no longer needed, also for a type that is gone', () => {
    const now = { ...row, left: [], undecided: {} };
    expect(memberProblems([now], baseline)).toHaveLength(2);
    expect(memberProblems([], baseline)).toHaveLength(2);
  });
});
