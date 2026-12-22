import { describe, it, expect } from 'vite-plus/test';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript-v6';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const SCRIPTS_DIR = join(REPO_ROOT, 'scripts');

const FREE_TEXT_WORDS = new Set([
  'rationale',
  'rationales',
  'detail',
  'details',
  'description',
  'descriptions',
  'desc',
  'descs',
  'explanation',
  'justification',
  'reason',
  'note',
  'notes',
  'remark',
  'remarks',
  'summary',
  'caption',
  'prose',
]);

interface CellSite {
  readonly file: string;
  readonly line: number;
  readonly expression: string;
  readonly freeTextNames: readonly string[];
  readonly escaped: boolean;
}

const isIntermediateRead = (n: ts.Node): boolean => {
  const p = n.parent;
  if (!p) return false;
  if (ts.isPropertyAccessExpression(p) && p.expression === n) return true;
  if (ts.isPropertyAccessExpression(p) && p.name === n) return isIntermediateRead(p);
  if (ts.isCallExpression(p) && p.expression === n) return true;
  return false;
};

/** An element access's object is deliberately not intermediate: `e.rationales[i]` reads prose. */
const freeTextReads = (expr: ts.Expression): ts.Node[] => {
  const hits: ts.Node[] = [];
  const visit = (n: ts.Node): void => {
    if ((ts.isIdentifier(n) || ts.isStringLiteral(n)) && !isIntermediateRead(n)) {
      if (isFreeTextName(n.text)) hits.push(n);
    }
    ts.forEachChild(n, visit);
  };
  visit(expr);
  return hits;
};

const wordsOf = (name: string): string[] =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .flatMap((part) => part.split(/(?=[A-Z][a-z])/))
    .filter(Boolean)
    .map((w) => w.toLowerCase());

const isFreeTextName = (name: string): boolean => wordsOf(name).some((w) => FREE_TEXT_WORDS.has(w));

const additiveLeaves = (node: ts.Expression): ts.Expression[] => {
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return [...additiveLeaves(node.left), ...additiveLeaves(node.right)];
  }
  if (ts.isParenthesizedExpression(node)) return additiveLeaves(node.expression);
  return [node];
};

const literalText = (node: ts.Expression): string | undefined => {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    return [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join(' ');
  }
  return undefined;
};

const isRowChain = (leaves: readonly ts.Expression[]): boolean => {
  const texts = leaves.map(literalText).filter((x): x is string => x !== undefined);
  const first = texts[0];
  if (first === undefined || !/^\s*\|/.test(first)) return false;
  return (texts.join('').match(/\|/g) ?? []).length >= 2;
};

const escapeCellBindings = (source: string, file: string): string[] => {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const named = (n: ts.Node): boolean => ts.isIdentifier(n) && n.text === 'escapeCell';

  const ownsModule = (spec: string): boolean =>
    join(dirname(file), spec).replace(/\.(?:ts|mts|cts|js|mjs|cjs)$/, '') === 'markdown-table';

  const bindingNames = (name: ts.BindingName): ts.Identifier[] => {
    if (ts.isIdentifier(name)) return [name];
    return name.elements.flatMap((el) =>
      ts.isBindingElement(el) ? bindingNames(el.name) : []
    );
  };

  const walk = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) && n.importClause && !n.importClause.isTypeOnly) {
      const spec = ts.isStringLiteral(n.moduleSpecifier) ? n.moduleSpecifier.text : '<computed>';
      const clause = n.importClause;
      if (clause.name && named(clause.name)) {
        found.push(`default import from ${spec}`);
      }
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings) && named(clause.namedBindings.name)) {
          found.push(`namespace import from ${spec}`);
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (!named(el.name) || el.isTypeOnly) continue;
            if (el.propertyName) found.push(`import of ${el.propertyName.text} aliased from ${spec}`);
            else if (!ownsModule(spec)) found.push(`named import from ${spec}`);
            else found.push('OWNED');
          }
        }
      }
    }
    if (ts.isVariableDeclaration(n)) {
      for (const id of bindingNames(n.name)) {
        if (named(id)) found.push('local variable declaration');
      }
    }
    if (
      (ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)) &&
      n.name !== undefined &&
      named(n.name)
    ) {
      found.push('local declaration');
    }
    if (ts.isParameter(n)) {
      for (const id of bindingNames(n.name)) {
        if (named(id)) found.push('parameter binding');
      }
    }
    if (ts.isImportEqualsDeclaration(n) && !n.isTypeOnly && named(n.name)) {
      found.push('import-equals declaration');
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return found;
};

const isWrappedInEscapeCell = (node: ts.Node, stopAt: ts.Node): boolean => {
  for (let cur: ts.Node | undefined = node; cur && cur !== stopAt.parent; cur = cur.parent) {
    if (
      ts.isCallExpression(cur) &&
      ts.isIdentifier(cur.expression) &&
      cur.expression.text === 'escapeCell'
    ) {
      return true;
    }
  }
  return false;
};

const scanFreeTextCells = (source: string, file: string): CellSite[] => {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const out: CellSite[] = [];

  const recordCell = (expr: ts.Expression): void => {
    const hits = freeTextReads(expr);
    if (hits.length === 0) return;
    out.push({
      file,
      line: sf.getLineAndCharacterOfPosition(expr.getStart(sf)).line + 1,
      expression: expr.getText(sf).replace(/\s+/g, ' '),
      freeTextNames: [...new Set(hits.map((h) => (h as ts.Identifier | ts.StringLiteral).text))],
      escaped: hits.every((h) => isWrappedInEscapeCell(h, expr)),
    });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isExpression(node)) {
      const isChainRoot = !(
        node.parent &&
        ts.isBinaryExpression(node.parent) &&
        node.parent.operatorToken.kind === ts.SyntaxKind.PlusToken
      );
      if (isChainRoot) {
        const leaves = additiveLeaves(node);
        if (isRowChain(leaves)) {
          for (const leaf of leaves) {
            if (ts.isTemplateExpression(leaf)) {
              for (const span of leaf.templateSpans) recordCell(span.expression);
            } else if (literalText(leaf) === undefined) {
              recordCell(leaf);
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
};

const scriptFiles = (dir: string = SCRIPTS_DIR, prefix = ''): string[] =>
  readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      // Use `Dirent`, not `statSync`: following symlinks can recurse forever or throw on a broken
      // link.
      if (entry.isDirectory()) {
        return entry.name === 'node_modules' ? [] : scriptFiles(join(dir, entry.name), rel);
      }
      if (!entry.isFile()) return [];
      return /\.(?:ts|mts|cts|js|mjs|cjs)$/.test(entry.name) && !/\.d\.[cm]?ts$/.test(entry.name)
        ? [rel]
        : [];
    })
    .sort();

const FREE_TEXT_SITES_BY_FILE: Readonly<Record<string, number>> = {
  'audit-stateful-candidates.ts': 1,
  'build-integ-coverage-matrix.ts': 1,
  'build-scenario-coverage-matrix.ts': 2,
  'gen-async-operation-waits.ts': 2,
  'gen-cc-update-measurements.ts': 1,
  'gen-drift-readback-coverage.ts': 1,
  'gen-nested-key-coverage.ts': 3,
  'gen-provider-replace-branches.ts': 1,
  'gen-ref-segment-coverage.ts': 1,
  'gen-sdk-create-defaults.ts': 2,
  'gen-update-path-coverage.ts': 1,
  'gen-update-wrap-coverage.ts': 1,
};

describe('generated Markdown table cells (#2636)', () => {
  const sites = scriptFiles().flatMap((f) =>
    scanFreeTextCells(readFileSync(join(SCRIPTS_DIR, f), 'utf8'), f)
  );

  it('routes every free-text table cell through escapeCell', () => {
    expect(
      sites
        .filter((s) => !s.escaped)
        .map(
          (s) =>
            `scripts/${s.file}:${s.line} interpolates ${s.freeTextNames.join('/')} into a table ` +
            `row unescaped — wrap it in escapeCell() from scripts/markdown-table.ts: ${s.expression}`
        )
    ).toEqual([]);
  });

  it('still SEES every generator it used to — per-file counts, not a total', () => {
    const byFile: Record<string, number> = {};
    for (const s of sites) byFile[s.file] = (byFile[s.file] ?? 0) + 1;
    expect(
      byFile,
      'A count that GREW: you added a free-text cell — escape it, then bump the number here. ' +
        'A count that SHRANK or a file that vanished: the scanner or FREE_TEXT_WORDS stopped ' +
        'seeing that generator, which is the failure this floor exists to catch — fix the ' +
        'scanner, do not lower the number.'
    ).toEqual(FREE_TEXT_SITES_BY_FILE);
  });

  it('parses a plausible number of row-emitting scripts', () => {
    const emitters = scriptFiles().filter((f) => {
      const src = readFileSync(join(SCRIPTS_DIR, f), 'utf8');
      return /\n\s*(?:lines\.push\(|`\| )/.test(src) && /`\s*\|[^`]*\$\{/.test(src);
    });
    expect(emitters.length).toBeGreaterThanOrEqual(9);
    expect(scriptFiles().length).toBeGreaterThanOrEqual(30);
  });

  it('lets exactly ONE module bind escapeCell as a value, and refuses every decoy', () => {
    const offenders: string[] = [];
    for (const f of scriptFiles()) {
      const src = readFileSync(join(SCRIPTS_DIR, f), 'utf8');
      for (const b of escapeCellBindings(src, f)) {
        if (b === 'OWNED') continue;
        if (f === 'markdown-table.ts' && b === 'local variable declaration') continue;
        offenders.push(`scripts/${f}: ${b}`);
      }
    }
    expect(offenders).toEqual([]);

    const seen = (src: string, file = 'probe.ts'): string[] =>
      escapeCellBindings(src, file).filter((b) => b !== 'OWNED');

    expect(
      seen('const render = (e, escapeCell) => { lines.push(`| ${e.t} | ${escapeCell(e.rationale)} |`); };')
    ).toHaveLength(1);
    expect(seen('function render(escapeCell) { return escapeCell; }')).toHaveLength(1);
    expect(seen("import escapeCell = require('./decoy.ts');")).toHaveLength(1);

    expect(seen('function escapeCell(v) { return v; }')).toHaveLength(1);
    expect(seen("import { identity as escapeCell } from './decoy.ts';")).toHaveLength(1);
    expect(seen("import escapeCell from './decoy.ts';")).toHaveLength(1);
    expect(seen("import * as escapeCell from './decoy.ts';")).toHaveLength(1);
    expect(seen("import { escapeCell } from './decoy.ts';")).toHaveLength(1);
    expect(seen("const { escapeCell } = await import('./decoy.ts');")).toHaveLength(1);
    expect(seen("const { escapeCell } = require('./decoy.ts');")).toHaveLength(1);
    expect(seen('const escapeCell = (v) => v;')).toHaveLength(1);

    expect(seen("import { escapeCell } from './markdown-table.ts';")).toEqual([]);
    expect(seen("import type { escapeCell } from './decoy.ts';")).toEqual([]);
    expect(seen("import { type escapeCell } from './decoy.ts';")).toEqual([]);
    expect(seen("import { escapeCell } from '../markdown-table.ts';", 'sub/gen-x.ts')).toEqual([]);
    expect(seen("import { escapeCell } from './markdown-table.js';")).toEqual([]);
    expect(seen("import { escapeCell } from './sub/markdown-table.ts';")).toHaveLength(1);

    for (const file of Object.keys(FREE_TEXT_SITES_BY_FILE)) {
      expect(
        readFileSync(join(SCRIPTS_DIR, file), 'utf8'),
        `${file} uses escapeCell but does not import it`
      ).toContain("from './markdown-table.ts'");
    }
  });

  it('escapes the cells whose value comes from an AWS API, not from this repo', () => {
    const EXTERNALLY_SOURCED: ReadonlyArray<readonly [string, string]> = [
      ['audit-stateful-candidates.ts', 'c.typeName'],
      ['audit-stateful-candidates.ts', 'createOnly'],
    ];
    for (const [file, expr] of EXTERNALLY_SOURCED) {
      const src = readFileSync(join(SCRIPTS_DIR, file), 'utf8');
      expect(src, `${file}: ${expr} is no longer wrapped in escapeCell`).toContain(
        `escapeCell(${expr})`
      );
      const bare = `\${${expr}}`;
      const wrapped = `\${escapeCell(${expr})}`;
      const lines = src.split('\n').filter((l) => l.includes(bare) || l.includes(wrapped));
      expect(
        lines.filter((l) => l.includes(bare)),
        `${file}: an unwrapped \${${expr}} still reaches a row`
      ).toEqual([]);
      expect(
        lines.filter((l) => l.includes(wrapped)).length,
        `${file}: nothing renders ${expr} any more — prune this entry`
      ).toBeGreaterThan(0);
    }
  });

  describe('the scanner discriminates', () => {
    const scan = (src: string): CellSite[] => scanFreeTextCells(src, 'x.ts');

    it('flags an unescaped free-text cell', () => {
      const found = scan('lines.push(`| ${e.type} | ${e.rationale} |`);');
      expect(found.map((s) => s.escaped)).toEqual([false]);
    });

    it('accepts the escaped form', () => {
      expect(scan('lines.push(`| ${e.type} | ${escapeCell(e.rationale)} |`);')).toEqual([
        expect.objectContaining({ escaped: true }),
      ]);
    });

    it('accepts a nullish default INSIDE the call and refuses it outside', () => {
      expect(scan("lines.push(`| ${escapeCell(e.detail ?? '—')} |`);")[0]!.escaped).toBe(true);
      expect(scan("lines.push(`| ${escapeCell(e.detail) ?? '—'} |`);")[0]!.escaped).toBe(true);
      expect(scan("lines.push(`| ${e.detail ?? '—'} |`);")[0]!.escaped).toBe(false);
    });

    it('refuses a cell that escapes only ONE of two prose values', () => {
      const found = scan('lines.push(`| ${escapeCell(a.rationale) + b.detail} |`);');
      expect(found[0]!.escaped).toBe(false);
    });

    it('sees a cell in a `+`-built row, not only the first fragment', () => {
      const found = scan(
        'lines.push(`| ${t.type} | ` + `${t.rationale} | ` + `${t.count} |`);'
      );
      expect(found.map((s) => [s.expression, s.escaped])).toEqual([['t.rationale', false]]);
    });

    it('sees a non-literal leaf of a `+`-built row', () => {
      expect(scan("lines.push('| a | ' + e.rationale + ' |');")[0]).toMatchObject({
        expression: 'e.rationale',
        escaped: false,
      });
    });

    it('ignores a template that is not a table row', () => {
      expect(scan('lines.push(`add an entry with a ${e.rationale} |`);')).toEqual([]);
      expect(scan('lines.push(`| ${e.rationale}`);')).toEqual([]);
    });

    it('ignores a structural cell', () => {
      expect(scan('lines.push(`| ${e.resourceType} | ${e.count} |`);')).toEqual([]);
    });

    it('never reports a correctly-escaped cell, nor a count, as a violation', () => {
      expect(
        scan("lines.push(`| ${e.type} | ${e.notes.map((n) => escapeCell(n)).join('<br>')} |`);")
      ).toEqual([]);
      expect(scan("lines.push(`| ${e.type} | ${e.notes.map(escapeCell).join('<br>')} |`);")).toEqual(
        []
      );
      expect(scan('lines.push(`| ${e.type} | ${e.notes.filter(Boolean).length} |`);')).toEqual([]);
      expect(scan('lines.push(`| ${e.type} | ${report.summary.toFixed(0)} |`);')).toEqual([]);
      expect(
        scan("lines.push(`| ${e.type} | ${e.notes.some(Boolean) ? 'yes' : 'no'} |`);")
      ).toEqual([]);
    });

    it('has known blind spots, and they are pinned rather than described', () => {
      expect(scan("lines.push(`| ${e.type} | ${e.rationales.map((r) => r).join(', ')} |`);")).toEqual(
        []
      );
      expect(scan('const r = e.rationale;\nlines.push(`| ${e.type} | ${r} |`);')).toEqual([]);
      expect(scan("lines.push(['', r.type, r.rationale, ''].join(' | '));")).toEqual([]);
      expect(scan('lines.push(`| ${e.type} | ${e.rationale} |`);')).toHaveLength(1);
    });

    it('matches a free-text word inside a camelCase name', () => {
      expect(scan('lines.push(`| ${e.type} | ${e.sdkDetail} |`)')[0]!.freeTextNames).toEqual([
        'sdkDetail',
      ]);
    });
  });
});
