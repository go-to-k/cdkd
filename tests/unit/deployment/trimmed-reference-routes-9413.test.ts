/**
 * A nested child given a secret whose own value has edge whitespace sends it trimmed and records
 * the secret's reference. Every route that re-resolves the record must get what was sent (#9413).
 * Generated: padding x how the parent passes the secret x how the child reads it.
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

import { aws, logged, resetDoubles } from './_held-reference-doubles.js';
import type { Bag } from './_held-reference-harness.js';
import { REGION, World } from './_held-reference-world.js';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { resolveReplayProps } from '../../../src/deployment/rollback-executor/replay-props.js';
import { attemptedRecordOf } from '../../../src/deployment/rollback-executor/replay-props.js';
import { replayFailedOperations } from '../../../src/deployment/rollback-executor.js';
import { resolveImportedProperties } from '../../../src/cli/commands/import.js';
import { parseRollbackJournal } from '../../../src/types/rollback-journal.js';
import { getLogger } from '../../../src/utils/logger.js';
import { resolveSecretDerivedPrincipals } from '../../../src/provisioning/secret-principal-resolution.js';
import { ReplayResolvers } from '../../../src/deployment/rollback-executor/replay-secrets.js';

const TOKEN = '{{resolve:secretsmanager:app:SecretString:long::}}';
const PLAIN = 'plain-secret-value';
const PADDINGS: Record<string, string> = {
  none: PLAIN,
  lead: `  ${PLAIN}`,
  trail: `${PLAIN}\n`,
  both: `\t${PLAIN} \r\n`,
};
/** What the parent passes: the whole secret, or one framed so that an edge is not the text's. */
const PASSED: Record<string, string> = {
  whole: TOKEN,
  'after text': `user:${TOKEN}`,
  'before text': `${TOKEN};db=1`,
  'inside text': `user:${TOKEN};db=1`,
  'in padded text': ` ${TOKEN}\n`,
};
const READS: Record<string, unknown> = {
  Ref: { Ref: 'P' },
  Sub: { 'Fn::Sub': 'x-${P}-y' },
  Join: { 'Fn::Join': ['', ['x-', { Ref: 'P' }]] },
};
const LAMBDA = 'AWS::Lambda::Function';
const holding = (variables: Bag): Bag => ({
  Type: LAMBDA,
  Properties: { Environment: { Variables: variables } },
});

function templateOf(w: World, passed: string, read: unknown): Bag {
  const parameters = { P: { Type: 'String' }, Framed: { Type: 'String' } };
  const grandchild = {
    Parameters: { P: { Type: 'String' } },
    Resources: { G: holding({ B: read }) },
  };
  const child = {
    Parameters: parameters,
    Resources: {
      F: holding({ B: read }),
      // One record holding the same secret trimmed, framed and spelled by the template itself.
      M: holding({ B: read, Framed: { Ref: 'Framed' }, Own: TOKEN }),
      D: w.nested(grandchild, { P: { Ref: 'P' } }),
    },
    Outputs: { Out: { Value: read }, Own: { Value: TOKEN } },
  };
  return {
    Resources: {
      C: w.nested(child, { P: passed, Framed: `a${TOKEN}z` }),
      K: holding({
        B: { 'Fn::GetAtt': ['C', 'Outputs.Out'] },
        Own: { 'Fn::GetAtt': ['C', 'Outputs.Own'] },
      }),
    },
    Outputs: { RootOut: { Value: { 'Fn::GetAtt': ['C', 'Outputs.Out'] }, Export: { Name: 'root-out' } } },
  };
}

const boundTo = (text: string): string => text.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, '');

async function replayed(w: World, stack: string, id: string): Promise<unknown> {
  const record = w.states.get(stack)!.resources[id]!;
  return resolveReplayProps(
    record.properties,
    new ReplayResolvers(REGION),
    new Map(),
    { region: REGION, importedProducerRegions: [] } as never,
    id,
    record
  );
}

/** A resource's record keeps no text around a secret read out of a nested stack's output. */
const isMasked = (record: { properties: unknown }): boolean =>
  JSON.stringify(record.properties).includes('***');

async function expectRoutesAgree(w: World): Promise<void> {
  const masked = [...w.states.values()].flatMap((state) =>
    Object.entries(state.resources).flatMap(([id, record]) => (isMasked(record) ? [id] : []))
  );
  const unclean = (await w.drift()).filter(({ kind }) => kind !== 'clean');
  expect(unclean).toEqual(masked.map((id) => ({ id, kind: 'notCompared', cause: 'derivedSecret' })));
  for (const [stack, state] of w.states) {
    for (const [id, record] of Object.entries(state.resources)) {
      if (record.resourceType !== LAMBDA || isMasked(record)) continue;
      expect([id, await replayed(w, stack, id)]).toEqual([id, w.live.get(id)]);
    }
  }
}

beforeEach(resetDoubles);

const rows = Object.keys(PADDINGS).flatMap((padding) =>
  Object.keys(PASSED).flatMap((passed) => Object.keys(READS).map((read) => [padding, passed, read]))
) as Array<[string, string, string]>;

describe.each(rows)('secret padded %s, passed %s, read by %s', (padding, passed, read) => {
  // Where the bound text loses one edge of the secret only, the other edge is spelled as text.
  const kept: Record<string, string> = { 'after text': `\t${TOKEN}`, 'before text': `${TOKEN} \r\n` };
  const passedText = boundTo(
    PASSED[passed]!.replace(TOKEN, (padding === 'both' && kept[passed]) || TOKEN)
  );
  /** The text a consumer of the child's output reads, as the stack's output spells it. */
  const spelled = read === 'Ref' ? passedText : read === 'Sub' ? `x-${passedText}-y` : `x-${passedText}`;
  const setUp = async (options: Bag = {}): Promise<{ w: World; template: Bag; bound: string }> => {
    aws.secret = { ...aws.secret, long: PADDINGS[padding]! };
    const w = new World();
    const template = templateOf(w, PASSED[passed]!, READS[read]);
    expect(await w.deploy(template, options)).toBeUndefined();
    const text = boundTo(PASSED[passed]!.replace(TOKEN, PADDINGS[padding]!));
    const bound = read === 'Ref' ? text : read === 'Sub' ? `x-${text}-y` : `x-${text}`;
    return { w, template, bound };
  };
  const sentTo = (w: World, id: string): Bag =>
    (w.live.get(id)!['Environment'] as { Variables: Bag }).Variables;

  it.each([false, true])('drift and rollback read what was sent (observed baseline: %s)', async (captureObservedState) => {
    const { w, bound } = await setUp({ captureObservedState });
    for (const id of ['F', 'G', 'K']) expect([id, sentTo(w, id)['B']]).toEqual([id, bound]);
    expect(sentTo(w, 'M')).toEqual({
      B: bound,
      Framed: `a${PADDINGS[padding]!}z`,
      Own: PADDINGS[padding]!,
    });
    expect(sentTo(w, 'K')['Own']).toBe(PADDINGS[padding]!);
    // A read of the secret alone is recorded as the reference; one with text around it, as the mask.
    const alone = bound === boundTo(PADDINGS[padding]!);
    const stored = w.states.get('R')!.resources['K']!.properties['Environment'] as { Variables: Bag };
    expect(stored.Variables).toEqual({ B: alone ? TOKEN : '***', Own: TOKEN });
    expect(JSON.stringify([...w.states.values()])).not.toContain(PLAIN);
    await expectRoutesAgree(w);
  });

  it('a later deploy reads the nested output as the child exports it', async () => {
    const { w, template, bound } = await setUp();
    expect(await w.deploy(template)).toBeUndefined();
    expect(w.sent).toEqual([]);
    const { outputs } = w.states.get('R')!;
    expect(outputs).toEqual({ RootOut: spelled, 'root-out': spelled });
    // A reader added while the child stays as it is reads the row's recorded attribute.
    const resources = template['Resources'] as Record<string, Bag>;
    const added = { Resources: { ...resources, L: holding({ B: { 'Fn::GetAtt': ['C', 'Outputs.Out'] } }) } };
    expect(await w.deploy(added)).toBeUndefined();
    expect(sentTo(w, 'L')['B']).toBe(bound);
    await expectRoutesAgree(w);
  });

  it('another stack reads the output as the child exports it', async () => {
    const { w, bound } = await setUp();
    const read = (OutputName: string, StackName = 'R~C'): Promise<unknown> =>
      new IntrinsicFunctionResolver(REGION).resolve(
        { 'Fn::GetStackOutput': { StackName, Region: REGION, OutputName } },
        {
          template: { Resources: {} },
          resources: {},
          stateBackend: w.backend,
          stackName: 'Consumer',
          recordedSecretValues: new Map(),
          recordedImports: [],
          recordedOutputReads: [],
        } as never
      );
    expect(await read('Out')).toBe(bound);
    expect(await read('Own')).toBe(PADDINGS[padding]!);
    expect(await read('RootOut', 'R')).toBe(bound);
  });
});

describe('a record with no entry', () => {
  it('re-resolves to the value the secret holds', async () => {
    aws.secret = { ...aws.secret, long: PADDINGS['trail']! };
    const w = new World();
    expect(await w.deploy(templateOf(w, TOKEN, READS['Ref']))).toBeUndefined();
    const { trimmedAt, ...entry } = w.states.get('R~C')!.resources['F']!.referenceProvenance![TOKEN]!;
    expect(trimmedAt).toEqual({ '/properties/Environment/Variables/B': 'both' });
    w.states.get('R~C')!.resources['F']!.referenceProvenance = { [TOKEN]: entry };
    expect(await replayed(w, 'R~C', 'F')).toEqual({ Environment: { Variables: { B: PADDINGS['trail'] } } });
  });
});

describe('a destroy of an IAM principal list named from the secret', () => {
  it('detaches the name that was sent', async () => {
    aws.secret = { ...aws.secret, long: PADDINGS['both']! };
    const roles = async (trims?: ReadonlyMap<string, 'both'>): Promise<unknown> =>
      (
        await resolveSecretDerivedPrincipals(
          { Roles: [TOKEN] },
          REGION,
          [],
          undefined,
          undefined,
          trims
        )
      )?.lists;
    expect(await roles(new Map([[TOKEN, 'both']]))).toEqual({ Roles: [PLAIN] });
    expect(await roles()).not.toEqual({ Roles: [PLAIN] });
  });
});

describe.each(Object.keys(PADDINGS))('secret padded %s', (padding) => {
  const secret = PADDINGS[padding]!;
  const trimmed = boundTo(secret);
  const vars = (w: World, id: string): Bag =>
    (w.live.get(id)!['Environment'] as { Variables: Bag }).Variables;
  beforeEach(() => {
    aws.secret = { ...aws.secret, long: secret };
  });
  const parent = (w: World, child: Bag, extra: Bag = {}): Bag => ({
    Resources: { C: w.nested({ Parameters: { P: { Type: 'String' } }, ...child }, { P: TOKEN }), ...extra },
  });

  it('a rollback of a failed update gives the provider both sides as they were sent', async () => {
    const w = new World();
    const child = (Step: string): Bag => ({
      Resources: { F: holding({ B: { Ref: 'P' }, Own: TOKEN, Step }) },
    });
    expect(await w.deploy(parent(w, child('1')), { noRollback: true })).toBeUndefined();
    const before = structuredClone(w.live.get('F'));
    w.acceptedThenFailing.add('F');
    expect(await w.deploy(parent(w, child('2')), { noRollback: true })).toBeInstanceOf(Error);
    const text = JSON.stringify(w.journals.get('R~C'));
    expect(text).not.toContain(PLAIN);
    const failed = parseRollbackJournal(text, 'R~C').segments.flatMap((s) => s.failedOperations ?? []);
    expect(failed.map((op) => op.logicalId)).toEqual(['F']);
    const sides: unknown[] = [];
    const provider = {
      update: async (_id: string, physicalId: string, _t: string, props: Bag, previous: Bag) => {
        sides.push(props, previous);
        return { physicalId, wasReplaced: false };
      },
      readCurrentState: async () => undefined,
    };
    await replayFailedOperations(failed, structuredClone(w.states.get('R~C')!.resources), 'R~C', {
      region: REGION,
      importedProducerRegions: [],
      logger: getLogger(),
      providerRegistry: { getProviderFor: () => ({ provider, provisionedBy: 'sdk' }) },
      recordEvent: () => undefined,
    } as never);
    expect(sides).toEqual([before, w.live.get('F')]);
    expect(vars(w, 'F')).toEqual({ B: trimmed, Own: secret, Step: '2' });
  });

  it('a failed create resolves what it attempted as it was sent', async () => {
    const w = new World();
    const child = { Resources: { F: holding({ B: { Ref: 'P' }, Own: TOKEN }) } };
    w.failing.add('F');
    expect(await w.deploy(parent(w, child), { noRollback: true })).toBeInstanceOf(Error);
    const [op] = w.journals.get('R~C')!.segments.flatMap((s) => s.failedOperations ?? []);
    const resolved = await resolveReplayProps(
      op!.attemptedProperties,
      new ReplayResolvers(REGION),
      new Map(),
      { region: REGION, importedProducerRegions: [] } as never,
      'F',
      attemptedRecordOf(op!)
    );
    expect(resolved).toEqual({ Environment: { Variables: { B: trimmed, Own: secret } } });
  });

  it.each([false, true])('an output that stops cutting the value drops its mark (child resource changes: %s)', async (changes) => {
    const w = new World();
    const child = (Out: unknown, Step: string): Bag => ({
      Resources: { F: holding({ Step }) },
      Outputs: { Out: { Value: Out } },
    });
    const reader = holding({ B: { 'Fn::GetAtt': ['C', 'Outputs.Out'] } });
    expect(await w.deploy(parent(w, child({ Ref: 'P' }, '1')))).toBeUndefined();
    const second = child(TOKEN, changes ? '2' : '1');
    expect(await w.deploy(parent(w, second, { L: reader }))).toBeUndefined();
    expect(vars(w, 'L')['B']).toBe(secret);
    expect(await w.deploy(parent(w, second, { L: reader, N: reader }))).toBeUndefined();
    expect(vars(w, 'N')['B']).toBe(secret);
    expect(await w.deploy(parent(w, child({ Ref: 'P' }, changes ? '2' : '1'), { L: reader, N: reader, O: reader }))).toBeUndefined();
    expect(vars(w, 'O')['B']).toBe(trimmed);
    await expectRoutesAgree(w);
  });

  it('a deploy that changes nothing in the child keeps the mark of its output and export', async () => {
    const w = new World();
    const child = (Description: string): Bag => ({
      Description,
      Resources: { F: holding({ B: { Ref: 'P' } }) },
      Outputs: { Out: { Value: { Ref: 'P' }, Export: { Name: 'child-out' } } },
    });
    expect(await w.deploy(parent(w, child('1')))).toBeUndefined();
    const marks = structuredClone(w.states.get('R~C')!.outputReferenceProvenance);
    const at = trimmed === secret ? undefined : { '': 'both' };
    for (const key of ['Out', 'child-out']) expect(marks?.[key]?.[TOKEN]?.trimmedAt).toEqual(at);
    const L = holding({ B: { 'Fn::GetAtt': ['C', 'Outputs.Out'] } });
    expect(await w.deploy(parent(w, child('2'), { L }))).toBeUndefined();
    expect(vars(w, 'L')['B']).toBe(trimmed);
    expect(w.states.get('R~C')!.outputReferenceProvenance).toEqual(marks);
    expect(JSON.stringify([w.written, logged.all])).not.toContain(PLAIN);
  });

  it('a recorded attribute that holds the reference is read as it was sent', async () => {
    const mark = trimmed === secret ? {} : { trimmedAt: { '/attributes/Label': 'both' } };
    const read = await new IntrinsicFunctionResolver(REGION).resolve(
      { 'Fn::GetAtt': ['X', 'Label'] },
      {
        template: { Resources: { X: { Type: 'Custom::X', Properties: { Label: TOKEN } } } },
        resources: {
          X: {
            physicalId: trimmed,
            resourceType: 'Custom::X',
            properties: { Label: TOKEN },
            attributes: { Label: TOKEN },
            dependencies: [],
            referenceProvenance: { [TOKEN]: { region: REGION, ...mark } },
          },
        },
        stackName: 'S',
        recordedSecretValues: new Map(),
      } as never
    );
    expect(read).toBe(trimmed);
  });

  it('drift reads an observed list that AWS returned in another order as it was sent', async () => {
    const w = new World();
    const F = { Type: LAMBDA, Properties: { List: [{ Ref: 'P' }, 'other'] } };
    expect(await w.deploy(parent(w, { Resources: { F } }), { captureObservedState: true })).toBeUndefined();
    const record = w.states.get('R~C')!.resources['F']!;
    expect(record.observedProperties).toEqual({ List: [TOKEN, 'other'] });
    record.observedProperties = { List: ['other', TOKEN] };
    w.live.set('F', { List: ['other', trimmed] });
    expect((await w.drift()).filter(({ kind }) => kind !== 'clean')).toEqual([]);
  });

  it('an unchanged output keeps its mark when another resource of the child changes', async () => {
    const w = new World();
    const child = (Step: string): Bag => ({
      Resources: { F: holding({ Step }) },
      Outputs: { Out: { Value: { Ref: 'P' } } },
    });
    const at = trimmed === secret ? undefined : { '': 'both' };
    for (const step of ['1', '2']) {
      expect(await w.deploy(parent(w, child(step)))).toBeUndefined();
      const marks = w.states.get('R~C')!.outputReferenceProvenance;
      expect([step, marks?.['Out']?.[TOKEN]?.trimmedAt]).toEqual([step, at]);
    }
  });

  it('an import marks the value it reads trimmed out of a nested stack row', async () => {
    const properties = { Environment: { Variables: { B: { 'Fn::GetAtt': ['C', 'Outputs.Out'] } } } };
    const row = { Type: 'AWS::CloudFormation::Stack', Properties: { TemplateURL: 'https://example.com/c.json' } };
    const mark = trimmed === secret ? {} : { trimmedAt: { '/attributes/Outputs.Out': 'both' } };
    const recordOf = (resourceType: string, bag: Bag, extra: Bag = {}): Bag => ({
      physicalId: 'p',
      resourceType,
      properties: bag,
      attributes: {},
      dependencies: [],
      ...extra,
    });
    const state = {
      version: 19,
      stackName: 'S',
      region: REGION,
      resources: {
        C: recordOf(row.Type, row.Properties, {
          attributes: { 'Outputs.Out': TOKEN },
          referenceProvenance: { [TOKEN]: { region: REGION, ...mark } },
        }),
        F: recordOf(LAMBDA, properties),
      },
      outputs: {},
      lastModified: 0,
    };
    await resolveImportedProperties(
      state as never,
      { Resources: { C: row, F: { Type: LAMBDA, Properties: properties } } } as never,
      REGION,
      undefined as never,
      getLogger()
    );
    const F = state.resources.F as unknown as {
      properties: unknown;
      referenceProvenance?: Record<string, { trimmedAt?: unknown }>;
    };
    expect(F.properties).toEqual({ Environment: { Variables: { B: TOKEN } } });
    const at = trimmed === secret ? undefined : { '/properties/Environment/Variables/B': 'both' };
    expect(F.referenceProvenance?.[TOKEN]?.trimmedAt).toEqual(at);
  });
});
