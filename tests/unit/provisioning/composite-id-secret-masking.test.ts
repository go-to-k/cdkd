import { describe, expect, it, vi } from 'vite-plus/test';

import {
  compositeIdSeparatorRefusal,
  packCompositeId,
} from '../../../src/provisioning/composite-id.js';
import { createSecretMasker, SECRET_MASK } from '../../../src/deployment/secret-redaction.js';
import type { RecordedSecretValues } from '../../../src/deployment/secret-redaction.js';

const OFFENDING = 'tok|en-with-separator';

/**
 * Built without a cast so the fixture cannot drift from `RecordedSecretValues`; the masker never
 * reads the map values.
 */
function bag(...values: string[]): RecordedSecretValues {
  return new Map(values.map((v) => [v, `{{resolve:secretsmanager:${v}}}`]));
}

describe('compositeIdSeparatorRefusal masking (issue #2176)', () => {
  it('masks the quoted segment value when a masker is supplied', () => {
    const mask = createSecretMasker(bag(OFFENDING));
    const refusal = compositeIdSeparatorRefusal(
      'AWS::S3Tables::Table',
      'Table',
      [{ name: 'TableName', value: OFFENDING }],
      mask
    );

    expect(refusal).toBeDefined();
    expect(refusal).not.toContain(OFFENDING);
    expect(refusal).toContain(`TableName '${SECRET_MASK}'`);
    expect(refusal).toContain('TableName');
  });

  it('leaves the value alone when no masker is supplied — the back-compatible default', () => {
    const refusal = compositeIdSeparatorRefusal('AWS::S3Tables::Table', 'Table', [
      { name: 'TableName', value: OFFENDING },
    ]);
    expect(refusal).toContain(`TableName '${OFFENDING}'`);
  });

  it('leaves a NON-secret segment alone even with a masker — negative control', () => {
    const mask = createSecretMasker(bag('some-unrelated-secret'));
    const refusal = compositeIdSeparatorRefusal(
      'AWS::S3Tables::Table',
      'Table',
      [{ name: 'TableName', value: OFFENDING }],
      mask
    );
    expect(refusal).toContain(`TableName '${OFFENDING}'`);
  });

  it('masks a sub-MIN_NEEDLE_LENGTH secret, which masking the finished message cannot', () => {
    // `short` must stay under the 4-char substring floor: only the whole-value masking arm catches
    // it.
    const short = 'a|b';
    const mask = createSecretMasker(bag(short));
    const refusal = compositeIdSeparatorRefusal(
      'AWS::S3Tables::Table',
      'Table',
      [{ name: 'TableName', value: short }],
      mask
    );
    expect(refusal).toContain(`TableName '${SECRET_MASK}'`);

    const unmasked = compositeIdSeparatorRefusal('AWS::S3Tables::Table', 'Table', [
      { name: 'TableName', value: short },
    ]);
    expect(mask(unmasked as string)).toContain(`'${short}'`);
  });

  it('packCompositeId forwards the masker to the THROWN arm (the durable sink)', () => {
    expect.assertions(3);
    const mask = createSecretMasker(bag(OFFENDING));
    try {
      packCompositeId('AWS::S3Tables::Table', 'Table', [{ name: 'TableName', value: OFFENDING }], {
        maskSecrets: mask,
      });
      throw new Error('expected a refusal');
    } catch (error) {
      const message = (error as Error).message;
      expect(message).not.toBe('expected a refusal');
      expect(message).not.toContain(OFFENDING);
      expect(message).toContain(`TableName '${SECRET_MASK}'`);
    }
  });

  it('packCompositeId forwards the masker to the onRefusal arm (the terminal)', () => {
    const mask = createSecretMasker(bag(OFFENDING));
    const onRefusal = vi.fn();

    const packed = packCompositeId(
      'AWS::S3Tables::Table',
      'Table',
      [{ name: 'TableName', value: OFFENDING }],
      { onRefusal, maskSecrets: mask }
    );

    expect(onRefusal).toHaveBeenCalledTimes(1);
    const message = onRefusal.mock.calls[0]?.[0] as string;
    expect(message).not.toContain(OFFENDING);
    expect(message).toContain(`TableName '${SECRET_MASK}'`);

    expect(packed).toBe(OFFENDING);
  });
});
