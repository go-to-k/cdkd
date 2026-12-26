/**
 * An output or an export that state masks: a consumer in another stack reads the value the
 * producer was sent. Every form of the value x every read x what moved x who wrote the records.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vite-plus/test';

const STORE = vi.hoisted(() => ({
  current: 1,
  gone: false,
  denied: false,
  reads: 0,
  regions: [] as string[],
}));
const VALUES = vi.hoisted(() => ['', 'alphaalpha-alphaone', 'deltadelta-deltaone']);
vi.mock('../../../src/utils/aws-clients.js', () => {
  const clients = (region: string) => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async ({ input }: { input: { VersionId?: string } }) => {
        STORE.reads += 1;
        STORE.regions.push(region);
        if (STORE.denied) {
          throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
        }
        const version = input.VersionId ? Number(input.VersionId.slice(-1)) : STORE.current;
        if (STORE.gone && version === 1) {
          throw Object.assign(new Error('gone'), { name: 'ResourceNotFoundException' });
        }
        return {
          SecretString: VALUES[version],
          ARN: 'arn:db',
          VersionId: `00000000-0000-4000-8000-00000000000${version}`,
        };
      },
    },
  });
  const ambient = {
    ...clients('us-east-1'),
    configuredRegion: 'us-east-1',
    withRegion: (region: string) => clients(region),
  };
  return { getAwsClients: () => ambient };
});
vi.mock('@aws-sdk/client-kms', async (actual) =>
  (await import('./_held-reference-doubles.js')).kmsModule(await actual<object>())
);

import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { secretSplitHarness, type Harness } from './_secret-split-harness.js';

const REFERENCE = '{{resolve:secretsmanager:db}}';
const base64 = (text: string): string => Buffer.from(text).toString('base64');
const HIDDEN = [...VALUES.slice(1), 'alphaalpha', 'alphaone', 'deltadelta', 'deltaone'].flatMap(
  (text) => [text, base64(text).replace(/=+$/, '')]
);
const PIECE = { 'Fn::Select': [0, { 'Fn::Split': ['-', REFERENCE] }] };
const FORMS = {
  whole: [REFERENCE, (secret: string) => secret],
  piece: [PIECE, (secret: string) => secret.split('-')[0]!],
  base64: [{ 'Fn::Base64': REFERENCE }, base64],
  joined: [
    { 'Fn::Join': ['', ['db=', PIECE, ';']] },
    (secret: string) => `db=${secret.split('-')[0]!};`,
  ],
} as const;
interface Row {
  form: keyof typeof FORMS;
  attribute: 'Value' | 'Url' | 'Alias';
  read: 'output' | 'import' | 'nested';
  writer: 'head' | 'main';
}
const getAtt = (id: string, name: string): object => ({ 'Fn::GetAtt': [id, name] });
const parameter = (Value: unknown, Description = 'a'): object => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Type: 'String', Value, Description },
});
const attributesOf = (sent: Record<string, unknown>): Record<string, unknown> => ({
  ...sent,
  ...(typeof sent['Value'] === 'string' && {
    Url: `https://${sent['Value']}@h`,
    Alias: sent['Value'],
  }),
});

function producer(row: Row, text = 'a'): [CloudFormationTemplate, CloudFormationTemplate?] {
  const P = parameter(FORMS[row.form][0], text);
  const O = (Value: unknown): object => ({ O: { Value, Export: { Name: 'shared' } } });
  if (row.read !== 'nested') {
    return [{ Resources: { P }, Outputs: O(getAtt('P', row.attribute)) } as never];
  }
  const child = { Resources: { P }, Outputs: { In: { Value: getAtt('P', row.attribute) } } };
  const Child = {
    Type: 'AWS::CloudFormation::Stack',
    Properties: { TemplateURL: createHash('sha256').update(JSON.stringify(child)).digest('hex') },
  };
  return [
    { Resources: { Child }, Outputs: O(getAtt('Child', 'Outputs.In')) } as never,
    child as never,
  ];
}
const consumer = (row: Row, text = 'a'): CloudFormationTemplate =>
  ({
    Resources: {
      R: parameter(
        row.read === 'import'
          ? { 'Fn::ImportValue': 'shared' }
          : { 'Fn::GetStackOutput': { StackName: 'q', OutputName: 'O' } },
        text
      ),
      Z: parameter(getAtt('R', 'Url')),
    },
  }) as never;

async function run(
  h: Harness,
  stack: 'q' | 'c',
  [template, child]: readonly [CloudFormationTemplate, CloudFormationTemplate?]
): Promise<string> {
  h.stack = stack;
  let error = '';
  try {
    await h.deploy(template, {}, child);
  } catch (thrown) {
    for (let e = thrown as Error | undefined; e; e = e.cause as Error | undefined) {
      error += `${e.message}\n`;
    }
  }
  return error;
}

const sentText = (row: Row, version: number): string => {
  const value = FORMS[row.form][1](VALUES[version]!);
  return row.attribute === 'Url' ? `https://${value}@h` : value;
};
function expectHeld(row: Row, h: Harness, version: number): void {
  expect(h.live.get('R')!['Value']).toBe(sentText(row, version));
  expect(h.live.get('Z')!['Value']).toBe(`https://${sentText(row, version)}@h`);
}
const expectHidden = (h: Harness): void => {
  const text = JSON.stringify([...h.states]);
  for (const hidden of HIDDEN) expect(text).not.toContain(hidden);
};

/** The records as an older cdkd leaves them: what it did not mask stands in the clear. */
function asMainWroteThem(row: Row, h: Harness): void {
  const clear = (state: StackState): StackState => {
    const { outputMaskedSources: _outputs, ...rest } = state as StackState & { [key: string]: never };
    const resources = Object.fromEntries(
      Object.entries(state.resources).map(([id, record]) => {
        const { maskedSources: _sources, derivedSecretLeaves: _leaves, ...kept } = record;
        const sent = h.live.get(id);
        if (sent === undefined) {
          return [id, { ...kept, attributes: { 'Outputs.In': sentText(row, 1) } }];
        }
        return [id, { ...kept, properties: { ...sent }, attributes: attributesOf(sent) }];
      })
    );
    const outputs = Object.fromEntries(
      Object.keys(state.outputs ?? {}).map((name) => [name, sentText(row, 1)])
    );
    return { ...rest, resources, outputs } as StackState;
  };
  for (const [name, state] of h.states) h.states.set(name, clear(state));
}

async function deployed(row: Row): Promise<Harness> {
  STORE.current = 1;
  STORE.gone = false;
  STORE.denied = false;
  const h = secretSplitHarness();
  h.readsBack = true;
  h.echo = attributesOf;
  expect(await run(h, 'q', producer(row))).toBe('');
  expect(await run(h, 'c', [consumer(row)])).toBe('');
  expectHeld(row, h, 1);
  if (row.writer === 'main') asMainWroteThem(row, h);
  else expectHidden(h);
  return h;
}

const rows: Row[] = (Object.keys(FORMS) as Row['form'][]).flatMap((form) =>
  (['Value', 'Url', 'Alias'] as const).flatMap((attribute) =>
    (['output', 'import', 'nested'] as const).flatMap((read) =>
      // An older cdkd stores a whole reference as this one does.
      (form === 'whole' ? (['head'] as const) : (['head', 'main'] as const)).map((writer) => ({
        form,
        attribute,
        read,
        writer,
      }))
    )
  )
);

/** As with an older cdkd: the plan cannot tell that this export stays, so its producer is refused. */
const isRefusedExport = (row: Row): boolean =>
  row.writer === 'main' && row.read === 'import' && row.attribute === 'Value';

/** A piece under another attribute name: as with an older cdkd, nothing says that it follows. */
const movesAnExport = (row: Row): boolean =>
  row.read === 'import' &&
  (row.attribute === 'Value' || row.form === 'whole' || row.form === 'base64');

describe('an export an older cdkd stored in the clear', () => {
  it.each(rows.filter(isRefusedExport))('$form: its producer is refused by name', async (row) => {
    const h = await deployed(row);
    expect(await run(h, 'q', producer(row, 'b'))).toMatch(/would change or remove exports/);
    expect(await run(h, 'c', [consumer(row, 'b')])).toBe('');
    expectHeld(row, h, 1);
  });
});

describe.each(rows.filter((row) => !isRefusedExport(row)))('$form through $attribute, read by $read, written by $writer', (row) => {
  it('sends an unchanged consumer nothing, and an edited one the value', async () => {
    const h = await deployed(row);
    expect(await run(h, 'c', [consumer(row)])).toBe('');
    expect(h.sent).toEqual([]);
    expect(await run(h, 'q', producer(row, 'b'))).toBe('');
    expect(h.sent).toEqual(['update P']);
    expect(await run(h, 'c', [consumer(row)])).toBe('');
    expect(h.sent).toEqual([]);
    expect(await run(h, 'q', producer(row, 'b'))).toBe('');
    expect(h.sent).toEqual([]);
    expect(await run(h, 'c', [consumer(row, 'b')])).toBe('');
    expect(h.sent).toEqual(['update R']);
    expectHeld(row, h, 1);
    expectHidden(h);
  });

  it('keeps to the version of the producer after a rotation', async () => {
    const h = await deployed(row);
    expect(await run(h, 'q', producer(row, 'b'))).toBe('');
    STORE.current = 2;
    expect(await run(h, 'c', [consumer(row, 'b')])).toBe('');
    expectHeld(row, h, 1);
    if (movesAnExport(row)) {
      // Only the update shows the new version, so its own rollback puts the producer back.
      expect(await run(h, 'q', producer(row, 'c'))).toMatch(/would change or remove exports/);
      expect(h.sent).toEqual(['update P', 'update P']);
      expect(h.live.get('P')!['Value']).toBe(FORMS[row.form][1](VALUES[1]!));
      expect(await run(h, 'c', [consumer(row, 'b')])).toBe('');
      expect(h.sent).toEqual([]);
      expectHeld(row, h, 1);
      return;
    }
    expect(await run(h, 'q', producer(row, 'c'))).toBe('');
    expect(await run(h, 'c', [consumer(row, 'b')])).toBe('');
    expect(h.sent).toEqual(['update R', 'update Z']);
    expectHeld(row, h, 2);
    expect(await run(h, 'c', [consumer(row, 'b')])).toBe('');
    expect(h.sent).toEqual([]);
    expectHidden(h);
  });

  it('refuses an edited consumer by name where the version is gone', async () => {
    const h = await deployed(row);
    expect(await run(h, 'q', producer(row, 'b'))).toBe('');
    STORE.current = 2;
    STORE.gone = true;
    expect(await run(h, 'c', [consumer(row)])).toBe('');
    expect(h.sent).toEqual([]);
    const error = await run(h, 'c', [consumer(row, 'b')]);
    if (row.form === 'whole') expect(error).toBe('');
    else {
      expect(error).toMatch(/Cannot resolve .* for R: the other stack's state .* then deploy this stack/);
      expectHeld(row, h, 1);
      if (movesAnExport(row)) {
        expect(await run(h, 'q', producer(row, 'c'))).toMatch(/would change or remove exports/);
        return;
      }
      expect(await run(h, 'q', producer(row, 'c'))).toBe('');
      expect(await run(h, 'c', [consumer(row, 'b')])).toBe('');
      // The plan reads R in the clear, so that run only says that Z is behind; the next sends it.
      if (row.writer === 'main') expect(await run(h, 'c', [consumer(row, 'b')])).toBe('');
      expectHeld(row, h, 2);
    }
    expectHidden(h);
  });
});

describe('a consumer that may not read the secret, or reads it in another Region', () => {
  const row: Row = { form: 'piece', attribute: 'Url', read: 'output', writer: 'head' };
  it('deploys unchanged, and is refused by name once edited', async () => {
    const h = await deployed(row);
    STORE.denied = true;
    expect(await run(h, 'c', [consumer(row)])).toBe('');
    expect(await run(h, 'c', [consumer(row, 'b')])).toMatch(
      /Cannot resolve .* for R: .* allow these credentials to read it/
    );
    expect(h.sent).toEqual([]);
    STORE.denied = false;
    expect(await run(h, 'c', [consumer(row, 'b')])).toBe('');
    expectHeld(row, h, 1);
  });

  it('reads the version in the Region the producer read it in', async () => {
    const h = await deployed(row);
    const { outputMaskedSources, ...rest } = h.states.get('q')!;
    const moved = JSON.stringify(outputMaskedSources).replaceAll('us-east-1', 'eu-west-1');
    expect(moved).toContain('eu-west-1');
    h.states.set('q', { ...rest, outputMaskedSources: JSON.parse(moved) });
    STORE.regions.length = 0;
    expect(await run(h, 'c', [consumer(row, 'b')])).toBe('');
    expect(STORE.regions).toContain('eu-west-1');
    expectHeld(row, h, 1);
  });

  it('shows in `cdkd diff` what the deploy does, and no value', async () => {
    const h = await deployed(row);
    h.stack = 'c';
    const same = await h.diff(consumer(row));
    expect([...same.changes.values()].map((c) => c.changeType)).toEqual(['NO_CHANGE', 'NO_CHANGE']);
    STORE.current = 2;
    expect(await run(h, 'q', producer(row, 'b'))).toBe('');
    h.stack = 'c';
    STORE.reads = 0;
    const moved = await h.diff(consumer(row));
    expect(STORE.reads).toBe(0);
    for (const hidden of HIDDEN) expect(moved.printed + moved.json).not.toContain(hidden);
    expect(await run(h, 'c', [consumer(row)])).toBe('');
    expect(h.sent.map((line) => line.split(' ')[1])).toEqual(
      [...moved.changes].filter(([, c]) => c.changeType !== 'NO_CHANGE').map(([id]) => id)
    );
    expect(h.sent).toEqual(['update R', 'update Z']);
  });
});

describe('a rollback of the producer, killed at any write', () => {
  const undoneRows = rows.flatMap((row) =>
    row.writer === 'head' && row.read !== 'import' && row.attribute !== 'Alias'
      ? (['deploy', 'later'] as const).flatMap((undone) =>
          [false, true].map((rotated) => ({ ...row, undone, rotated }))
        )
      : []
  );
  const withRefused = ([template, child]: ReturnType<typeof producer>, text: string) =>
    [
      {
        ...template,
        Resources: {
          ...template.Resources,
          W: { ...parameter('w', text), DependsOn: Object.keys(template.Resources) },
        },
      } as never as CloudFormationTemplate,
      child,
    ] as const;
  it.each(undoneRows)(
    '$form through $attribute, read by $read, rotated $rotated, undone by $undone',
    async (row) => {
      let before = 0;
      for (let kill = 0; kill < 40; kill++) {
        STORE.current = 1;
        STORE.gone = false;
        const h = secretSplitHarness();
        h.readsBack = true;
        h.echo = attributesOf;
        const base = withRefused(producer(row), 'a');
        expect(await run(h, 'q', base)).toBe('');
        expect(await run(h, 'c', [consumer(row)])).toBe('');
        if (row.rotated) STORE.current = 2;
        h.refused.add('W');
        h.stack = 'q';
        const [edited, child] = withRefused(producer(row, 'b'), 'b');
        const kept = row.undone === 'later';
        // Before the refusal the run is no rollback yet.
        if (!kept && kill > 0) h.killedAtWrite = before + kill;
        await expect(h.deploy(edited, { noRollback: kept }, child)).rejects.toThrow();
        if (kept) {
          if (kill > 0) h.killedAtWrite = kill;
          await h.rollback().catch(() => undefined);
        }
        const killed = h.wasKilled();
        if (kill === 0) before = h.writesBeforeRefusal;
        delete h.killedAtWrite;
        h.refused.clear();
        const at = `killed at ${kill}`;
        expectHidden(h);
        expect(await run(h, 'q', base), at).toBe('');
        expect(await run(h, 'c', [consumer(row, 'b')]), at).toBe('');
        const version = h.live.get('P')!['Value'] === FORMS[row.form][1](VALUES[1]!) ? 1 : 2;
        expect(h.live.get('R')!['Value'], at).toBe(sentText(row, version));
        expect(h.live.get('Z')!['Value'], at).toBe(`https://${sentText(row, version)}@h`);
        expectHidden(h);
        if (kill > 0 && !killed) return;
      }
      expect.unreachable('the run has fewer writes');
    }
  );
});
