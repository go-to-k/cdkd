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
});
