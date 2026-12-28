/**
 * go-to-k/cdkd#9581: a property holding a secret keeps the recorded value at its plain members
 * when a fresh read becomes the drift baseline, so an out-of-band change to a plain setting beside
 * a secret stays reported. Secret positions, list members, masked coordinates and fingerprinted
 * keys keep AWS's read.
 */
import { describe, expect, it } from 'vite-plus/test';
import { baselineHoldingExpected } from '../../../src/deployment/expected-baseline.js';
import { seedPlainMembers } from '../../../src/deployment/expected-baseline-members.js';
import type { ResourceState } from '../../../src/types/state.js';
import type { ResourceProvider } from '../../../src/types/resource.js';

const TYPE = 'AWS::Lambda::Function';
const REF = '{{resolve:secretsmanager:db:SecretString:password::}}';
const PLAINTEXT = 'pw-9581-plaintext';

const env = (variables: Record<string, unknown>): Record<string, unknown> => ({
  FunctionName: 'f',
  Environment: { Variables: variables },
});

function record(properties: Record<string, unknown>, extra: Partial<ResourceState> = {}): ResourceState {
  return { physicalId: 'f', resourceType: TYPE, properties, attributes: {}, dependencies: [], ...extra };
}

const provider = { readCurrentState: async () => undefined } as unknown as ResourceProvider;

async function baselineOf(rec: ResourceState, read: Record<string, unknown>): Promise<Record<string, unknown>> {
  const out = await baselineHoldingExpected({ logicalId: 'Fn', record: rec, read, provider });
  return out.baseline;
}

const DECLARED = env({ DB_PASSWORD: REF, LOG_LEVEL: 'info' });
const READ = env({ DB_PASSWORD: PLAINTEXT, LOG_LEVEL: 'debug' });

describe('plain members beside a secret keep the recorded value (#9581)', () => {
  it('with no earlier baseline, from the template', async () => {
    const baseline = await baselineOf(record(DECLARED), READ);
    expect(baseline).toEqual(env({ DB_PASSWORD: PLAINTEXT, LOG_LEVEL: 'info' }));
  });

  it('with an earlier baseline, from it, and a member added in AWS is left out', async () => {
    const baseline = await baselineOf(record(DECLARED, { observedProperties: DECLARED }), {
      ...READ,
      Environment: { Variables: { DB_PASSWORD: PLAINTEXT, LOG_LEVEL: 'debug', ADDED: 'x' } },
    });
    expect(baseline).toEqual(env({ DB_PASSWORD: PLAINTEXT, LOG_LEVEL: 'info' }));
  });

  it('takes the read at a member a masked coordinate covers', async () => {
    const baseline = await baselineOf(
      record(DECLARED, { observedMaskedLeaves: [['Environment', 'Variables', 'LOG_LEVEL']] }),
      READ
    );
    expect(baseline).toEqual(READ);
  });

  it('takes the read for a fingerprinted key', async () => {
    const baseline = await baselineOf(
      record(DECLARED, { maskedPropertyFingerprints: { Environment: 'sha256:x' } }),
      READ
    );
    expect(baseline).toEqual(READ);
  });

  it('takes the read where a list is on the path, or the member holds a reference', async () => {
    const listed = { FunctionName: 'f', Layers: [REF, 'arn:layer:1'] };
    expect(await baselineOf(record(listed), { FunctionName: 'f', Layers: ['x', 'arn:layer:2'] })).toEqual({
      FunctionName: 'f',
      Layers: ['x', 'arn:layer:2'],
    });
    const both = env({ DB_PASSWORD: REF, TOKEN: `prefix-${REF}` });
    const read = env({ DB_PASSWORD: PLAINTEXT, TOKEN: `prefix-${PLAINTEXT}-changed` });
    expect(await baselineOf(record(both), read)).toEqual(read);
  });

  it('never seeds a member holding a reference or a mask, even when a change names it', () => {
    const baseline = structuredClone(READ);
    const source = env({ DB_PASSWORD: REF, MASKED: '***', LOG_LEVEL: 'info' });
    const changes = ['DB_PASSWORD', 'MASKED', 'LOG_LEVEL'].map((m) => ({
      path: `Environment.Variables.${m}`,
      stateValue: undefined,
      awsValue: undefined,
    }));
    expect(seedPlainMembers(baseline, record(DECLARED), READ, source, 'Environment', changes)).toBe(true);
    expect(baseline).toEqual(env({ DB_PASSWORD: PLAINTEXT, LOG_LEVEL: 'info' }));
  });
});
