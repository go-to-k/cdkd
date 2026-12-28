import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import { PutLifecycleConfigurationCommand, UpdateFileSystemCommand } from '@aws-sdk/client-efs';

const file = vi.hoisted(() => ({ mode: 'elastic', policies: [] as Record<string, string>[] }));
const calls = vi.hoisted(() => [] as string[]);
const send = vi.hoisted(() => vi.fn());

vi.mock('@aws-sdk/client-efs', async () => ({
  ...(await vi.importActual<typeof import('@aws-sdk/client-efs')>('@aws-sdk/client-efs')),
  EFSClient: vi.fn(() => ({ send, config: { region: () => Promise.resolve('us-east-1') } })),
}));

import { EFSProvider } from '../../../src/provisioning/providers/efs-provider.js';

const holdsArchive = (): boolean => file.policies.some((p) => p['TransitionToArchive']);
const refuse = (): never => {
  throw Object.assign(
    new Error('The ThroughputMode value for the file system does not support TransitionToArchive.'),
    { name: 'BadRequest', $metadata: { httpStatusCode: 400 } }
  );
};

/** Refuses, as EFS does, an archive transition on a file system that is not elastic. */
function answer(command: { input: Record<string, unknown> }): unknown {
  if (command instanceof UpdateFileSystemCommand) {
    calls.push('mode');
    if (command.input.ThroughputMode === file.mode) {
      throw Object.assign(
        new Error(
          "The file system won't be updated. The requested throughput mode or provisioned throughput value are the same as the current mode and value."
        ),
        { name: 'BadRequest', $metadata: { httpStatusCode: 400 } }
      );
    }
    file.mode = command.input.ThroughputMode ?? file.mode;
    if (file.mode !== 'elastic' && holdsArchive()) refuse();
  } else if (command instanceof PutLifecycleConfigurationCommand) {
    calls.push('lifecycle');
    file.policies = command.input.LifecyclePolicies as Record<string, string>[];
    if (file.mode !== 'elastic' && holdsArchive()) refuse();
  }
  return { FileSystems: [{ FileSystemId: 'fs-1', LifeCycleState: 'available' }] };
}

const IA = { TransitionToIA: 'AFTER_7_DAYS' };
const ARCHIVE = { TransitionToArchive: 'AFTER_90_DAYS' };
const elastic = { ThroughputMode: 'elastic', LifecyclePolicies: [IA, ARCHIVE] };

async function update(previous: Record<string, unknown>, next: Record<string, unknown>) {
  file.mode = previous['ThroughputMode'] as string;
  file.policies = (previous['LifecyclePolicies'] as Record<string, string>[]) ?? [];
  return new EFSProvider().update('Fs', 'fs-1', 'AWS::EFS::FileSystem', next, previous);
}

beforeEach(() => {
  calls.length = 0;
  send.mockReset().mockImplementation((command) => Promise.resolve().then(() => answer(command)));
});

describe('an EFS throughput mode and an archive transition changed together', () => {
  it.each([
    ['bursting', { ThroughputMode: 'bursting', LifecyclePolicies: [IA] }],
    ['bursting, every policy removed', { ThroughputMode: 'bursting' }],
    [
      'provisioned',
      { ThroughputMode: 'provisioned', ProvisionedThroughputInMibps: 1, LifecyclePolicies: [IA] },
    ],
  ])('drops the transition before leaving elastic for %s', async (_name, next) => {
    await update(elastic, next);
    expect(calls).toEqual(['lifecycle', 'mode']);
    expect(file.mode).toBe(next.ThroughputMode);
  });

  it('turns elastic on before adding the transition, as the rollback of that change does', async () => {
    await update({ ThroughputMode: 'bursting', LifecyclePolicies: [IA] }, elastic);
    expect(calls).toEqual(['mode', 'lifecycle']);
    expect(file.policies).toEqual([IA, ARCHIVE]);
  });

  it('puts the transition back when the mode change was refused after it left', async () => {
    const next = { ThroughputMode: 'bursting', LifecyclePolicies: [IA] };
    send.mockImplementation((command) =>
      command instanceof UpdateFileSystemCommand
        ? Promise.reject(Object.assign(new Error('wait 24 hours'), { name: 'TooManyRequests' }))
        : Promise.resolve().then(() => answer(command))
    );
    await expect(update(elastic, next)).rejects.toThrow(/wait 24 hours/);
    expect(file).toEqual({ mode: 'elastic', policies: [IA] });

    send.mockImplementation((command) => Promise.resolve().then(() => answer(command)));
    await new EFSProvider().update('Fs', 'fs-1', 'AWS::EFS::FileSystem', elastic, next);
    expect(file).toEqual({ mode: 'elastic', policies: [IA, ARCHIVE] });
  });

  it('keeps the usual order when no transition leaves', async () => {
    await update(
      { ThroughputMode: 'elastic', LifecyclePolicies: [IA] },
      { ThroughputMode: 'bursting', LifecyclePolicies: [{ TransitionToIA: 'AFTER_14_DAYS' }] }
    );
    expect(calls).toEqual(['mode', 'lifecycle']);
  });

  it('writes the policies once when only the transition is dropped', async () => {
    await update(elastic, { ThroughputMode: 'elastic', LifecyclePolicies: [IA] });
    expect(calls).toEqual(['lifecycle']);
  });
});
