import { describe, it, expect, vi, afterEach } from 'vite-plus/test';
import { refuseCreateBeforeDelete } from '../../../src/provisioning/refuse-create.js';
import { getLogger } from '../../../src/utils/logger.js';
import type { CreateContext, ResourceProvider } from '../../../src/types/resource.js';

/**
 * go-to-k/cdkd#7627: a destroy-then-create path runs `create()`'s pre-flight
 * through `refuseCreate` before the delete, and `create()` runs it again, so a
 * warning the pre-flight prints (a replay downgrade) must print once: the
 * `refuseCreate` run is muted.
 */
describe('refuseCreateBeforeDelete', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A provider whose pre-flight warns, as a replay downgrade does, then `create()` runs it again. */
  function warningProvider(refuse = false) {
    const preflight = (context?: CreateContext): void => {
      getLogger().warn('pre-flight warning: replaying a state record, so the value is dropped');
      if (refuse && context?.replayingState !== true) throw new Error('refused');
    };
    return {
      refuseCreate: vi.fn((_l: string, _t: string, _p: Record<string, unknown>, c?: CreateContext) =>
        preflight(c)
      ),
      create: vi.fn(async (_l: string, _t: string, _p: Record<string, unknown>, c?: CreateContext) => {
        preflight(c);
        return { physicalId: 'p', attributes: {} };
      }),
    };
  }

  it('prints the pre-flight warning once across refuseCreate and the create', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const provider = warningProvider();
    const context = { replayingState: true };
    refuseCreateBeforeDelete(provider as unknown as ResourceProvider, 'L', 'AWS::X::Y', {}, context);
    await provider.create('L', 'AWS::X::Y', {}, context);
    expect(provider.refuseCreate).toHaveBeenCalledWith('L', 'AWS::X::Y', {}, context);
    expect(warn.mock.calls.filter(([line]) => String(line).includes('pre-flight warning'))).toHaveLength(1);
  });

  it("throws the pre-flight's refusal, and logs after it again", () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const provider = warningProvider(true);
    expect(() =>
      refuseCreateBeforeDelete(provider as unknown as ResourceProvider, 'L', 'AWS::X::Y', {})
    ).toThrow('refused');
    getLogger().warn('after the pre-flight');
    expect(warn.mock.calls.map(([line]) => String(line)).join('\n')).toContain('after the pre-flight');
  });

  it('refuses an async refuseCreate instead of letting the delete run', async () => {
    // A thenable that rejects: the helper must attach a handler, or the
    // rejection would end the process with the provider's unmasked error.
    const then = vi.fn((_ok: unknown, fail?: (e: unknown) => unknown) => fail?.(new Error('async refusal')));
    const provider = { refuseCreate: vi.fn(() => ({ then })) };
    expect(() =>
      refuseCreateBeforeDelete(provider as unknown as ResourceProvider, 'L', 'AWS::X::Y', {})
    ).toThrow(/refuseCreate returned a promise; it must be synchronous, so nothing was deleted/);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(then).toHaveBeenCalledTimes(1);
    expect(typeof then.mock.calls[0]![1]).toBe('function');
  });

  it('does nothing for a provider without the hook', () => {
    expect(() =>
      refuseCreateBeforeDelete({} as unknown as ResourceProvider, 'L', 'AWS::X::Y', {})
    ).not.toThrow();
  });
});
