/** go-to-k/cdkd#7270: a destroy names the MAC key its stack was the last user of. */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { deleteStateAndReceiver } from '../../../src/cli/commands/destroy-runner/state-and-receiver.js';
import { resetNoEchoMacKeyRetireNotes } from '../../../src/deployment/noecho-mac-key-retire.js';

const ARN = 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555';
const mac = `kms-hmac-sha256:${ARN}:${Buffer.from('m').toString('base64')}`;
const withMac = { resources: { R: { noEchoValueMacs: { Body: { P: mac } } } } };

function frame(state: object, others: Record<string, object>) {
  const order: string[] = [];
  const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn() };
  const stateBackend = {
    deleteState: vi.fn(async () => {
      order.push('deleteState');
    }),
    listStacks: vi.fn(async () => {
      order.push('listStacks');
      return Object.keys(others).map((stackName) => ({ stackName, region: 'us-east-1' }));
    }),
    getState: vi.fn(async (name: string) => ({ state: others[name], etag: 'e' })),
  };
  return {
    order,
    logger,
    stateBackend,
    frame: {
      ctx: {
        stateBackend,
        baseAwsClients: {},
        exportIndexStore: { removeStack: async () => ({ ok: true, heldIn: [] }) },
      },
      state,
      stackName: 'S',
      logger,
    } as never,
  };
}

beforeEach(() => resetNoEchoMacKeyRetireNotes());

describe('deleteStateAndReceiver: the NoEcho MAC key note', () => {
  it('after deleting the last user\'s state, names the key and its retire command', async () => {
    const f = frame(withMac, { Other: { resources: {} } });
    await deleteStateAndReceiver(f.frame, 'us-east-1');
    // Counted after the record is gone, so the destroyed stack is not a user.
    expect(f.order).toEqual(['deleteState', 'listStacks']);
    const lines = f.logger.info.mock.calls.map((c) => String(c[0]));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`schedule-key-deletion --key-id ${ARN}`);
  });

  it('another stack still using the key: no note', async () => {
    const f = frame(withMac, { Other: withMac });
    await deleteStateAndReceiver(f.frame, 'us-east-1');
    expect(f.logger.info).not.toHaveBeenCalled();
  });

  it('a stack with no MACs reads no other state', async () => {
    const f = frame({ resources: { R: {} } }, { Other: withMac });
    await deleteStateAndReceiver(f.frame, 'us-east-1');
    expect(f.stateBackend.listStacks).not.toHaveBeenCalled();
    expect(f.logger.info).not.toHaveBeenCalled();
  });
});
