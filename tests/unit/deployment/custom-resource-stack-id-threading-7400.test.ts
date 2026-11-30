import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vite-plus/test';

/**
 * go-to-k/cdkd#7400: every site that hands a custom resource's record to its
 * `update()` / `delete()` must also hand the record's request `StackId`. A
 * missed site does not fail: the provider silently falls back to the legacy
 * per-logical-id `StackId`, so the handler no longer recognises what it wrote
 * (CDK's S3 notifications handler leaves the configuration behind on Delete,
 * or keeps it beside the new one on Update).
 *
 * The population is DERIVED from the #6309 field every such site already
 * threads (`recordedTypedPayloadLeaves` on a delete, `previousTypedPayloadLeaves`
 * on an update): a new site copying either field is held to the new one too.
 */
const SRC = fileURLToPath(new URL('../../../src/', import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith('.ts') ? [path] : [];
  });
}

/** Object-literal keys only: `key: value` outside comments, never `key?:` declarations. */
function keyCount(text: string, key: string): number {
  const code = text.replace(/\/\*[\s*][\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  return (code.match(new RegExp(`(?<![\\w.?])${key}:(?!\\s*(readonly|string)\\b)`, 'g')) ?? [])
    .length;
}

const files = sourceFiles(SRC).map((path) => ({
  path: relative(SRC, path),
  text: readFileSync(path, 'utf8'),
}));

/**
 * Each `<key>:` occurrence in `text` lacking a `recordedCustomResourceStackId:`
 * within `window` lines either side (the same context literal).
 */
function unthreaded(text: string, key: string, window: number): number[] {
  const lines = text.split('\n');
  const keyAt = new RegExp(`(?<![\\w.?])${key}:`);
  const missing: number[] = [];
  lines.forEach((line, index) => {
    if (/^\s*(\/\/|\*)/.test(line) || !keyAt.test(line) || /\?:/.test(line)) return;
    const near = lines.slice(Math.max(0, index - window), index + window + 1).join('\n');
    if (!/(?<![\w.?])recordedCustomResourceStackId:/.test(near)) missing.push(index + 1);
  });
  return missing;
}

describe('custom-resource request StackId threading (#7400)', () => {
  it('every DeleteContext carrying recordedTypedPayloadLeaves carries recordedCustomResourceStackId', () => {
    const sites = files.filter((f) => keyCount(f.text, 'recordedTypedPayloadLeaves') > 0);
    // Floor: the 13 delete sites threading the #6309 field when this landed.
    expect(sites.length).toBeGreaterThanOrEqual(13);
    for (const f of sites) {
      expect(unthreaded(f.text, 'recordedTypedPayloadLeaves', 2), f.path).toStrictEqual([]);
    }
  });

  it('every UpdateContext carrying previousTypedPayloadLeaves carries recordedCustomResourceStackId', () => {
    const sites = files.filter((f) => keyCount(f.text, 'previousTypedPayloadLeaves') > 0);
    // Floor: the deploy's in-place update and the rollback revert.
    expect(sites.length).toBeGreaterThanOrEqual(2);
    for (const f of sites) {
      expect(unthreaded(f.text, 'previousTypedPayloadLeaves', 3), f.path).toStrictEqual([]);
    }
  });

  it('every create / update context or record threading typedPayloadLeaves threads the StackId beside it', () => {
    // The #6309 field rides every custom-resource create context (plain
    // create, replacement arms, rollback re-creates through
    // `replayingStateCreateContext`), the failed-op revert's update and the
    // records the engine writes; the StackId must sit in the same literal.
    // Declarations, `const` bindings and an opening `...(x !== undefined && {`
    // line (its inner line is checked) are not threading sites.
    const scoped = files.filter(
      (f) =>
        /^(deployment|cli)\//.test(f.path) && !f.path.endsWith('custom-resource-payload-leaves.ts')
    );
    let sites = 0;
    const missing: string[] = [];
    for (const f of scoped) {
      const lines = f.text.split('\n');
      lines.forEach((line, index) => {
        if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
        if (!/(?<![A-Za-z])typedPayloadLeaves\b/.test(line)) return;
        if (/^\s*(const|let)\s|\?:|!== undefined && \{\s*$/.test(line)) return;
        sites++;
        const near = lines.slice(Math.max(0, index - 3), index + 4).join('\n');
        if (!/[cC]ustomResourceStackId/.test(near)) missing.push(`${f.path}:${index + 1}`);
      });
    }
    // Floor: the threading sites when this landed (33), minus slack for a merge.
    expect(sites).toBeGreaterThanOrEqual(30);
    expect(missing).toStrictEqual([]);
  });

  it('every provider create call in the engine and the rollback hands the StackId', () => {
    // A create site threading no #6309 field is invisible to the case above
    // (the update-failure fallback, the delete-first replacement), yet its
    // record carries or stamps the StackId, so the handler must be sent it.
    // The one exclusion puts back an IAM inline policy: never a custom resource.
    const EXCLUDED = new Set(['deployment/rollback-executor/replay-inline-policy-restore.ts']);
    let sites = 0;
    const missing: string[] = [];
    for (const f of files) {
      if (!f.path.startsWith('deployment/') || EXCLUDED.has(f.path)) continue;
      const lines = f.text.split('\n');
      lines.forEach((line, index) => {
        if (/^\s*(\/\/|\*)/.test(line)) return;
        if (!/[pP]rovider\.create\(|createFirstThenDeleteOld\(/.test(line)) return;
        if (/\bfunction\b|\bimport\b/.test(line)) return;
        sites++;
        const call = lines.slice(index, index + 30).join('\n');
        // A context built ahead of the call (`createContext`) is checked in its file.
        const viaVariable = /create\([^)]*,\s*createContext\)/.test(line);
        const threaded = viaVariable
          ? /customResourceStackId/.test(f.text)
          : /[cC]ustomResourceStackId|replayingStateCreateContext\(/.test(call);
        if (!threaded) missing.push(`${f.path}:${index + 1}`);
      });
    }
    expect(sites).toBeGreaterThanOrEqual(10);
    expect(missing).toStrictEqual([]);
  });
});

