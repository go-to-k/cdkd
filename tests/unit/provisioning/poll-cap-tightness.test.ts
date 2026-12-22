import { describe, it, expect } from 'vite-plus/test';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { companionFiles } from '../../../scripts/provider-companion-files.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const providersDir = join(repoRoot, 'src', 'provisioning', 'providers');

const MAX_ALLOWED_CAP_MS = 15_000;

function providerFiles(): string[] {
  return readdirSync(providersDir)
    .filter((f) => f.endsWith('-provider.ts'))
    .flatMap((f) => [join(providersDir, f), ...companionFiles(join(providersDir, f))]);
}

function parseCap(literal: string): number {
  return Number.parseInt(literal.replace(/_/g, ''), 10);
}

describe('provider poll-loop cap tightness (#1175 / #1176)', () => {
  const inlineCap = /Math\.min\(\s*delay\s*\*\s*[\d.]+\s*,\s*(\d[\d_]*)\s*\)/g;
  const namedCap = /\b\w*[Mm]axDelay\w*(?:\s*:\s*number)?\s*=\s*(\d[\d_]*)/g;

  it('every terminal-state poll loop caps its backoff at <= 15s', () => {
    const violations: string[] = [];
    let inlineSites = 0;
    let namedSites = 0;

    for (const file of providerFiles()) {
      const src = readFileSync(file, 'utf8');
      const name = file.slice(providersDir.length + 1);

      for (const m of src.matchAll(inlineCap)) {
        inlineSites++;
        const cap = parseCap(m[1]);
        if (cap > MAX_ALLOWED_CAP_MS) {
          violations.push(`${name}: Math.min(delay * .., ${m[1]}) cap ${cap}ms > ${MAX_ALLOWED_CAP_MS}ms`);
        }
      }
      for (const m of src.matchAll(namedCap)) {
        namedSites++;
        const cap = parseCap(m[1]);
        if (cap > MAX_ALLOWED_CAP_MS) {
          violations.push(`${name}: ${m[0].trim()} cap ${cap}ms > ${MAX_ALLOWED_CAP_MS}ms`);
        }
      }
    }

    // Floors fail a scan that parses nothing; they are not exact counts.
    expect(inlineSites, 'expected the inline `Math.min(delay * N, cap)` poll loops to be found').toBeGreaterThanOrEqual(15);
    expect(namedSites, 'expected the named maxDelay cap constants to be found').toBeGreaterThanOrEqual(2);

    expect(violations, `sparse poll-loop caps found (tighten to <= ${MAX_ALLOWED_CAP_MS}ms):\n${violations.join('\n')}`).toEqual([]);
  });

  // SDK waiter delays are randomized up to maxDelay, so mean detection lag at saturation is
  // maxDelay/2.
  const MAX_ALLOWED_WAITER_MAXDELAY_S = 10;

  function srcFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) out.push(...srcFiles(full));
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) out.push(full);
    }
    return out;
  }

  it('every AWS SDK waiter CALL SITE carries an explicit tight { minDelay, maxDelay } config', () => {
    const srcRoot = join(repoRoot, 'src');
    const violations: string[] = [];
    let callSites = 0;
    let configuredSites = 0;
    const filesWithCalls = new Set<string>();

    // minDelay and maxDelay may come in either order; shapes this regex misses must fail the
    // raw-count check.
    const callSite =
      /waitUntil\w+\(\s*(?:\/\/[^\n]*\n\s*)*(?:deadlineWaiterConfig\(\s*(?:\/\/[^\n]*\n\s*)*)?\{([\s\S]*?)\}\s*(?:,\s*[\w.?]+\s*,?\s*\)|\))?\s*,/g;
    const rawCallSite = /waitUntil\w+\(/g;
    let rawCallSites = 0;

    for (const file of srcFiles(srcRoot)) {
      const src = readFileSync(file, 'utf8');
      const name = file.slice(srcRoot.length + 1);

      rawCallSites += [...src.matchAll(rawCallSite)].length;
      for (const m of src.matchAll(callSite)) {
        callSites++;
        filesWithCalls.add(name);
        const config = m[1]!;
        const minM = config.match(/\bminDelay:\s*(\d[\d_]*)/);
        const maxM = config.match(/\bmaxDelay:\s*(\d[\d_]*)/);
        if (!minM || !maxM) {
          violations.push(
            `${name}: a waitUntil* call site has no inline { minDelay, maxDelay } — it runs at the SDK default cadence (15s-120s exp backoff; 30s flat for CloudFormation waiters)`
          );
          continue;
        }
        configuredSites++;
        const minDelay = parseCap(minM[1]!);
        const maxDelay = parseCap(maxM[1]!);
        if (maxDelay > MAX_ALLOWED_WAITER_MAXDELAY_S) {
          violations.push(
            `${name}: { minDelay: ${minDelay}, maxDelay: ${maxDelay} } — maxDelay ${maxDelay}s > ${MAX_ALLOWED_WAITER_MAXDELAY_S}s (mean detection lag ${maxDelay / 2}s)`
          );
        }
        if (minDelay > maxDelay) {
          violations.push(
            `${name}: { minDelay: ${minDelay}, maxDelay: ${maxDelay} } — minDelay exceeds maxDelay`
          );
        }
      }
    }

    expect(callSites, 'expected the waitUntil* call sites to be found').toBeGreaterThanOrEqual(18);
    expect(
      [...filesWithCalls].filter((f) => !f.startsWith('provisioning/providers/')).length,
      'expected waitUntil* call sites OUTSIDE provisioning/providers to be seen (export / retire-cfn-stack / macro-expander)'
    ).toBeGreaterThanOrEqual(3);
    expect(
      rawCallSites,
      'every waitUntil*( occurrence must be parseable by the config-literal regex — a bare identifier config or block-comment shape evades the cap rule; inline the { minDelay, maxDelay } literal'
    ).toBe(callSites);

    expect(
      violations,
      `sparse or missing SDK waiter configs found (inline { minDelay, maxDelay } with maxDelay <= ${MAX_ALLOWED_WAITER_MAXDELAY_S}s):\n${violations.join('\n')}`
    ).toEqual([]);
  });
});
