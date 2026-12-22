import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vite-plus/test';

const SRC = fileURLToPath(new URL('../../../src/', import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith('.ts') ? [path] : [];
  });
}

function keyCount(text: string, key: string): number {
  const code = text.replace(/\/\*[\s*][\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  return (code.match(new RegExp(`(?<![\\w.?])${key}:(?!\\s*(readonly|string)\\b)`, 'g')) ?? [])
    .length;
}

const files = sourceFiles(SRC).map((path) => ({
  path: relative(SRC, path),
  text: readFileSync(path, 'utf8'),
}));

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
    expect(sites.length).toBeGreaterThanOrEqual(13);
    for (const f of sites) {
      expect(unthreaded(f.text, 'recordedTypedPayloadLeaves', 2), f.path).toStrictEqual([]);
    }
  });

  it('every UpdateContext carrying previousTypedPayloadLeaves carries recordedCustomResourceStackId', () => {
    const sites = files.filter((f) => keyCount(f.text, 'previousTypedPayloadLeaves') > 0);
    expect(sites.length).toBeGreaterThanOrEqual(2);
    for (const f of sites) {
      expect(unthreaded(f.text, 'previousTypedPayloadLeaves', 3), f.path).toStrictEqual([]);
    }
  });

  it('every create / update context or record threading typedPayloadLeaves threads the StackId beside it', () => {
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
    expect(sites).toBeGreaterThanOrEqual(30);
    expect(missing).toStrictEqual([]);
  });

  it('every provider create call in the engine and the rollback hands the StackId', () => {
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

