import { describe, expect, it } from 'vitest';
import {
  MAX_STACK_TAG_KEY_LENGTH,
  MAX_STACK_TAG_VALUE_LENGTH,
  MAX_STACK_TAGS,
  validateStackTags,
} from '../../../src/provisioning/stack-tags.js';

describe('validateStackTags', () => {
  it('accepts undefined and valid stack tags within CloudFormation limits', () => {
    expect(() => validateStackTags(undefined)).not.toThrow();
    expect(() =>
      validateStackTags({
        env: 'prod',
        owner: 'platform',
        maxKey: 'x'.repeat(MAX_STACK_TAG_VALUE_LENGTH),
      })
    ).not.toThrow();
    const fiftyTags = Object.fromEntries(
      Array.from({ length: MAX_STACK_TAGS }, (_, i) => [`k${String(i)}`, 'v'])
    );
    expect(() => validateStackTags(fiftyTags)).not.toThrow();
  });

  it('rejects aws: and AWS: prefixed tag keys', () => {
    expect(() => validateStackTags({ 'aws:bad': '1' })).toThrow(
      /aws: prefixed tag key names are not allowed/i
    );
    expect(() => validateStackTags({ 'AWS:x': '1' })).toThrow(
      /aws: prefixed tag key names are not allowed/i
    );
  });

  it('rejects more than 50 stack tags', () => {
    const fiftyOneTags = Object.fromEntries(
      Array.from({ length: MAX_STACK_TAGS + 1 }, (_, i) => [`k${String(i)}`, 'v'])
    );
    expect(() => validateStackTags(fiftyOneTags)).toThrow(
      /less than or equal to 50/i
    );
  });

  it('rejects empty or overly long tag keys', () => {
    expect(() => validateStackTags({ '': 'v' })).toThrow(/key length/i);
    expect(() =>
      validateStackTags({ ['k'.repeat(MAX_STACK_TAG_KEY_LENGTH + 1)]: 'v' })
    ).toThrow(/128/);
  });

  it('rejects empty or overly long tag values', () => {
    expect(() => validateStackTags({ env: '' })).toThrow(/greater than or equal to 1/i);
    expect(() =>
      validateStackTags({ env: 'v'.repeat(MAX_STACK_TAG_VALUE_LENGTH + 1) })
    ).toThrow(/less than or equal to 256/i);
  });
});
