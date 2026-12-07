import { describe, it, expect } from 'vite-plus/test';
import { withCcReadBackEmptyKeyRemovals } from '../../../src/provisioning/cc-read-back-empty-keys.js';
import type { JsonPatchOp } from '../../../src/provisioning/json-patch-generator.js';

// go-to-k/cdkd#7798: an untagged Kinesis Video stream / signaling channel reads
// back `Tags: []`, which Cloud Control's model validation refuses
// (`#/Tags: expected minimum item count: 1, found: 0`).
const CASES: ReadonlyArray<{ type: string; change: JsonPatchOp[]; live: Record<string, unknown> }> =
  [
    {
      type: 'AWS::KinesisVideo::Stream',
      change: [{ op: 'replace', path: '/DataRetentionInHours', value: 48 }],
      live: { Name: 's', DataRetentionInHours: 24 },
    },
    {
      type: 'AWS::KinesisVideo::SignalingChannel',
      change: [{ op: 'replace', path: '/MessageTtlSeconds', value: 120 }],
      live: { Name: 'c', MessageTtlSeconds: 60 },
    },
  ];
const REMOVE_TAGS: JsonPatchOp = { op: 'remove', path: '/Tags' };

describe.each(CASES)('withCcReadBackEmptyKeyRemovals: $type (go-to-k/cdkd#7798)', (c) => {
  it('adds remove /Tags when the live model reads back Tags: [] and the template has none', () => {
    expect(
      withCcReadBackEmptyKeyRemovals(c.type, c.change, { Name: 'x' }, { ...c.live, Tags: [] })
    ).toEqual([...c.change, REMOVE_TAGS]);
  });

  it('adds nothing when the resource has tags', () => {
    const live = { ...c.live, Tags: [{ Key: 'k', Value: 'v' }] };
    expect(withCcReadBackEmptyKeyRemovals(c.type, c.change, { Name: 'x' }, live)).toBe(c.change);
  });

  it('adds nothing when the live model lacks Tags (a missing-path remove fails the patch)', () => {
    expect(withCcReadBackEmptyKeyRemovals(c.type, c.change, { Name: 'x' }, c.live)).toBe(c.change);
  });

  it('sends remove, not [], when the desired bag holds Tags: [] (drift --revert snapshot)', () => {
    const out = withCcReadBackEmptyKeyRemovals(
      c.type,
      c.change,
      { Name: 'x', Tags: [] },
      { ...c.live, Tags: [] }
    );
    expect(out).toEqual([...c.change, REMOVE_TAGS]);
    expect(out.some((op) => op.op !== 'remove' && op.path === '/Tags')).toBe(false);
  });

  it('keeps a declared non-empty Tags', () => {
    const tags = [{ Key: 'k', Value: 'v' }];
    expect(
      withCcReadBackEmptyKeyRemovals(c.type, c.change, { Tags: tags }, { ...c.live, Tags: [] })
    ).toBe(c.change);
  });
});
