import { describe, it, expect } from 'vite-plus/test';
import { attemptHeldWayOut } from '../../../src/deployment/rollback-executor/messages.js';
import { NESTED_RECORD_SEPARATOR } from '../../../src/state/nested-stack-name.js';

describe('the way out for a copy an unreverted failed update holds', () => {
  it('is absent without such an update', () => {
    expect(attemptHeldWayOut({}, 'S', ['R'], [])).toBeUndefined();
  });

  it('retries only the holders that are not the failed update', () => {
    const text = attemptHeldWayOut({}, 'S', ['R', 'X'], ['X']);
    expect(text).toContain('Re-running `cdkd rollback` retries R. The failed update of X,');
    expect(text).toContain(
      're-run `cdkd rollback --revert-failed` while the rollback journal still records'
    );
    expect(text).toContain('or run `cdkd deploy S` to re-converge it.');
    expect(attemptHeldWayOut({}, 'S', ['X'], ['X'])).not.toContain('retries');
  });

  it('keeps the flag in a nested child phrase and sends the deploy to the top-level stack', () => {
    const text = attemptHeldWayOut({ nestedChildStack: 'Child' }, 'Child', [], ['X']);
    expect(text).toContain('itself with --revert-failed');
    expect(text).toContain('or re-deploy the top-level stack to re-converge it.');
    expect(text).not.toContain('cdkd deploy');
  });

  it('sends the deploy to the top-level stack for a direct rollback of a nested record', () => {
    const text = attemptHeldWayOut({}, `P${NESTED_RECORD_SEPARATOR}C`, [], ['X']);
    expect(text).toContain('or re-deploy the top-level stack to re-converge it.');
    expect(text).not.toContain('cdkd deploy');
  });
});
