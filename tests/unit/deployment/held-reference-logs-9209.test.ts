/**
 * What `--verbose` prints where a held reference makes cdkd resolve a value once more: for the
 * comparison an earlier cdkd made, for what it handed to a nested stack, and for the inputs of a
 * nested stack in `cdkd diff`. Each way a NoEcho value gets into a text, read by each of those.
 */
import { beforeEach, describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', async () =>
  (await import('./_held-reference-doubles.js')).loggerModule()
);
vi.mock('../../../src/utils/aws-clients.js', async () =>
  (await import('./_held-reference-doubles.js')).awsClientsModule()
);
vi.mock('@aws-sdk/client-cloudformation', async (actual) =>
  (await import('./_held-reference-doubles.js')).cloudFormationModule(await actual<object>())
);
vi.mock('@aws-sdk/client-secrets-manager', async (actual) =>
  (await import('./_held-reference-doubles.js')).secretsManagerModule(await actual<object>())
);
vi.mock('@aws-sdk/client-ssm', async (actual) =>
  (await import('./_held-reference-doubles.js')).ssmModule(await actual<object>())
);
vi.mock('@aws-sdk/client-kms', async (actual) =>
  (await import('./_held-reference-doubles.js')).kmsModule(await actual<object>())
);
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

import { settle } from '../../../src/deployment/earlier-comparison.js';
import { aws, logged, resetDoubles } from './_held-reference-doubles.js';
import { SHORT_VALUE } from './_held-reference-levels.js';
import { PUBLIC, SECRET, SHORT, VALUE_OF, type Bag } from './_held-reference-harness.js';
import { World } from './_held-reference-world.js';

const HIDDEN = 'noecho-plain-7731';
const encoded = (text: string): string => Buffer.from(text).toString('base64');
/** `Q` is a queue whose physical id holds the value. */
const READS: Record<string, unknown> = {
  'a parameter': { Ref: 'X' },
  'a physical id': { Ref: 'Q' },
  'a joined physical id': { 'Fn::Join': ['/', ['p', { Ref: 'Q' }]] },
  'a joined value': { 'Fn::Join': ['-', ['user', { Ref: 'X' }]] },
  'a value in a Sub': { 'Fn::Sub': 'user-${X}' },
  'base64 of a value': { 'Fn::Base64': { Ref: 'X' } },
  'base64 of a joined value': { 'Fn::Base64': { 'Fn::Sub': 'user-${X}' } },
};
const LEVELS = ['the stack', 'a child given it', 'a grandchild given it'] as const;
const HELD = { public: PUBLIC, secret: SECRET };

const launch = (held: unknown, read: unknown): Bag => ({
  Type: 'AWS::AutoScaling::LaunchConfiguration',
  Properties: { ImageId: 'ami-1', BlockDeviceMappings: [{ DeviceName: held, VirtualName: read }] },
});

/** The record of a `launch` that sent `text`. */
function asEarlierLeft(record: Bag, text: string): void {
  const [mapping] = (record['properties'] as Bag)['BlockDeviceMappings'] as Bag[];
  mapping!['DeviceName'] = text;
  for (const key of Object.keys(record)) {
    if (/Fingerprints$|^observedProperties$/.test(key)) delete record[key];
  }
}

function templateOf(w: World, read: unknown, level: (typeof LEVELS)[number], text: string): Bag {
  const own = {
    Parameters: {
      X: { Type: 'String', NoEcho: true, Default: HIDDEN },
      Y: { Type: 'String', Default: text },
    },
    Mappings: { M: { K: { held: text } } },
    Conditions: { Same: { 'Fn::Equals': [{ Ref: 'X' }, HIDDEN] } },
  };
  const Q = { Type: 'AWS::SQS::Queue', Properties: { QueueName: { 'Fn::Sub': 'queue-${X}' } } };
  const mapped = { 'Fn::FindInMap': ['M', 'K', 'held'] };
  if (level === 'the stack') {
    return { ...own, Resources: { Q, F: launch({ Ref: 'Y' }, read), G: launch(mapped, read) } };
  }
  const Parameters = { Y: { Type: 'String' }, V: { Type: 'String' } };
  // A template can spell what a parameter hides: only the value handed down tells that it does.
  const Conditions = {
    Same: { 'Fn::Equals': [{ Ref: 'V' }, 'other'] },
    Held: { 'Fn::Equals': [{ Ref: 'Y' }, VALUE_OF[SECRET]] },
  };
  const child = { Parameters, Conditions, Resources: { F: launch({ Ref: 'Y' }, { Ref: 'V' }) } };
  if (level === 'a child given it') {
    return { ...own, Resources: { Q, C: w.nested(child, { Y: mapped, V: read }) } };
  }
  const passed = { Y: { Ref: 'Y' }, V: { Ref: 'V' } };
  const middle = { Parameters, Conditions, Resources: { D: w.nested(child, passed) } };
  return { ...own, Resources: { Q, C: w.nested(middle, { Y: { Ref: 'Y' }, V: read }) } };
}

beforeEach(resetDoubles);

describe.each(LEVELS)('%s', (level) => {
  describe.each(Object.entries(HELD))('beside a %s reference', (_kind, text) => {
    it.each(Object.entries(READS))('prints no value of %s', async (label, read) => {
      const w = new World();
      const template = templateOf(w, read, level, text);
      const lines = (): string => logged.all.join('\n');
      const said: string[] = [];
      const printed: string[] = [];
      // Beside a public one the text in the condition stands for nothing hidden.
      const shown = text === SECRET ? [VALUE_OF[SECRET]!] : [];
      const check = (by: string): void => {
        for (const value of [HIDDEN, encoded(HIDDEN), encoded(`user-${HIDDEN}`), ...shown]) {
          for (const line of logged.all) if (line.includes(value)) said.push(`${by}: ${line}`);
          for (const line of logged.printed) if (line.includes(value)) printed.push(`${by}: ${line}`);
        }
      };
      expect(await w.deploy(template)).toBeUndefined();
      check('deploy');
      // As an earlier cdkd left it: AWS and the records hold the text of the reference.
      expect(w.states.get('R')!.resources['Q']!.physicalId).toBe(`queue-${HIDDEN}`);
      for (const [name, written] of w.states) {
        const state = structuredClone(written);
        w.states.set(name, state);
        for (const record of Object.values(state.resources) as unknown as Bag[]) {
          const properties = record['properties'] as Bag;
          const passed = properties['Parameters'] as Bag | undefined;
          if (passed !== undefined) passed['Y'] = `${text} `;
          if (record['resourceType'] !== 'AWS::AutoScaling::LaunchConfiguration') continue;
          asEarlierLeft(record, text);
        }
      }
      let compared = false;
      for (let again = 0; again < 2; again++) {
        await w.diff(template);
        check('diff');
        const failure = await w.deploy(template);
        if (failure !== undefined) throw failure;
        compared ||= lines().includes('AWS holds the text');
        check('deploy');
      }
      expect(printed).toEqual([]);
      const id = label.includes('physical id');
      // A nested stack is not told that a physical id it is given holds the value: only the logger
      // hides it there, with the values bound around the nested deploy.
      const own = (line: string): boolean => id && level !== 'the stack' && line.startsWith('deploy');
      expect(said.filter((line) => !own(line))).toEqual([]);
      // Nothing is masked beside the text of a secret's reference: its record reads as the value's.
      if (!(id && text === SECRET)) expect(compared).toBe(true);
    });
  });
});

it('`cdkd diff` prints no value that is also the key of a mapping entry', async () => {
  const w = new World();
  const held = { 'Fn::FindInMap': ['M', HIDDEN, 'held'] };
  const template = {
    Parameters: { X: { Type: 'String', NoEcho: true, Default: HIDDEN } },
    Mappings: { M: { [HIDDEN]: { held: PUBLIC } } },
    Resources: { F: launch(held, { Ref: 'X' }) },
  };
  expect(await w.deploy(template)).toBeUndefined();
  const old = structuredClone(w.states.get('R')!);
  w.states.set('R', old);
  // As an earlier cdkd left it: the reference as text, and no record of what was read.
  asEarlierLeft(old.resources['F'] as unknown as Bag, PUBLIC);
  await w.diff(template);
  expect(logged.all.filter((line) => line.includes(HIDDEN))).toEqual([]);
});

it('records nothing for a property whose save cannot be told', async () => {
  const record = { physicalId: 'F', resourceType: 'T', properties: { P: 'text' }, attributes: {} };
  const resources = { F: record } as unknown as Parameters<typeof settle>[0]['resources'];
  const input = {
    resources,
    template: { Resources: { F: { Type: 'T', Properties: { P: { Ref: 'Y' } } } } },
    resolve: async () => `a ${SHORT_VALUE}`,
    asSent: async () => 'text',
    saved: async () => Promise.reject(new Error('refused')),
    said: new Set<string>(),
    warn: () => undefined,
  };
  await settle(input as unknown as Parameters<typeof settle>[0], 'F', 'P');
  expect(resources['F']).toBe(record);
});

describe('a short secret beside a public value', () => {
  const text = `a ${SHORT} b ${PUBLIC}`;
  const sources: Record<string, { of: Bag; read: unknown; given?: Record<string, string> }> = {
    'the default of a parameter': { of: { Default: text }, read: { Ref: 'Y' } },
    'a parameter given to the deploy': { of: {}, read: { Ref: 'Y' }, given: { Y: text } },
    'a mapping': { of: { Default: 'z' }, read: { 'Fn::FindInMap': ['M', 'K', 'held'] } },
  };
  const holds = (written: string): boolean =>
    written.includes(SHORT_VALUE) ||
    (written.match(/[A-Za-z0-9+/]{8,}={0,2}/g) ?? []).some((part) =>
      Buffer.from(part, 'base64').toString('latin1').includes(SHORT_VALUE)
    );

  describe.each(Object.keys(sources))('in %s', (from) => {
    it.each([1, 2, 3])('is written nowhere, %i stacks deep', async (depth) => {
      aws.secret.short = SHORT_VALUE;
      const { of, read, given } = sources[from]!;
      const w = new World();
      const own = {
        Parameters: {
          X: { Type: 'String', NoEcho: true, Default: HIDDEN },
          Y: { Type: 'String', ...of },
        },
        Mappings: { M: { K: { held: text } } },
      };
      const encodes = { 'Fn::Base64': { Ref: 'Y' } };
      let template: Bag =
        depth === 1
          ? {
              ...own,
              Resources: {
                F: launch(read, { Ref: 'X' }),
                G: launch({ 'Fn::Base64': read }, { Ref: 'X' }),
              },
            }
          : { Resources: { F: launch({ Ref: 'Y' }, { Ref: 'X' }), G: launch(encodes, { Ref: 'X' }) } };
      const Parameters = { X: { Type: 'String', NoEcho: true }, Y: { Type: 'String' } };
      for (let at = depth; at > 1; at--) {
        const Y = at === 2 ? read : { Ref: 'Y' };
        const C = w.nested({ Parameters, ...template }, { X: { Ref: 'X' }, Y });
        template = { ...(at === 2 && own), Resources: { C } };
      }
      for (let again = 0; again < 3; again++) {
        expect(await w.deploy(template, given && { parameters: given })).toBeUndefined();
        const written = [...w.states.values(), ...w.written].map((one) => JSON.stringify(one));
        expect(written.length).toBeGreaterThan(0);
        expect([...written, ...logged.all].filter(holds)).toEqual([]);
        if (again > 0) continue;
        // As an earlier cdkd left it.
        for (const [name, state] of w.states) {
          const old = structuredClone(state);
          w.states.set(name, old);
          for (const record of Object.values(old.resources) as unknown as Bag[]) {
            if (record['resourceType'] !== 'AWS::AutoScaling::LaunchConfiguration') continue;
            const encoding = record === (old.resources as unknown as Bag)['G'];
            asEarlierLeft(record, encoding ? encoded(text) : text);
          }
        }
      }
    });
  });
});
