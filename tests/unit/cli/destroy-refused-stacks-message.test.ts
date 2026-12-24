import { describe, expect, it } from 'vite-plus/test';
import { failedDestroyMessage } from '../../../src/cli/commands/destroy-skip-message.js';

describe('failedDestroyMessage: a stack refused before any delete is not a resource error', () => {
  it('refusals alone name neither a resource error nor a whole-record state orphan', () => {
    const message = failedDestroyMessage(0, 0, 'cdkd state destroy', 2);
    expect(message).toBe(
      'Destroy did not complete: 2 stack(s) refused before any delete keep their state; the error above each names what to do.'
    );
  });

  it('resource errors keep their remedy, and the refusals follow it', () => {
    const message = failedDestroyMessage(1, 0, 'cdkd destroy', 1);
    expect(message).toMatch(/^Destroy completed with 1 resource error\(s\)\. State preserved/);
    expect(message).toContain("cdkd state orphan '<stack>' --stack-region '<region>' removes");
    expect(message).toMatch(
      /Separately, 1 stack\(s\) refused before any delete keep their state; the error above each names what to do\.$/
    );
  });

  it('no refusals leave the resource-error message unchanged', () => {
    expect(failedDestroyMessage(1, 2, 'cdkd destroy')).toBe(
      failedDestroyMessage(1, 2, 'cdkd destroy', 0)
    );
    expect(failedDestroyMessage(1, 2, 'cdkd destroy')).not.toContain('refused');
  });
});
