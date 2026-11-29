/** go-to-k/cdkd#7270: the deploy prints the unused-MAC-key notice per region. */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

const { kmsSend, regionsBuilt } = vi.hoisted(() => ({ kmsSend: vi.fn(), regionsBuilt: [] as string[] }));
vi.mock('@aws-sdk/client-kms', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-kms')>();
  return {
    ...actual,
    KMSClient: vi.fn(function (this: { send: unknown; destroy: unknown }, config: { region: string }) {
      regionsBuilt.push(config.region);
      this.send = kmsSend;
      this.destroy = () => undefined;
    }),
  };
});

// tests/setup.ts mocks it for every deploy-command test; this one is the real one.
const { resetNoEchoMacKeyChecks } = await import('../../../src/deployment/noecho-mac-key-notice.js');
const { printNoEchoMacKeyNotices } = await vi.importActual<
  typeof import('../../../src/cli/commands/deploy/noecho-mac-key-notice.js')
>('../../../src/cli/commands/deploy/noecho-mac-key-notice.js');

const arn = (region: string) => `arn:aws:kms:${region}:123456789012:key/11111111-2222-3333-4444-555555555555`;
let savedXdg: string | undefined;

beforeEach(() => {
  regionsBuilt.length = 0;
  savedXdg = process.env['XDG_CACHE_HOME'];
  process.env['XDG_CACHE_HOME'] = mkdtempSync(join(tmpdir(), 'xdg-'));
});
afterEach(() => {
  if (savedXdg === undefined) delete process.env['XDG_CACHE_HOME'];
  else process.env['XDG_CACHE_HOME'] = savedXdg;
});

const MARKER = {
  assetBucket: 'cdkd-assets-123456789012-us-east-1',
  containerRepo: 'cdkd-container-assets-123456789012-us-east-1',
  assetSupportVersion: 1,
  createdAt: '2026-11-01T00:00:00.000Z',
};
const usable = (region: string) => ({
  KeyMetadata: { KeySpec: 'HMAC_256', KeyUsage: 'GENERATE_VERIFY_MAC', KeyState: 'Enabled', Arn: arn(region) },
});

function backend(states: Record<string, unknown> = {}) {
  return {
    listStacks: vi.fn(async () => Object.keys(states).map((stackName) => ({ stackName, region: 'us-east-1' }))),
    getState: vi.fn(async (name: string) => (states[name] === undefined ? null : { state: states[name] })),
    putRawObject: vi.fn(async () => undefined),
  };
}

async function print(opts: {
  modes: Record<string, unknown>;
  stateBackend: ReturnType<typeof backend>;
}) {
  const logger = { info: vi.fn(), debug: vi.fn() };
  await printNoEchoMacKeyNotices({
    regions: new Set(Object.keys(opts.modes)),
    assetMode: (region) => (opts.modes[region] === undefined ? undefined : Promise.resolve(opts.modes[region] as never)),
    bucket: 'cdkd-state-123456789012',
    prefix: 'cdkd',
    stateBackend: opts.stateBackend as never,
    profile: undefined,
    logger,
  });
  return logger.info.mock.calls.map((c) => String(c[0]));
}

describe('printNoEchoMacKeyNotices', () => {
  beforeEach(() => resetNoEchoMacKeyChecks());

  it('asks nothing for a region with no marker, a legacy one, an unresolved one, or a marked one', async () => {
    const b = backend();
    const lines = await print({
      modes: {
        'us-east-1': { mode: 'cdkd-assets', marker: { ...MARKER, noEchoMacKeyChecked: true }, markerKey: 'k' },
        'eu-west-1': { mode: 'legacy' },
        'ap-northeast-1': undefined,
      },
      stateBackend: b,
    });
    expect(lines).toEqual([]);
    expect(regionsBuilt).toEqual([]);
    expect(b.putRawObject).not.toHaveBeenCalled();
  });

  it('an unused key: the notice, and the marker is left unmarked', async () => {
    kmsSend.mockImplementation(async () => usable('us-east-1'));
    const b = backend();
    const lines = await print({
      modes: { 'us-east-1': { mode: 'cdkd-assets', marker: MARKER, markerKey: 'cdkd-bootstrap/us-east-1.json' } },
      stateBackend: b,
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`schedule-key-deletion --key-id ${arn('us-east-1')}`);
    expect(b.putRawObject).not.toHaveBeenCalled();
  });

  it('no key: the marker read is marked so the region is never asked again', async () => {
    kmsSend.mockImplementation(async () => {
      throw Object.assign(new Error('x'), { name: 'NotFoundException' });
    });
    const b = backend();
    expect(
      await print({
        modes: { 'us-east-1': { mode: 'cdkd-assets', marker: MARKER, markerKey: 'cdkd-bootstrap/US-EAST-1.json' } },
        stateBackend: b,
      })
    ).toEqual([]);
    expect(b.putRawObject).toHaveBeenCalledTimes(1);
    const [key, body] = b.putRawObject.mock.calls[0] as unknown as [string, string];
    // The key the marker was READ from, and every field it held.
    expect(key).toBe('cdkd-bootstrap/US-EAST-1.json');
    expect(JSON.parse(body)).toEqual({ ...MARKER, noEchoMacKeyChecked: true });
  });
});
