/**
 * A template changed between a whole secret and pieces of it, over every pair of spellings: what the
 * deploy sends follows the resolved values, and `cdkd diff` never hides such a change.
 */
import { describe, expect, it, vi } from 'vite-plus/test';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange } from '../../../src/types/state.js';

const store = vi.hoisted(() => ({ value: '', lookups: 0 }));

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
      send: async () => {
        store.lookups += 1;
        const VersionId = `00000000-0000-4000-8000-${String(store.value.length).padStart(12, '0')}`;
        return { SecretString: store.value, ARN: 'arn:db', VersionId };
      },
    },
    ssm: {
      send: async (command: { input?: { Name?: string } }) => {
        store.lookups += 1;
        const Type = command.input?.Name?.includes('open') ? 'String' : 'SecureString';
        return { Parameter: { Value: store.value, Type, Version: 1 } };
      },
    },
  }),
}));

import { CHILD, PARENT, secretSplitHarness, type Harness } from './_secret-split-harness.js';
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

function expectLive(h: Harness, value: string): void {
  expect(h.live.get('Plain')!['Value']).toBe(value);
  expect(h.live.get('Named')!['Name']).toBe(value);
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
    if (before === after) expect(typesOf(shown.changes, OWN)).toEqual(NOTHING);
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
  it('sends a piece equal to the new secret, since AWS holds the old one', async () => {
    store.value = UNDELIMITED;
    const h = secretSplitHarness();
    await h.deploy(templateOf(REF));
    store.value = `${UNDELIMITED}rotated`;
    await h.deploy(templateOf(REF));
    expect(h.sent).toEqual([]);
    await h.deploy(templateOf(SPELLINGS['first']!.of(REF)), APPROVED);
    expectLive(h, store.value);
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

  it('keeps a split that removes text around the secret unchanged until its text is recorded', async () => {
    store.value = DELIMITED;
    const h = secretSplitHarness();
    await h.deploy(templateOf(REF));
    const written = structuredClone(h.states);
    forgetFingerprints(h);
    const around = templateOf(SPELLINGS['text around removed, secret cut']!.of(REF));
    expect(typesOf((await h.diff(around)).changes, OWN)).toEqual(NOTHING);
    h.states = written;
    expect(typesOf((await h.diff(around)).changes, OWN)).toEqual(EVERYTHING);
  });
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
    expectNoPlaintext({ ...h, states: new Map() }, shown.printed);

    await h.deploy(parent, APPROVED, child);
    expect(h.sent.length > 0).toBe(moves);
    if (moves) expect(h.sent).toContain('create Named');
    expectLive(h, moves ? 'alphaalphaalpha1' : DELIMITED);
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
