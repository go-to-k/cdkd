import { describe, it, expect } from 'vite-plus/test';
import { showsDesired } from '../../../src/provisioning/cloud-control/unapplied-update.js';

describe('showsDesired and the aws: tags AWS keeps', () => {
  const own = { Key: 'a', Value: 'b' };
  const system = { Key: 'aws:cloudformation:stack-name', Value: 'S' };

  it('ignores a system tag the template does not send', () => {
    expect(showsDesired([own], [own, system])).toBe(true);
    expect(showsDesired([own], [{ ...own, Value: 'old' }, system])).toBe(false);
    expect(showsDesired([own], [own, { Key: 'stale', Value: 'x' }, system])).toBe(false);
  });

  it('does not take a tag filter for a tag', () => {
    const filter = { Key: 'aws:cloudformation:stack-name', Value: 'old', Type: 'KEY_AND_VALUE' };
    expect(showsDesired([{ ...filter, Key: 'a' }], [{ ...filter, Key: 'a' }, filter])).toBe(false);
  });

  it('does not take an S3 object entry for a tag', () => {
    const document = (Key: string) => ({ BucketName: 'b', Key });
    expect(showsDesired([document('a')], [document('a'), document('aws:old')])).toBe(false);
  });
});
