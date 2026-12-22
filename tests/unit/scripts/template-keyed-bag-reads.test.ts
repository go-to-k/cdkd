import { describe, it, expect } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import {
  findBagAccesses,
  scanRepo,
  SCANNED_FILES,
  ALLOW_MARKER,
  // Imported, not re-declared: a private copy would drift from the one the checker binary enforces
  // in CI.
  EXAMINED_FLOORS,
  type Shape,
} from '../../../scripts/check-template-keyed-bag-reads.ts';
import { RESOLVER_FAMILY } from '../_resolver-family.js';

/**
 * Keep this fixture checked in: reading origin/main would drop to zero findings as soon as the
 * sweep merges.
 */
const PRE_SWEEP_FIXTURE = 'tests/fixtures/template-keyed-bag-reads/pre-sweep-sites.ts.txt';

describe('check-template-keyed-bag-reads', () => {
  describe('the real tree is clean', () => {
    it('reports no unguarded accesses', () => {
      const { findings } = scanRepo();
      expect(findings.map((f) => `${f.file}:${f.line} ${f.text}`)).toEqual([]);
    });

    it('examines every shape, above its floor', () => {
      const { examined } = scanRepo();
      for (const shape of Object.keys(EXAMINED_FLOORS) as Shape[]) {
        expect
          .soft(examined[shape], `${shape} accesses examined`)
          .toBeGreaterThanOrEqual(EXAMINED_FLOORS[shape]);
      }
    });

    it('scans a LIST of files, each of which exists', () => {
      expect(SCANNED_FILES.length).toBeGreaterThanOrEqual(2);
      for (const file of SCANNED_FILES) {
        expect(() => readFileSync(file, 'utf8')).not.toThrow();
      }
    });

    it('lists every file of the split resolver (#4337)', () => {
      expect([...SCANNED_FILES]).toEqual(expect.arrayContaining([...RESOLVER_FAMILY]));
    });
  });

  describe('FAIL probe against real code — the pre-sweep sources', () => {
    const scanFixture = () =>
      findBagAccesses(PRE_SWEEP_FIXTURE, readFileSync(PRE_SWEEP_FIXTURE, 'utf8'));

    it('finds the sites four review rounds took turns to surface', () => {
      const { findings } = scanFixture();
      const texts = findings.map((f) => f.text);

      expect.soft(texts).toContain('context.resources[logicalId]');
      expect.soft(texts).toContain('resource.attributes[attributeName]');
      expect.soft(texts).toContain('parsed[jsonKey]');
      expect.soft(texts).toContain('template.Resources[logicalId]');
      expect.soft(texts).toContain('filteredResources[logicalId] = resource');

      expect(findings.length).toBeGreaterThanOrEqual(35);
    });

    it('finds all three shapes in the pre-sweep sources', () => {
      const { findings } = scanFixture();
      for (const shape of ['in', 'index-read', 'index-write'] as Shape[]) {
        expect.soft(
          findings.filter((f) => f.shape === shape).length,
          `${shape} findings`
        ).toBeGreaterThanOrEqual(1);
      }
    });

    it('the fixture is not empty or truncated', () => {
      const text = readFileSync(PRE_SWEEP_FIXTURE, 'utf8');
      expect(text.length).toBeGreaterThan(100_000);
      expect(text).toContain('pre-sweep');
    });
  });

  describe('accept and refuse arms', () => {
    const scan = (body: string) => findBagAccesses('probe.ts', `function f() {\n${body}\n}\n`);
    const findings = (body: string) => scan(body).findings.map((x) => x.text);

    it('refuses a bare read, an `in` test and a bare write', () => {
      expect(findings('const v = bag[name];')).toEqual(['bag[name]']);
      expect(findings('if (name in bag) return 1;')).toEqual(['name in bag']);
      expect(findings('bag[name] = 1;')).toEqual(['bag[name] = 1']);
    });

    it('accepts a read guarded by Object.hasOwn in the same function', () => {
      expect(findings('const v = Object.hasOwn(bag, name) ? bag[name] : undefined;')).toEqual([]);
    });

    it('matches a guard written against a cast form', () => {
      expect(
        findings(
          'if (Object.hasOwn(cursor as Record<string, unknown>, part)) { const v = (cursor as Record<string, unknown>)[part]; }'
        )
      ).toEqual([]);
    });

    it('accepts any access on a bag built with Object.create(null)', () => {
      expect(findings('const bag = Object.create(null); bag[name] = 1; const v = bag[name];')).toEqual(
        []
      );
    });

    it('accepts the defineProperty shadow arm, and only in the else of that if', () => {
      expect(
        findings(
          "if (key === '__proto__') { Object.defineProperty(bag, key, { value: v }); } else { bag[key] = v; }"
        )
      ).toEqual([]);
      expect(findings("if (other) { g(); } else { bag[key] = v; }")).toEqual(['bag[key] = v']);
    });

    it('accepts an annotated access, and requires a REASON', () => {
      expect(findings(`// ${ALLOW_MARKER}: keys are cdkd-minted\nconst v = bag[name];`)).toEqual([]);
      expect(findings(`// ${ALLOW_MARKER}\nconst v = bag[name];`)).toEqual(['bag[name]']);
      expect(findings(`const v = bag[name]; // ${ALLOW_MARKER}: fine`)).toEqual([]);
    });

    it('finds the marker anywhere in the comment block above, not just one line up', () => {
      expect(
        findings(`// ${ALLOW_MARKER}: a reason long enough\n// to wrap onto a second line\nconst v = bag[name];`)
      ).toEqual([]);
    });

    it('does not treat a literal key or a positional index as a finding', () => {
      expect(findings("const v = bag['Ref'];")).toEqual([]);
      expect(findings('const v = list[i];')).toEqual([]);
      expect(findings('const v = list[parts.length - 1];')).toEqual([]);
    });

    it('does NOT accept a WRITE on an Object.hasOwn guard', () => {
      expect(
        findings('if (Object.hasOwn(bag, key)) { g(); }\nbag[key] = v;')
      ).toEqual(['bag[key] = v']);
    });

    it('treats a COMPOUND assignment as a write, not a read', () => {
      for (const op of ['+=', '??=', '||=']) {
        expect
          .soft(findings(`if (Object.hasOwn(bag, key)) { g(); }\nbag[key] ${op} v;`), op)
          .toEqual([`bag[key] ${op} v`]);
      }
    });

    it('requires the defineProperty shadow to target the SAME bag and key', () => {
      expect(
        findings(
          "if (key === '__proto__') { Object.defineProperty(other, 'x', { value: v }); } else { bag[key] = v; }"
        )
      ).toEqual(['bag[key] = v']);
    });

    it('does not accept a write in the THEN branch of the shadow guard', () => {
      expect(
        findings(
          "if (key === '__proto__') { Object.defineProperty(bag, key, { value: v }); bag[key] = v; } else { g(); }"
        )
      ).toEqual(['bag[key] = v']);
    });

    it('does not let one function\'s Object.create(null) exempt another\'s bag', () => {
      const src =
        'function a() { const bag = Object.create(null); bag[name] = 1; }\n' +
        'function b(bag, name) { return bag[name]; }';
      expect(findBagAccesses('probe.ts', src).findings.map((x) => x.text)).toEqual(['bag[name]']);
    });

    it('still exempts a positional key with a qualified receiver', () => {
      for (const key of ['this.parts.length - 1', 'a.b.length', 'parts.length + 1']) {
        expect.soft(findings(`const v = list[${key}];`), key).toEqual([]);
      }
    });

    it('does not treat a computed key as positional just because it mentions .length', () => {
      expect(findings('const v = bag[keys[keys.length - 1]];')).toEqual([
        'bag[keys[keys.length - 1]]',
      ]);
    });

    it('does not credit Object.create(null) from a DIFFERENT declaration of the same name', () => {
      expect(
        findings('const out: unknown[] = new Array(2);\nout[key] = v;\nconst out = Object.create(null);')
      ).toEqual(['out[key] = v']);
    });

    it('THROWS on input it cannot parse, rather than reporting it clean', () => {
      expect(() => findBagAccesses('broken.ts', 'function f( {')).toThrow(/did not parse/);
    });

    it('counts what it examined even when it accepts', () => {
      const report = scan('const v = Object.hasOwn(bag, name) ? bag[name] : undefined;');
      expect(report.findings).toEqual([]);
      expect(report.examined['index-read']).toBeGreaterThanOrEqual(1);
    });
  });
});
