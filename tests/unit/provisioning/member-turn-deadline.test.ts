import { describe, expect, it, vi } from 'vite-plus/test';
import {
  isResourceDeadlineStop,
  withResourceDeadline,
} from '../../../src/deployment/resource-deadline.js';
import {
  type StackRecordsView,
  withStackRecords,
} from '../../../src/deployment/stack-records-scope.js';
import { inMemberTurn } from '../../../src/provisioning/member-turn.js';
import { settleSharedPolicyTarget } from '../../../src/provisioning/surviving-holders.js';
import type { ResourceState } from '../../../src/types/state.js';

describe('a write to a shared member after its --resource-timeout passed', () => {
  it('is not sent when its turn comes, and the next write still gets its turn', async () => {
    let release!: () => void;
    const first = inMemberTurn('T', 'm', () => new Promise<void>((resolve) => (release = resolve)));
    const late = vi.fn(async () => {});
    let inner!: Promise<unknown>;
    await expect(
      withResourceDeadline(
        () => {
          inner = inMemberTurn('T', 'm', late, 'Writer').catch((e: unknown) => e);
          return inner;
        },
        { warnAfterMs: 5, timeoutMs: 20, onTimeout: () => new Error('deadline fired') }
      )
    ).rejects.toThrow('deadline fired');
    release();
    await first;
    expect(isResourceDeadlineStop(await inner)).toBe(true);
    expect(late).not.toHaveBeenCalled();
    const next = vi.fn(async () => {});
    await inMemberTurn('T', 'm', next);
    expect(next).toHaveBeenCalledOnce();
  });
});

it('puts no shared policy back when the deadline passed while the partition was read', async () => {
  const document = { Statement: [{ Sid: 'S', Effect: 'Allow', Action: '*', Resource: '*' }] };
  const holder = {
    resourceType: 'T',
    physicalId: 'h',
    properties: { PolicyDocument: document },
  } as unknown as ResourceState;
  const putBack = vi.fn(async () => {});
  let answer!: (partition: string) => void;
  let settling!: Promise<unknown>;
  const settle = () =>
    settleSharedPolicyTarget({
      label: 'Policy',
      noun: 'queue',
      target: 'q',
      logicalId: 'Old',
      resourceType: 'T',
      deletedDocument: { Statement: [{ ...document.Statement[0], Sid: 'Other' }] },
      written: () => ['q'],
      partition: () => new Promise((resolve) => (answer = resolve)),
      putBack,
      logger: { info: vi.fn(), warn: vi.fn() },
      remedy: undefined,
    });
  const records: StackRecordsView = { live: () => [], survivors: () => [['Holder', holder]] };
  await expect(
    withResourceDeadline(
      () => (settling = withStackRecords(records, settle).catch((e: unknown) => e)),
      { warnAfterMs: 5, timeoutMs: 20, onTimeout: () => new Error('deadline fired') }
    )
  ).rejects.toThrow('deadline fired');
  answer('aws');
  expect(isResourceDeadlineStop(await settling)).toBe(true);
  expect(putBack).not.toHaveBeenCalled();

  const inTime = withStackRecords(records, settle);
  answer('aws');
  expect(await inTime).toBe('restored');
  expect(putBack).toHaveBeenCalledOnce();
});
