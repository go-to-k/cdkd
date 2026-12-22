import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const captured = vi.hoisted(() => [] as Record<string, unknown>[]);

vi.mock('../../../src/local/s3-local-state-provider.js', () => ({
  S3LocalStateProvider: vi.fn(function S3LocalStateProvider(
    this: unknown,
    opts: Record<string, unknown>
  ) {
    captured.push(opts);
  }),
}));

const { cdkdExtraStateProviders } = await import('../../../src/cli/commands/local-state-source.js');

beforeEach(() => {
  captured.length = 0;
});

describe('cdkd --from-state factory: --stack-region case (issue #1836)', () => {
  const build = (stackRegion: string | undefined): Record<string, unknown> => {
    cdkdExtraStateProviders.fromState!({
      fromState: true,
      statePrefix: 'cdkd',
      ...(stackRegion !== undefined && { stackRegion }),
    }, {});
    expect(captured).toHaveLength(1);
    return captured[0]!;
  };

  it('folds an upper-cased --stack-region before the provider ever sees it', () => {
    expect(build('US-EAST-1')['stackRegion']).toBe('us-east-1');
  });

  it('folds a non-commercial spelling too, where the partition itself is at stake', () => {
    expect(build('CN-NORTH-1')['stackRegion']).toBe('cn-north-1');
  });

  it('does NOT hand the provider the raw spelling (the shape a regression restores)', () => {
    const opts = build('US-EAST-1');
    expect(opts['stackRegion']).not.toBe('US-EAST-1');
  });

  it('leaves an already-canonical --stack-region byte-identical', () => {
    expect(build('us-east-1')['stackRegion']).toBe('us-east-1');
  });

  it('omits stackRegion entirely when the flag is absent', () => {
    expect('stackRegion' in build(undefined)).toBe(false);
  });

  it('treats a BLANK --stack-region as absent on the FOLDED half too', () => {
    const opts = build('');

    expect(opts['stackRegion']).not.toBe('');
    expect('stackRegion' in opts).toBe(false);
    expect('rawStackRegion' in opts).toBe(false);
  });

  describe('rawStackRegion (the record-match spelling)', () => {
    it('carries the raw spelling beside the folded one', () => {
      const opts = build('US-EAST-1');
      expect(opts['rawStackRegion']).toBe('US-EAST-1');
      expect(opts['stackRegion']).toBe('us-east-1');
    });

    it('prefers a handler-captured rawStackRegion over the flag it receives', () => {
      cdkdExtraStateProviders.fromState!({
        fromState: true,
        statePrefix: 'cdkd',
        stackRegion: 'us-east-1',
        rawStackRegion: 'US-EAST-1',
      } as never, {});
      expect(captured).toHaveLength(1);
      expect(captured[0]!['rawStackRegion']).toBe('US-EAST-1');
      expect(captured[0]!['stackRegion']).toBe('us-east-1');
    });

    it('derives it from the flag for an ENGINE command, which has no capture point', () => {
      expect(build('CN-NORTH-1')['rawStackRegion']).toBe('CN-NORTH-1');
    });

    it('omits it entirely when no --stack-region was given', () => {
      expect('rawStackRegion' in build(undefined)).toBe(false);
    });

    it('treats a BLANK --stack-region as absent rather than carrying an empty raw', () => {
      expect('rawStackRegion' in build('')).toBe(false);
    });
  });
});

describe('cdkd --from-state factory: --region case (issue #1836)', () => {
  const build = (region: string | undefined): Record<string, unknown> => {
    cdkdExtraStateProviders.fromState!({
      fromState: true,
      statePrefix: 'cdkd',
      ...(region !== undefined && { region }),
    }, {});
    expect(captured).toHaveLength(1);
    return captured[0]!;
  };

  it('folds an upper-cased --region before the provider (and its S3 client) sees it', () => {
    expect(build('CN-NORTH-1')['region']).toBe('cn-north-1');
  });

  it('does NOT hand the provider the raw spelling (the shape a regression restores)', () => {
    expect(build('CN-NORTH-1')['region']).not.toBe('CN-NORTH-1');
  });

  it('folds a commercial upper-cased spelling too', () => {
    expect(build('US-EAST-1')['region']).toBe('us-east-1');
  });

  it('leaves an already-canonical --region byte-identical', () => {
    expect(build('cn-north-1')['region']).toBe('cn-north-1');
  });

  it('omits region entirely when the flag is absent', () => {
    expect('region' in build(undefined)).toBe(false);
  });

  it('treats a BLANK --region as absent (it named no endpoint, and now says so)', () => {
    expect('region' in build('')).toBe(false);
  });
});
