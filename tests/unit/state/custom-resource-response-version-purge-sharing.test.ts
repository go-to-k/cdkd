import { describe, it, expect } from 'vite-plus/test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
// TS7 ships the compiler API only under `typescript/unstable/*`, hence this typescript@6 alias.
import ts from 'typescript-v6';
import { companionFiles } from '../../../scripts/provider-companion-files.ts';

/**
 * Query the AST, not text: hand-rolled comment stripping fails on regex literals and nested
 * templates.
 */

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');

const PREFIX_SYMBOL = 'CUSTOM_RESOURCE_RESPONSE_PREFIX';
const LISTING_COMMAND = 'ListObjectVersionsCommand';
const IMPLEMENTATION_SITE = 'src/state/s3-noncurrent-version-purge.ts';
const DEFINITION_SITE = 'src/state/state-prefix.ts';
const REEXPORT_SITE = 'src/cli/commands/state-file-keys.ts';
const DELETE_COMMANDS = new Set(['DeleteObjectCommand', 'DeleteObjectsCommand']);
const PURGE_CALL = /^purgeNoncurrent[A-Za-z]*$/;

class ParseFailure extends Error {}

export function parseSource(fileName: string, text: string): ts.SourceFile {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const diagnostics =
    (source as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  if (diagnostics.length > 0) {
    const first = diagnostics[0];
    const detail = first ? ts.flattenDiagnosticMessageText(first.messageText, ' ') : 'unknown';
    throw new ParseFailure(`${fileName} failed to parse (${diagnostics.length} errors): ${detail}`);
  }
  return source;
}

function walk(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  node.forEachChild((child) => walk(child, visit));
}

export function namesIdentifier(source: ts.SourceFile, name: string): boolean {
  let found = false;
  walk(source, (n) => {
    if (!found && ts.isIdentifier(n) && n.text === name) found = true;
  });
  return found;
}

function listingAliases(source: ts.SourceFile): Set<string> {
  const names = new Set<string>([LISTING_COMMAND]);
  walk(source, (n) => {
    if (ts.isImportSpecifier(n) && (n.propertyName?.text ?? n.name.text) === LISTING_COMMAND) {
      names.add(n.name.text);
    }
  });
  return names;
}

export function hasScopedVersionListing(source: ts.SourceFile): boolean {
  const aliases = listingAliases(source);
  let found = false;
  walk(source, (n) => {
    if (found || !ts.isNewExpression(n)) return;
    const callee = n.expression;
    const named =
      (ts.isIdentifier(callee) && aliases.has(callee.text)) ||
      (ts.isPropertyAccessExpression(callee) && aliases.has(callee.name.text));
    if (!named) return;
    const arg = n.arguments?.[0];
    if (!arg) return;
    // Walk the whole argument: `...(cond && { Prefix })` is a spread with no `.name`.
    walk(arg, (m) => {
      if (!ts.isPropertyAssignment(m) && !ts.isShorthandPropertyAssignment(m)) return;
      const key = m.name;
      if (ts.isIdentifier(key) && key.text === 'Prefix') found = true;
      if (ts.isStringLiteral(key) && key.text === 'Prefix') found = true;
    });
  });
  return found;
}

export function deletesObjects(source: ts.SourceFile): boolean {
  let found = false;
  walk(source, (n) => {
    if (found) return;
    if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && DELETE_COMMANDS.has(n.expression.text)) {
      found = true;
    }
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === 'deleteRawObjects'
    ) {
      found = true;
    }
  });
  return found;
}

export function callsPurge(source: ts.SourceFile): boolean {
  let found = false;
  walk(source, (n) => {
    if (found || !ts.isCallExpression(n)) return;
    const callee = n.expression;
    if (ts.isIdentifier(callee) && PURGE_CALL.test(callee.text)) found = true;
    if (ts.isPropertyAccessExpression(callee) && PURGE_CALL.test(callee.name.text)) found = true;
  });
  return found;
}

function sourceFiles(): string[] {
  return execFileSync('git', ['ls-files', 'src/*.ts', 'src/**/*.ts'], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
  })
    .split('\n')
    .filter(Boolean);
}

const ast = (rel: string): ts.SourceFile =>
  parseSource(rel, readFileSync(join(REPO_ROOT, rel), 'utf-8'));

describe('custom-resource response purge is SHARED, not copied (issue #2340)', () => {
  const files = sourceFiles();
  const parsed = new Map(files.map((rel) => [rel, ast(rel)]));
  const EXCLUDED = new Set([DEFINITION_SITE, REEXPORT_SITE, IMPLEMENTATION_SITE]);
  // A provider or command plus its companion directory is judged as one unit, never file by file.
  const SPLIT_COMMANDS: Record<string, string> = { 'src/cli/commands/gc.ts': 'src/cli/commands/gc/' };
  const companionsOf = new Map(
    files.map((rel) => [
      rel,
      SPLIT_COMMANDS[rel] !== undefined
        ? files.filter((f) => f.startsWith(SPLIT_COMMANDS[rel]!))
        : companionFiles(join(REPO_ROOT, rel)).map((abs) => relative(REPO_ROOT, abs)),
    ])
  );
  const folded = new Set([...companionsOf.values()].flat());
  const unit = (rel: string): ts.SourceFile[] =>
    [rel, ...companionsOf.get(rel)!].map((r) => parsed.get(r) ?? ast(r));
  const anyOf = (rel: string, pred: (src: ts.SourceFile) => boolean): boolean =>
    unit(rel).some(pred);
  const candidates = files.filter(
    (rel) =>
      !folded.has(rel) &&
      anyOf(rel, (src) => namesIdentifier(src, PREFIX_SYMBOL) || hasScopedVersionListing(src))
  );
  const deleters = candidates.filter((rel) => !EXCLUDED.has(rel) && anyOf(rel, deletesObjects));

  describe('guard-the-guard: the classifier sees CODE and not comments', () => {
    const src = (text: string): ts.SourceFile => parseSource('probe.ts', text);

    it('does not match a symbol that appears only in a comment', () => {
      expect(namesIdentifier(src(`// ${PREFIX_SYMBOL}\nconst a = 1;`), PREFIX_SYMBOL)).toBe(false);
      expect(namesIdentifier(src(`/* ${PREFIX_SYMBOL} */ const a = 1;`), PREFIX_SYMBOL)).toBe(false);
      expect(callsPurge(src('// purgeNoncurrentKeyVersions(x)\nconst a = 1;'))).toBe(false);
    });

    it('still sees the symbol when it IS code', () => {
      expect(namesIdentifier(src(`const a = ${PREFIX_SYMBOL};`), PREFIX_SYMBOL)).toBe(true);
      expect(callsPurge(src('await purgeNoncurrentKeyVersions(a, b, c);'))).toBe(true);
      expect(callsPurge(src('await backend.purgeNoncurrentVersions(k);'))).toBe(true);
    });

    it('REGEX LITERALS containing slashes do not blind it (both fail the old stripper)', () => {
      expect(
        namesIdentifier(src(`const ok = !/^https?:\\/\\//.test(u); const a = ${PREFIX_SYMBOL};`), PREFIX_SYMBOL)
      ).toBe(true);
      expect(
        namesIdentifier(src(`const re = /[/*]/; const a = ${PREFIX_SYMBOL};`), PREFIX_SYMBOL)
      ).toBe(true);
    });

    it('a BACKTICK inside a string inside a template does not blind it', () => {
      const text = 'const t = `${"`"}`;\n// purgeNoncurrentKeyVersions(x)\nconst z = 1;';
      expect(callsPurge(src(text))).toBe(false);
    });

    it('an ALIASED import still counts as naming the command', () => {
      const text = `import { ${LISTING_COMMAND} as LOV } from '@aws-sdk/client-s3';\nnew LOV({ Bucket: b, Prefix: p });`;
      expect(namesIdentifier(src(text), LISTING_COMMAND)).toBe(true);
      expect(hasScopedVersionListing(src(text))).toBe(true);
    });

    it('sees Prefix inside the house SPREAD idiom', () => {
      const text = `new ${LISTING_COMMAND}({ Bucket: b, ...(s !== undefined && { Prefix: s }) });`;
      expect(hasScopedVersionListing(src(text))).toBe(true);
    });

    it('sees a NAMESPACE-imported constructor', () => {
      const text = `import * as S3 from '@aws-sdk/client-s3';\nnew S3.${LISTING_COMMAND}({ Bucket: b, Prefix: p });`;
      expect(hasScopedVersionListing(src(text))).toBe(true);
    });

    it('sees a quoted Prefix key', () => {
      expect(
        hasScopedVersionListing(src(`new ${LISTING_COMMAND}({ 'Prefix': p });`))
      ).toBe(true);
    });

    it('BLIND: a re-exported binding is invisible', () => {
      const text = `import { LOV } from './reexport.js';\nnew LOV({ Bucket: b, Prefix: p });`;
      expect(namesIdentifier(src(text), LISTING_COMMAND)).toBe(false);
      expect(hasScopedVersionListing(src(text))).toBe(false);
    });

    it('BLIND: a dynamic import destructure is invisible', () => {
      const text = `const { ${LISTING_COMMAND}: LOV } = await import('@aws-sdk/client-s3');\nnew LOV({ Prefix: p });`;
      expect(hasScopedVersionListing(src(text))).toBe(false);
    });

    it('BLIND: a local rebinding is invisible to the scoped-listing arm', () => {
      const text = `const LOV = ${LISTING_COMMAND};\nnew LOV({ Bucket: b, Prefix: p });`;
      expect(hasScopedVersionListing(src(text))).toBe(false);
    });

    it('BLIND: an ALIASED DELETE command escapes the deleter set entirely', () => {
      const text = `import { DeleteObjectsCommand as DOC } from '@aws-sdk/client-s3';\nawait c.send(new DOC({ Bucket: b }));`;
      expect(deletesObjects(src(text))).toBe(false);
    });

    it('an UNSCOPED listing is not a scoped one', () => {
      expect(
        hasScopedVersionListing(src(`new ${LISTING_COMMAND}({ Bucket: b, KeyMarker: k });`))
      ).toBe(false);
    });

    it('FAILS loudly when a scanned file no longer parses', () => {
      expect(() => parseSource('broken.ts', 'const a = (;')).toThrow(/failed to parse/);
    });
  });

  it('derives a population the fence can actually see', () => {
    expect(files.length).toBeGreaterThan(200);
    expect(files).toContain(IMPLEMENTATION_SITE);
    expect(namesIdentifier(parsed.get(DEFINITION_SITE)!, PREFIX_SYMBOL)).toBe(true);
    expect(namesIdentifier(parsed.get(REEXPORT_SITE)!, PREFIX_SYMBOL)).toBe(true);
    expect(hasScopedVersionListing(parsed.get(IMPLEMENTATION_SITE)!)).toBe(true);
    expect(deleters).toContain('src/provisioning/providers/custom-resource-provider.ts');
    expect(deleters).toContain('src/cli/commands/gc.ts');
    expect(deleters.length).toBeGreaterThanOrEqual(2);
    expect(companionsOf.get('src/provisioning/providers/custom-resource-provider.ts')).toContain(
      'src/provisioning/providers/custom-resource/response.ts'
    );
    expect(folded.has('src/provisioning/providers/custom-resource/response.ts')).toBe(true);
    expect(companionsOf.get('src/cli/commands/gc.ts')).toEqual(
      expect.arrayContaining(['src/cli/commands/gc/candidates.ts', 'src/cli/commands/gc/command.ts'])
    );
  });

  it('every in-population deleter CALLS the shared purge', () => {
    const missing = deleters.filter((rel) => !anyOf(rel, callsPurge));
    expect(missing).toEqual([]);
  });

  it('no in-population deleter so much as NAMES the version-listing command', () => {
    const copies = deleters.filter((rel) =>
      anyOf(rel, (src) => namesIdentifier(src, LISTING_COMMAND))
    );
    expect(copies).toEqual([]);
  });

  it('the purge is implemented exactly once in src', () => {
    const implementers = files.filter((rel) => {
      let found = false;
      walk(parsed.get(rel)!, (n) => {
        if (
          ts.isFunctionDeclaration(n) &&
          n.name?.text === 'purgeNoncurrentKeyVersions' &&
          n.body !== undefined
        ) {
          found = true;
        }
      });
      return found;
    });
    expect(implementers).toEqual([IMPLEMENTATION_SITE]);
  });

  it('the state backend method delegates rather than reimplementing', () => {
    const unit = files
      .filter(
        (rel) =>
          rel === 'src/state/s3-state-backend.ts' || rel.startsWith('src/state/s3-state-backend/')
      )
      .map((rel) => parsed.get(rel) ?? ast(rel));
    expect(unit.length).toBeGreaterThan(1);
    const listing = parsed.get('src/state/s3-state-backend/listing.ts') ?? ast('src/state/s3-state-backend/listing.ts');
    expect(callsPurge(listing)).toBe(true);
    expect(unit.filter((src) => namesIdentifier(src, LISTING_COMMAND))).toEqual([]);
  });

  it('the three whole-bucket emptiers are excluded by PROPERTY, not by name', () => {
    for (const rel of [
      'src/cli/commands/bootstrap-destroy.ts',
      'src/cli/commands/state-migrate.ts',
      'src/provisioning/providers/s3-bucket/update-delete.ts',
    ]) {
      const src = parsed.get(rel)!;
      expect(namesIdentifier(src, LISTING_COMMAND)).toBe(true);
      expect(hasScopedVersionListing(src)).toBe(false);
      expect(deleters).not.toContain(rel);
    }
  });
});
