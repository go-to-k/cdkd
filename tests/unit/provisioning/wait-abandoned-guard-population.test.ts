import { describe, it, expect } from 'vite-plus/test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
// `typescript-v6` aliases typescript@6: TS7 ships its stable compiler API only under
// `typescript/unstable/*`.
import ts from 'typescript-v6';

const SRC_ROOT = new URL('../../../src', import.meta.url).pathname;

const ALREADY_DELETED_NEEDLES = [
  "'does not exist'",
  "'was not found'",
  "'not found'",
  "'No policy found'",
  "'NoSuchEntity'",
  "'NotFound'",
  "'NotFoundException'",
  "'ResourceNotFoundException'",
];

const REQUIRED_GUARD = 'isWaitAbandonedError';

const SDK_PROVIDER_REASON =
  'an SDK provider classifying the rejection of its OWN direct AWS SDK call. An abandoned ' +
  'wait is constructed in exactly one place, CloudControlProvider.abandonWait, and none of ' +
  'these files imports or constructs CloudControlProvider (measured: the only matches are ' +
  'comments), so no such error can reach these catches. Delegation runs the other way — the ' +
  'CC provider calls INTO ASGProvider for --remove-protection (the one such site), and that ' +
  'call makes its own SDK requests.';

const EXEMPT: { file: string; sites: number; reason: string }[] = [
  {
    file: 'provisioning/providers/sns-topic-policy-provider.ts',
    sites: 3,
    reason: `${SDK_PROVIDER_REASON} Here: SetTopicAttributes resetting a topic's policy (delete, and a topic an update drops), GetTopicAttributes on the update's content check and on the read-back.`,
  },
  { file: 'provisioning/providers/appsync/api-key.ts', sites: 1, reason: SDK_PROVIDER_REASON },
  { file: 'provisioning/providers/asg/core.ts', sites: 1, reason: SDK_PROVIDER_REASON },
  { file: 'provisioning/providers/docdb-shared.ts', sites: 1, reason: SDK_PROVIDER_REASON },
  { file: 'provisioning/providers/ec2/tags-errors.ts', sites: 1, reason: SDK_PROVIDER_REASON },
  { file: 'provisioning/providers/ecs/convert-service.ts', sites: 1, reason: SDK_PROVIDER_REASON },
  { file: 'provisioning/providers/elasticache/core.ts', sites: 1, reason: SDK_PROVIDER_REASON },
  { file: 'provisioning/providers/elbv2/core.ts', sites: 1, reason: SDK_PROVIDER_REASON },
  { file: 'provisioning/providers/neptune/core.ts', sites: 1, reason: SDK_PROVIDER_REASON },
  { file: 'provisioning/providers/rds/calls.ts', sites: 1, reason: SDK_PROVIDER_REASON },
  { file: 'provisioning/providers/s3-vectors-provider.ts', sites: 1, reason: SDK_PROVIDER_REASON },
  {
    file: 'provisioning/already-deleted-message.ts',
    sites: 2,
    reason:
      'the shared needle lists themselves (ALREADY_DELETED_NEEDLES and the update-failure ' +
      "fallback's REPLACEMENT_FALLBACK_NEEDLES, go-to-k/cdkd#8790), with no error in scope. The fence " +
      'follows it to its readers: every expression calling messageReadsAsAlreadyDeleted must ' +
      'test the guard ("the shared needles are read only behind the guard" below).',
  },
];

const SHARED_GUARD = 'mayReadAsAlreadyDeleted';

function tsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...tsFiles(full));
    else if (entry.endsWith('.ts')) out.push(full);
  }
  return out;
}

function candidateExpressions(
  source: string,
  fileName: string
): { text: string; line: number; start: number; end: number }[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  // `createSourceFile` does not throw on bad syntax; without this check an unparseable file reads
  // as clean.
  const diagnostics = (sf as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics;
  if (diagnostics && diagnostics.length > 0) {
    throw new Error(`${fileName}: ${diagnostics.length} parse diagnostic(s) — scan REFUSED`);
  }

  const found: { text: string; line: number; start: number; end: number }[] = [];
  function visit(node: ts.Node): void {
    let expr: ts.Node | undefined;
    if (ts.isIfStatement(node)) expr = node.expression;
    else if (ts.isReturnStatement(node) && node.expression) expr = node.expression;
    else if (ts.isVariableDeclaration(node) && node.initializer) expr = node.initializer;

    if (expr) {
      found.push({
        text: expr.getText(sf),
        line: sf.getLineAndCharacterOfPosition(expr.getStart(sf)).line + 1,
        start: expr.getStart(sf),
        end: expr.getEnd(),
      });
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return found;
}

function callsGuard(expressionText: string, guard: string = REQUIRED_GUARD): boolean {
  const sf = ts.createSourceFile(
    'expr.ts',
    `const __probe = (${expressionText});`,
    ts.ScriptTarget.Latest,
    true
  );
  let found = false;
  const walk = (n: ts.Node): void => {
    if (
      ts.isCallExpression(n) &&
      ts.isIdentifier(n.expression) &&
      n.expression.text === guard
    ) {
      found = true;
      return;
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return found;
}

// Drop only outer candidates of nested matches; excluding any with a callback would hide `.some(n
// => ...)`.
function innermost<T extends { start: number; end: number }>(candidates: T[]): T[] {
  return candidates.filter(
    (c) => !candidates.some((o) => o !== c && o.start >= c.start && o.end <= c.end)
  );
}

interface Site {
  file: string;
  line: number;
  needles: number;
  guarded: boolean;
  text: string;
}

/**
 * The source text must stay in the cache key, or mutated probes get the unmutated scan and pass
 * vacuously.
 */
const sitesByFileAndSource = new Map<string, Site[]>();

function scanFile(file: string, source: string): Site[] {
  const key = `${file}\u0000${source}`;
  const cached = sitesByFileAndSource.get(key);
  if (cached) return cached;
  const needleBearing = candidateExpressions(source, file).filter(
    (e) => ALREADY_DELETED_NEEDLES.filter((n) => e.text.includes(n)).length >= 2
  );
  const sites = innermost(needleBearing).map(({ text, line }) => ({
    file: file.slice(SRC_ROOT.length + 1),
    line,
    needles: ALREADY_DELETED_NEEDLES.filter((n) => text.includes(n)).length,
    guarded: callsGuard(text),
    text,
  }));
  sitesByFileAndSource.set(key, sites);
  return sites;
}

function collectSites(sourceOverrides?: ReadonlyMap<string, string>): Site[] {
  const sites: Site[] = [];
  for (const file of tsFiles(SRC_ROOT)) {
    const source = sourceOverrides?.get(file) ?? readFileSync(file, 'utf8');
    if (source.trim().length === 0) continue;
    sites.push(...scanFile(file, source));
  }
  return sites;
}

const isExempt = (file: string): boolean => EXEMPT.some((e) => e.file === file);

describe('every already-deleted classifier refuses an abandoned wait (#3236)', () => {
  const sites = collectSites();
  const governed = sites.filter((s) => !isExempt(s.file));

  it('finds the known population — a scan that sees nothing would pass every assertion below', () => {
    const byFile = [...new Set(governed.map((s) => s.file))].sort();
    expect(byFile).toEqual([
      'provisioning/cc-protection-properties.ts',
      'provisioning/cloud-control/delete-companions.ts',
    ]);
    expect(
      governed,
      'the governed population changed. If you ADDED an already-deleted classifier it must ' +
        'test isWaitAbandonedError (see the per-site assertions); if you HOISTED a needle chain ' +
        'into a helper or a const, the site is still governed and still needs the guard — do ' +
        'NOT resolve this by editing the expected list, which drops the site from the ' +
        'population permanently.'
    ).toHaveLength(2);
  });

  it('the shared needles are read only behind the guard (go-to-k/cdkd#8790)', () => {
    const readers: string[] = [];
    let keepers = 0;
    for (const file of tsFiles(SRC_ROOT)) {
      const source = readFileSync(file, 'utf8');
      if (!source.includes('messageReadsAsAlreadyDeleted(')) continue;
      for (const c of candidateExpressions(source, file)) {
        if (!c.text.includes('messageReadsAsAlreadyDeleted(')) continue;
        const rel = file.slice(SRC_ROOT.length + 1);
        // `markIfMisreadAsGone`, `withoutNeedleNames` and `isWordedAsAlreadyDeleted` read them the
        // other way round: a match KEEPS the resource. Counted below, so a new reader in that file is looked at.
        if (rel === 'provisioning/already-deleted-message.ts') {
          keepers++;
          continue;
        }
        readers.push(rel);
        expect(
          callsGuard(c.text) || callsGuard(c.text, SHARED_GUARD),
          `${rel}:${c.line} reads the shared needles without testing ${REQUIRED_GUARD} or ${SHARED_GUARD}`
        ).toBe(true);
      }
    }
    expect(keepers).toBe(3);
    expect([...new Set(readers)].sort()).toEqual([
      'deployment/already-deleted.ts',
      'deployment/deploy-engine/update-in-place/replace-fallback.ts',
      'provisioning/cloud-control/poll-failure.ts',
    ]);
    const shared = readFileSync(join(SRC_ROOT, 'deployment/already-deleted.ts'), 'utf8');
    const body = candidateExpressions(shared, 'already-deleted.ts').find(
      (c) => c.text.includes('isInterruptedWaitError(') && !c.text.includes('messageReads')
    );
    expect(body !== undefined && callsGuard(body.text)).toBe(true);
  });

  it.each(EXEMPT.map((e) => [e.file, e] as const))(
    'exemption for %s is still live and still needed',
    (file, entry) => {
      const matched = sites.filter((s) => s.file === file);
      expect(
        matched.length,
        `${file} is exempted for ${entry.sites} site(s) but the scan finds ${matched.length}. ` +
          `If a site was removed, lower the count; if one was added, confirm the reason still ` +
          `covers it before raising it.`
      ).toBe(entry.sites);
      expect(
        matched.every((s) => !s.guarded),
        `${file} now tests ${REQUIRED_GUARD} — the exemption is obsolete; delete the entry.`
      ).toBe(true);
    }
  );

  it.each(governed.map((s) => [`${s.file}:${s.line}`, s] as const))(
    '%s tests isWaitAbandonedError before deciding "already gone"',
    (_label, site) => {
      expect(
        site.guarded,
        `${site.file}:${site.line} decides "already deleted" from ${site.needles} message ` +
          `substrings without testing ${REQUIRED_GUARD}. An abandoned wait says the operation ` +
          `may STILL BE RUNNING, and its message interpolates a user-chosen logical id — so a ` +
          `resource named \`PageNotFound\` makes this arm drop a live resource's state row. ` +
          `Add \`!${REQUIRED_GUARD}(<error>) &&\` to the condition ` +
          `(src/provisioning/wait-abandoned.ts).`
      ).toBe(true);
    }
  );

  it.each(governed.map((s, i) => [`${s.file}:${s.line}`, s, i] as const))(
    'SELF-PROBE: %s scores UNGUARDED once ITS OWN guard is deleted',
    (label, site) => {
      // Must re-enter `collectSites`, not score the text itself, and blank only one guard per
      // probe.
      const absolute = join(SRC_ROOT, site.file);
      const original = readFileSync(absolute, 'utf8');
      const sameFile = governed.filter((s) => s.file === site.file);
      const indexInFile = sameFile.indexOf(site);

      const lines = original.split('\n');
      const offsetInExpr = site.text
        .split('\n')
        .findIndex((l) => l.includes(REQUIRED_GUARD) && l.trim().startsWith('!'));
      expect(
        offsetInExpr,
        `${label}: no \`!${REQUIRED_GUARD}(...)\` line inside this site's own expression. The ` +
          `probe cannot isolate this guard, so it cannot prove the per-site assertion can fail ` +
          `here — restructure the guard or widen the probe, do NOT delete this probe.`
      ).toBeGreaterThanOrEqual(0);
      const target = site.line - 1 + offsetInExpr;
      expect(
        lines[target]?.includes(REQUIRED_GUARD),
        `${label}: the expression-relative offset did not map back to the guard line — the ` +
          `probe would blank the wrong line and prove nothing.`
      ).toBe(true);
      lines[target] = '';

      const rescored = collectSites(new Map([[absolute, lines.join('\n')]])).filter(
        (s) => s.file === site.file
      );

      expect(
        rescored,
        `${label}: blanking one guard changed this file's site count. The population must be ` +
          `derived from the NEEDLES, never from the guard, or a dropped guard removes the site ` +
          `instead of failing it.`
      ).toHaveLength(sameFile.length);
      expect(
        rescored[indexInFile]!.guarded,
        `${label}: deleting THIS site's own guard left it scoring GUARDED, so the per-site ` +
          `assertion above cannot fail here. \`guarded\` is reading the identifier from ` +
          `somewhere this site does not control — a comment, a SIBLING site in the same ` +
          `function, or an import line.`
      ).toBe(false);
      for (let i = 0; i < rescored.length; i++) {
        if (i === indexInFile) continue;
        expect(
          rescored[i]!.guarded,
          `${label}: blanking this site's guard changed a SIBLING's verdict — the probe is not ` +
            `isolating one site.`
        ).toBe(sameFile[i]!.guarded);
      }

    },
    // Generous timeout so a slow machine does not fail a correct tree.
    30_000
  );

  it.each([
    [
      'if-condition',
      `function f(msg: string) {\n  if (msg.includes('not found') || msg.includes('NoSuchEntity')) return true;\n  return false;\n}`,
    ],
    [
      'helper-return',
      `function looksGone(msg: string) {\n  return msg.includes('not found') || msg.includes('NoSuchEntity');\n}`,
    ],
    [
      'array-some',
      `function f(msg: string) {\n  if (['not found', 'NoSuchEntity'].some((n) => msg.includes(n))) return true;\n  return false;\n}`,
    ],
    [
      'hoisted-const',
      `function f(msg: string) {\n  const gone = msg.includes('not found') || msg.includes('NoSuchEntity');\n  if (gone) return true;\n  return false;\n}`,
    ],
  ])(
    'sees an UNGUARDED site written as %s — otherwise the per-site assertions are unfalsifiable',
    (_label, source) => {
      const hits = innermost(
        candidateExpressions(source, 'probe.ts').filter(
          (e) => ALREADY_DELETED_NEEDLES.filter((n) => e.text.includes(n)).length >= 2
        )
      );
      expect(hits, 'the scan found no already-deleted expression').toHaveLength(1);
      expect(hits[0]!.text.includes(REQUIRED_GUARD), 'an unguarded site scored as guarded').toBe(
        false
      );
    }
  );

  it('counts one WRITTEN site once when candidates nest', () => {
    const nested = `const run = () => {\n  if (msg.includes('not found') || msg.includes('NoSuchEntity')) return true;\n};`;
    const hits = innermost(
      candidateExpressions(nested, 'probe.ts').filter(
        (e) => ALREADY_DELETED_NEEDLES.filter((n) => e.text.includes(n)).length >= 2
      )
    );
    expect(hits).toHaveLength(1);
    expect(hits[0]!.text.startsWith('msg.includes')).toBe(true);
  });

  it('REFUSES a file it could not parse instead of reporting it clean', () => {
    expect(() => candidateExpressions('const x = (;;', 'broken.ts')).toThrow(/scan REFUSED/);
    expect(() => candidateExpressions('const x = 1;', 'fine.ts')).not.toThrow();
  });

  it('requires a guard CALL, not a mention of its name', () => {
    expect(callsGuard(`${REQUIRED_GUARD}(e) && m.includes('not found')`)).toBe(true);
    expect(callsGuard(`!${REQUIRED_GUARD}(e) && m.includes('not found')`)).toBe(true);
    expect(callsGuard(`errors.some(${REQUIRED_GUARD})`)).toBe(false);
    expect(callsGuard(`helpers.${REQUIRED_GUARD}(e)`)).toBe(false);
  });
});
