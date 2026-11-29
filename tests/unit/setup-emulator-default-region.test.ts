import { expect, it, onTestFinished } from 'vite-plus/test';

import {
  emulatorDefaultRegion,
  recordEmulatorDefaultRegion,
} from '../../src/utils/emulator-default-region.js';

// `tests/setup.ts` no longer imports this module, but it must still reset the
// recorded region after each case of a file that loads it (go-to-k/cdkd#6270).
it('tests/setup.ts resets the emulator default region after each case', () => {
  // `emulatorDefaultRegion()` returns the record only while `AWS_REGION` holds it.
  process.env['AWS_REGION'] = 'eu-south-1';
  recordEmulatorDefaultRegion('eu-south-1');
  expect(emulatorDefaultRegion()).toBe('eu-south-1');

  // Runs after the `afterEach` hooks, so it sees what the next case would see.
  // Like a next case with the same region, it sets `AWS_REGION` again, so the
  // check does not depend on what the hooks do with the variable.
  onTestFinished(() => {
    try {
      process.env['AWS_REGION'] = 'eu-south-1';
      expect(emulatorDefaultRegion()).toBeUndefined();
    } finally {
      delete process.env['AWS_REGION'];
    }
  });
});
