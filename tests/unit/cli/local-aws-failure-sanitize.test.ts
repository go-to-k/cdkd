import { describe, expect, it, vi } from 'vite-plus/test';

/**
 * cdk-local is stubbed to return raw controls because the real one already strips them, hiding
 * cdkd's own sanitizing.
 */
vi.mock('cdk-local/internal', () => ({
  describeAwsFailureForWarn: () => 'AccessDenied: a\u001b[2Kb\nc‮d',
  describeCredentialLoadFailure: () => 'unused',
}));

const { describeLocalAwsFailureForWarn } = await import(
  '../../../src/utils/local-aws-failure.js'
);

describe('describeLocalAwsFailureForWarn: the final displaySafe', () => {
  it('strips terminal controls even when cdk-local returned them', () => {
    const rendered = describeLocalAwsFailureForWarn(new Error('x'), 'STS AssumeRole');
    expect(rendered).not.toMatch(/[\u001b\n‮]/);
    expect(rendered.startsWith('AccessDenied: a')).toBe(true);
  });
});
