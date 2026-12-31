/**
 * go-to-k/cdkd#7603: deleting an `AWS::KMS::Key` first switches to the AWS
 * owned key every pipe of the stack that keeps it as a removed
 * `KmsKeyIdentifier` (KMS never refuses `ScheduleKeyDeletion`, and a disabled
 * or pending-deletion key refuses the switch), and names any other pipe still
 * using it.
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { ResourceState } from '../../../src/types/state.js';

const { pipesSend, kmsSend, pipesRegion } = vi.hoisted(() => ({
  pipesSend: vi.fn(),
  kmsSend: vi.fn(),
  pipesRegion: { value: 'us-east-1' },
}));
vi.mock('@aws-sdk/client-pipes', async () => {
  const actual =
    await vi.importActual<typeof import('@aws-sdk/client-pipes')>('@aws-sdk/client-pipes');
  return {
    ...actual,
    PipesClient: vi.fn(() => ({
      send: pipesSend,
      config: { region: () => Promise.resolve(pipesRegion.value) },
    })),
  };
});
vi.mock('@aws-sdk/client-kms', async () => {
  const actual = await vi.importActual<typeof import('@aws-sdk/client-kms')>('@aws-sdk/client-kms');
  return {
    ...actual,
    KMSClient: vi.fn(() => ({
      send: kmsSend,
      config: { region: () => Promise.resolve('us-east-1') },
    })),
  };
});

import { NotFoundException } from '@aws-sdk/client-pipes';
import { PipesPipeProvider } from '../../../src/provisioning/providers/pipes-provider.js';
import {
  detachPipesFromLeavingKey,
  namesKey,
} from '../../../src/provisioning/providers/pipes/key-referent-detach.js';
import { KMSProvider } from '../../../src/provisioning/providers/kms-provider.js';
import {
  withStackRecords,
  type StackRecordsView,
} from '../../../src/deployment/stack-records-scope.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

const KEY_ID = '1234abcd-12ab-34cd-56ef-1234567890ab';
const KEY_ARN = `arn:aws:kms:us-east-1:123456789012:key/${KEY_ID}`;
const ROLE = 'arn:aws:iam::123456789012:role/pipe';

function pipeRecord(name: string, properties: Record<string, unknown> = {}): ResourceState {
  return {
    physicalId: name,
    resourceType: 'AWS::Pipes::Pipe',
    properties: { Source: 's', Target: 't', RoleArn: ROLE, ...properties },
  } as ResourceState;
}

function aliasRecord(name: string, target: string): ResourceState {
  return {
    physicalId: name,
    resourceType: 'AWS::KMS::Alias',
    properties: { AliasName: name, TargetKeyId: target },
  } as ResourceState;
}

interface FakeView {
  view: StackRecordsView;
  dropped: Array<[string, string]>;
}

function viewOf(
  survivors: Record<string, ResourceState>,
  extra: { removing?: Record<string, ResourceState>; leaving?: Record<string, ResourceState> } = {}
): FakeView {
  const dropped: Array<[string, string]> = [];
  const view: StackRecordsView = {
    live: () => [...Object.entries(survivors), ...Object.entries(extra.leaving ?? {})],
    survivors: () => Object.entries(survivors),
    removing: () => Object.entries(extra.removing ?? {}),
    recordObservedDropped: (logicalId, key) => {
      dropped.push([logicalId, key]);
      return true;
    },
  };
  return { view, dropped };
}

/** Live pipes by name: their `KmsKeyIdentifier`. Names listed by ListPipes: every key. */
function servePipes(
  live: Record<string, string | undefined>,
  opts: { listFails?: boolean; filters?: { Pattern: string }[] } = {}
): void {
  pipesSend.mockImplementation(async (cmd: { constructor: { name: string }; input: any }) => {
    switch (cmd.constructor.name) {
      case 'DescribePipeCommand': {
        const name = cmd.input.Name as string;
        if (!Object.hasOwn(live, name)) {
          throw new NotFoundException({ message: 'gone', $metadata: {} });
        }
        return {
          Name: name,
          RoleArn: ROLE,
          CurrentState: 'RUNNING',
          LastModifiedTime: new Date(0),
          KmsKeyIdentifier: live[name],
          ...(opts.filters && { SourceParameters: { FilterCriteria: { Filters: opts.filters } } }),
        };
      }
      case 'UpdatePipeCommand':
        return { LastModifiedTime: new Date(0) };
      case 'ListPipesCommand':
        if (opts.listFails) throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
        return { Pipes: Object.keys(live).map((Name) => ({ Name })) };
      default:
        throw new Error(`unexpected ${cmd.constructor.name}`);
    }
  });
}

const calls = (name: string): any[] =>
  pipesSend.mock.calls.map((c) => c[0]).filter((c) => c.constructor.name === name).map((c) => c.input);

const log = { warn: vi.fn(), debug: vi.fn() };
const provider = (): PipesPipeProvider => new PipesPipeProvider({ sleep: async () => undefined });

async function detach(fake: FakeView, region = 'us-east-1'): Promise<void> {
  await withStackRecords(fake.view, () =>
    detachPipesFromLeavingKey(KEY_ID, 'Key', region, log, provider())
  );
}

beforeEach(() => {
  pipesSend.mockReset();
  kmsSend.mockReset();
  log.warn.mockReset();
  log.debug.mockReset();
  pipesRegion.value = 'us-east-1';
});

describe('a stack pipe keeping the leaving key as a removed KmsKeyIdentifier is detached', () => {
  it.each([
    ['the key id', KEY_ID, {}],
    ['the key ARN', KEY_ARN, {}],
    ['an alias of this stack', 'alias/k', { removing: { A: aliasRecord('alias/k', KEY_ID) } }],
    [
      'an alias ARN of this stack',
      'arn:aws:kms:us-east-1:123456789012:alias/k',
      { removing: { A: aliasRecord('alias/k', KEY_ARN) } },
    ],
  ])('by %s', async (_label, identifier, extra) => {
    servePipes({ p: identifier });
    const fake = viewOf({ Pipe: pipeRecord('p') }, extra);
    await detach(fake);
    expect(calls('UpdatePipeCommand')).toEqual([
      { Name: 'p', RoleArn: ROLE, KmsKeyIdentifier: '' },
    ]);
    expect(fake.dropped).toEqual([['Pipe', 'KmsKeyIdentifier']]);
    expect(String(log.warn.mock.calls[0]![0])).toContain('switched to the AWS owned key');
  });

  it('warns that a filter stays encrypted with the deleted key, only when there is one (#9760)', async () => {
    for (const [filters, warned] of [[[{ Pattern: '{}' }], true], [[], false]] as const) {
      log.warn.mockReset();
      servePipes({ p: KEY_ID }, { filters: [...filters] });
      await detach(viewOf({ Pipe: pipeRecord('p') }));
      expect(String(log.warn.mock.calls[0]![0]).includes('Unable to decrypt your filter criteria')).toBe(warned);
    }
  });

  it('a pipe on another key, an alias of another key, or no key is left alone', async () => {
    servePipes({ a: 'other-key', b: 'alias/other', c: undefined });
    await detach(
      viewOf(
        { A: pipeRecord('a'), B: pipeRecord('b'), C: pipeRecord('c') },
        { removing: { Al: aliasRecord('alias/other', 'other-key') } }
      )
    );
    expect(calls('UpdatePipeCommand')).toEqual([]);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('an alias no record of the stack resolves is warned about as undecidable, not changed', async () => {
    servePipes({ p: 'alias/gone' });
    await detach(viewOf({ Pipe: pipeRecord('p') }));
    expect(calls('UpdatePipeCommand')).toEqual([]);
    expect(String(log.warn.mock.calls[0]![0])).toContain('cannot tell whether it names KMS key');
  });

  it('a pipe leaving under DeletionPolicy Retain is warned about, not changed', async () => {
    servePipes({ p: KEY_ID });
    const fake = viewOf({ Pipe: pipeRecord('p') });
    const view = { ...fake.view, retainedLeaving: (lid: string) => lid === 'Pipe' };
    await withStackRecords(view, () =>
      detachPipesFromLeavingKey(KEY_ID, 'Key', 'us-east-1', log, provider())
    );
    expect(calls('UpdatePipeCommand')).toEqual([]);
    expect(String(log.warn.mock.calls[0]![0])).toContain('DeletionPolicy Retain');
  });

  it('a destroy (no removal view) leaves a retained pipe as it is', async () => {
    servePipes({ p: KEY_ID });
    const retained = { ...pipeRecord('p'), deletionPolicy: 'Retain' } as ResourceState;
    const view: StackRecordsView = {
      live: () => [['Pipe', retained]],
      survivors: () => [['Pipe', retained]],
    };
    await withStackRecords(view, () =>
      detachPipesFromLeavingKey(KEY_ID, 'Key', 'us-east-1', log, provider())
    );
    expect(calls('UpdatePipeCommand')).toEqual([]);
  });

  it('a rollback replay (record writer, no removal set) still detaches a retained pipe that stays', async () => {
    servePipes({ p: KEY_ID });
    const retained = { ...pipeRecord('p'), deletionPolicy: 'Retain' } as ResourceState;
    const view: StackRecordsView = {
      live: () => [['Pipe', retained]],
      survivors: () => [['Pipe', retained]],
      recordObservedDropped: () => true,
    };
    await withStackRecords(view, () =>
      detachPipesFromLeavingKey(KEY_ID, 'Key', 'us-east-1', log, provider())
    );
    expect(calls('UpdatePipeCommand')).toHaveLength(1);
  });

  it('a refusal naming ANOTHER key stops the deletion', async () => {
    servePipes({ p: KEY_ID });
    const base = pipesSend.getMockImplementation()!;
    pipesSend.mockImplementation(async (cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'UpdatePipeCommand') {
        throw Object.assign(new Error('arn:aws:kms:us-east-1:123456789012:key/other is disabled.'), {
          name: 'ValidationException',
        });
      }
      return base(cmd);
    });
    await expect(detach(viewOf({ Pipe: pipeRecord('p') }))).rejects.toThrow(ProvisioningError);
  });

  it('a key already disabled or pending deletion refuses the switch: warned, the key still goes', async () => {
    servePipes({ p: KEY_ID });
    const base = pipesSend.getMockImplementation()!;
    pipesSend.mockImplementation(async (cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'UpdatePipeCommand') {
        throw Object.assign(new Error(`${KEY_ARN} is pending deletion.`), {
          name: 'ValidationException',
        });
      }
      return base(cmd);
    });
    const fake = viewOf({ Pipe: pipeRecord('p') });
    await detach(fake);
    expect(fake.dropped).toEqual([]);
    expect(String(log.warn.mock.calls[0]![0])).toContain('already disabled or pending deletion');
  });

  it('a pipe whose template still names the key is warned about, not changed', async () => {
    servePipes({ p: KEY_ID });
    await detach(viewOf({ Pipe: pipeRecord('p', { KmsKeyIdentifier: KEY_ID }) }));
    expect(calls('UpdatePipeCommand')).toEqual([]);
    expect(String(log.warn.mock.calls[0]![0])).toContain('its template still names KMS key');
  });

  it('a pipe this operation deletes (not a survivor) is never read or changed', async () => {
    servePipes({ gone: KEY_ID });
    await detach(viewOf({}, { leaving: { Gone: pipeRecord('gone') } }));
    expect(calls('DescribePipeCommand')).toEqual([]);
    expect(calls('UpdatePipeCommand')).toEqual([]);
  });

  it('a pipe already gone is skipped', async () => {
    servePipes({});
    await detach(viewOf({ Pipe: pipeRecord('p') }));
    expect(calls('UpdatePipeCommand')).toEqual([]);
  });

  it('a refused detach stops the key deletion with the remedy', async () => {
    servePipes({ p: KEY_ID });
    const refused = Object.assign(new Error('is disabled'), { name: 'ValidationException' });
    const base = pipesSend.getMockImplementation()!;
    pipesSend.mockImplementation(async (cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'UpdatePipeCommand') throw refused;
      return base(cmd);
    });
    await expect(detach(viewOf({ Pipe: pipeRecord('p') }))).rejects.toThrow(ProvisioningError);
    await expect(detach(viewOf({ Pipe: pipeRecord('p') }))).rejects.toThrow(
      /Not deleting KMS key Key: pipe Pipe/
    );
  });

  it('no records view (a direct call) or another region reads nothing', async () => {
    servePipes({ p: KEY_ID });
    await detachPipesFromLeavingKey(KEY_ID, 'Key', 'us-east-1', log, provider());
    pipesRegion.value = 'eu-west-1';
    await detach(viewOf({ Pipe: pipeRecord('p') }));
    expect(pipesSend).not.toHaveBeenCalled();
    // go-to-k/cdkd#8649: another region is said, when the stack has pipes.
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('did not switch'));
  });

  it('compares the regions canonically (#8649)', async () => {
    servePipes({ p: KEY_ID });
    await detach(viewOf({ Pipe: pipeRecord('p') }), 'US-EAST-1');
    expect(calls('UpdatePipeCommand')).toHaveLength(1);
  });

  it('another region in a stack without pipes says nothing (#8649)', async () => {
    pipesRegion.value = 'eu-west-1';
    await detach(viewOf({}));
    expect(log.warn).not.toHaveBeenCalled();
  });
});

describe('pipes outside the stack', () => {
  it('are never looked up for a stack without pipes (zero calls)', async () => {
    servePipes({ outside: KEY_ID });
    await detach(viewOf({}));
    expect(pipesSend).not.toHaveBeenCalled();
  });

  it('one unreadable pipe does not end the scan', async () => {
    servePipes({ p: undefined, broken: KEY_ID, outside: KEY_ID });
    const base = pipesSend.getMockImplementation()!;
    pipesSend.mockImplementation(async (cmd: { constructor: { name: string }; input: any }) => {
      if (cmd.constructor.name === 'DescribePipeCommand' && cmd.input.Name === 'broken') {
        throw Object.assign(new Error('throttled'), { name: 'ThrottlingException' });
      }
      return base(cmd);
    });
    await detach(viewOf({ Pipe: pipeRecord('p') }));
    expect(log.warn.mock.calls.map((c) => String(c[0]))).toEqual([
      expect.stringContaining('Pipe outside (outside this stack)'),
    ]);
  });

  it('are named, never changed', async () => {
    servePipes({ p: KEY_ID, outside: KEY_ARN, other: 'other-key' });
    await detach(viewOf({ Pipe: pipeRecord('p', { KmsKeyIdentifier: 'x' }) }));
    const warnings = log.warn.mock.calls.map((c) => String(c[0]));
    expect(warnings.filter((w) => w.includes('outside this stack'))).toEqual([
      expect.stringContaining('Pipe outside (outside this stack)'),
    ]);
    expect(calls('UpdatePipeCommand')).toEqual([]);
  });

  it('a failed listing is only a debug line', async () => {
    servePipes({ p: undefined }, { listFails: true });
    await detach(viewOf({ Pipe: pipeRecord('p') }));
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.debug).toHaveBeenCalledTimes(1);
  });
});

it('namesKey refuses a redacted or empty identifier', () => {
  expect(namesKey('***', KEY_ID, new Set())).toBe(false);
  expect(namesKey('', KEY_ID, new Set())).toBe(false);
  expect(namesKey(KEY_ID, KEY_ID, new Set())).toBe(true);
});

it('the KMS key delete detaches before it schedules the deletion', async () => {
  servePipes({ p: KEY_ID });
  const order: string[] = [];
  const base = pipesSend.getMockImplementation()!;
  pipesSend.mockImplementation(async (cmd: { constructor: { name: string } }) => {
    order.push(cmd.constructor.name);
    return base(cmd);
  });
  kmsSend.mockImplementation(async (cmd: { constructor: { name: string } }) => {
    order.push(cmd.constructor.name);
    return {};
  });
  const kms = new KMSProvider();
  await withStackRecords(viewOf({ Pipe: pipeRecord('p') }).view, () =>
    kms.delete('Key', KEY_ID, 'AWS::KMS::Key', {})
  );
  expect(order.indexOf('UpdatePipeCommand')).toBeGreaterThanOrEqual(0);
  expect(order.indexOf('UpdatePipeCommand')).toBeLessThan(order.indexOf('ScheduleKeyDeletionCommand'));
});
