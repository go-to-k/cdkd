import { readFileSync, readdirSync, statSync, writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import ts from 'typescript-v6';
import { join, relative, sep } from 'node:path';

const ROOT = join(import.meta.dirname, '..');

/**
 * Load-bearing: lower admits nearly-all-holes templates that match anything; higher strands real
 * quotations.
 */
export const MIN_TEMPLATE_LITERAL_CHARS = 12;

const GENERATED_DIRS = new Set(['_generated']);

/**
 * The only escape hatch: each entry needs a real reason, and there is deliberately no per-message
 * exemption.
 */
export const FOREIGN_ERROR_NAMES: ReadonlyMap<string, string> = new Map([
  [
    'CredentialsProviderError',
    'Raised by the AWS SDK credential chain before cdkd code runs; quoted on the proxy page as the first thing a user behind a TLS-terminating proxy actually sees.',
  ],
]);

export const FLOORS = {
  pages: 40,
  fencedBlocks: 300,
  fencedLines: 2500,
  errorNames: 20,
  templates: 5_000,
} as const;

export type Verdict =
  | 'anchored'
  | 'foreign-allowed'
  | 'unknown-class'
  | 'no-source-anchor'
  | 'truncated-quotation';

export interface Finding {
  file: string;
  line: number;
  errorName: string;
  message: string;
  verdict: Verdict;
}

export function deriveErrorNames(sourceFiles: ReadonlyArray<string>): Set<string> {
  /**
   * `Error` is seeded: plain Errors print as `Error:` and their messages must still be
   * anchor-checked.
   */
  const names = new Set<string>(['Error']);
  for (const file of sourceFiles) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/this\.name\s*=\s*['"]([A-Za-z][A-Za-z0-9]*)['"]/g)) {
      names.add(m[1]!);
    }
  }
  return names;
}

export function collectSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir).sort()) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) collectSourceFiles(p, out);
    else if (entry.endsWith('.ts')) out.push(p);
  }
  return out;
}

export function collectDocPages(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir).sort()) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) {
      if (!GENERATED_DIRS.has(entry)) collectDocPages(p, out);
    } else if (entry.endsWith('.md')) out.push(p);
  }
  return out;
}

export interface Template {
  re: RegExp;
}

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const HOLE = '[\\s\\S]*?';

/**
 * Deliberately wider than `...`: two dots, spaced dots and U+2026 must also count, or the refusal
 * is bypassed.
 */
const ELLIPSIS_TAIL = /(?:\.\s*){2,}$|\u2026$/;


const MAX_TEMPLATE_CHARS = 600;

/**
 * Use TypeScript's parser, not a regex or hand scanner (`typescript-v6`: TS7 has the stable API
 * only under `typescript/unstable/*`).
 */
export function scanTemplateLiterals(
  text: string
): Array<{ raw: string; start: number; end: number }> {
  const sf = parseOrRefuse(text);
  const out: Array<{ raw: string; start: number; end: number }> = [];

  const visit = (node: ts.Node): void => {
    if (ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
      const start = node.getStart(sf);
      const end = node.getEnd();
      out.push({ raw: text.slice(start + 1, end - 1), start, end });
      return;
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sf, visit);

  out.sort((a, b) => a.start - b.start);
  return out;
}

/**
 * Refuses a partial tree: an unparseable file would silently lose templates while the counts still
 * look plausible.
 */
function parseOrRefuse(text: string): ts.SourceFile {
  const sf = ts.createSourceFile('scan.ts', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const diagnostics = (sf as unknown as { parseDiagnostics?: ReadonlyArray<unknown> })
    .parseDiagnostics;
  if (diagnostics && diagnostics.length > 0) {
    throw new Error(
      `refusing to scan: ${diagnostics.length} parse diagnostic(s); a partial tree silently drops templates`
    );
  }
  return sf;
}

export function templateLiteralParts(
  text: string
): Array<{ parts: string[]; start: number; end: number }> {
  const sf = parseOrRefuse(text);
  const out: Array<{ parts: string[]; start: number; end: number }> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isNoSubstitutionTemplateLiteral(node)) {
      out.push({ parts: [node.text], start: node.getStart(sf), end: node.getEnd() });
      return;
    }
    if (ts.isTemplateExpression(node)) {
      out.push({
        parts: [node.head.text, ...node.templateSpans.map((span) => span.literal.text)],
        start: node.getStart(sf),
        end: node.getEnd(),
      });
      return;
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sf, visit);
  out.sort((a, b) => a.start - b.start);
  return out;
}

export function concatParts(left: readonly string[], right: readonly string[]): string[] {
  if (left.length === 0) return [...right];
  return [...left.slice(0, -1), left[left.length - 1]! + right[0]!, ...right.slice(1)];
}

export function extractTemplates(sourceFiles: ReadonlyArray<string>): Template[] {
  const out: Template[] = [];
  const seen = new Set<string>();

  const add = (parts: readonly string[], rawText: string): void => {
    // Trim only the outer edges: a space next to a hole is text the message really prints.
    const collapsed = parts.map((part) => part.replace(/\s+/g, ' '));
    collapsed[0] = collapsed[0]!.replace(/^ /, '');
    collapsed[collapsed.length - 1] = collapsed[collapsed.length - 1]!.replace(/ $/, '');
    const literal = collapsed.join('');
    // The cap applies to the RAW text with holes; capping literal chars would let mostly-holes
    // templates through.
    if (rawText.replace(/\s+/g, ' ').trim().length > MAX_TEMPLATE_CHARS) return;
    if (literal.length < MIN_TEMPLATE_LITERAL_CHARS) return;

    const source = collapsed.map(esc).join(HOLE);
    if (seen.has(source)) return;
    seen.add(source);
    out.push({
      re: new RegExp(`^${source}$`),
    });
  };

  for (const file of sourceFiles) {
    const text = readFileSync(file, 'utf8');
    let tokens;
    try {
      tokens = templateLiteralParts(text);
    } catch (e) {
      throw new Error(`${file}: ${e instanceof Error ? e.message : String(e)}`);
    }
    let run: string[] = [];
    let runRaw = '';
    for (let k = 0; k < tokens.length; k++) {
      const tok = tokens[k]!;
      const nextTok = tokens[k + 1];
      // Each literal is also registered alone, since a concatenation may splice a real message
      // with an unrelated neighbor.
      const tokRaw = text.slice(tok.start + 1, tok.end - 1);
      add(tok.parts, tokRaw);
      run = concatParts(run, tok.parts);
      runRaw += tokRaw;
      if (nextTok && /^\s*\+\s*$/.test(text.slice(tok.end, nextTok.start))) continue;
      add(run, runRaw);
      run = [];
      runRaw = '';
    }
  }
  return out;
}

export function matchesSourceTemplate(
  message: string,
  templates: ReadonlyArray<Template>
): boolean {
  const subject = message.trim();
  if (subject.length === 0) return false;
  /**
   * Must run before matching: a trailing hole's wildcard absorbs the dots, so a later refusal
   * would never fire.
   */
  if (looksTruncated(subject)) return false;
  return templates.some((t) => t.re.test(subject));
}

export function looksTruncated(message: string): boolean {
  return ELLIPSIS_TAIL.test(message.trim());
}

export interface PageScan {
  findings: Finding[];
  fencedBlocks: number;
  fencedLines: number;
}

export function scanPage(
  relPath: string,
  text: string,
  errorNames: ReadonlySet<string>,
  templates: ReadonlyArray<Template>
): PageScan {
  const findings: Finding[] = [];
  let fencedBlocks = 0;
  let fencedLines = 0;
  let inFence = false;

  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      if (!inFence) fencedBlocks++;
      inFence = !inFence;
      continue;
    }
    if (!inFence) continue;
    fencedLines++;

    const m = /^\s*((?:[A-Za-z][A-Za-z0-9]*)?Error):\s+(\S.*)$/.exec(line);
    if (!m) continue;
    const [, errorName, firstLine] = m as unknown as [string, string, string];

    // Capture before the absorption loop moves `i`, so a wrapped message reports its starting
    // line.
    const startLine = i + 1;
    const parts = [firstLine];
    for (let j = i + 1; j < lines.length; j++) {
      const cont = lines[j]!;
      if (
        cont.trim() === '' ||
        /^\s*```/.test(cont) ||
        /^\s*Caused by:/.test(cont) ||
        /^\s*((?:[A-Za-z][A-Za-z0-9]*)?Error):\s+\S/.test(cont)
      ) {
        break;
      }
      parts.push(cont.trim());
      fencedLines++;
      i = j;
    }
    const message = parts.join(' ');

    let verdict: Verdict;
    if (!errorNames.has(errorName)) {
      verdict = FOREIGN_ERROR_NAMES.has(errorName) ? 'foreign-allowed' : 'unknown-class';
    } else if (matchesSourceTemplate(message, templates)) {
      verdict = 'anchored';
    } else {
      verdict = looksTruncated(message) ? 'truncated-quotation' : 'no-source-anchor';
    }
    findings.push({ file: relPath, line: startLine, errorName, message, verdict });
  }
  return { findings, fencedBlocks, fencedLines };
}

export const BLOCKING: ReadonlySet<Verdict> = new Set<Verdict>([
  'unknown-class',
  'no-source-anchor',
  'truncated-quotation',
]);

/** Keep both accept and reject cases: the floors cannot catch a predicate stuck at "pass". */
export const SELF_PROBE_CASES: ReadonlyArray<{
  what: string;
  line: string;
  errorNames: string[];
  source: string;
  expect: Verdict | 'no-finding';
}> = [
  {
    what: 'a message that instantiates a real template',
    line: 'StateError: State has been modified by another process. Expected ETag: "abc", but state has changed.',
    errorNames: ['StateError'],
    source:
      'throw new StateError(`State has been modified by another process. Expected ETag: ${etag}, but state has changed.`)',
    expect: 'anchored',
  },
  {
    what: 'a hole in the MIDDLE of the phrase still matches (the shape a word-run test got wrong)',
    line: 'ProvisioningError: Failed to create resource MyBucket',
    errorNames: ['ProvisioningError'],
    source: 'throw new ProvisioningError(`Failed to ${verb} resource ${logicalId}`)',
    expect: 'anchored',
  },
  {
    what: 'a different message is NOT matched by that same wildcard template',
    line: 'ProvisioningError: Failed to publish asset: Access Denied',
    errorNames: ['ProvisioningError'],
    source: 'throw new ProvisioningError(`Failed to ${verb} resource ${logicalId}`)',
    expect: 'no-source-anchor',
  },
  {
    what: 'a message no template produces',
    line: 'ProvisioningError: Resource already exists: my-bucket-name',
    errorNames: ['ProvisioningError'],
    source: 'throw new ProvisioningError(`Failed to ${verb} resource ${logicalId}`)',
    expect: 'no-source-anchor',
  },
  {
    what: 'a class name cdkd never assigns',
    line: 'AssetPublisherError: Failed to publish asset: Access Denied',
    errorNames: ['AssetError'],
    source: 'throw new AssetError(`Asset publishing failed: ${detail}`)',
    expect: 'unknown-class',
  },
  {
    what: 'a foreign name with a recorded reason',
    line: 'CredentialsProviderError: Error: self-signed certificate in certificate chain',
    errorNames: ['StateError'],
    source: 'const unrelated = 1;',
    expect: 'foreign-allowed',
  },
  {
    what: 'a template split across a concatenation is rejoined',
    line: "LockError: Failed to acquire lock for stack 'MyStack' (us-east-1) after 4 attempts.",
    errorNames: ['LockError'],
    source:
      "new LockError(\n  `Failed to acquire lock for stack ` +\n    `'${s}' (${r}) after ${n + 1} attempts.`\n)",
    expect: 'anchored',
  },
  {
    what: 'a nearly-all-holes template is too weak to vouch for anything',
    line: 'ProvisioningError: absolutely anything at all: here',
    errorNames: ['ProvisioningError'],
    source: 'throw new ProvisioningError(`${a}: ${b}`)',
    expect: 'no-source-anchor',
  },
  {
    what: 'a doc block truncated with ... is REFUSED, not partially verified',
    line: 'StateError: State has been modified by another process. Expected ...',
    errorNames: ['StateError'],
    source:
      'throw new StateError(`State has been modified by another process. Expected ETag: ${etag}, but state has changed.`)',
    expect: 'truncated-quotation',
  },
  {
    what: 'an ellipsis-ending message is refused too — the refusal is unconditional',
    line: 'StateError: Reticulating splines, please wait...',
    errorNames: ['StateError'],
    source: 'throw new StateError(`Reticulating splines, please wait...`)',
    expect: 'truncated-quotation',
  },
  {
    what: 'a line outside any fenced block is not a finding',
    line: 'StateError: whatever',
    errorNames: ['StateError'],
    source: '',
    expect: 'no-finding',
  },
];

export function runSelfProbe(): string[] {
  const failures: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'cdkd-doc-error-probe-'));
  const tmp = join(dir, 'probe.ts');
  try {
  for (const c of SELF_PROBE_CASES) {
    const text = c.expect === 'no-finding' ? c.line : ['```text', c.line, '```'].join('\n');
    writeFileSync(tmp, c.source, 'utf8');
    const templates = extractTemplates([tmp]);
    const { findings } = scanPage('probe.md', text, new Set(c.errorNames), templates);
    const got = findings.length === 0 ? 'no-finding' : findings[0]!.verdict;
    if (got !== c.expect) {
      failures.push(`self-probe: ${c.what} — expected ${c.expect}, got ${got}`);
    }
  }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (process.env['CDKD_SELF_PROBE_FORCE_FAIL'] === '1') {
    failures.push('self-probe: forced failure via CDKD_SELF_PROBE_FORCE_FAIL');
  }
  return failures;
}

export interface Report {
  findings: Finding[];
  counts: { pages: number; fencedBlocks: number; fencedLines: number; errorNames: number; templates: number };
  floorViolations: string[];
  staleForeignNames: string[];
}

export function analyze(root: string = ROOT): Report {
  const sourceFiles = collectSourceFiles(join(root, 'src'));
  const errorNames = deriveErrorNames(sourceFiles);
  const templates = extractTemplates(sourceFiles);
  const pages = collectDocPages(join(root, 'docs'));

  const findings: Finding[] = [];
  let fencedBlocks = 0;
  let fencedLines = 0;
  for (const page of pages) {
    const scan = scanPage(
      relative(root, page).split(sep).join('/'),
      readFileSync(page, 'utf8'),
      errorNames,
      templates
    );
    findings.push(...scan.findings);
    fencedBlocks += scan.fencedBlocks;
    fencedLines += scan.fencedLines;
  }

  const counts = {
    pages: pages.length,
    fencedBlocks,
    fencedLines,
    errorNames: errorNames.size,
    templates: templates.length,
  };

  const floorViolations: string[] = [];
  for (const [key, floor] of Object.entries(FLOORS)) {
    const actual = counts[key as keyof typeof counts];
    if (actual < floor) {
      floorViolations.push(`floor: ${key} = ${actual}, expected >= ${floor}`);
    }
  }

  const quoted = new Set(findings.map((f) => f.errorName));
  const staleForeignNames: string[] = [];
  for (const name of FOREIGN_ERROR_NAMES.keys()) {
    if (errorNames.has(name)) {
      staleForeignNames.push(`${name}: now a real cdkd error name — drop the FOREIGN_ERROR_NAMES entry`);
    } else if (!quoted.has(name)) {
      staleForeignNames.push(`${name}: no page quotes it any more — drop the FOREIGN_ERROR_NAMES entry`);
    }
  }

  return { findings, counts, floorViolations, staleForeignNames };
}

function main(): void {
  const probeFailures = runSelfProbe();
  if (probeFailures.length > 0) {
    for (const f of probeFailures) console.error(f);
    console.error('\nThe checker failed its own fixed cases, so its verdict on the tree means nothing.');
    process.exit(1);
  }

  const report = analyze();
  const blocking = report.findings.filter((f) => BLOCKING.has(f.verdict));

  for (const f of blocking) {
    const why =
      f.verdict === 'unknown-class'
        ? `cdkd assigns no error the name '${f.errorName}'`
        : f.verdict === 'truncated-quotation'
          ? 'a quotation ending in an ellipsis cannot be verified — quote the message in full ' +
            '(if the message itself ends in one, read this script\'s header before changing that)'
          : 'no message template in src/ produces this line';
    console.error(`${f.file}:${f.line}  [${f.verdict}] ${f.errorName}: ${f.message}\n    ${why}`);
  }
  for (const v of [...report.floorViolations, ...report.staleForeignNames]) console.error(v);

  const c = report.counts;
  const summary =
    `${c.pages} pages, ${c.fencedBlocks} fenced blocks, ${c.fencedLines} fenced lines, ` +
    `${c.errorNames} error names and ${c.templates} templates derived, ` +
    `${report.findings.length} quoted error lines`;

  if (blocking.length > 0 || report.floorViolations.length > 0 || report.staleForeignNames.length > 0) {
    console.error(`\ncheck FAILED — ${summary}`);
    process.exit(1);
  }
  console.log(`check OK — ${summary}`);
}

if (process.argv[1] && import.meta.filename === process.argv[1]) main();
