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

describe('printNoEchoMacKeyNotices', () => {
  it('checks each region and prints the notice where the key is unused', async () => {
    kmsSend.mockImplementation(async function (this: unknown) {
      const region = regionsBuilt[regionsBuilt.length - 1]!;
      if (region === 'eu-west-1') throw Object.assign(new Error('x'), { name: 'NotFoundException' });
      return {
        KeyMetadata: { KeySpec: 'HMAC_256', KeyUsage: 'GENERATE_VERIFY_MAC', KeyState: 'Enabled', Arn: arn(region) },
      };
    });
    const logger = { info: vi.fn(), debug: vi.fn() };
    await printNoEchoMacKeyNotices({
      regions: new Set(['us-east-1', 'eu-west-1']),
      bucket: 'cdkd-state-123456789012',
      prefix: 'cdkd',
      stateBackend: { listStacks: async () => [], getState: async () => null } as never,
      profile: undefined,
      logger,
    });
    expect(regionsBuilt).toEqual(['us-east-1', 'eu-west-1']);
    const lines = logger.info.mock.calls.map((c) => String(c[0]));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`schedule-key-deletion --key-id ${arn('us-east-1')}`);
  });
});
