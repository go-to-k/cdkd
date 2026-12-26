/**
 * Listings that read keys must request EncodingType=url (else a CR returns as LF) and also decode;
 * requesting it without decoding corrupts a literal `%`.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vite-plus/test';

import { LISTING_ENCODING_TYPE, decodeListingKey } from '../../../src/utils/s3-listing-keys.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const LISTING_FILES = [
  'src/state/s3-state-backend.ts',
  'src/state/s3-state-backend/listing.ts',
  'src/state/s3-noncurrent-version-purge.ts',
  'src/provisioning/wait-condition-signal-versions.ts',
  'src/state/earlier-state-versions.ts',
  'src/cli/commands/gc/candidates.ts',
  'src/cli/commands/bootstrap-destroy.ts',
  'src/cli/commands/state-migrate.ts',
  'src/cli/config-loader.ts',
  'src/provisioning/providers/s3-bucket/update-delete.ts',
  'src/provisioning/providers/s3-directory-bucket/delete.ts',
  'src/deployment/recreate-targets/probe.ts',
  'src/cli/commands/state/info.ts',
  'src/state/state-bucket-lifecycle.ts',
  'src/cli/commands/state-bucket-ownership.ts',
];

/** These read no key, so they skip encoding; requesting it without decoding corrupts a real `%`. */
const NO_KEY_READ = ['src/cli/config-loader.ts', 'src/deployment/recreate-targets/probe.ts'];
const HELD_BY_ANOTHER_PR: string[] = [];

const read = (rel: string): string => readFileSync(join(REPO_ROOT, rel), 'utf-8');

describe('decodeListingKey', () => {
  it('recovers the CR that the un-encoded listing would have turned into an LF', () => {
    const CR = String.fromCharCode(13);
    expect(decodeListingKey('cdkd/Cr%0Dx/us-east-1/state.json')).toBe(
      `cdkd/Cr${CR}x/us-east-1/state.json`
    );
  });

  it('passes an ordinary key through byte-identically', () => {
    for (const k of ['cdkd/MyStack/us-east-1/state.json', 'cdkd/Parent~Child/us-east-1/lock.json']) {
      expect(decodeListingKey(k)).toBe(k);
    }
  });

  it('decodes a literal percent rather than mangling it', () => {
    expect(decodeListingKey('cdkd/a%2525b/us-east-1/state.json')).toBe(
      'cdkd/a%25b/us-east-1/state.json'
    );
  });

  it('decodes FORM-style, which is what S3 actually sends', () => {
    // S3 encodes keys form-style: a space comes back as `+`, a literal `+` as `%2B`.
    expect(decodeListingKey('cdkd/a+b/us-east-1/state.json')).toBe('cdkd/a b/us-east-1/state.json');
    expect(decodeListingKey('cdkd/a%2Bb/us-east-1/state.json')).toBe(
      'cdkd/a+b/us-east-1/state.json'
    );
    expect(decodeListingKey('cdkd/a+b/x/state.json')).not.toBe(
      decodeListingKey('cdkd/a%2Bb/x/state.json')
    );
  });

  it('decodes a multi-byte UTF-8 key', () => {
    expect(decodeListingKey('cdkd/%E3%81%82/us-east-1/state.json')).toBe(
      'cdkd/\u3042/us-east-1/state.json'
    );
  });

  it('passes undefined through so an optional field needs no branch', () => {
    expect(decodeListingKey(undefined)).toBeUndefined();
  });

  it('REFUSES a value it cannot decode rather than guessing', () => {
    expect(() => decodeListingKey('cdkd/bad%ZZ/us-east-1/state.json')).toThrow(
      /not valid URL encoding/
    );
  });

  it('LISTING_ENCODING_TYPE is the value S3 accepts', () => {
    expect(LISTING_ENCODING_TYPE).toBe('url');
  });
});

describe('every listing site asks for encoding AND decodes (go-to-k/cdkd#3313)', () => {
  it('the file list is complete — no listing site is missing from it', () => {
    const found = new Set<string>();
    const out = execFileSync(
      'git',
      ['grep', '-l', '-E', 'new (ListObjectsV2Command|ListObjectVersionsCommand)', '--', 'src/'],
      { cwd: REPO_ROOT, encoding: 'utf-8' }
    );
    for (const line of out.split('\n')) if (line.trim()) found.add(line.trim());
    expect([...found].sort()).toEqual([...LISTING_FILES].sort());
  });

  for (const rel of LISTING_FILES) {
    if (NO_KEY_READ.includes(rel) || HELD_BY_ANOTHER_PR.includes(rel)) continue;
    it(`${rel}: every listing asks, and every key read decodes`, () => {
      const src = read(rel);
      // Count per occurrence: a per-file `toContain` passes when only one of a file's listings is
      // correct.
      const listings = [...src.matchAll(/new List(?:ObjectsV2|ObjectVersions)Command\(/g)].length;
      const asks = [...src.matchAll(/EncodingType: LISTING_ENCODING_TYPE/g)].length;
      expect(asks, `${listings} listing(s) but ${asks} EncodingType request(s)`).toBe(listings);

      const entryVars = new Set<string>(
        [
          ...src.matchAll(
            /for \(const (?:\{[^}]*\}|([A-Za-z_$][\w$]*))\s+of\s+[^)]*?\.(?:Versions|DeleteMarkers|Contents)\b/g
          ),
        ]
          .map((m) => m[1])
          .filter((v): v is string => v !== undefined)
      );
      for (const m of src.matchAll(/const ([A-Za-z_$][\w$]*)\s*=\s*await [^;]*\.send\(/g)) {
        if (m[1] !== undefined) entryVars.add(m[1]);
      }
      const varAlt = [...entryVars].map((v) => v.replace(/\$/g, '\\$')).join('|') || 'NEVERMATCH';

      const usesRawKey = [
        new RegExp(`\\{\\s*Key:\\s*(?:${varAlt})\\.Key\\b`),
        new RegExp(`\\.has\\((?:${varAlt})\\.Key\\)`),
        new RegExp(`=\\s*(?:${varAlt})\\.(?:Key|NextKeyMarker)\\b`),
      ];
      // A marker exempts only the next non-comment line; a wider window silently exempts
      // neighbours.
      const lines = src.split('\n');
      const exempt = new Set<number>();
      for (const [i, l] of lines.entries()) {
        if (!l.includes('listing-key-raw-ok')) continue;
        for (let j = i + 1; j < lines.length; j++) {
          const t = lines[j]?.trimStart() ?? '';
          if (t.startsWith('//') || t === '') continue;
          exempt.add(j);
          break;
        }
      }
      const offenders = lines
        .map((l, i) => [l, i] as const)
        .filter(([, i]) => !exempt.has(i))
        .map(([l]) => l)
        .filter((l) => !l.trimStart().startsWith('//'))
        .filter((l) => !l.includes('decodeListingKey('))
        .filter((l) => usesRawKey.some((re) => re.test(l)));

      expect(
        offenders,
        `${rel}: a listing value is USED without decodeListingKey. This file asks for ` +
          `URL encoding, so a raw value mis-addresses the object — the delete SUCCEEDS ` +
          `and removes nothing.`
      ).toEqual([]);
    });
  }

  for (const rel of NO_KEY_READ) {
    it(`${rel} deliberately does NOT ask, and reads no key`, () => {
      const src = read(rel);
      expect(src, 'this site reads no KEY, so encoding would be inert').not.toContain(
        'EncodingType: LISTING_ENCODING_TYPE'
      );
      const code = src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '')
        .replace(/!!\w+\.NextKeyMarker\b/g, '');
      const listings = [...code.matchAll(/new List(?:ObjectsV2|ObjectVersions)Command\(/g)].length;
      expect(listings).toBeGreaterThan(0);
      expect([...code.matchAll(/\bMaxKeys: 1,/g)].length).toBe(listings);
      expect(code, 'a listing key is read here, so it must be encoded and decoded').not.toMatch(
        /\b(?:Key|NextKeyMarker)\b/
      );
    });
  }

  it('no listing is deferred to another PR', () => {
    expect(
      HELD_BY_ANOTHER_PR,
      'a listing site is deferred. That is allowed while another PR holds the file, ' +
        'but the entry must name which PR and come out when that PR merges — ' +
        'otherwise it is a permanent exemption wearing a temporary label.'
    ).toEqual([]);
  });
});
