import { describe, it, expect } from 'vite-plus/test';
import { resolveSingleRegion } from '../../../src/cli/commands/state.js';

const FORGED = '  PhysicalID: arn:aws:iam::000000000000:role/forged';
const HOSTILE_REGION = `us-east-1\n${FORGED}`;

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** Strips cdkd's own line break before the remedy, which does not come from a value. */
function withoutOwnBreak(message: string): string {
  return message.replace(/\n(?=Run 'cdkd state list'|Re-run with --stack-region )/, ' ');
}

function messageOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected the call to throw, and it returned');
}

describe('resolveSingleRegion refusals cannot forge a row (issue #3003)', () => {
  it('sanitizes the region list when the requested region is absent', () => {
    const message = messageOf(() =>
      resolveSingleRegion(
        'MyStack',
        [
          { stackName: 'MyStack', region: HOSTILE_REGION },
          { stackName: 'MyStack', region: 'us-west-2' },
        ],
        'eu-central-1'
      )
    );

    expect(withoutOwnBreak(message)).not.toMatch(CONTROL);
    expect(message.split('\n').some((l) => l.startsWith('  PhysicalID:'))).toBe(false);
    expect(message).toContain('PhysicalID: arn:aws:iam::000000000000:role/forged');
    expect(message).toContain('us-west-2');
  });

  it('sanitizes the region list when several regions match', () => {
    const message = messageOf(() =>
      resolveSingleRegion(
        'MyStack',
        [
          { stackName: 'MyStack', region: HOSTILE_REGION },
          { stackName: 'MyStack', region: 'us-west-2' },
        ],
        undefined
      )
    );

    expect(withoutOwnBreak(message)).not.toMatch(CONTROL);
    expect(message.split('\n').some((l) => l.startsWith('  PhysicalID:'))).toBe(false);
    expect(message).toContain('multiple regions');
  });

  it('sanitizes the stack name when no state matches', () => {
    const message = messageOf(() =>
      resolveSingleRegion(`Ghost\n${FORGED}`, [{ stackName: 'Other', region: 'us-east-1' }], undefined)
    );

    expect(withoutOwnBreak(message)).not.toMatch(CONTROL);
    expect(message.split('\n').some((l) => l.startsWith('  PhysicalID:'))).toBe(false);
    expect(message).toContain('Ghost');
  });

  it('strips a character only the ASCII allowlist removes (issue #3003)', () => {
    // A zero-width space is stripped only by the `asciiOnly` allowlist, so this pins that mode.
    const message = messageOf(() =>
      resolveSingleRegion(
        'MyStack',
        [
          { stackName: 'MyStack', region: 'us-\u200beast-1' },
          { stackName: 'MyStack', region: 'us-west-2' },
        ],
        undefined
      )
    );

    expect(message).not.toContain('\u200b');
    expect(message).toContain('us- east-1');
  });

  it('keeps the legacy placeholder distinguishable from a sanitized segment', () => {
    const message = messageOf(() =>
      resolveSingleRegion(
        'MyStack',
        [
          { stackName: 'MyStack', region: undefined },
          { stackName: 'MyStack', region: 'us-west-2' },
        ],
        undefined
      )
    );

    expect(withoutOwnBreak(message)).not.toMatch(CONTROL);
    expect(message).toContain('(legacy)');
    expect(message).toContain('us-west-2');
  });

  it('reports a region that sanitizes to nothing rather than an empty slot', () => {
    const message = messageOf(() =>
      resolveSingleRegion(
        'MyStack',
        [
          { stackName: 'MyStack', region: '\u0007\u0007' },
          { stackName: 'MyStack', region: 'us-west-2' },
        ],
        'eu-central-1'
      )
    );

    expect(withoutOwnBreak(message)).not.toMatch(CONTROL);
    expect(message).not.toContain('regions: ,');
    expect(message).toContain('us-west-2');
    expect(message).toContain('<unrenderable>');
  });
});
