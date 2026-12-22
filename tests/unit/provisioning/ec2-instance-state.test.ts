import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  isSettledButNotRunningInstanceState,
  isSettledInstanceState,
} from '../../../src/provisioning/ec2-instance-state.js';
import { readResolverFamily } from '../_resolver-family.js';
import { companionFiles } from '../../../scripts/provider-companion-files.ts';

function codeOnly(source: string): string {
  const out = source.split('');
  let i = 0;
  const n = source.length;
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  while (i < n) {
    const c = source[i]!;
    const next = source[i + 1];
    if (c === '/' && next === '/') {
      const end = source.indexOf('\n', i);
      const stop = end === -1 ? n : end;
      blank(i, stop);
      i = stop;
    } else if (c === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      blank(i, stop);
      i = stop;
    } else if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      while (j < n && source[j] !== c) {
        if (source[j] === '\\') j++;
        j++;
      }
      blank(i + 1, Math.min(j, n));
      i = j + 1;
    } else {
      i++;
    }
  }
  return out.join('');
}

describe('isSettledButNotRunningInstanceState', () => {
  it.each<[string | undefined, boolean]>([
    [undefined, false],
    ['pending', false],
    ['running', false],
    ['stopping', true],
    ['stopped', true],
    ['shutting-down', true],
    ['terminated', true],
  ])('%s -> %s', (state, expected) => {
    expect(isSettledButNotRunningInstanceState(state)).toBe(expected);
  });
});

describe('isSettledInstanceState', () => {
  it('pins the table: no state and `pending` are unsettled, every other reported state is settled', () => {
    expect(isSettledInstanceState(undefined)).toBe(false);
    expect(isSettledInstanceState('pending')).toBe(false);
    for (const settled of ['running', 'stopping', 'stopped', 'shutting-down', 'terminated']) {
      expect(isSettledInstanceState(settled), settled).toBe(true);
    }
  });

  it('the comment / string stripper sees code and only code', () => {
    const probe = "// isSettledInstanceState(stateName)\nconst s = isSettledInstanceState(stateName); // x\nconst t = 'isSettledInstanceState(stateName)';";
    const code = codeOnly(probe);
    expect(code.match(/isSettledInstanceState\(/g)?.length).toBe(1);
    expect(code).not.toContain('// x');
  });

  it('is the ONLY spelling: both readers assign from a call, and neither compares `stateName` against `pending` in code', () => {
    const readers: Array<[string, string]> = [
      ['the resolver family', readResolverFamily()],
      [
        'src/provisioning/providers/ec2-provider.ts and its companion files',
        ((host: string) =>
          [host, ...companionFiles(host)].map((p) => codeOnly(readFileSync(p, 'utf8'))).join('\n'))(
          fileURLToPath(new URL('../../../src/provisioning/providers/ec2-provider.ts', import.meta.url))
        ),
      ],
    ];
    const inlineCompare = /stateName\s*[!=]==?\s*'pending'|'pending'\s*[!=]==?\s*stateName/;
    const callSite = /=\s*isSettledInstanceState\(stateName\)/;
    for (const [rel, source] of readers) {
      const code = codeOnly(source);
      // String contents are blanked length-preservingly, so `'pending'` appears as spaces in the
      // code view.
      const compare = new RegExp(inlineCompare.source.replaceAll("'pending'", "'\\s*'"));
      expect(compare.test(code), `${rel} compares stateName against the pending literal`).toBe(
        false
      );
      expect(callSite.test(code), `${rel} does not assign from isSettledInstanceState`).toBe(true);
    }
  });

  it('the module stays a LEAF (no import, no re-export, no dynamic import)', () => {
    const code = codeOnly(
      readFileSync(new URL('../../../src/provisioning/ec2-instance-state.ts', import.meta.url), 'utf8')
    );
    expect(code).not.toMatch(/^\s*import\s/m);
    expect(code).not.toMatch(/^\s*export\s.*\sfrom\s/m);
    expect(code).not.toMatch(/\bimport\s*\(/);
  });
});
