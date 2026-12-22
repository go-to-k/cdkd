import { afterEach, describe, expect, it } from 'vite-plus/test';
import { rememberRecoverableMaskedOutputs } from '../../../src/deployment/deploy-engine/masking.js';
import {
  clearRecoverableMaskedOutputs,
  recoverMaskedOutput,
} from '../../../src/deployment/secret-redaction/fresh-noecho.js';
import {
  ambientCredentialConfig,
  credentialFingerprint,
} from '../../../src/utils/ambient-client-defaults.js';

// go-to-k/cdkd#8832: an output resolved from an attribute held only as the
// mask (`prefix-***`, or the mask's base64) is no plaintext. It must not be
// remembered for an in-process consumer, which would send it to AWS.

describe('rememberRecoverableMaskedOutputs: mask-derived values (go-to-k/cdkd#8832)', () => {
  afterEach(() => clearRecoverableMaskedOutputs());

  it('remembers a real plaintext and skips a value derived from the mask', () => {
    rememberRecoverableMaskedOutputs(
      { stackRegion: 'us-east-1' } as never,
      'P',
      {
        K: 'real-plaintext-value-8832',
        J: 'prefix-***',
        B: Buffer.from('***').toString('base64'),
        R: 'real-secret-with-Kioq-inside',
      },
      { K: '***', J: '***', B: '***', R: '***' }
    );
    const identity = credentialFingerprint(ambientCredentialConfig());
    expect(recoverMaskedOutput(identity, 'P', 'us-east-1', 'K')).toBe('real-plaintext-value-8832');
    expect(recoverMaskedOutput(identity, 'P', 'us-east-1', 'J')).toBeUndefined();
    expect(recoverMaskedOutput(identity, 'P', 'us-east-1', 'B')).toBeUndefined();
    expect(recoverMaskedOutput(identity, 'P', 'us-east-1', 'R')).toBe('real-secret-with-Kioq-inside');
  });

  it('skips an output whose resolution read a masked value, whatever its text', () => {
    rememberRecoverableMaskedOutputs(
      { stackRegion: 'us-east-1' } as never,
      'P',
      { X: 'x=Kioq', Y: 'S2lvcQ==' },
      { X: '***', Y: '***' },
      new Set(['X', 'Y'])
    );
    const identity = credentialFingerprint(ambientCredentialConfig());
    expect(recoverMaskedOutput(identity, 'P', 'us-east-1', 'X')).toBeUndefined();
    expect(recoverMaskedOutput(identity, 'P', 'us-east-1', 'Y')).toBeUndefined();
  });
});
