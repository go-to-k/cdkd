/**
 * A rollback puts a secret back in a producer, and its readers with it. Every way to read the
 * producer x what moved x the rollback that undoes it x a kill at each write to the bucket: the
 * deploy after it leaves every reader with what its producer holds, or fails by name.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vite-plus/test';

const STORE = vi.hoisted(() => ({ current: 1 }));
const VALUES = vi.hoisted(() => ['', 'alphaalpha-alphaone', 'deltadelta-deltaone']);
const PRINTED = vi.hoisted(() => [] as string[]);
vi.mock('../../../src/utils/logger.js', () => {
  const print = (text: string) => void PRINTED.push(String(text));
  const fns = {
    setLevel: vi.fn(),
    debug: print,
    info: print,
    warn: print,
    error: print,
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async ({ input }: { input: { VersionId?: string } }) => {
        const version = input.VersionId ? Number(input.VersionId.slice(-1)) : STORE.current;
        return {
          SecretString: VALUES[version],
          ARN: 'arn:db',
          VersionId: `00000000-0000-4000-8000-00000000000${version}`,
        };
      },
    },
  }),
}));
vi.mock('@aws-sdk/client-kms', async (actual) =>
  (await import('./_held-reference-doubles.js')).kmsModule(await actual<object>())
);

import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { secretSplitHarness, type Harness } from './_secret-split-harness.js';

const REFERENCE = '{{resolve:secretsmanager:db}}';
const SECRET_TEXT = /alphaalpha|deltadelta|alphaone|deltaone/;
const NAMED = /Cannot resolve \S+ for \S+/;
type Read = 'direct' | 'output' | 'parameter';
interface Row {
  read: Read;
  attribute: 'Value' | 'Url';
  moved: 'piece' | 'version' | 'both';
  undone: 'deploy' | 'later' | 'revertFailed';
  readsBack: boolean;
}
type Pair = readonly [CloudFormationTemplate, CloudFormationTemplate | undefined];
const getAtt = (id: string, name: string): object => ({ 'Fn::GetAtt': [id, name] });
const parameter = (Value: unknown, Description = 'a'): object => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Type: 'String', Value, Description },
});

/** `after` is the edit that AWS refuses at `W`. */
function templates(row: Row, after: boolean): Pair {
  const piece = (at: number): object => ({
    'Fn::Select': [at, { 'Fn::Split': ['-', REFERENCE] }],
  });
  const value = row.moved === 'version' ? REFERENCE : piece(after ? 1 : 0);
  const P = parameter(value, after ? 'b' : 'a');
  const Z = parameter(getAtt('R', 'Url'));
  const W = { ...parameter('w', after ? 'b' : 'a'), DependsOn: ['R', 'Z'] };
  const nested = (child: object, parameters: object): object => ({
    Type: 'AWS::CloudFormation::Stack',
    Properties: {
      TemplateURL: createHash('sha256').update(JSON.stringify(child)).digest('hex'),
      Parameters: parameters,
    },
  });
  if (row.read === 'direct') {
    const R = parameter(getAtt('P', row.attribute));
    return [{ Resources: { P, R, Z, W } } as unknown as CloudFormationTemplate, undefined];
  }
  if (row.read === 'output') {
    const child = { Resources: { P }, Outputs: { O: { Value: getAtt('P', row.attribute) } } };
    const R = parameter(getAtt('Child', 'Outputs.O'));
    return [
      { Resources: { Child: nested(child, {}), R, Z, W } } as unknown as CloudFormationTemplate,
      child as unknown as CloudFormationTemplate,
    ];
  }
  const child = {
    Parameters: { V: { Type: 'String' } },
    Resources: { R: parameter({ Ref: 'V' }), Z },
  };
  const Child = nested(child, { V: getAtt('P', row.attribute) });
  return [
    { Resources: { P, Child, W: { ...W, DependsOn: ['Child'] } } } as unknown as CloudFormationTemplate,
    child as unknown as CloudFormationTemplate,
  ];
}

const urlOf = (value: unknown): string => `https://${String(value)}@h`;
function expectConsistent(row: Row, h: Harness): void {
  const [P, R, Z] = ['P', 'R', 'Z'].map((id) => h.live.get(id)!['Value']);
  expect(R).toBe(row.attribute === 'Url' ? urlOf(P) : P);
  expect(Z).toBe(urlOf(R));
}
async function attempt(run: () => Promise<void>): Promise<string> {
  let error = '';
  try {
    await run();
  } catch (thrown) {
    for (let e = thrown as Error | undefined; e; e = e.cause as Error | undefined) {
      error += `${e.message}\n`;
    }
  }
  return error;
}

/** Runs the refused edit and its rollback, killed at write `kill` of the rollback's process. */
async function undone(row: Row, kill: number | undefined): Promise<{ h: Harness; killed: boolean }> {
  STORE.current = 1;
  PRINTED.length = 0;
  const h = secretSplitHarness();
  h.readsBack = row.readsBack;
  h.echo = (sent) => ({ ...sent, ...(typeof sent['Value'] === 'string' && { Url: urlOf(sent['Value']) }) });
  const [base, baseChild] = templates(row, false);
  await h.deploy(base, {}, baseChild);
  if (row.moved !== 'piece') STORE.current = 2;
  const [edited, editedChild] = templates(row, true);
  h.refused.add('W');
  if (row.undone === 'deploy') h.killedAtWrite = kill;
  const failed = await attempt(() =>
    h.deploy(edited, { noRollback: row.undone !== 'deploy' }, editedChild)
  );
  expect(failed).not.toBe('');
  if (row.undone !== 'deploy') {
    h.killedAtWrite = kill;
    await attempt(() => h.rollback({ revertFailed: row.undone === 'revertFailed' }));
  }
  const killed = h.wasKilled();
  h.killedAtWrite = undefined;
  h.refused.clear();
  return { h, killed };
}

const rows: Row[] = (['direct', 'output', 'parameter'] as const).flatMap((read) =>
  (['Value', 'Url'] as const).flatMap((attribute) =>
    (['piece', 'version', 'both'] as const).flatMap((moved) =>
      (['deploy', 'later', 'revertFailed'] as const).flatMap((undone) =>
        [true, false].map((readsBack) => ({ read, attribute, moved, undone, readsBack }))
      )
    )
  )
);

describe('a rollback puts the readers of a secret back with it', () => {
  it.each(rows)('$read $attribute, $moved moved, undone by $undone, reads back $readsBack', async (row) => {
    const { h } = await undone(row, undefined);
    expectConsistent(row, h);
    expect(h.live.get('P')!['Value']).toBe(row.moved === 'version' ? VALUES[1] : 'alphaalpha');
    expect(JSON.stringify([...h.states])).not.toMatch(SECRET_TEXT);
    const [base, child] = templates(row, false);
    expect(await attempt(() => h.deploy(base, {}, child))).toBe('');
    expectConsistent(row, h);
  });

  it.each(rows)('killed: $read $attribute, $moved moved, undone by $undone, reads back $readsBack', async (row) => {
    let points = 0;
    const whole = await undone(row, undefined);
    // Before the refusal the run is no rollback yet.
    const first = row.undone === 'deploy' ? whole.h.writesBeforeRefusal + 1 : 1;
    for (let kill = first; kill < first + 60; kill++) {
      const { h, killed } = await undone(row, kill);
      if (!killed) break;
      points++;
      const [base, child] = templates(row, false);
      const error = await attempt(() => h.deploy(base, {}, child));
      const at = JSON.stringify({ kill, error, sent: h.sent });
      if (error !== '') expect(error, at).toMatch(NAMED);
      else {
        try {
          expectConsistent(row, h);
        } catch (thrown) {
          (thrown as Error).message = `${at}\n${(thrown as Error).message}`;
          throw thrown;
        }
      }
      expect(JSON.stringify([...h.states]), at).not.toMatch(SECRET_TEXT);
    }
    expect(points).toBeGreaterThan(2);
  });
});
