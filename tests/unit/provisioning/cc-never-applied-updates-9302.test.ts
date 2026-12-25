import { describe, it, expect, vi } from 'vite-plus/test';
import {
  withNeverAppliedSettled,
} from '../../../src/provisioning/cloud-control/never-applied-updates.js';
import { unappliedDeclaredPaths } from '../../../src/provisioning/cloud-control/unapplied-update.js';
import { confirmLateApplyRevert } from '../../../src/provisioning/cloud-control/late-apply-settle.js';
import { unappliedSentCandidates } from '../../../src/deployment/deploy-engine/observed-capture-unapplied.js';
import type { ResourceState } from '../../../src/types/state.js';

const FLINK = 'AWS::KinesisAnalyticsV2::Application';
const OTHER = 'AWS::MSK::Configuration';
const previous = { ApplicationDescription: 'one', RuntimeEnvironment: 'FLINK-1_19' };
const desired = { ApplicationDescription: 'two', RuntimeEnvironment: 'FLINK-1_20' };

const paths = (type: string, live: Record<string, unknown>, revert = false) => {
  const warn = vi.fn();
  const out = unappliedDeclaredPaths(
    type,
    {
      previous,
      desired,
      live,
      writeOnly: new Set(),
      update: { logicalId: 'App', context: { desiredFromAwsReadback: revert }, warn },
    }
  );
  return { names: out.map((p) => p.join('.')), warn };
};

describe('a change the service has no API for (#9302)', () => {
  it('is reported once and not kept unsettled', () => {
    const { names, warn } = paths(FLINK, { ...desired, ApplicationDescription: 'one' });
    expect(names).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(/AWS cannot change ApplicationDescription/);
  });

  it('warns again for a second change, when the record holds a value AWS never took', () => {
    const { names, warn } = paths(FLINK, { ...desired, ApplicationDescription: 'zero' });
    expect(names).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('says nothing when the description goes back to the one AWS holds', () => {
    expect(paths(FLINK, desired).warn).not.toHaveBeenCalled();
  });

  it('says nothing when the description itself did not change', () => {
    const warn = vi.fn();
    unappliedDeclaredPaths(FLINK, {
      previous: desired, desired, live: previous, writeOnly: new Set(),
      update: { logicalId: 'App', context: undefined, warn },
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it('leaves the other unapplied members of the same update unsettled', () => {
    expect(paths(FLINK, previous).names).toEqual(['RuntimeEnvironment']);
  });

  it('fails a revert, and changes nothing for another type', () => {
    expect(paths(FLINK, previous, true).names).toContain('ApplicationDescription');
    const other = paths(OTHER, previous);
    expect(other.names).toEqual(['ApplicationDescription', 'RuntimeEnvironment']);
    expect(other.warn).not.toHaveBeenCalled();
  });

  it('settles a name an older version left unsettled, without a wait or a re-send', async () => {
    const read = vi.fn();
    const resend = vi.fn();
    const context = { unsettledProperties: new Set(['ApplicationDescription']) };
    const first = { physicalId: 'app', wasReplaced: false };
    const result = await confirmLateApplyRevert({
      logicalId: 'App', resourceType: FLINK, physicalId: 'app', desired, previous, context, first,
      read, resend, sleep: async () => {}, debug: () => {}, warn: () => {},
    });
    expect(result).toBe(first);
    expect(read).not.toHaveBeenCalled();
    expect(resend).not.toHaveBeenCalled();
    expect(withNeverAppliedSettled(FLINK, result, context).confirmedLists).toEqual([
      'ApplicationDescription',
    ]);
    expect(withNeverAppliedSettled(OTHER, result, context)).toBe(result);
    const revert = { ...context, desiredFromAwsReadback: true };
    expect(withNeverAppliedSettled(FLINK, result, revert)).toBe(result);
  });

  it('is not marked again when the drift baseline is captured', () => {
    const at = (properties: Record<string, unknown>, type: string) =>
      ({ physicalId: 'app', resourceType: type, properties, observedProperties: previous }) as unknown as ResourceState;
    const marked = (type: string) => unappliedSentCandidates(at(previous, type), at(desired, type), previous);
    expect(marked(FLINK)).toEqual(['RuntimeEnvironment']);
    expect(marked(OTHER)).toContain('ApplicationDescription');
  });
});
