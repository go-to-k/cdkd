/**
 * A nested stack row whose whole `Parameters` value is an `Fn::If` (go-to-k/cdkd#9474): the
 * deploy resolves the block before it reads a name, so every reader of the raw row must see
 * the names the taken branch passes, never one parameter named `Fn::If`.
 *
 * Generated over the branch space: each branch is `AWS::NoValue` or a map passing `P` and `Q`
 * a literal, a plain parameter, a NoEcho parameter, a mixed dynamic reference, or nothing.
 * A condition-aware reader answers exactly as for the taken branch spelled per key; a
 * condition-blind one answers the union of both branches.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';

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

import { nestedRowParametersByName } from '../../../src/deployment/secret-redaction/nested-row-parameters.js';
import {
  childParametersReading,
  noEchoFedChildParameters,
  passedParameter,
  resolveChildStackParameters,
} from '../../../src/cli/commands/diff-recursive/child-parameters.js';
import {
  mixedSecretRowKeys,
  taintedNamesOf,
} from '../../../src/cli/commands/diff-recursive/passed-secret-display.js';
import { subtreeTaintedNames } from '../../../src/cli/commands/diff-recursive/cross-stack-taint.js';
import {
  classifyPassedParameters,
  parameterInputsFor,
  passedParameterTextsFor,
  type MaskedInputSources,
} from '../../../src/deployment/masked-property-fingerprints.js';
import { withTokensThroughParameter } from '../../../src/deployment/unsent-reference-heal.js';
import { noEchoFilledRowParameters } from '../../../src/cli/commands/scrub/noecho.js';
import {
  extractChildImportParameters,
  resolveChildImportParameters,
} from '../../../src/cli/commands/export/parameters.js';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import {
  passedNoEchoParametersOf,
  recordPassedNoEchoParameters,
} from '../../../src/deployment/secret-redaction/noecho-leaves.js';
import { passHeldTexts } from '../../../src/deployment/deploy-engine/held-noecho.js';
import { passedHeldTextsOf } from '../../../src/deployment/held-noecho-references.js';
import { passedParameterTexts } from '../../../src/deployment/deploy-engine/earlier-run.js';
import type { CloudFormationTemplate, TemplateResource } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const TOKEN = '{{resolve:secretsmanager:s9474:SecretString:k::}}';
const NO_VALUE = { Ref: 'AWS::NoValue' };
const LEAVES: unknown[] = ['lit-9474', { Ref: 'Plain' }, { Ref: 'Pw' }, `pre-${TOKEN}`];
const NAMES = ['P', 'Q'] as const;

/** Every branch: `AWS::NoValue`, or each name given one leaf or left out. */
function branches(): unknown[] {
  const out: unknown[] = [NO_VALUE];
  const choices = [undefined, ...LEAVES];
  for (const p of choices) {
    for (const q of choices) {
      const map: Record<string, unknown> = {};
      if (p !== undefined) map['P'] = p;
      if (q !== undefined) map['Q'] = q;
      out.push(map);
    }
  }
  return out;
}

const asMap = (branch: unknown): Record<string, unknown> =>
  JSON.stringify(branch) === JSON.stringify(NO_VALUE) ? {} : (branch as Record<string, unknown>);

const template = (parameters: unknown): CloudFormationTemplate => ({
  Parameters: {
    Plain: { Type: 'String', Default: 'plain-v' },
    Pw: { Type: 'String', NoEcho: true },
  },
  Conditions: { C: { 'Fn::Equals': ['a', 'a'] } },
  Resources: {
    Child: {
      Type: 'AWS::CloudFormation::Stack',
      Properties: { TemplateURL: 'https://example.com/c.json', Parameters: parameters },
    },
  },
});

const PARAMETERS = { Plain: 'plain-v', Pw: 'pw-secret-9474' };
const STATE: StackState = {
  stackName: 'Root',
  region: 'us-east-1',
  resources: {},
  outputs: {},
  version: 6,
  lastModified: 0,
};
const BACKEND = { getState: async () => null } as unknown as S3StateBackend;
const TRUST = {
  parameters: new Set(['Plain', 'Pw']),
  conditions: new Set(['C']),
  resources: new Set<string>(),
};

const rowOf = (t: CloudFormationTemplate): TemplateResource => t.Resources['Child']!;
const sorted = (names: Iterable<string>): string[] => [...names].sort();

async function resolvedChild(parameters: unknown, conditions: Record<string, boolean>) {
  const t = template(parameters);
  const unresolved = new Set<string>();
  const resolved = await resolveChildStackParameters(
    rowOf(t),
    t,
    STATE,
    'us-east-1',
    'Root',
    BACKEND,
    PARAMETERS,
    conditions,
    false,
    undefined,
    undefined,
    unresolved,
    TRUST
  );
  return { resolved, unresolved: sorted(unresolved) };
}

function maskedSources(t: CloudFormationTemplate, conditions: Record<string, boolean>) {
  const { parameterInput } = parameterInputsFor({ template: t, values: PARAMETERS });
  return {
    template: t,
    parameterInput,
    conditions,
    resolve: async (node: unknown) => ({ value: node }),
  } satisfies MaskedInputSources;
}

async function exported(parameters: unknown, conditions: Record<string, boolean>) {
  const t = template(parameters);
  const result = await resolveChildImportParameters(
    t as unknown as Record<string, unknown>,
    { template: t, resources: {}, parameters: PARAMETERS, conditions },
    'Child',
    new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false })
  );
  return {
    params: [...result.params].sort((a, b) => a.ParameterKey!.localeCompare(b.ParameterKey!)),
    skipped: sorted(result.intrinsicSkipped),
  };
}

function deployNoEcho(parameters: unknown, conditions: Record<string, boolean>): string[] {
  const bag = {};
  recordPassedNoEchoParameters(bag, parameters, { parameters: new Set(['Pw']), conditions });
  return sorted(passedNoEchoParametersOf(bag) ?? []);
}

const ENGINE = {
  noEchoRun: { heldReferences: { texts: new Map([['Pw', 'held-9474']]), secure: new Set() } },
  resolver: new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false }),
  options: {},
} as unknown as Parameters<typeof passHeldTexts>[0];

async function heldTexts(parameters: unknown, conditions: Record<string, boolean>) {
  const bag = {};
  await passHeldTexts(ENGINE, bag, parameters, {
    template: template(parameters),
    resources: {},
    parameters: PARAMETERS,
    conditions,
  });
  return [...(passedHeldTextsOf(bag)?.texts ?? new Map())].sort();
}

function tokensThrough(parameters: unknown, conditions: Record<string, boolean>) {
  const passed = new Map(NAMES.map((name) => [name, new Set([TOKEN])]));
  const out = withTokensThroughParameter(undefined, parameters, passed, {
    template: template(parameters),
    conditions,
    isInheritedSecret: () => false,
    inheritedProvenance: undefined,
  });
  return [...(out ?? new Map())];
}

const fedNoEcho = (parameters: unknown, conditions?: Record<string, boolean>) =>
  sorted(noEchoFedChildParameters(rowOf(template(parameters)), new Set(['Pw']), conditions, {}));

const readingPw = (parameters: unknown) =>
  sorted(
    childParametersReading(rowOf(template(parameters)), (value) =>
      JSON.stringify(value).includes('"Pw"')
    )
  );

const mixed = (parameters: unknown) =>
  sorted(mixedSecretRowKeys(rowOf(template(parameters)).Properties, {}, new Set(['Pw'])));

const scrubFilled = (parameters: unknown) =>
  sorted(
    noEchoFilledRowParameters(
      rowOf(template(parameters)).Properties,
      { parameters: new Set(['Pw']) },
      { parameters: new Set(['Pw']) }
    ).names
  );

const rowTainted = (parameters: unknown) => taintedNamesOf(template(parameters), []).has('Child');

describe('a whole-block Fn::If nested row Parameters reads as the deploy reads it (#9474)', () => {
  let dir: string;
  let childPath: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'cdkd-9474-'));
    childPath = join(dir, 'child.json');
    writeFileSync(
      childPath,
      JSON.stringify({
        Parameters: { P: { Type: 'String' }, Q: { Type: 'String' } },
        Resources: { R: { Type: 'AWS::SSM::Parameter', Properties: { Value: 'x' } } },
        Outputs: { OP: { Value: { Ref: 'P' } }, OQ: { Value: { Ref: 'Q' } } },
      })
    );
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const taintedOutputs = (parameters: unknown): string[] => {
    const seen = new Set<string>();
    subtreeTaintedNames(template(parameters), { Child: childPath }, ['Pw'], undefined, {
      onChildOutput: (_path, name) => seen.add(name),
    });
    return sorted(seen);
  };

  const all = branches();
  const cases = all.flatMap((whenTrue) => all.map((whenFalse) => [whenTrue, whenFalse] as const));

  it('covers the branch space', () => {
    expect(all).toHaveLength(26);
    expect(cases).toHaveLength(676);
  });

  it('condition-aware readers answer as for the taken branch', async () => {
    for (const [whenTrue, whenFalse] of cases) {
      const whole = { 'Fn::If': ['C', whenTrue, whenFalse] };
      for (const verdict of [true, false]) {
        const conditions = { C: verdict };
        const taken = asMap(verdict ? whenTrue : whenFalse);
        const label = JSON.stringify({ whole, verdict });
        expect(await resolvedChild(whole, conditions), label).toEqual(
          await resolvedChild(taken, conditions)
        );
        expect(fedNoEcho(whole, conditions), label).toEqual(fedNoEcho(taken, conditions));
        expect(tokensThrough(whole, conditions), label).toEqual(tokensThrough(taken, conditions));
        expect(await exported(whole, conditions), label).toEqual(await exported(taken, conditions));
        expect(deployNoEcho(whole, conditions), label).toEqual(deployNoEcho(taken, conditions));
        expect(await heldTexts(whole, conditions), label).toEqual(
          await heldTexts(taken, conditions)
        );
        const wt = template(whole);
        const tt = template(taken);
        expect(
          [...(await classifyPassedParameters(whole, maskedSources(wt, conditions)))].sort(),
          label
        ).toEqual([...(await classifyPassedParameters(taken, maskedSources(tt, conditions)))].sort());
        expect(
          [...(await passedParameterTextsFor(whole, maskedSources(wt, conditions)))].sort(),
          label
        ).toEqual([...(await passedParameterTextsFor(taken, maskedSources(tt, conditions)))].sort());
      }
    }
  });

  it('condition-blind readers answer the union of both branches', () => {
    const union = (read: (p: unknown) => string[], a: unknown, b: unknown) =>
      sorted(new Set([...read(asMap(a)), ...read(asMap(b))]));
    for (const [whenTrue, whenFalse] of cases) {
      const whole = { 'Fn::If': ['C', whenTrue, whenFalse] };
      const label = JSON.stringify(whole);
      expect(fedNoEcho(whole), label).toEqual(union(fedNoEcho, whenTrue, whenFalse));
      expect(readingPw(whole), label).toEqual(union(readingPw, whenTrue, whenFalse));
      expect(mixed(whole), label).toEqual(union(mixed, whenTrue, whenFalse));
      expect(scrubFilled(whole), label).toEqual(union(scrubFilled, whenTrue, whenFalse));
      expect(taintedOutputs(whole), label).toEqual(union(taintedOutputs, whenTrue, whenFalse));
      expect(rowTainted(whole), label).toBe(
        rowTainted(asMap(whenTrue)) || rowTainted(asMap(whenFalse))
      );
    }
  });

  it('names only what a branch passes, never the intrinsic', () => {
    for (const [whenTrue, whenFalse] of cases) {
      const whole = { 'Fn::If': ['C', whenTrue, whenFalse] };
      const names = Object.keys(nestedRowParametersByName(whole) ?? {});
      expect(names).not.toContain('Fn::If');
      expect(sorted(names)).toEqual(
        sorted(new Set([...Object.keys(asMap(whenTrue)), ...Object.keys(asMap(whenFalse))]))
      );
      expect(passedParameter(rowOf(template(whole)), 'Fn::If')).toBeUndefined();
      for (const name of names) {
        expect(passedParameter(rowOf(template(whole)), name)).toEqual({
          'Fn::If': [
            'C',
            Object.hasOwn(asMap(whenTrue), name) ? asMap(whenTrue)[name] : NO_VALUE,
            Object.hasOwn(asMap(whenFalse), name) ? asMap(whenFalse)[name] : NO_VALUE,
          ],
        });
      }
    }
  });

  it('the deploy-side readers see a secret in the taken branch (no vacuous pass)', async () => {
    const whole = { 'Fn::If': ['C', { Q: { Ref: 'Pw' } }, { Ref: 'AWS::NoValue' }] };
    expect(deployNoEcho(whole, { C: true })).toEqual(['Q']);
    expect(deployNoEcho(whole, { C: false })).toEqual([]);
    const beside = { 'Fn::If': ['C', { Q: { Ref: 'Pw' } }, { 'Fn::Select': [0, [{ Q: 'x' }]] }] };
    expect(deployNoEcho(beside, { C: true })).toEqual(['Q']);
    expect(fedNoEcho(beside, { C: true })).toEqual(['Q']);
    expect(extractChildImportParameters(
      template(beside) as unknown as Record<string, unknown>,
      'Child'
    )).toEqual({ params: [], intrinsicSkipped: ['Fn::If'] });
    const readable = { 'Fn::If': ['C', { P: 'a' }, { 'Fn::Select': [0, [{ P: 'x' }]] }] };
    expect(
      extractChildImportParameters(
        template(readable) as unknown as Record<string, unknown>,
        'Child',
        { C: true }
      )
    ).toEqual({ params: [{ ParameterKey: 'P', ParameterValue: 'a' }], intrinsicSkipped: [] });
    expect(await heldTexts(whole, { C: true })).toEqual([['Q', 'held-9474']]);
    expect(await heldTexts(whole, { C: false })).toEqual([]);
  });

  it('export names, and skips, every key of a whole block on a condition it has no verdict for', async () => {
    const whole = { 'Fn::If': ['C', { P: 'when-true' }, { P: 'when-false', Q: 'q' }] };
    const t = template(whole);
    const result = await resolveChildImportParameters(
      t as unknown as Record<string, unknown>,
      { template: t, resources: {}, parameters: PARAMETERS },
      'Child',
      new IntrinsicFunctionResolver('us-east-1', { cfnFallback: false })
    );
    expect(result).toEqual({ params: [], intrinsicSkipped: ['P', 'Q'] });
  });

  it('passHeldTexts passes nothing for a key whose unknown condition resolves to AWS::NoValue', async () => {
    const whole = { 'Fn::If': ['C', { Q: { Ref: 'Pw' } }, NO_VALUE] };
    expect(await heldTexts(whole, {})).toEqual([]);
  });

  it('the earlier run passes a Number parameter as the text the taken branch gave it', () => {
    const whole = { 'Fn::If': ['C', { P: { Ref: 'N' } }, NO_VALUE] };
    expect(passedParameterTexts({ P: 7 }, whole, new Map([['N', '007']]), { C: true })).toEqual({
      P: '007',
    });
  });

  it('export leaves out a key whose per-key Fn::If takes AWS::NoValue', async () => {
    const plain = { P: { 'Fn::If': ['C', 'x', NO_VALUE] }, Q: 'q' };
    expect(await exported(plain, { C: false })).toEqual({
      params: [{ ParameterKey: 'Q', ParameterValue: 'q' }],
      skipped: [],
    });
  });

  it('a branch only the resolver can read names nothing, and a secret scan still reads it whole', () => {
    const whole = {
      'Fn::If': ['C', { 'Fn::Select': [0, [{ P: `pre-${TOKEN}` }]] }, { P: 'b' }],
    };
    expect(nestedRowParametersByName(whole)).toBeUndefined();
    expect(rowTainted(whole)).toBe(true);
    expect(taintedOutputs({ 'Fn::If': ['C', { 'Fn::Select': [0, [{ P: { Ref: 'Pw' } }]] }, { Q: 'b' }] })).toEqual(['OP', 'OQ']);
  });

  it('a nested Fn::If takes the branch of each condition', async () => {
    const whole = {
      'Fn::If': ['C', { 'Fn::If': ['D', { P: 'a' }, { P: 'b', Q: 'q' }] }, NO_VALUE],
    };
    const resolvedFor = async (conditions: Record<string, boolean>) =>
      (await resolvedChild(whole, conditions)).resolved;
    expect(await resolvedFor({ C: true, D: true })).toEqual({ P: 'a' });
    expect(await resolvedFor({ C: true, D: false })).toEqual({ P: 'b', Q: 'q' });
    expect(await resolvedFor({ C: false, D: true })).toEqual({});
  });

  it('keeps a plain map as is and names nothing for another whole-block intrinsic', () => {
    const plain = { P: 'a' };
    expect(nestedRowParametersByName(plain)).toBe(plain);
    expect(nestedRowParametersByName(NO_VALUE)).toBeUndefined();
    expect(nestedRowParametersByName({ Ref: 'Plain' })).toBeUndefined();
    expect(nestedRowParametersByName({ 'Fn::If': ['C', { P: 'a' }] })).toBeUndefined();
    expect(nestedRowParametersByName('text')).toBeUndefined();
    expect(extractChildImportParameters(
        template(NO_VALUE) as unknown as Record<string, unknown>,
        'Child'
      )).toEqual({
      params: [],
      intrinsicSkipped: [],
    });
  });
});
