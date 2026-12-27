/**
 * A record an older cdkd wrote does not say what its masked text is built from, so a rollback leaves
 * AWS with the new one. It says so, and the next deploy sends the property again.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

const STORE = vi.hoisted(() => ({ version: 1, warned: [] as string[] }));
vi.mock('../../../src/utils/logger.js', () => {
  const fns: Record<string, unknown> = {
    ...Object.fromEntries(['setLevel', 'debug', 'info', 'error'].map((name) => [name, vi.fn()])),
    warn: (line: unknown) => STORE.warned.push(String(line)),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async ({ input }: { input: { SecretId: string; VersionId?: string } }) => {
        const version = input.VersionId ? Number(input.VersionId.slice(-1)) : STORE.version;
        return {
          SecretString: ['alphaalpha-al1-alphaone', 'deltadelta-de2-deltaone'][version - 1],
          ARN: `arn:${input.SecretId}`,
          VersionId: `00000000-0000-4000-8000-00000000000${version}`,
        };
      },
    },
  }),
}));
vi.mock('@aws-sdk/client-kms', async (actual) =>
  (await import('./_held-reference-doubles.js')).kmsModule(await actual<object>())
);

import { loadProviderClasses } from '../../../src/provisioning/register-providers.js';
import { secretSplitHarness } from './_secret-split-harness.js';
import MAIN from './_rollback-left-main-records.json' with { type: 'json' };

await loadProviderClasses();

const REF = '{{resolve:secretsmanager:db}}';
const cut = (index: number) => ({ 'Fn::Select': [index, { 'Fn::Split': ['-', REF] }] });
const FORMS = {
  piece: cut(0),
  'piece under 4 characters': cut(1),
  encoded: { 'Fn::Base64': REF },
};
const ssm = (Value: unknown, Description: string) => ({
  Type: 'AWS::SSM::Parameter',
  Properties: { Type: 'String', Value, Description },
});
const stackOf = (form: keyof typeof FORMS, producer: string, reader = 'a') => ({
  Resources: {
    P: ssm(FORMS[form], producer),
    R: ssm({ 'Fn::GetAtt': ['P', 'Value'] }, reader),
    Last: { ...ssm('plain', producer), DependsOn: ['P', 'R'] },
  },
});
const MADE: Record<string, unknown> = {};

beforeEach(() => {
  STORE.version = 1;
  STORE.warned.length = 0;
});
afterAll(async () => {
  const file = process.env['WRITE_MAIN_RECORDS'];
  if (file) (await import('node:fs')).writeFileSync(file, JSON.stringify(MADE));
});

const COMMANDS = [
  ['cdkd rollback', {}],
  ['cdkd rollback --revert-failed', { revertFailed: true }],
] as const;
const NEXT = { 'the earlier template': 'a', 'the failed one': 'b' };
const rows = COMMANDS.flatMap(([command, options]) =>
  Object.entries(NEXT).map(([template, description]) => ({ command, options, template, description }))
);
describe.each(Object.keys(FORMS) as Array<keyof typeof FORMS>)('%s', (form) => {
  it.each(rows)('$command names it, and a deploy of $template sends it', async (row) => {
    const { options, description } = row;
    const h = secretSplitHarness(9);
    h.repeats = true;
    h.readsBack = true;
    if (process.env['WRITE_MAIN_RECORDS']) {
      await h.deploy(stackOf(form, 'a') as never);
      MADE[form] = { states: [...h.states], live: [...h.live], copies: [...h.copies] };
      return;
    }
    const seed = structuredClone((MAIN as unknown as Record<string, never>)[form]) as {
      states: Array<[string, never]>;
      live: Array<[string, never]>;
      copies: Array<[string, never]>;
    };
    for (const [id, state] of seed.states) h.states.set(id, state);
    for (const [id, held] of seed.live) h.live.set(id, held);
    for (const [id, held] of seed.copies) h.copies.set(id, held);
    STORE.version = 2;
    h.refused.add('Last');
    await h
      .deploy(stackOf(form, 'b') as never, { noRollback: true })
      .then(() => expect.unreachable('AWS refuses one resource'), () => undefined);
    h.refused.clear();
    STORE.warned.length = 0;
    await h.rollback(options).catch(() => undefined);
    const named = STORE.warned.filter((line) => line.includes('P') && line.includes('Value'));
    await h.deploy(stackOf(form, description) as never);
    const sent = h.live.get('P')?.['Value'];
    const reader = h.live.get('R')?.['Value'];
    await h.deploy(stackOf(form, description, 'edited') as never);
    expect({
      named: named.length > 0,
      agree: reader === sent,
      today: String(sent).startsWith(form === 'piece under 4 characters' ? 'de2' : form === 'piece' ? 'deltadelta' : 'ZGVsdG'),
      editedAgrees: h.live.get('R')?.['Value'] === sent,
    }).toEqual({ named: true, agree: true, today: true, editedAgrees: true });
  });
});
