import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vite-plus/test';
import ts from 'typescript-v6';
import { familyLocation, readResolverFamily } from '../_resolver-family.js';

/** Methods returning secret-masked text with control characters NOT stripped; add any new one here. */
const RAW_MASKERS = [
  'maskSecretsRaw',
  'maskNeedlesForLog',
  'maskThenStripThenMask',
  'registeredLogTwin',
  'logTextOfLeaf',
  'logTwinText',
  'nameLogText',
  'outputNameLogText',
  'maskSecretsInText',
  'regionLogText',
  'straddleSafeTwin',
  'productLogTwin',
  'splitLogTwins',
  'dynamicReferenceNameLogText',
  'logTwinOfProduct',
  'resolveDynamicReferencesWithLogTwin',
] as const;

const SUBJECT = 'intrinsic-function-resolver-family.ts';

function rawSubject(): string {
  return readResolverFamily();
}

function blockCommentSpans(
  raw: string
): { line: number; length: number; prefix: string; openedFrom: 'comment' | 'code' }[] {
  const spans: { line: number; length: number; prefix: string; openedFrom: 'comment' | 'code' }[] =
    [];
  const re = /\/\*[\s\S]*?\*\//g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw)) !== null) {
    const lineStart = raw.lastIndexOf('\n', match.index) + 1;
    const prefix = raw.slice(lineStart, match.index);
    spans.push({
      line: raw.slice(0, match.index).split('\n').length,
      length: match[0].length,
      prefix: prefix.trimEnd().slice(-60),
      openedFrom: /^[\s*]*$/.test(prefix) ? 'comment' : 'code',
    });
  }
  return spans;
}

function subjectCode(): string {
  return (
    rawSubject()
      // Keep newlines so reported line numbers stay right.
      .replace(/\/\*[\s\S]*?\*\//g, (span) => '\n'.repeat((span.match(/\n/g) ?? []).length))
      .replace(/(^|[^:])\/\/.*$/gm, '$1')
  );
}

function referencesByEnclosingMethod(name: string): { line: number; method: string }[] {
  const src = ts.createSourceFile(SUBJECT, rawSubject(), ts.ScriptTarget.ES2022, true);
  const diagnostics =
    (src as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  expect(diagnostics.length, 'the subject does not parse; every rule below is vacuous').toBe(0);

  const out: { line: number; method: string }[] = [];
  const walk = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === name) {
      const isDeclarationName =
        (ts.isMethodDeclaration(node.parent) ||
          ts.isPropertyDeclaration(node.parent) ||
          ts.isFunctionDeclaration(node.parent) ||
          ts.isPropertySignature(node.parent) ||
          ts.isMethodSignature(node.parent)) &&
        node.parent.name === node;
      // Only same-name wiring (`Host.prototype.x = mixin.x`) is skipped; an alias is a reach and
      // must count.
      const wiring = ts.isPropertyAccessExpression(node.parent) ? node.parent.parent : undefined;
      const isWiring =
        ts.isTypeQueryNode(node.parent) ||
        (wiring !== undefined &&
          ts.isBinaryExpression(wiring) &&
          wiring.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isPropertyAccessExpression(wiring.left) &&
          ts.isPropertyAccessExpression(wiring.right) &&
          /\.prototype$/.test(wiring.left.expression.getText()) &&
          wiring.left.name.text === name &&
          wiring.right.name.text === name);
      // Only unaliased imports are skipped: an alias would hide its calls from this walk.
      const isPlainImport =
        ts.isImportSpecifier(node.parent) && node.parent.propertyName === undefined;
      if (!isDeclarationName && !isWiring && !isPlainImport) {
        let p: ts.Node | undefined = node.parent;
        let method = '<module scope>';
        while (p) {
          if (ts.isMethodDeclaration(p) && ts.isIdentifier(p.name)) {
            method = p.name.text;
            break;
          }
          if (ts.isFunctionDeclaration(p) && p.name) {
            method = p.name.text;
            break;
          }
          p = p.parent;
        }
        out.push({ line: src.getLineAndCharacterOfPosition(node.getStart(src)).line + 1, method });
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(src);
  return out;
}

describe('the resolver has ONE exit from the masking machinery (go-to-k/cdkd#3426)', () => {
  const code = subjectCode();

  it('sees a subject of the size and shape it claims to guard', () => {
    expect(code.length, 'the subject read back too small to be the real file').toBeGreaterThan(
      150_000
    );
    const SELF =
      '\\s*(?:(?:this: IntrinsicFunctionResolver|masker: ResolverMasker|resolver: IntrinsicFunctionResolver),\\s*)?';
    const ARGS = (first: string): string =>
      `${SELF}${first}: string,\\s*context\\?: ResolverContext,?\\s*\\): string`;
    expect(code, 'the display builder is gone or renamed').toMatch(
      new RegExp(`displayMasked\\(${ARGS('value')}`)
    );
    expect(code, 'the bare masker this rule is about is gone or renamed').toMatch(
      new RegExp(`maskSecretsRaw\\(${ARGS('text')}`)
    );
    expect(code, 'the pre-go-to-k/cdkd#3426 masker name is back').not.toMatch(
      /\bmaskSecretsForLog\(/
    );

    // A `/*` in a string or line comment would swallow real code from `code` and turn the scans
    // green.
    for (const span of blockCommentSpans(rawSubject())) {
      expect(
        span.openedFrom,
        `a block-comment opener at ${familyLocation(span.line)} is not one (prefix: ${JSON.stringify(span.prefix)}), ` +
          `so the stripper removed ${span.length} characters the scan then could not see`
      ).toBe('comment');
    }
  });

  it('routes a LARGE population through the builder, so the rule is not vacuous', () => {
    const rendered = code.match(/\bdisplayMasked\(\s*[\w.]+,/g) ?? [];
    expect(rendered.length, 'display-builder call sites').toBeGreaterThanOrEqual(107);
  });

  it('CONTAINS the bare masker: only the strip-and-mask helper may call it', () => {
    const refs = referencesByEnclosingMethod('maskSecretsRaw');
    expect(
      refs
        .filter((r) => r.method !== 'maskThenStripThenMask')
        .map((r) => `${familyLocation(r.line)} in ${r.method}`),
      'a call to the bare masker escaped `maskThenStripThenMask`. Its result is masked but NOT ' +
        'control-stripped, so rendering it anywhere lets a template-supplied name carry ESC / CR / ' +
        'U+2028 to a terminal (go-to-k/cdkd#3426). Use `displayMasked(this, value, context)`.'
    ).toEqual([]);
    // Exactly two calls: mask, strip, mask.
    expect(refs.length, 'the bare masker is called nowhere; the composition was gutted').toBe(2);
  });

  it('CONTAINS the strip-and-mask helper: only the builder may call it', () => {
    const refs = referencesByEnclosingMethod('maskThenStripThenMask');
    expect(
      refs
        .filter((r) => r.method !== 'displayMasked')
        .map((r) => `${familyLocation(r.line)} in ${r.method}`),
      'a call to `maskThenStripThenMask` escaped `displayMasked`. It strips control characters but ' +
        'does NOT run `displaySafe`, so U+2028 / U+2029 and the bidi overrides survive. Use ' +
        '`displayMasked(this, value, context)`, which is that composition plus the sanitizer.'
    ).toEqual([]);
    expect(refs.length, 'the builder no longer composes the strip-and-mask helper').toBe(1);
  });

  it('has NO interpolation of a raw masker, whatever encloses it', () => {
    const offenders = code
      .split('\n')
      .map((line, i) => ({ line: i + 1, text: line }))
      .filter(({ text }) =>
        new RegExp(`\\$\\{\\s*(?:\\w+\\.)?(${[...RAW_MASKERS].join('|')})\\(`).test(text)
      )
      .map(({ line, text }) => `${familyLocation(line)}  ${text.trim()}`);

    expect(
      RAW_MASKERS.length,
      'the name list is empty, so this rule scans for nothing'
    ).toBeGreaterThanOrEqual(14);
    expect(
      offenders,
      'This interpolates a masking ANSWER straight into a message. Those helpers answer "does this ' +
        'text contain a recorded secret" and make NO claim about CONTROL CHARACTERS, so the ' +
        'rendered line can carry ESC / CR / U+2028 from a template-supplied name and redraw an ' +
        "operator's terminal. Render through `displayMasked(this, value, context)` -- or " +
        '`displayLeaf(this, value, context)` for a log-twin leaf.'
    ).toEqual([]);
  });

  it('masks list ENTRIES through the builder, not one call away from the render', () => {
    expect(
      code,
      'the available-outputs list builder stopped rendering through `displayMasked`, so its ' +
        'callers interpolate producer-supplied output names that are masked but not stripped'
    ).toMatch(/shown\.map\(\(k\) => displayMasked\(masker, k, context\)\)/);
  });

  it('keeps the builders DELEGATING, so listing them in MASKERS stays true', () => {
    expect(code).toMatch(
      /displayMasked\([^)]*\): string \{\s*const shown = maskedLookupText\(value\) \?\? value;\s*return displaySafe\(maskThenStripThenMask\(masker, shown, context\)\);\s*\}/
    );
    expect(code).toMatch(
      /displayLeaf\([^)]*\): string \{[^}]*if \(shown !== undefined\) return displayMasked\(resolver, shown, context\);\s*return displayMasked\(resolver, logTextOfLeaf\(resolver, value, context\), context\);\s*\}/
    );
    expect(code).toMatch(/return displaySafe\(mask\(stripControlChars\(mask\(text\)\)\)\);/);
  });
});
