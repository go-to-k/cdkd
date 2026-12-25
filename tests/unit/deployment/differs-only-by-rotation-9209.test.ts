import { describe, expect, it } from 'vite-plus/test';
import { differsOnlyByRotation } from '../../../src/deployment/deploy-engine/update/rotated-only.js';
import { markThroughParameter } from '../../../src/deployment/secret-redaction/reference-provenance.js';
import type { ResourceState } from '../../../src/types/state.js';

const TOKEN = '{{resolve:secretsmanager:app:SecretString:long::}}';
const NOW = 'rotated-secret';
const text = 'sha256:t';
const input = `inputs-sha256:i+${text}`;
const spelled = `spelled-sha256:d+${input}`;
const base64 = (of: string): string => Buffer.from(of, 'utf8').toString('base64');

const verdict = (live: string, wanted = `a ${NOW} b`): Promise<boolean> => {
  const pairs = new Map([[NOW, TOKEN]]);
  markThroughParameter(pairs, TOKEN);
  return differsOnlyByRotation(
    {
      options: {},
      resolver: {},
      secretsRun: { perResourceSpelledFingerprints: new Map([['F', { K: spelled }]]) },
    } as never,
    {
      logicalId: 'F',
      key: 'K',
      record: {
        properties: { K: '***' },
        maskedPropertyFingerprints: { K: text },
        maskedPropertyInputFingerprints: { K: input },
        maskedPropertySpelledFingerprints: { K: spelled },
      } as unknown as ResourceState,
      live: { K: live },
      leaves: [{ path: [], plaintext: wanted }] as never,
      pairs,
      parameterValues: undefined,
      context: { template: { Resources: {} }, resources: {} } as never,
      expression: { Ref: 'Y' },
    }
  );
};

describe('whether AWS holds the property but for a rotated secret', () => {
  it.each([
    ['the value before the rotation', 'a plain-secret-value b', true],
    ['another text around it', 'c plain-secret-value b', false],
    ['the text of the reference', `a ${TOKEN} b`, false],
    ['the text of a reference in base64', `a ${base64(TOKEN)} b`, false],
  ])('%s: %s', async (_name, live, expected) => {
    expect(await verdict(live)).toBe(expected);
  });

  it('looks inside a text that is base64 as a whole', async () => {
    const wanted = base64(`a ${NOW} b`);
    expect(await verdict(base64('a plain-secret-value b'), wanted)).toBe(true);
    expect(await verdict(base64(`a ${TOKEN} b`), wanted)).toBe(false);
  });
});
