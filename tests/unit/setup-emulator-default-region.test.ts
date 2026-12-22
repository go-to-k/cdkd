import { expect, it, onTestFinished } from 'vite-plus/test';

import {
  emulatorDefaultRegion,
  recordEmulatorDefaultRegion,
} from '../../src/utils/emulator-default-region.js';

it('tests/setup.ts resets the emulator default region after each case', () => {
  process.env['AWS_REGION'] = 'eu-south-1';
  recordEmulatorDefaultRegion('eu-south-1');
  expect(emulatorDefaultRegion()).toBe('eu-south-1');

  // Runs after `afterEach`; re-sets `AWS_REGION` because the record reads back only while it
  // matches.
  onTestFinished(() => {
    try {
      process.env['AWS_REGION'] = 'eu-south-1';
      expect(emulatorDefaultRegion()).toBeUndefined();
    } finally {
      delete process.env['AWS_REGION'];
    }
  });
});
