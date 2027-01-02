// A resource at AWS's limit of 50 tags refuses a new tag until an old one is gone, so every
// provider that writes tags with two calls sends the removal first.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript-v6';
import { describe, expect, it } from 'vite-plus/test';

const ROOT = join(__dirname, '../../../src/provisioning');
const REMOVE = /^(Untag|RemoveTags|DeleteTags)\w*Command$/;
const ADD = /^(Tag|AddTags|CreateTags|CreateOrUpdateTags)\w*Command$/;

interface Pair {
  site: string;
  /** `Untag`, `RemoveTags` or `DeleteTags`. */
  shape: string;
  addFirst: boolean;
}

/** The function a call belongs to: a `tag:` / `untag:` member is its own, any other arrow is not. */
function owner(node: ts.Node): ts.Node {
  let at: ts.Node = node;
  while (at.parent) {
    at = at.parent;
    if (ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at)) return at;
    if (ts.isArrowFunction(at) && ts.isPropertyAssignment(at.parent)) return at;
  }
  return at;
}

export function tagCallPairs(file: string, text: string): Pair[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found = new Map<ts.Node, { add: number[]; remove: number[]; shape: string }>();
  const visit = (node: ts.Node): void => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)) {
      const kind = REMOVE.test(node.expression.text)
        ? 'remove'
        : ADD.test(node.expression.text)
          ? 'add'
          : undefined;
      if (kind) {
        const key = owner(node);
        const entry = found.get(key) ?? { add: [], remove: [], shape: '' };
        entry[kind].push(node.getStart());
        if (kind === 'remove') entry.shape = REMOVE.exec(node.expression.text)![1]!;
        found.set(key, entry);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...found]
    .filter(([, { add, remove }]) => add.length > 0 && remove.length > 0)
    .map(([node, { add, remove, shape }]) => {
      const name = (node as ts.FunctionDeclaration).name?.getText() ?? '<anonymous>';
      return { site: `${file}#${name}`, shape, addFirst: Math.min(...add) < Math.max(...remove) };
    });
}

const files = readdirSync(ROOT, { recursive: true, encoding: 'utf8' }).filter((f) =>
  f.endsWith('.ts')
);
const pairs = files.flatMap((f) =>
  tagCallPairs(relative(ROOT, join(ROOT, f)), readFileSync(join(ROOT, f), 'utf8'))
);

describe('tag removals are sent before tag additions (#10002)', () => {
  it.each([
    ['Untag', 45],
    ['RemoveTags', 10],
    ['DeleteTags', 3],
  ])('finds the providers that remove with %s', (shape, floor) => {
    expect(pairs.filter((p) => p.shape === shape).length).toBeGreaterThanOrEqual(floor);
  });

  it('every one of them removes first', () => {
    expect(pairs.filter((p) => p.addFirst).map((p) => p.site)).toEqual([]);
  });

  it('reports a function that adds first, also through a wrapped send', () => {
    const body = (first: string, second: string): string =>
      `async function f() { if (a) await send(() => c.send(new ${first}({}))); await c.send(new ${second}({})); }`;
    const verdict = (a: string, b: string): boolean | undefined =>
      tagCallPairs('x.ts', body(a, b))[0]?.addFirst;
    expect(verdict('TagResourceCommand', 'UntagResourceCommand')).toBe(true);
    expect(verdict('AddTagsToResourceCommand', 'RemoveTagsFromResourceCommand')).toBe(true);
    expect(verdict('CreateTagsCommand', 'DeleteTagsCommand')).toBe(true);
    expect(verdict('CreateOrUpdateTagsCommand', 'DeleteTagsCommand')).toBe(true);
    expect(verdict('UntagResourceCommand', 'TagResourceCommand')).toBe(false);
    const later = `async function f() { new UntagResourceCommand({}); new TagResourceCommand({}); new UntagResourceCommand({}); }`;
    expect(tagCallPairs('x.ts', later)[0]?.addFirst).toBe(true);
  });
});
