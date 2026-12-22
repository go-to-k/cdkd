import { describe, expect, it } from 'vite-plus/test';

import {
  MASK_WALK_DEPTH_CAP_MARKER,
  MASK_WALK_MAX_DEPTH,
  maskDeep,
} from '../../../src/provisioning/masked-retry-logger.js';
import { createSecretMasker, SECRET_MASK } from '../../../src/deployment/secret-redaction.js';
import type { RecordedSecretValues } from '../../../src/deployment/secret-redaction.js';

function bagOf(...values: string[]): RecordedSecretValues {
  return new Map(values.map((v) => [v, `{{resolve:secretsmanager:${v}}}`]));
}

describe('maskDeep (issue #2176)', () => {
  it('masks a JSON-DOCUMENT secret that message-level masking cannot reach', () => {
    const secret = '{"user":"admin","pw":"hunter2"}';
    const mask = createSecretMasker(bagOf(secret));

    const messageLevel = mask(`got ${JSON.stringify(secret)}`);
    expect(messageLevel, 'the pre-fix shape must still leak, or this suite proves nothing').toContain(
      'hunter2'
    );

    const walked = `got ${JSON.stringify(maskDeep(secret, mask))}`;
    expect(walked).not.toContain('hunter2');
    expect(walked).toBe(`got ${JSON.stringify(SECRET_MASK)}`);
  });

  it('masks a sub-MIN_NEEDLE_LENGTH secret by reaching the whole-value arm', () => {
    const secret = 'abc';
    const mask = createSecretMasker(bagOf(secret));

    expect(mask(`Value '${secret}' at 'pin' failed`)).toContain("'abc'");
    expect(maskDeep(secret, mask)).toBe(SECRET_MASK);
  });

  it('masks string leaves nested in arrays and objects, and masks KEYS too', () => {
    const leaf = 'leaf-secret-value';
    const key = 'key-secret-value';
    const mask = createSecretMasker(bagOf(leaf, key));

    const walked = maskDeep({ [key]: ['plain', { deeper: leaf }] }, mask) as Record<
      string,
      unknown
    >;

    expect(Object.keys(walked)).toEqual([SECRET_MASK]);
    const [first, second] = walked[SECRET_MASK] as [unknown, Record<string, unknown>];
    expect(first).toBe('plain');
    expect(second['deeper']).toBe(SECRET_MASK);
  });

  it('leaves non-string scalars alone', () => {
    const mask = createSecretMasker(bagOf('s3cret'));
    expect(maskDeep(42, mask)).toBe(42);
    expect(maskDeep(true, mask)).toBe(true);
    expect(maskDeep(null, mask)).toBe(null);
    expect(maskDeep(undefined, mask)).toBe(undefined);
  });

  it('terminates on a SELF-REFERENTIAL bag instead of overflowing the stack', () => {
    // `name` must not be a secret: a masked secret and the depth-cap marker both render as `***`.
    const mask = createSecretMasker(bagOf('an-unrelated-secret'));
    const cyclic: Record<string, unknown> = { name: 'plain-name' };
    cyclic['self'] = cyclic;

    const walked = maskDeep(cyclic, mask) as Record<string, unknown>;
    expect(walked['name']).toBe('plain-name');
    expect(JSON.stringify(walked)).toContain(MASK_WALK_DEPTH_CAP_MARKER);
  });

  it('SUBSTITUTES at the depth cap rather than returning the subtree raw', () => {
    // The leaf must not be a secret: a masked secret and the depth-cap marker are both `***`.
    const plain = 'sentinel-not-a-secret';
    const mask = createSecretMasker(bagOf('an-unrelated-secret'));

    const nest = (levels: number): unknown => {
      let v: unknown = plain;
      for (let i = 0; i < levels; i++) v = { nested: v };
      return v;
    };

    const atCap = JSON.stringify(maskDeep(nest(MASK_WALK_MAX_DEPTH), mask));
    expect(atCap).toContain(plain);
    expect(atCap).not.toContain(MASK_WALK_DEPTH_CAP_MARKER);

    const past = JSON.stringify(maskDeep(nest(MASK_WALK_MAX_DEPTH + 1), mask));
    expect(past).not.toContain(plain);
    expect(past).toContain(MASK_WALK_DEPTH_CAP_MARKER);
  });

  it('keeps its depth-cap marker equal to SECRET_MASK', () => {
    expect(MASK_WALK_DEPTH_CAP_MARKER).toBe(SECRET_MASK);
  });

  it('is idempotent, which is what lets a provider mask the value AND the message', () => {
    const secret = 'idempotence-probe-secret';
    const mask = createSecretMasker(bagOf(secret));
    const once = maskDeep({ a: secret }, mask);
    expect(once).toEqual({ a: SECRET_MASK });
    expect(maskDeep(once, mask)).toEqual(once);
  });
});
