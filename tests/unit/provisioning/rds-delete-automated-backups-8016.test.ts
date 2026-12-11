import { describe, it, expect } from 'vite-plus/test';
import { deleteAutomatedBackupsInput } from '../../../src/provisioning/providers/rds/shared.js';

// go-to-k/cdkd#8016: `delete()` receives the record as written, so a record an
// older cdkd wrote as the template spelled it (`'False'`) must still keep the
// automated backups, as CloudFormation reads the value in any case.
describe('deleteAutomatedBackupsInput reads the recorded boolean in any case (go-to-k/cdkd#8016)', () => {
  it.each([
    [false, false],
    ['false', false],
    ['False', false],
    ['FALSE', false],
    [true, true],
    ['True', true],
  ])('%j -> DeleteAutomatedBackups %j', (value, want) => {
    expect(deleteAutomatedBackupsInput({ DeleteAutomatedBackups: value })).toEqual({
      DeleteAutomatedBackups: want,
    });
  });

  it.each([undefined, null, 'yes', 0])('%j leaves the AWS default', (value) => {
    expect(deleteAutomatedBackupsInput({ DeleteAutomatedBackups: value })).toEqual({});
  });
});
