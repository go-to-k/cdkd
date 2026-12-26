/**
 * A template changed between a whole secret and pieces of it, over every pair of spellings: what the
 * deploy sends follows the resolved values, and `cdkd diff` never hides such a change.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange } from '../../../src/types/state.js';

const store = vi.hoisted(() => ({ value: '', lookups: 0, versions: new Map<string, string>() }));

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async (command: { input?: { SecretId?: string; VersionId?: string } }) => {
        store.lookups += 1;
        if (command.input?.SecretId === 'other') return { SecretString: 'charlie3', ARN: 'arn:o' };
        const VersionId = `00000000-0000-4000-8000-${String(store.value.length).padStart(12, '0')}`;
        store.versions.set(VersionId, store.value);
        const asked = command.input?.VersionId;
        if (asked) return { SecretString: store.versions.get(asked), ARN: 'arn:db', VersionId: asked };
        return { SecretString: store.value, ARN: 'arn:db', VersionId };
      },
    },
    ssm: {
      send: async (command: { input?: { Name?: string } }) => {
        store.lookups += 1;
        const Type = command.input?.Name?.includes('open') ? 'String' : 'SecureString';
        return { Parameter: { Value: store.value, Type, Version: store.value.length } };
      },
    },
  }),
}));

const kms = vi.hoisted(() => ({ on: false }));
vi.mock('@aws-sdk/client-kms', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  const { createHmac } = await import('node:crypto');
  class FakeKMSClient {
    async send(command: { input: { Message?: Uint8Array } }): Promise<unknown> {
      if (!kms.on || command.input.Message === undefined) {
        throw Object.assign(new Error('no key'), { name: 'NotFoundException' });
      }
      return {
        KeyId: 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555',
        Mac: new Uint8Array(createHmac('sha256', 'k').update(command.input.Message).digest()),
      };
    }
    destroy(): void {}
  }
  return { ...actual, KMSClient: FakeKMSClient };
});

import { CHILD, PARENT, secretSplitHarness, type Harness } from './_secret-split-harness.js';
import { getLogger } from '../../../src/utils/logger.js';
import { unmovedMaskedTextKeys } from '../../../src/analyzer/diff-calculator/redaction-masks.js';
import { maskedPropertyFingerprint } from '../../../src/deployment/masked-property-fingerprints/core.js';
import type { ResourceState } from '../../../src/types/state.js';

const DELIMITED = 'alphaalphaalpha1-bravobravobravo2';
const UNDELIMITED = 'alphaalphaalpha1bravobravobravo2';
const APPROVED = { forceStatefulRecreation: true };

const select = (index: number, delimiter: string, value: unknown): unknown => ({
  'Fn::Select': [index, { 'Fn::Split': [delimiter, value] }],
});

/** Every spelling, with the value AWS must end up holding for a secret `s`. */
const SPELLINGS: Record<string, { of: (ref: string) => unknown; value: (s: string) => string }> = {
  whole: { of: (ref) => ref, value: (s) => s },
  first: { of: (ref) => select(0, '-', ref), value: (s) => s.split('-')[0]! },
  second: { of: (ref) => select(1, '-', ref), value: (s) => s.split('-')[1]! },
  'whole after text': { of: (ref) => `pre/${ref}`, value: (s) => `pre/${s}` },
  'first after text': {
    of: (ref) => ({ 'Fn::Join': ['/', ['pre', select(0, '-', ref)]] }),
    value: (s) => `pre/${s.split('-')[0]!}`,
  },
  'first of a longer text': {
    of: (ref) => select(0, '-', `${ref}-tail`),
    value: (s) => s.split('-')[0]!,
  },
  'first of two secrets': {
    of: (ref) => select(0, '-', `${ref}{{resolve:secretsmanager:other}}`),
    value: (s) => `${s}charlie3`.split('-')[0]!,
  },
  'first of a split of a split': {
    of: (ref) => select(0, '-', select(1, '/', `x/${ref}`)),
    value: (s) => s.split('-')[0]!,
  },
  'text around removed': { of: (ref) => select(1, '/', `x/${ref}`), value: (s) => s },
  'text around removed, secret cut': {
    of: (ref) => select(1, '-', `x-${ref}`),
    value: (s) => s.split('-')[0]!,
  },
  'first in a taken branch': {
    of: (ref) => ({ 'Fn::If': ['Yes', select(0, '-', ref), ref] }),
    value: (s) => s.split('-')[0]!,
  },
  'whole in a taken branch': {
    of: (ref) => ({ 'Fn::If': ['Yes', ref, select(0, '-', ref)] }),
    value: (s) => s,
  },
};

/** Recorded as the reference itself; a value split out of a secret is recorded as `***`. */
const WHOLE = new Set(['whole', 'whole after text', 'whole in a taken branch']);

const REFERENCES = {
  secretsmanager: '{{resolve:secretsmanager:db}}',
  'ssm-secure': '{{resolve:ssm-secure:/db}}',
  'public ssm': '{{resolve:ssm:/open}}',
};

function templateOf(value: unknown): CloudFormationTemplate {
  return {
    Conditions: { Yes: { 'Fn::Equals': ['a', 'a'] } },
    Resources: {
      Plain: { Type: 'AWS::SSM::Parameter', Properties: { Name: 'n', Type: 'String', Value: value } },
      Named: { Type: 'AWS::SSM::Parameter', Properties: { Name: value, Type: 'String', Value: 'x' } },
      Members: {
        Type: 'AWS::Lambda::Function',
        Properties: { Environment: { Variables: { A: 'a', B: value } }, Layers: ['l', value] },
      },
      Reader: {
        Type: 'AWS::SSM::Parameter',
        Properties: { Name: { Ref: 'Named' }, Type: 'String', Value: 'x' },
      },
    },
    Outputs: { Out: { Value: value } },
  } as unknown as CloudFormationTemplate;
}

const typesOf = (changes: Map<string, ResourceChange>, ids: readonly string[]): string[] =>
  ids.map((id) => {
    const change = changes.get(id);
    const replaces = change?.propertyChanges?.some((pc) => pc.requiresReplacement) === true;
    return `${id} ${change?.changeType}${replaces ? ' replace' : ''}`;
  });
const OWN = ['Plain', 'Named', 'Members'] as const;
const NOTHING = OWN.map((id) => `${id} NO_CHANGE`);
const EVERYTHING = ['Plain UPDATE', 'Named UPDATE replace', 'Members UPDATE'];

function expectNoPlaintext(h: Harness, printed: string): void {
  const text = JSON.stringify([...h.states.values()]) + printed;
  for (const needle of ['alphaalphaalpha1', 'bravobravobravo2']) expect(text).not.toContain(needle);
}

/** As a cdkd that recorded no text for a reference wrote it. */
function forgetFingerprints(h: Harness): void {
  for (const state of h.states.values()) {
    for (const record of Object.values(state.resources)) {
      delete record.maskedPropertyFingerprints;
      delete record.maskedPropertyInputFingerprints;
    }
  }
}

/** Records as a cdkd without fingerprints for unmasked references wrote them. */
function asOlderWrote(h: Harness): void {
  for (const state of h.states.values()) {
    for (const record of Object.values(state.resources)) {
      for (const [key, value] of Object.entries(record.properties)) {
        if (JSON.stringify(value).includes('***')) continue;
        delete record.maskedPropertyFingerprints?.[key];
        delete record.maskedPropertyInputFingerprints?.[key];
      }
      // It named the versions of references the record spells only.
      const spelled = JSON.stringify([record.properties, record.attributes, record.observedProperties]);
      for (const token of Object.keys(record.referenceProvenance ?? {})) {
        if (!spelled.includes(token)) delete record.referenceProvenance![token];
      }
    }
  }
}

function expectLive(
  h: Harness,
  value: string,
  ids: readonly string[] = ['Plain', 'Named', 'Members']
): void {
  expect(h.live.get('Plain')!['Value']).toBe(value);
  if (ids.includes('Named')) expect(h.live.get('Named')!['Name']).toBe(value);
  const members = h.live.get('Members') as {
    Environment: { Variables: Record<string, string> };
    Layers: string[];
  };
  expect(members.Environment.Variables['B']).toBe(value);
  expect(members.Layers[1]).toBe(value);
}

const CASES = Object.keys(REFERENCES).flatMap((kind) =>
  [DELIMITED, UNDELIMITED].flatMap((secret) =>
    Object.keys(SPELLINGS).flatMap((before) =>
      Object.keys(SPELLINGS)
        .filter((after) => secret === DELIMITED || (before !== 'second' && after !== 'second'))
        .map((after) => ({ kind: kind as keyof typeof REFERENCES, secret, before, after }))
    )
  )
).filter(
  // Main also shows an unchanged public value joined to a secret as changed.
  ({ kind, before, after }) =>
    kind !== 'public ssm' || ![before, after].includes('first of two secrets')
);

describe('a change between a whole secret and its pieces', () => {
  it.each(CASES)('$kind $secret: $before -> $after', async ({ kind, secret, before, after }) => {
    store.value = secret;
    const reference = REFERENCES[kind];
    const template = templateOf(SPELLINGS[after]!.of(reference));
    const h = secretSplitHarness();
    await h.deploy(templateOf(SPELLINGS[before]!.of(reference)));
    expectLive(h, SPELLINGS[before]!.value(secret));
    const moves = SPELLINGS[before]!.value(secret) !== SPELLINGS[after]!.value(secret);

    store.lookups = 0;
    const shown = await h.diff(template);
    if (kind !== 'public ssm') expect(store.lookups).toBe(0);
    if (moves) expect(typesOf(shown.changes, OWN)).toEqual(EVERYTHING);
    if (before === after) {
      expect(typesOf(shown.changes, OWN)).toEqual(NOTHING);
    } else if (!moves) {
      const rows = typesOf(shown.changes, OWN);
      expect([JSON.stringify(EVERYTHING), JSON.stringify(NOTHING)]).toContain(JSON.stringify(rows));
    }
    // Without a delimiter to cut at, the second piece resolves to nothing the preview can show.
    if (moves && after !== 'second') expect(shown.outputs).toContain('MODIFY Out');
    if (kind !== 'public ssm') expectNoPlaintext(h, shown.printed);

    const saves = h.saves;
    await h.deploy(template, APPROVED);
    expect(typesOf(h.plan, OWN)).toEqual(typesOf(shown.changes, OWN));
    if (moves) expect(h.sent).toEqual(expect.arrayContaining(['update Plain', 'update Members']));
    // A masked record cannot prove an edited template equal, so only the others skip here.
    else if (before === after || WHOLE.has(before)) expect(h.sent).toEqual([]);
    if (moves) expect(h.sent).toContain('create Named');
    expectLive(h, SPELLINGS[after]!.value(secret));
    if (before === after) expect(h.saves).toBe(saves);
    if (kind !== 'public ssm') expectNoPlaintext(h, '');

    // The record now names the new text, so nothing is left to show.
    expect(typesOf((await h.diff(template)).changes, OWN)).toEqual(NOTHING);
  });
});

const REF = REFERENCES.secretsmanager;
/** Every replacement is asked about, and answered yes. */
const ASKED = {
  ...APPROVED,
  requireApproval: 'destructive',
  approveDeployment: async (): Promise<boolean> => true,
  onDestructivePlan: async (): Promise<void> => undefined,
};

describe('a secret rotated since the last deploy', () => {
  it.each(
    [REF, REFERENCES['ssm-secure']].flatMap((reference) =>
      ['first', 'text around removed'].map((after) => [reference, after] as const)
    )
  )(
    'sends a piece equal to the new secret, since AWS holds the old one: %s -> %s',
    async (reference, after) => {
      store.value = UNDELIMITED;
      const h = secretSplitHarness();
      await h.deploy(templateOf(reference));
      store.value = `${UNDELIMITED}rotated`;
      await h.deploy(templateOf(reference));
      expect(h.sent).toEqual([]);
      await h.deploy(templateOf(SPELLINGS[after]!.of(reference)), APPROVED);
      expectLive(h, store.value);
    }
  );

  it('does not replace over an unchanged split when another property changes', async () => {
    store.value = UNDELIMITED;
    const h = secretSplitHarness();
    const named = (name: unknown, value: string): CloudFormationTemplate =>
      ({
        Resources: {
          Named: { Type: 'AWS::SSM::Parameter', Properties: { Name: name, Type: 'String', Value: value } },
        },
      }) as unknown as CloudFormationTemplate;
    await h.deploy(named(REF, 'x'));
    await h.deploy(named(select(0, '-', REF), 'x'), APPROVED);
    expect(h.sent).toEqual([]);
    store.value = DELIMITED;
    const warn = vi.mocked(getLogger().warn);
    warn.mockClear();
    await h.deploy(named(select(0, '-', REF), 'y'), APPROVED);
    expect(h.sent).toEqual(['update Named']);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('create-only');
  });

  it('keeps the mark of a row that only asks what the split reads out of the JSON diff', async () => {
    store.value = UNDELIMITED;
    const h = secretSplitHarness();
    await h.deploy(templateOf(REF));
    forgetFingerprints(h);
    const shown = await h.diff(templateOf(SPELLINGS['first']!.of(REF)));
    expect(shown.changes.get('Plain')!.propertyChanges![0]!.unreadPiece).toBe(true);
    const { changes } = JSON.parse(shown.json) as { changes: Array<{ propertyChanges: object[] }> };
    expect(changes.length).toBeGreaterThan(0);
    expect(changes[0]!.propertyChanges[0]).toHaveProperty('newValue');
    expect(shown.json).not.toContain('unreadPiece');
  });

  it('replaces nothing where the record may only be older than the split', async () => {
    store.value = UNDELIMITED;
    const h = secretSplitHarness();
    await h.deploy(templateOf(REF));
    forgetFingerprints(h);
    store.value = `${UNDELIMITED}rotated`;
    await h.deploy(templateOf(SPELLINGS['first']!.of(REF)), APPROVED);
    expect(h.sent).toEqual([]);
  });
});

describe('a record an older cdkd wrote for a split that found no delimiter', () => {
  const template = templateOf(SPELLINGS['first']!.of(REF));

  it.each([APPROVED, ASKED])(
    'shows one row, sends nothing, replaces nothing, and is clean afterwards',
    async (options) => {
      store.value = UNDELIMITED;
      const h = secretSplitHarness();
      await h.deploy(templateOf(REF));
      forgetFingerprints(h);
      const ids = Object.values(h.states.get(PARENT)!.resources).map((r) => r.physicalId);

      expect(typesOf((await h.diff(template)).changes, OWN)).toEqual(EVERYTHING);
      await h.deploy(template, options);
      expect(h.sent).toEqual([]);
      const { resources } = h.states.get(PARENT)!;
      expect(Object.values(resources).map((r) => r.physicalId)).toEqual(ids);
      expect(resources['Named']!.maskedPropertyFingerprints).toHaveProperty('Name');
      expectNoPlaintext(h, '');

      expect(typesOf((await h.diff(template)).changes, [...OWN, 'Reader'])).toEqual([
        ...NOTHING,
        'Reader NO_CHANGE',
      ]);
      const saves = h.saves;
      await h.deploy(template, options);
      expect(h.sent).toEqual([]);
      expect(h.saves).toBe(saves);
    }
  );

  it('updates in place where only another property changed', async () => {
    store.value = UNDELIMITED;
    const named = (name: unknown, value: string): CloudFormationTemplate =>
      ({
        Resources: {
          Named: { Type: 'AWS::SSM::Parameter', Properties: { Name: name, Type: 'String', Value: value } },
        },
      }) as unknown as CloudFormationTemplate;
    const h = secretSplitHarness();
    await h.deploy(named(REF, 'x'));
    forgetFingerprints(h);
    await h.deploy(named(select(0, '-', REF), 'y'), ASKED);
    expect(h.sent).toEqual(['update Named']);
  });

  it('records the split in the same way in a nested stack', async () => {
    store.value = UNDELIMITED;
    const h = secretSplitHarness();
    await h.deploy(parentOf(REF, 1), {}, childOf({ Ref: 'P' }));
    forgetFingerprints(h);
    const child = childOf(select(0, '-', { Ref: 'P' }));
    await h.deploy(parentOf(REF, 2), ASKED, child);
    expect(h.plan.get('Named')!.changeType).toBe('UPDATE');
    expect(h.sent).toEqual([]);
    expect(h.states.get(CHILD)!.resources['Named']!.maskedPropertyFingerprints).toHaveProperty(
      'Name'
    );
    expect(typesOf((await h.diff(parentOf(REF, 2), child)).child!.changes, OWN)).toEqual(NOTHING);
  });

  it.each(['first of a longer text', 'text around removed, secret cut'])(
    'shows and sends %s, which cuts the secret',
    async (after) => {
      store.value = DELIMITED;
      const h = secretSplitHarness();
      await h.deploy(templateOf(REF));
      forgetFingerprints(h);
      const template = templateOf(SPELLINGS[after]!.of(REF));
      expect(typesOf((await h.diff(template)).changes, OWN)).toEqual(EVERYTHING);
      await h.deploy(template, APPROVED);
      expectLive(h, SPELLINGS[after]!.value(DELIMITED));
    }
  );

  it('records a split that only removes text around the secret, and sends nothing', async () => {
    store.value = DELIMITED;
    const h = secretSplitHarness();
    await h.deploy(templateOf(REF));
    forgetFingerprints(h);
    const template = templateOf(SPELLINGS['text around removed']!.of(REF));
    await h.deploy(template, ASKED);
    expect(h.sent).toEqual([]);
    expect(typesOf((await h.diff(template)).changes, OWN)).toEqual(NOTHING);
  });
});

describe('a deploy that fails after the change', () => {
  const failing = (value: unknown, revision: string): CloudFormationTemplate =>
    ({
      Conditions: { Yes: { 'Fn::Equals': ['a', 'a'] } },
      Resources: {
        Plain: {
          Type: 'AWS::SSM::Parameter',
          Properties: { Name: 'n', Type: 'String', Value: value, Description: revision },
        },
        Members: {
          Type: 'AWS::Lambda::Function',
          Properties: {
            Environment: { Variables: { A: 'a', B: value } },
            Layers: ['l', value],
            Description: revision,
          },
        },
        Last: {
          Type: 'AWS::SSM::Parameter',
          DependsOn: ['Plain', 'Members'],
          Properties: { Name: 'last', Type: 'String', Value: revision },
        },
      },
    }) as unknown as CloudFormationTemplate;
  const rows = [DELIMITED, UNDELIMITED].flatMap((secret) =>
    Object.keys(SPELLINGS)
      .filter((after) => secret === DELIMITED || after !== 'second')
      .flatMap((after) => [false, true].map((noRollback) => ({ secret, after, noRollback })))
  );

  it.each(rows)('$secret whole -> $after, noRollback $noRollback', async (row) => {
    store.value = row.secret;
    const h = secretSplitHarness();
    await h.deploy(failing(REF, 'one'));
    const before = structuredClone(h.states.get(PARENT)!.resources);
    const lives = structuredClone([h.live.get('Plain'), h.live.get('Members')]);
    const template = failing(SPELLINGS[row.after]!.of(REF), 'two');

    h.refused.add('Last');
    await expect(h.deploy(template, { noRollback: row.noRollback })).rejects.toThrow();
    expect(h.sent.slice(0, 2).sort()).toEqual(['update Members', 'update Plain']);
    // What \`cdkd rollback\` replays must name the secret, never the mask.
    if (row.noRollback) {
      const operations = JSON.stringify(h.journal);
      expect(operations).toContain('"previousState"');
      const previous = [...operations.matchAll(/"previousState":\{.*?"properties":(\{.*?\}),"/g)];
      expect(previous.length).toBeGreaterThan(0);
      for (const [, properties] of previous) expect(properties).not.toContain('***');
    } else {
      expect([h.live.get('Plain'), h.live.get('Members')]).toEqual(lives);
      for (const id of ['Plain', 'Members']) {
        expect(h.states.get(PARENT)!.resources[id]!.properties).toEqual(before[id]!.properties);
      }
    }

    h.refused.clear();
    await h.deploy(template, APPROVED);
    expect(h.live.get('Plain')!['Value']).toBe(SPELLINGS[row.after]!.value(row.secret));
    expect(h.live.get('Plain')!['Description']).toBe('two');
    expect(h.live.get('Last')!['Value']).toBe('two');
    for (let again = 0; again < 2; again += 1) {
      await h.deploy(template, APPROVED);
      expect(h.sent).toEqual([]);
    }
  });

  it('sends a NoEcho value again whose update AWS refused', async () => {
    store.value = UNDELIMITED;
    const tagged = (b: unknown, secret: string): CloudFormationTemplate =>
      ({
        Parameters: { Hidden: { Type: 'String', NoEcho: true, Default: secret } },
        Resources: {
          Plain: {
            Type: 'AWS::SSM::Parameter',
            Properties: { Name: 'n', Type: 'String', Value: { Ref: 'Hidden' }, Tags: { A: REF, B: b } },
          },
        },
      }) as unknown as CloudFormationTemplate;
    const h = secretSplitHarness();
    await h.deploy(tagged('a', 'hidden-value-one'));
    const next = tagged(select(0, ':', 'a:b'), 'hidden-value-two');
    h.refused.add('Plain');
    await expect(h.deploy(next, { noRollback: true })).rejects.toThrow();
    h.refused.clear();
    await h.deploy(next);
    expect(h.live.get('Plain')!['Value']).toBe('hidden-value-two');
  });
});

describe('a split beside something else that settles or changes', () => {
  it('sends the piece when only the condition that picks it flipped', async () => {
    store.value = DELIMITED;
    const picked = (mode: string): CloudFormationTemplate => ({
      ...templateOf({ 'Fn::If': ['Cut', select(0, '-', REF), REF] }),
      Parameters: { Mode: { Type: 'String', Default: mode } },
      Conditions: { Cut: { 'Fn::Equals': [{ Ref: 'Mode' }, 'cut'] } },
    });
    const h = secretSplitHarness();
    await h.deploy(picked('whole'));
    expect(h.live.get('Plain')!['Value']).toBe(DELIMITED);
    const shown = await h.diff(picked('cut'));
    expect(typesOf(shown.changes, OWN)).toEqual(EVERYTHING);
    await h.deploy(picked('cut'), APPROVED);
    expect(h.live.get('Plain')!['Value']).toBe('alphaalphaalpha1');
  });

  it('records an equal piece beside a NoEcho value AWS already holds', async () => {
    store.value = UNDELIMITED;
    const beside = (description: unknown): CloudFormationTemplate =>
      ({
        Parameters: { Hidden: { Type: 'String', NoEcho: true, Default: 'hidden-value-one' } },
        Resources: {
          Plain: {
            Type: 'AWS::SSM::Parameter',
            Properties: {
              Name: 'n',
              Type: 'String',
              Value: { Ref: 'Hidden' },
              Description: description,
            },
          },
        },
      }) as unknown as CloudFormationTemplate;
    const h = secretSplitHarness();
    h.readsBack = true;
    await h.deploy(beside(REF));
    const template = beside(select(0, '-', REF));
    await h.deploy(template);
    expect(h.sent).toEqual([]);
    const text = maskedPropertyFingerprint(select(0, '-', REF));
    expect(
      h.states.get(PARENT)!.resources['Plain']!.maskedPropertyFingerprints!['Description']
    ).toBe(text);
    expect(typesOf((await h.diff(template)).changes, ['Plain'])).toEqual(['Plain NO_CHANGE']);
  });
});

describe('a reference a parameter default or a mapping holds', () => {
  const indirect = (value: unknown): CloudFormationTemplate => ({
    ...templateOf(value),
    Parameters: { P: { Type: 'String', Default: REF } },
    Mappings: { M: { a: { b: REF } } },
  });
  it.each([{ Ref: 'P' }, { 'Fn::FindInMap': ['M', 'a', 'b'] }])(
    'shows and sends nothing for an unchanged split of %j',
    async (source) => {
      store.value = DELIMITED;
      const h = secretSplitHarness();
      const template = indirect(select(0, '-', source));
      await h.deploy(template);
      const shown = await h.diff(template);
      expect(shown.outputs).toEqual([]);
      expect(typesOf(shown.changes, OWN)).toEqual(NOTHING);
      await h.deploy(template, APPROVED);
      expect(h.sent).toEqual([]);
    }
  );
});

describe('a create-only path inside a property', () => {
  const providerOf = (arn: unknown, protection: string): CloudFormationTemplate =>
    ({
      Resources: {
        Capacity: {
          Type: 'AWS::ECS::CapacityProvider',
          Properties: {
            AutoScalingGroupProvider: {
              AutoScalingGroupArn: arn,
              ManagedTerminationProtection: protection,
            },
          },
        },
      },
    }) as unknown as CloudFormationTemplate;

  it.each([
    [UNDELIMITED, 'DISABLED', []],
    [UNDELIMITED, 'ENABLED', ['update Capacity']],
    [DELIMITED, 'DISABLED', ['create Capacity', 'delete Capacity']],
  ])('%s with protection %s sends %j', async (secret, protection, sent) => {
    store.value = secret;
    const h = secretSplitHarness();
    await h.deploy(providerOf(REF, 'DISABLED'));
    await h.deploy(providerOf(select(0, '-', REF), protection), APPROVED);
    expect(h.sent).toEqual(sent);
  });

  it('replaces where a masked piece moved beside a recorded reference', async () => {
    store.value = DELIMITED;
    const h = secretSplitHarness();
    await h.deploy(providerOf(select(0, '-', REF), REF));
    await h.deploy(providerOf(select(1, '-', REF), REF), APPROVED);
    expect(h.sent).toEqual(['create Capacity', 'delete Capacity']);
  });
});

function parentOf(value: unknown, revision: number): CloudFormationTemplate {
  return {
    Resources: {
      Child: {
        Type: 'AWS::CloudFormation::Stack',
        Properties: { TemplateURL: `https://example.com/${revision}.json`, Parameters: { P: value } },
      },
    },
  } as unknown as CloudFormationTemplate;
}

function childOf(value: unknown): CloudFormationTemplate {
  return { ...templateOf(value), Parameters: { P: { Type: 'String' } } } as CloudFormationTemplate;
}

describe('a nested stack', () => {
  const read = { Ref: 'P' };
  const cut = select(0, '-', read);
  it.each([
    ['the parent cuts the parameter', [REF, read], [select(0, '-', REF), read], true],
    ['the parent cuts a longer text', [REF, read], [select(0, '-', `${REF}-tail`), read], true],
    ['the child cuts the parameter', [REF, read], [REF, cut], true],
    ['the child removes text around it', [REF, read], [`x/${REF}`, select(1, '/', read)], false],
    ['nothing changes', [REF, read], [REF, read], false],
    [
      'an unchanged child split keeps the whole secret',
      [`x/${REF}`, select(1, '/', read)],
      [`x/${REF}`, select(1, '/', read)],
      false,
    ],
  ] as const)('%s', async (_name, before, after, moves) => {
    store.value = DELIMITED;
    const h = secretSplitHarness();
    await h.deploy(parentOf(before[0], 1), {}, childOf(before[1]));
    expectLive(h, DELIMITED);
    const same = JSON.stringify(before[1]) === JSON.stringify(after[1]);
    const parent = parentOf(after[0], same ? 1 : 2);
    const child = childOf(after[1]);

    const shown = await h.diff(parent, child);
    const row = typesOf(shown.child!.changes, OWN);
    if (moves) expect(row).toEqual(EVERYTHING);
    else if (JSON.stringify(before) === JSON.stringify(after)) {
      expect(row).toEqual(NOTHING);
      expect(shown.changes.get('Child')!.changeType).toBe('NO_CHANGE');
    }
    expectNoPlaintext(h, shown.printed);

    await h.deploy(parent, APPROVED, child);
    expect(h.sent.length > 0).toBe(moves);
    if (moves) expect(h.sent).toContain('create Named');
    expectLive(h, moves ? 'alphaalphaalpha1' : DELIMITED);
  });
});

describe('a nested stack whose secret was rotated since the last deploy', () => {
  beforeEach(() => {
    kms.on = true;
  });
  afterEach(() => {
    kms.on = false;
  });
  const PASSED: Record<string, unknown> = {
    whole: REF,
    pre: `x/${REF}`,
    piece: select(0, '-', REF),
    around: `x-${REF}`,
    tail: `${REF}/tail`,
    unwrapped: select(1, '/', `x/${REF}`),
  };
  const READS = { dash: select(0, '-', { Ref: 'P' }), slash: select(0, '/', { Ref: 'P' }) };
  const secrets = [
    [UNDELIMITED, `${UNDELIMITED}rotated`],
    [UNDELIMITED, `rotated-${DELIMITED}`],
    [DELIMITED, `rotated${UNDELIMITED}`],
    [DELIMITED, `rotated-${DELIMITED}`],
  ] as const;
  const names = Object.keys(PASSED);
  const rows = secrets.flatMap(([was, now]) =>
    (['dash', 'slash'] as const).flatMap((read) =>
      names.flatMap((before) =>
        names
          // The plan shows only the new version here, as it does for an unchanged parameter.
          .filter((after) => read === 'dash' || `${before} ${after}` !== 'whole tail')
          .filter((after) => read === 'dash' || `${before} ${after}` !== 'tail whole')
          .flatMap((after) =>
            [false, true]
              // An older record cannot tell these from a split that was always there.
              .filter((older) => {
                const move = `${before} ${after}`;
                const equal = move === 'whole piece' && !now.startsWith('rotated-');
                return !older || !(equal || move === 'whole unwrapped');
              })
              .map((older) => ({ was, now, read, before, after, older }))
          )
      )
    )
  );
  const valueOf = (read: 'dash' | 'slash', passed: string, secret: string): string => {
    const text: Record<string, string> = {
      whole: secret,
      pre: `x/${secret}`,
      piece: secret.split('-')[0]!,
      around: `x-${secret}`,
      tail: `${secret}/tail`,
      unwrapped: secret,
    };
    return text[passed]!.split(read === 'dash' ? '-' : '/')[0]!;
  };

  it.each(rows)('$was to $now, child cuts at a $read: $before -> $after, older record $older', async (row) => {
    store.value = row.was;
    const h = secretSplitHarness();
    const child = childOf(READS[row.read]);
    await h.deploy(parentOf(PASSED[row.before], 1), {}, child);
    if (row.older) asOlderWrote(h);
    store.value = row.now;
    await h.deploy(parentOf(PASSED[row.after], 1), APPROVED, child);
    if (row.before === row.after) {
      expect(h.sent).toEqual([]);
      return;
    }
    const today = valueOf(row.read, row.after, row.now);
    // An older record of the parent holds no version of a secret it passed a piece of, so the same piece cut
    // elsewhere is not known to be a rotated one: no resource is replaced over it.
    const kept =
      row.read === 'dash' &&
      row.before === 'piece' &&
      row.after === 'whole' &&
      row.was === DELIMITED &&
      row.older;
    if (kept) expect(h.live.get('Named')!['Name']).toBe(valueOf(row.read, row.before, row.was));
    expectLive(h, today, kept ? ['Plain', 'Members'] : undefined);
    await h.deploy(parentOf(PASSED[row.after], 1), APPROVED, child);
    expect(h.sent).toEqual([]);
  });

  const cuts = { parameter: READS.dash, 'own reference': select(0, '-', REF) };
  const childRows = secrets.flatMap(([was, now]) =>
    (['whole', 'pre', 'around', 'tail'] as const).flatMap((passed) =>
      (['parameter', 'own reference'] as const).flatMap((cut) =>
        [false, true]
          // Nor this: the piece is recorded as the whole reference again.
          .filter(
            (older) =>
              !older || now.startsWith('rotated-') || passed === 'around' || (cut === 'own reference' && passed !== 'whole')
          )
          .map((older) => ({ was, now, passed, cut, older }))
      )
    )
  );
  it.each(childRows)(
    '$was to $now, the child starts to cut its $cut, passed $passed, older record $older',
    async (row) => {
      store.value = row.was;
      const h = secretSplitHarness();
      await h.deploy(parentOf(PASSED[row.passed], 1), {}, childOf({ Ref: 'P' }));
      if (row.older) asOlderWrote(h);
      store.value = row.now;
      const child = childOf(cuts[row.cut]);
      await h.deploy(parentOf(PASSED[row.passed], 2), APPROVED, child);
      const read = row.cut === 'parameter' ? row.passed : 'whole';
      expectLive(h, valueOf('dash', read, row.now));
      await h.deploy(parentOf(PASSED[row.passed], 2), APPROVED, child);
      expect(h.sent).toEqual([]);
    }
  );

  it.each([
    ['kept', UNDELIMITED],
    // The recorded version shows that the create-only name moved with the secret, as before the split rule.
    ['rotated', `${UNDELIMITED}rotated`],
  ])('an unchanged piece that is still the whole secret, %s', async (event, now) => {
    const was = UNDELIMITED;
    store.value = was;
    const h = secretSplitHarness();
    const named = (value: string): CloudFormationTemplate => {
      const child = childOf(READS.dash);
      child.Resources['Named']!.Properties!['Value'] = value;
      return child;
    };
    await h.deploy(parentOf(REF, 1), {}, named('x'));
    store.value = now;
    await h.deploy(parentOf(REF, 2), APPROVED, named('y'));
    if (event === 'kept') expect(h.sent).toEqual(['update Named']);
    else expect(h.sent.filter((line) => line.endsWith(' Named'))).toEqual(['create Named', 'delete Named']);
  });
});

describe('a parent resource that reads an output of the child', () => {
  // A piece that really is cut is stored masked, and an unchanged child cannot give it back.
  const rows = [DELIMITED, UNDELIMITED].flatMap((secret) =>
    Object.keys(SPELLINGS)
      .filter((after) => after !== 'second')
      .filter((after) => secret === UNDELIMITED || SPELLINGS[after]!.value(secret).includes('-'))
      .map((after) => ({ secret, after }))
  );
  it.each(rows)('$secret whole -> $after deploys again unchanged', async ({ secret, after }) => {
    store.value = secret;
    const withReader = (value: unknown): CloudFormationTemplate => {
      const parent = parentOf(value, 1);
      return {
        ...parent,
        Conditions: { Yes: { 'Fn::Equals': ['a', 'a'] } },
        Resources: {
          ...parent.Resources,
          Consumer: {
            Type: 'AWS::SSM::Parameter',
            Properties: {
              Name: 'consumer',
              Type: 'String',
              Value: { 'Fn::GetAtt': ['Child', 'Outputs.Out'] },
            },
          },
        },
      } as unknown as CloudFormationTemplate;
    };
    const child = childOf({ Ref: 'P' });
    const h = secretSplitHarness();
    await h.deploy(withReader(REF), {}, child);
    const template = withReader(SPELLINGS[after]!.of(REF));
    await h.deploy(template, APPROVED, child);
    expect(h.live.get('Consumer')!['Value']).toBe(SPELLINGS[after]!.value(secret));
    for (let again = 0; again < 2; again += 1) {
      await h.deploy(template, APPROVED, child);
      expect(h.sent).toEqual([]);
    }
  });
});

describe('the settling of masked members', () => {
  it('leaves out a property held as a whole reference, though it has a fingerprint', () => {
    const raw = { Masked: 'text of masked', Whole: REF };
    const record = {
      properties: { Masked: '***', Whole: REF },
      maskedPropertyFingerprints: {
        Masked: maskedPropertyFingerprint(raw.Masked),
        Whole: maskedPropertyFingerprint(raw.Whole),
      },
    } as unknown as ResourceState;
    expect([...unmovedMaskedTextKeys(record, raw)]).toEqual(['Masked']);
  });
});
