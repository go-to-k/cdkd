import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const { sent } = vi.hoisted(() => ({ sent: vi.fn() }));
vi.mock('../../../src/deployment/deploy-engine/earlier-run.js', () => ({ earlierSentOf: sent }));

import { differsOnlyByRotation } from '../../../src/deployment/deploy-engine/update/rotated-only.js';
import { formatNoEchoMac } from '../../../src/deployment/noecho-value-macs.js';
import type { ResourceState } from '../../../src/types/state.js';

const TOKEN = '{{resolve:secretsmanager:app:SecretString:long::}}';
const text = 'sha256:t';
const input = `inputs-sha256:i+${text}`;
const spelled = `spelled-sha256:d+${input}`;
const base64 = (of: string): string => Buffer.from(of, 'utf8').toString('base64');
const macOf = (value: string) => ({
  keyArn: 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555',
  mac: Buffer.from(value.padEnd(32, '-')),
});

interface Case {
  live: string;
  now?: string;
  /** The spelled references of today. */
  references?: string;
  expression?: unknown;
  /** The MAC of the value of `X`: recorded, and now. */
  hidden?: [before: string, now: string | undefined];
  /** Whether an earlier cdkd would have made another run. */
  earlier?: boolean;
}
const verdict = ({
  live,
  now = 'a rotated-secret b',
  references = spelled,
  expression = { Ref: 'Y' },
  hidden,
  earlier = true,
}: Case): Promise<boolean> =>
  differsOnlyByRotation(
    {
      secretsRun: { perResourceSpelledFingerprints: new Map([['F', { K: references }]]) },
      noEchoRun: {
        noEchoMacs: {
          settled: () => new Map(hidden?.[1] === undefined ? [] : [['X', macOf(hidden[1])]]),
        },
      },
      ...(earlier && { earlier: {} }),
    } as never,
    {
      logicalId: 'F',
      stackName: 'S',
      key: 'K',
      record: {
        properties: { K: '***' },
        maskedPropertyFingerprints: { K: text },
        maskedPropertyInputFingerprints: { K: input },
        maskedPropertySpelledFingerprints: { K: spelled },
        ...(hidden && { noEchoValueMacs: { K: { X: formatNoEchoMac(macOf(hidden[0])) } } }),
      } as unknown as ResourceState,
      resources: {},
      live: { K: live },
      leaves: [{ path: [], plaintext: now }] as never,
      noEcho: { parameters: new Set(['X']) } as never,
      template: { Resources: { A: {} } },
      expression,
    }
  );

const both = { 'Fn::Join': ['-', [{ Ref: 'X' }, { Ref: 'Y' }]] };
const before = 'a plain-secret-value b';

beforeEach(() => {
  sent.mockReset().mockResolvedValue(`a ${TOKEN} b`);
});

describe('whether only a rotation changed a property', () => {
  it.each<[string, Case, boolean]>([
    ['the value before the rotation', { live: before }, true],
    ['the text of the reference', { live: `a ${TOKEN} b` }, false],
    ['the text of a reference in base64', { live: base64(`a ${TOKEN} b`) }, false],
    ['no earlier run', { live: before, earlier: false }, false],
    ['another reference', { live: before, references: spelled.replace(':d', ':e') }, false],
    ['an output', { live: before, expression: { 'Fn::GetAtt': ['A', 'Outputs.O'] } }, false],
    ['an import', { live: before, expression: { 'Fn::ImportValue': 'e' } }, false],
    ['a kept NoEcho value', { live: before, expression: both, hidden: ['x', 'x'] }, true],
    ['a shorter NoEcho value', { live: before, expression: both, hidden: ['xy', 'x'] }, false],
    ['a NoEcho value without a key', { live: before, expression: both, hidden: ['x', undefined] }, false],
    ['a NoEcho value without a record', { live: before, expression: both }, false],
  ])('%s', async (_name, input, expected) => {
    expect(await verdict(input)).toBe(expected);
  });

  it('is asked of the deploy that sent the value: it sends the rotated one again', async () => {
    sent.mockResolvedValue('a rotated-secret b');
    expect(await verdict({ live: before })).toBe(false);
  });

  it('corrects what an earlier deploy sent, however it is spelled', async () => {
    sent.mockResolvedValue('***');
    expect(await verdict({ live: '***' })).toBe(false);
  });

  it('proves nothing where the earlier value cannot be told', async () => {
    sent.mockRejectedValue(new Error('no'));
    expect(await verdict({ live: before })).toBe(false);
  });
});
