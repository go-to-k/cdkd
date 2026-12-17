import { describe, expect, it } from 'vite-plus/test';
import { refuseManagedPasswordOffRevert } from '../../../src/provisioning/providers/rds/instance-revert-refusals.js';

// go-to-k/cdkd#8535: a revert turning an RDS managed master password off is
// refused unless the desired bag holds a password RDS would take. A redaction
// mask or an unresolved dynamic reference is no such password.
const names = { resourceType: 'AWS::RDS::DBInstance', logicalId: 'Db', physicalId: 'db-1' };
const live = { ManageMasterUserPassword: true };
const off = (extra: Record<string, unknown>) => () =>
  refuseManagedPasswordOffRevert({ ManageMasterUserPassword: 'false', ...extra }, live, names);

describe('refuseManagedPasswordOffRevert (go-to-k/cdkd#8535)', () => {
  it.each([
    ['no password', {}],
    ['a blank password', { MasterUserPassword: '' }],
    ['a redaction mask', { MasterUserPassword: '********' }],
    [
      'an unresolved dynamic reference',
      { MasterUserPassword: '{{resolve:secretsmanager:pw:SecretString:password}}' },
    ],
  ])('refuses with %s', (_label, extra) => {
    expect(off(extra)).toThrow(/cannot restore ManageMasterUserPassword: false/);
  });

  it('passes a usable password, a desired true, and a live false', () => {
    expect(off({ MasterUserPassword: 'not-a-real-password-1' })).not.toThrow();
    expect(() =>
      refuseManagedPasswordOffRevert({ ManageMasterUserPassword: true }, live, names)
    ).not.toThrow();
    expect(() =>
      refuseManagedPasswordOffRevert(
        { ManageMasterUserPassword: false },
        { ManageMasterUserPassword: false },
        names
      )
    ).not.toThrow();
  });
});
