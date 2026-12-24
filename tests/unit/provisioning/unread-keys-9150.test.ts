import { describe, expect, it } from 'vite-plus/test';
import {
  noteUnreadElement,
  settleUnreadKeysAtCapture,
  unreadCause,
  unreadKeyLabel,
  unreadElementsAtCaptureOf,
  withUnreadFromBaseline,
} from '../../../src/provisioning/unread-keys.js';
import type { ResourceState } from '../../../src/types/state.js';

const record = (extra: Partial<ResourceState>): ResourceState =>
  ({ physicalId: 'p', resourceType: 'AWS::Glue::Job', properties: {}, ...extra }) as ResourceState;

describe('settleUnreadKeysAtCapture', () => {
  it('drops an unread key and lists it, never as unset', () => {
    const r = record({
      properties: { Tags: { a: '1' } },
      observedProperties: { Name: 'n', Tags: [] },
      ccUnsetKeysAtCapture: ['Description', 'Tags'],
    });
    settleUnreadKeysAtCapture(r, new Set(['Tags']));
    expect(r.observedProperties).toEqual({ Name: 'n' });
    expect(r.unreadKeysAtCapture).toEqual(['Tags']);
    expect(r.ccUnsetKeysAtCapture).toEqual(['Description']);
  });

  it('carries the replaced baseline while the sent value did not change', () => {
    const prior = { properties: { Tags: { a: '1' } }, observedProperties: { Tags: [{ Key: 'a', Value: '1' }] } };
    const same = record({ properties: { Tags: { a: '1' } }, observedProperties: {} });
    settleUnreadKeysAtCapture(same, new Set(['Tags']), prior);
    expect(same.observedProperties).toEqual(prior.observedProperties);
    expect(same.unreadKeysAtCapture).toBeUndefined();

    const changed = record({ properties: { Tags: { a: '2' } }, observedProperties: {} });
    settleUnreadKeysAtCapture(changed, new Set(['Tags']), prior);
    expect(changed.observedProperties).toEqual({});
    expect(changed.unreadKeysAtCapture).toEqual(['Tags']);
  });

  it('a later capture that reads everything clears the list', () => {
    const r = record({ observedProperties: { Tags: [] }, unreadKeysAtCapture: ['Tags'] });
    settleUnreadKeysAtCapture(r, new Set());
    expect(r).not.toHaveProperty('unreadKeysAtCapture');
  });
});

describe('withUnreadFromBaseline', () => {
  it('takes the baseline value of an unread key, and drops one the baseline lacks', () => {
    const aws = { A: 1, B: [], C: [] };
    expect(withUnreadFromBaseline(aws, { B: ['x'] }, new Set(['B', 'C']))).toEqual({ A: 1, B: ['x'] });
    expect(withUnreadFromBaseline(aws, {}, new Set())).toBe(aws);
  });
});

describe('one unread list element', () => {
  const unread = new Set<string>();
  noteUnreadElement({ unreadKeys: unread }, 'L', 'Id', 'b');
  const [a, b, oldB, c] = [{ Id: 'a' }, { Id: 'b', V: 2 }, { Id: 'b', V: 1 }, { Id: 'c' }];

  it('takes the baseline element in place, and the rest stays live', () => {
    expect(withUnreadFromBaseline({ L: [a, b, c] }, { L: [oldB] }, unread)).toEqual({ L: [a, oldB, c] });
    expect(withUnreadFromBaseline({ L: [a, b] }, { L: [a] }, unread)).toEqual({ L: [a] });
    expect(withUnreadFromBaseline({ L: [a] }, { L: [a, oldB] }, unread)).toEqual({ L: [a] });
  });

  it('is named without an id, which can be a secret', () => {
    expect(unreadKeyLabel('L[Id=b]')).not.toContain('b]');
    expect(unreadKeyLabel('Replicas[Region=us-west-2]')).toBe('Replicas[Region=us-west-2]');
  });

  it('is carried or listed at a capture', () => {
    const prior = { properties: { L: 1 }, observedProperties: { L: [oldB] } };
    const kept = record({ properties: { L: 1 }, observedProperties: { L: [a, b] } });
    settleUnreadKeysAtCapture(kept, unread, prior);
    expect(kept.observedProperties).toEqual({ L: [a, oldB] });
    expect(kept.unreadKeysAtCapture).toBeUndefined();
    const again = record({ properties: { L: 1 }, observedProperties: { L: [a, b] } });
    settleUnreadKeysAtCapture(again, unread, { ...prior, unreadKeysAtCapture: ['L[Id=b]'] });
    expect(again.unreadKeysAtCapture).toEqual(['L[Id=b]']);
    const listed = record({ observedProperties: { L: [a, b] } });
    settleUnreadKeysAtCapture(listed, unread);
    expect(listed.observedProperties).toEqual({ L: [a, b] });
    expect(unreadElementsAtCaptureOf(listed)).toEqual(['L[Id=b]']);
  });
});

describe('unreadCause', () => {
  it("names the class and the permission, never AWS's text", () => {
    const denied = Object.assign(new Error('User arn:secret is not authorized'), { name: 'AccessDeniedException' });
    expect(unreadCause(denied, 'glue:GetTags')).toBe('AccessDeniedException; allow glue:GetTags');
    expect(unreadCause(Object.assign(new Error('x'), { name: 'ThrottlingException' }), 'glue:GetTags')).toBe(
      'ThrottlingException'
    );
    expect(unreadCause('odd', 'glue:GetTags')).toBe('an error');
  });
});
