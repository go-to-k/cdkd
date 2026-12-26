import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

// go-to-k/cdkd#9364: a Cloud Control read can echo the identifier it was asked for, so a web ACL
// swapped outside cdkd read as unchanged. Every one-slot type is driven through every state its
// slot can be in; a row that says its read echoes must report what the slot holds.

const ccSend = vi.fn();
const warn = vi.fn();
const ccClient = { send: ccSend, config: { region: () => Promise.resolve('us-east-1') } };

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () =>
    new Proxy({}, { get: (_t, key) => (key === 'then' ? undefined : ccClient) }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const logger: Record<string, unknown> = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: (...a: unknown[]) => warn(...a),
    error: vi.fn(),
  };
  logger['child'] = () => logger;
  return { getLogger: () => logger };
});

import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  PARENT_GONE,
  PARENT_SLOT_TYPES,
} from '../../../src/provisioning/cloud-control/parent-slot.js';
import { PRIMARY_IDENTIFIER_SNAPSHOT } from '../../../src/provisioning/primary-identifier-snapshot.generated.js';
import { RESOURCE_NOT_FOUND, type ReadCurrentStateContext } from '../../../src/types/resource.js';

const ACL = (n: string): string =>
  `arn:aws:wafv2:us-east-1:123456789012:regional/webacl/${n}/1111`;
/** Per type: the slot's parent, the recorded value and another one. A new row fails without one. */
const SAMPLES: Record<string, { parent: string; recorded: string; other: string }> = {
  'AWS::EC2::VPCDHCPOptionsAssociation': {
    parent: 'vpc-0aaa',
    recorded: 'dopt-0old',
    other: 'dopt-0new',
  },
  'AWS::WAFv2::WebACLAssociation': {
    parent: 'arn:aws:apigateway:us-east-1::/restapis/abc/stages/v1',
    recorded: ACL('a'),
    other: ACL('b'),
  },
};

const TYPES = Object.keys(PARENT_SLOT_TYPES);
const ECHOING = TYPES.filter((type) => PARENT_SLOT_TYPES[type]!.echoedProperty !== false);

const context = (over: Partial<ReadCurrentStateContext> = {}): ReadCurrentStateContext =>
  ({ siblings: {}, unreadKeys: new Set<string>(), ...over }) as ReadCurrentStateContext;

function arrange(type: string, slot: unknown) {
  const { parent, recorded } = SAMPLES[type]!;
  const row = PARENT_SLOT_TYPES[type]!;
  const model = { Parent: parent, ...(row.echoedProperty && { [row.echoedProperty]: recorded }) };
  ccSend.mockResolvedValue({ ResourceDescription: { Properties: JSON.stringify(model) } });
  const read = vi.spyOn(row, 'read').mockImplementation(async () => {
    if (slot instanceof Error) throw slot;
    return slot as string;
  });
  const run = (ctx?: ReadCurrentStateContext, id = `${parent}|${recorded}`) =>
    new CloudControlProvider().readCurrentState(id, 'Assoc', type, {}, ctx);
  return { read, run, model, property: row.echoedProperty as string };
}

beforeEach(() => {
  vi.restoreAllMocks();
  ccSend.mockReset();
  warn.mockReset();
});

describe('the read of a one-slot type (go-to-k/cdkd#9364)', () => {
  it('has a sample per type, and an echoed property is part of the identifier', () => {
    expect(Object.keys(SAMPLES).sort()).toEqual([...TYPES].sort());
    expect(ECHOING.length).toBeGreaterThan(0);
    for (const type of ECHOING) {
      expect(PRIMARY_IDENTIFIER_SNAPSHOT.get(type)).toContain(
        `/properties/${String(PARENT_SLOT_TYPES[type]!.echoedProperty)}`
      );
    }
  });

  describe.each(ECHOING)('%s', (type) => {
    const { parent, recorded, other } = SAMPLES[type]!;

    it.each([
      ['with a context', () => context()],
      ['without one', () => undefined],
    ])('reports what the slot holds, %s, in either identifier order', async (_name, ctx) => {
      for (const [slot, id] of [
        [recorded, `${parent}|${recorded}`],
        [other, `${parent}|${recorded}`],
        [other, `${recorded}|${parent}`],
      ] as const) {
        const { run, model, property, read } = arrange(type, slot);
        expect(await run(ctx(), id)).toEqual({ ...model, [property]: slot });
        expect(read).toHaveBeenLastCalledWith('us-east-1', parent);
      }
    });

    it.each([
      ['empty', undefined],
      ['on a parent that is gone', PARENT_GONE],
    ])('reads a slot that is %s as deleted', async (_name, slot) => {
      expect(await arrange(type, slot).run(context())).toBe(RESOURCE_NOT_FOUND);
    });

    it('names the property as not read when the slot cannot be read', async () => {
      const { run, model, property } = arrange(
        type,
        Object.assign(new Error('denied'), { name: 'AccessDeniedException' })
      );
      const ctx = context();
      expect(await run(ctx)).toEqual(model);
      expect([...ctx.unreadKeys!]).toEqual([property]);
      const line = String(warn.mock.calls[0]?.[0]);
      expect(line).toContain(PARENT_SLOT_TYPES[type]!.permission);
      expect(line).toContain('Assoc');
      for (const id of [parent, recorded]) expect(line).not.toContain(id);
      warn.mockReset();
      await run(undefined);
      expect(warn).not.toHaveBeenCalled();
    });

    it('names the property as not read when the id does not name the slot', async () => {
      const ctx = context();
      const { run, property } = arrange(type, other);
      await run(ctx, 'not-a-pair');
      expect([...ctx.unreadKeys!]).toEqual([property]);
    });

    it("adds no call to the capture after a deploy's own write", async () => {
      const { run, model, read } = arrange(type, other);
      expect(await run(context({ afterOwnWrite: true }))).toEqual(model);
      expect(read).not.toHaveBeenCalled();
    });
  });

  it.each(TYPES.filter((type) => !ECHOING.includes(type)))(
    '%s reads the live value itself, so its slot is not read again',
    async (type) => {
      const { run, model, read } = arrange(type, SAMPLES[type]!.other);
      expect(await run(context())).toEqual(model);
      expect(read).not.toHaveBeenCalled();
    }
  );
});
