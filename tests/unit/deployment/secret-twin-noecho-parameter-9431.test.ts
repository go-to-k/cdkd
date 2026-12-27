import { describe, expect, it } from 'vite-plus/test';
import { dispatchedIntrinsics } from './_credential-log-harness.js';
import { INTRINSICS } from './_secret-twin-app.js';
import { describeTwins } from './_secret-twin-scenario.js';

describe('the shapes of a secret', () => {
  it('classifies every intrinsic the resolver dispatches', () => {
    expect(Object.keys(INTRINSICS).sort()).toEqual(dispatchedIntrinsics().sort());
  });
});

describeTwins('NoEcho parameter');
