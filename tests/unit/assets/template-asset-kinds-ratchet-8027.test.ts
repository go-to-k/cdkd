/**
 * Population check for go-to-k/cdkd#8027: every `.template.json` file name the
 * installed aws-cdk-lib writes is classified as a template cdkd deploys ITSELF
 * (never published) or one to PUBLISH, and `isTemplateCdkdDeploysItself` must
 * agree on generated source paths of each kind.
 *
 * The exclusion was once `endsWith('.template.json')`, which dropped the
 * Service Catalog product template Service Catalog reads from S3 — a
 * recurrence of the `.json` exclusion PR #884 replaced (it dropped a Step
 * Functions ASL asset). A new kind aws-cdk-lib starts writing fails here as UNCLASSIFIED
 * instead of being decided silently.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import { isTemplateCdkdDeploysItself } from '../../../src/assets/asset-manifest-loader.js';

/**
 * Each kind by the static suffix after its file name's last `${...}`:
 * - `stack`: the stack's own template, beside `<artifactId>.assets.json`.
 * - `nested`: a NestedStack template, which NestedStackProvider deploys.
 * - `publish`: read from S3 by another service (Service Catalog).
 */
const KINDS: Record<string, 'stack' | 'nested' | 'publish'> = {
  '.template.json': 'stack',
  '.nested.template.json': 'nested',
  '.product.template.json': 'publish',
};

const cdkLibRoot = dirname(createRequire(import.meta.url).resolve('aws-cdk-lib/package.json'));

function jsFiles(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) jsFiles(p, out);
    else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

interface Site {
  file: string;
  literal: string;
}

function templateNameSites(): { sites: Site[]; unparsed: string[] } {
  const sites: Site[] = [];
  const unparsed: string[] = [];
  for (const file of jsFiles(cdkLibRoot)) {
    const src = readFileSync(file, 'utf8');
    const mentions = src.split('.template.json').length - 1;
    if (mentions === 0) continue;
    const literals = [...src.matchAll(/`([^`]*\.template\.json)`/g)].map((m) => m[1]!);
    // Fail closed per OCCURRENCE: a second name spelled another way (a quoted
    // string, a concatenation) beside a parsed literal must not slip by.
    if (literals.length !== mentions) {
      unparsed.push(`${file}: ${mentions} mention(s), ${literals.length} parsed`);
    }
    for (const literal of literals) sites.push({ file, literal });
  }
  return { sites, unparsed };
}

/** The first template literal in `<cdkLibRoot>/<rel>` that `re` matches. */
function literalIn(rel: string, re: RegExp): string | undefined {
  return readFileSync(join(cdkLibRoot, rel), 'utf8').match(re)?.[0];
}

/** Sample values for each `${...}`: CDK artifact ids may contain `.`. */
const SAMPLE_IDS = ['MyStack', 'My.Stack', 'devStageApi6B226F7F', 'a.b.c'];

function instantiate(literal: string, id: string): string {
  return literal.replace(/\$\{[^}]*\}/g, id);
}

function staticSuffix(literal: string): string {
  const i = literal.lastIndexOf('}');
  return i === -1 ? literal : literal.slice(i + 1);
}

describe('every .template.json kind aws-cdk-lib writes is classified (#8027)', () => {
  const { sites, unparsed } = templateNameSites();

  it('parses a file-name literal out of every .template.json mention in aws-cdk-lib', () => {
    expect(unparsed).toEqual([]);
    // Floor: the stack, nested and product (incl. ProductStackHistory) sites.
    expect(sites.length).toBeGreaterThanOrEqual(5);
  });

  it('has no unclassified kind', () => {
    const unclassified = sites.filter((s) => !(staticSuffix(s.literal) in KINDS));
    expect(unclassified).toEqual([]);
    expect(new Set(sites.map((s) => KINDS[staticSuffix(s.literal)]))).toEqual(
      new Set(['stack', 'nested', 'publish'])
    );
  });

  it('names the asset manifest and the stack template after the same artifact id', () => {
    // `stackTemplateFileBeside` derives the stack template from the manifest
    // name; if aws-cdk-lib stopped pairing them, every stack template would
    // become publishable (an extra upload on every deploy) with no failure.
    expect(
      literalIn(
        'core/lib/stack-synthesizers/asset-manifest-builder.js',
        /artifactId=`\$\{stack\.artifactId\}\.assets`,manifestFile=`\$\{artifactId\}\.json`/
      )
    ).toBeDefined();
    expect(
      literalIn('core/lib/stack.js', /templateFile=`\$\{this\.artifactId\}\.template\.json`/)
    ).toBeDefined();
  });

  it('isTemplateCdkdDeploysItself agrees with each kind on generated paths', () => {
    const wrong: string[] = [];
    for (const { literal } of sites) {
      const kind = KINDS[staticSuffix(literal)];
      for (const id of SAMPLE_IDS) {
        const sourcePath = instantiate(literal, id);
        for (const manifestId of [id, 'Other', 'Other.Parent']) {
          const manifestPath = `/out/assembly-S/${manifestId}.assets.json`;
          // A stack template is cdkd's ONLY when it is the stack's own: the
          // one beside the manifest holding it.
          const expected =
            kind === 'nested' || (kind === 'stack' && sourcePath === `${manifestId}.template.json`);
          if (isTemplateCdkdDeploysItself(sourcePath, manifestPath) !== expected) {
            wrong.push(`${sourcePath} in ${manifestPath}: expected deploys-itself=${expected}`);
          }
        }
      }
    }
    expect(wrong).toEqual([]);
  });
});
