/**
 * go-to-k/cdkd#9194: `destroyUnsettled` rides `stackInstanceIdCarriedFrom`, so every
 * field-enumerating state writer keeps it; a malformed value is carried too, since its reader
 * reads it as every record suspect.
 */
import { describe, it, expect } from 'vite-plus/test';
import { stackInstanceIdCarriedFrom } from '../../../src/types/state/helpers.js';
import { destroySuspectsOf } from '../../../src/state/destroy-unsettled.js';

describe('stackInstanceIdCarriedFrom and destroyUnsettled (go-to-k/cdkd#9194)', () => {
  it('carries the marker verbatim, a malformed one included', () => {
    for (const marker of [{ since: 1 }, { since: 1, inFlight: ['A'] }, null, 'x']) {
      expect(stackInstanceIdCarriedFrom({ destroyUnsettled: marker as never })).toEqual({
        destroyUnsettled: marker,
      });
    }
  });

  it('carries nothing for an absent marker', () => {
    expect(Object.hasOwn(stackInstanceIdCarriedFrom({}), 'destroyUnsettled')).toBe(false);
    expect(Object.hasOwn(stackInstanceIdCarriedFrom(undefined), 'destroyUnsettled')).toBe(false);
  });

  it('reads a carried malformed marker as every record suspect', () => {
    expect(destroySuspectsOf(stackInstanceIdCarriedFrom({ destroyUnsettled: null as never }))).toBe('all');
    expect(destroySuspectsOf({})).toBeUndefined();
  });
});
