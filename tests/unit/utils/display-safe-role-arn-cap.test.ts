import { describe, expect, it } from 'vite-plus/test';

import {
  AWS_MESSAGE_MAX_CODE_POINTS,
  ROLE_ARN_MAX_CODE_POINTS,
  displayAwsMessage,
  displayIdent,
} from '../../../src/utils/display-safe.js';
import { PARTITION_TABLE } from '../../../src/utils/aws-partition.js';

describe('ROLE_ARN_MAX_CODE_POINTS vs the real ARN grammar (issue #3397)', () => {
  const FIXED_SEGMENTS = 27;
  /**
   * IAM's 512 path limit includes its leading and trailing slashes, so add no separator around the
   * path.
   */
  const MAX_PATH = 512;
  const MAX_NAME = 64;

  const longestPartition = Math.max(...PARTITION_TABLE.map((p) => p.partition.length));

  it('sees a non-empty partition table, and one with a plausible longest entry', () => {
    expect(PARTITION_TABLE.length).toBeGreaterThanOrEqual(5);
    expect(longestPartition).toBeGreaterThanOrEqual(10);
    expect(PARTITION_TABLE.map((p) => p.partition)).toContain('aws-us-gov');
  });

  it('is at least as large as the longest ARN the partition table admits', () => {
    expect(
      ROLE_ARN_MAX_CODE_POINTS,
      'the cap is shorter than an ARN a partition in PARTITION_TABLE can produce, so a ' +
        'legitimate maximal role ARN renders truncated in the message that identifies it'
    ).toBeGreaterThanOrEqual(FIXED_SEGMENTS + longestPartition + MAX_PATH + MAX_NAME);
  });

  it('renders a MAXIMAL GovCloud role ARN without cutting it', () => {
    const path = `/${'p'.repeat(MAX_PATH - 2)}/`;
    expect(path.length, 'the path bound counts its own slashes').toBe(MAX_PATH);
    const arn = `arn:aws-us-gov:iam::123456789012:role${path}${'n'.repeat(MAX_NAME)}`;
    expect(Array.from(arn).length).toBe(FIXED_SEGMENTS + 'aws-us-gov'.length + MAX_PATH + MAX_NAME);

    const shown = displayIdent(arn, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS });
    expect(shown, 'a legitimate maximal ARN must render byte-identically').toBe(arn);
    expect(shown).not.toContain('withheld');
  });

  it('is also BOUNDED ABOVE, so a cap that never fires cannot pass', () => {
    expect(
      ROLE_ARN_MAX_CODE_POINTS,
      'the cap is far larger than the grammar needs, so it bounds nothing in practice'
    ).toBeLessThanOrEqual(FIXED_SEGMENTS + longestPartition + MAX_PATH + MAX_NAME + 64);

    // Use a literal length: an input derived from the cap grows with it and can never fail.
    const tooLong = 'a'.repeat(50_000);
    const shown = displayIdent(tooLong, { maxCodePoints: ROLE_ARN_MAX_CODE_POINTS });
    expect(shown).toContain('withheld');
    expect(Array.from(shown).length).toBeLessThan(2_000);
  });
});

describe('displayAwsMessage (issue #3397 review round 2)', () => {
  it('passes an ordinary AWS sentence through untouched', () => {
    const real =
      'User: arn:aws:iam::111122223333:user/dev is not authorized to perform: sts:AssumeRole';
    expect(displayAwsMessage(real)).toBe(real);
    expect(displayAwsMessage(real)).not.toContain('withheld');
  });

  it('bounds an echoed payload and MARKS the cut', () => {
    const shown = displayAwsMessage(`ValidationException: rejected ${'E'.repeat(200_000)}`);
    expect(Array.from(shown).length).toBeLessThan(AWS_MESSAGE_MAX_CODE_POINTS + 200);
    expect(shown, 'a cut message must not read as a complete one').toContain('withheld');
    expect(shown).toContain('ValidationException');
  });

  it('still SANITIZES, so the cap did not replace the charset guard', () => {
    const esc = String.fromCharCode(0x1b);
    const shown = displayAwsMessage(`rejected ${esc}[2K\rEvil`);
    expect(shown).not.toContain(esc);
    expect(shown).not.toContain('\r');
    expect(shown).toContain('rejected');
  });

  it('marks NOTHING at exactly the bound', () => {
    const exact = 'x'.repeat(AWS_MESSAGE_MAX_CODE_POINTS);
    expect(displayAwsMessage(exact)).toBe(exact);
    expect(displayAwsMessage(`${exact}y`)).toContain('withheld');
  });
});
