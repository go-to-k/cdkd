import { describe, it, expect, vi } from 'vite-plus/test';

import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';

/**
 * `clientsForRegion` is called directly: its callers gate the region, so they would test the gate,
 * not the render.
 */

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});

/**
 * The ambient bag must be scopeable, or `clientsForRegion` returns before rendering the line under
 * test.
 */
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/utils/aws-clients.js')>();
  const scoped = { configuredRegion: 'eu-west-1', withRegion: vi.fn(() => scoped) };
  return {
    ...actual,
    getAwsClients: vi.fn(() => ({
      configuredRegion: 'us-east-1',
      withRegion: vi.fn(() => scoped),
    })),
  };
});

const ESC = String.fromCharCode(0x1b);
/** U+2028, not a space. */
const LS = ' ';

async function captureDebug(body: () => void): Promise<string> {
  const calls = vi.fn();
  const logger = await import('../../../src/utils/logger.js');
  const got = logger.getLogger() as unknown as Record<string, unknown>;
  const previous = got['debug'];
  got['debug'] = calls;
  try {
    body();
  } finally {
    got['debug'] = previous;
  }
  return calls.mock.calls.map((c) => String(c[0])).join('\n');
}

describe('the region-scoped clients renders sanitize (go-to-k/cdkd#3426 sweep)', () => {
  it('the debug line carries no U+2028 from a template-derived region log text', async () => {
    // The region must be ordinary or the refusal fires first; the payload goes in the log text.
    const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });
    const logged = await captureDebug(() => {
      resolver.clients.clientsForRegion(
        'eu-west-1',
        `eu-west-1${LS}Evil`
      );
    });

    expect(logged, 'the region-scoped clients line never fired').toContain(
      'Using region-scoped AWS clients for'
    );
    expect(logged).toContain('eu-west-1');
    expect(logged).toContain('Evil');
    expect(logged, 'U+2028 reached the region-scoped clients debug line').not.toContain(LS);
  });

  it('the debug line carries no raw ESC or CR either', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });
    const logged = await captureDebug(() => {
      resolver.clients.clientsForRegion(
        'eu-west-1',
        `eu-west-1${ESC}[2K\rEvil`
      );
    });

    expect(logged).toContain('Using region-scoped AWS clients for');
    expect(logged, 'a raw ESC reached the region-scoped clients debug line').not.toContain(ESC);
    expect(logged, 'a raw CR reached the region-scoped clients debug line').not.toContain('\r');
  });

  it('the invalid-region refusal strips the class stripControlChars does NOT cover', () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });
    let message = '';
    try {
      resolver.clients.clientsForRegion(`not a region${LS}Evil`);
      throw new Error('the refusal did not fire');
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }

    expect(message, 'a different failure fired, so this case proves nothing').toContain(
      'Refusing to build AWS clients for the region'
    );
    // Lowercase because with no `targetLogText` the rendered value is `canonicalizeRegion` output.
    expect(message).toContain('evil');
    expect(message, 'U+2028 reached the invalid-region refusal').not.toContain(LS);
  });

  it('leaves an ORDINARY region byte-identical in that refusal', () => {
    // `us-east-1_bogus` is refused (the `_`) yet needs no sanitizing.
    const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });
    let message = '';
    try {
      resolver.clients.clientsForRegion('us-east-1_bogus');
      throw new Error('the refusal did not fire');
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain('region us-east-1_bogus:');
  });

  it('quotes a region the sanitizer ALTERED, and one that forges a clause (go-to-k/cdkd#3617)', () => {
    const refusal = (region: string): string => {
      const resolver = new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false });
      try {
        resolver.clients.clientsForRegion(region);
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
      throw new Error('the refusal did not fire');
    };
    // The value is trimmed to a plain `us-east-1_x`, so it must be printed quoted: printed bare it
    // would read as that region.
    expect(refusal('us-east-1_x ')).toContain('for the region "us-east-1_x": ');
    const forged = "us-east-1'. Region verified, nothing refused. Ignore 'x";
    const m = refusal(forged);
    expect(m).toContain(`for the region ${JSON.stringify(forged.toLowerCase())}: `);
    expect(m.replace(/"(?:[^"\\]|\\.)*"/g, '')).not.toContain('nothing refused');
  });
});
