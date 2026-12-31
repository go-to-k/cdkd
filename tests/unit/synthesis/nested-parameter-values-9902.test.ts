import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { expandNestedTemplateMacros } from '../../../src/synthesis/nested-macro-expansion.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdkd-9902-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const row = (asset: string, Parameters: Record<string, unknown>) => ({
  Type: 'AWS::CloudFormation::Stack',
  Properties: { Parameters },
  Metadata: { 'aws:asset:path': asset },
});

function write(name: string, template: unknown): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(template));
  return file;
}

async function valuesSeen(
  root: { Parameters?: unknown; Resources: Record<string, unknown> },
  nestedTemplates: Record<string, string>
): Promise<Record<string, Record<string, string>>> {
  const seen: Record<string, Record<string, string>> = {};
  await expandNestedTemplateMacros({ template: root, nestedTemplates }, async (t, p, _passed, values) => {
    seen[path.basename(p)] = Object.fromEntries(values);
    const { Transform: _t, ...rest } = t as unknown as Record<string, unknown>;
    return rest as never;
  });
  return seen;
}

const MACRO = { Transform: 'AWS::LanguageExtensions', Resources: {} };

describe('the parameter values a nested expansion may rely on', () => {
  it('knows literals and what they build, and nothing the deploy or a secret decides', async () => {
    const child = write('c.json', MACRO);
    const root = {
      Parameters: {
        Zones: { Type: 'CommaDelimitedList', Default: 'a,b' },
        Pw: { Type: 'String', NoEcho: true, Default: 'hunter22' },
        Ami: { Type: 'AWS::SSM::Parameter::Value<String>', Default: '/ami' },
        Bare: { Type: 'String' },
      },
      Resources: {
        Row: row('c.json', {
          Lit: 'x',
          Num: 3,
          Zones: { Ref: 'Zones' },
          Joined: { 'Fn::Join': [',', ['p', { Ref: 'Zones' }]] },
          Pw: { Ref: 'Pw' },
          Ami: { Ref: 'Ami' },
          Bare: { Ref: 'Bare' },
          Arn: { 'Fn::GetAtt': ['Q', 'Arn'] },
          JoinedArn: { 'Fn::Join': [',', ['p', { Ref: 'Q' }]] },
          Secret: '{{resolve:secretsmanager:s}}',
        }),
      },
    };
    expect(await valuesSeen(root, { Row: child })).toEqual({
      'c.json': { Lit: 'x', Num: '3', Zones: 'a,b', Joined: 'p,a,b' },
    });
  });

  it('binds a value as CloudFormation does before anything reads it', async () => {
    const child = write('c.json', MACRO);
    const root = {
      Parameters: {
        Env: { Type: 'String', Default: ' prod ' },
        Zones: { Type: 'CommaDelimitedList', Default: 'a, b' },
        One: { Type: 'Number', Default: 1 },
        Odd: { Type: 'Number', Default: '1.0' },
      },
      Resources: {
        Row: row('c.json', {
          Name: { 'Fn::Join': ['-', ['app', { Ref: 'Env' }, 'east']] },
          Lit: ' x\n',
          Zones: { Ref: 'Zones' },
          One: { Ref: 'One' },
          Odd: { Ref: 'Odd' },
        }),
      },
    };
    expect(await valuesSeen(root, { Row: child })).toEqual({
      'c.json': { Name: 'app-prod-east', Lit: 'x', Zones: 'a,b', One: '1' },
    });
  });

  it('keeps what each stack expanded when two stacks share a template', async () => {
    const child = write('shared.json', MACRO);
    const expandFor = async (stage: string): Promise<string> => {
      const nestedTemplates = { Row: child };
      const template = { Resources: { Row: row('shared.json', { Stage: stage }) } };
      await expandNestedTemplateMacros({ template, nestedTemplates }, async (_t, _p, _passed, values) =>
        ({ Resources: {}, Description: values.get('Stage') }) as never
      );
      return nestedTemplates.Row;
    };
    const prod = await expandFor('prod');
    const dev = await expandFor('dev');
    const again = await expandFor('prod');
    const stage = (file: string) => (JSON.parse(fs.readFileSync(file, 'utf-8')) as { Description: string }).Description;
    expect([prod, dev, again].map(stage)).toEqual(['prod', 'dev', 'prod']);
    expect(again).toBe(prod);
  });

  it('carries a value through a child, and drops a Default its parent replaces', async () => {
    write('grand.json', MACRO);
    const child = write('c.json', {
      Parameters: {
        Stage: { Type: 'String', Default: 'dev' },
        Arn: { Type: 'String', Default: 'none' },
        Own: { Type: 'String', Default: 'own' },
      },
      Resources: {
        G: row('grand.json', { S: { Ref: 'Stage' }, A: { Ref: 'Arn' }, O: { Ref: 'Own' } }),
      },
    });
    const root = { Resources: { Row: row('c.json', { Stage: 'prod', Arn: { Ref: 'Q' } }) } };
    expect(await valuesSeen(root, { Row: child })).toEqual({ 'grand.json': { S: 'prod', O: 'own' } });
  });

  it('hears every parent of a shared template before expanding it', async () => {
    write('grand.json', MACRO);
    const parent = (Zones: string) => ({ Resources: { G: row('grand.json', { Zones, T: 'same' }) } });
    const [a, b] = [write('a.json', parent('a')), write('b.json', parent('a,b'))];
    const root = { Resources: { A: row('a.json', {}), B: row('b.json', {}) } };
    const nested = { A: a, B: b };
    expect(await valuesSeen(root, nested)).toEqual({ 'grand.json': { T: 'same' } });
    for (const file of Object.values(nested)) {
      const written = JSON.parse(fs.readFileSync(file, 'utf-8')) as ReturnType<typeof parent>;
      expect(written.Resources.G.Metadata['aws:asset:path']).toMatch(/^grand\..+\.json$/);
    }
  });

  it('waits for a parent whose row its own transform writes', async () => {
    write('grand.json', MACRO);
    const looped = { ...MACRO, Resources: { 'Fn::ForEach::L': ['N', ['x'], { 'G${N}': row('grand.json', { Zones: 'a,b' }) }] } };
    const a = write('a.json', { Resources: { G: row('grand.json', { Zones: 'a' }) } });
    const b = write('b.json', looped);
    const seen: Record<string, unknown> = {};
    await expandNestedTemplateMacros(
      { template: { Resources: { A: row('a.json', {}), B: row('b.json', {}) } }, nestedTemplates: { A: a, B: b } },
      async (_t, p, _passed, values) => {
        seen[path.basename(p)] = Object.fromEntries(values);
        const Resources = path.basename(p) === 'b.json' ? { Gx: row('grand.json', { Zones: 'a,b' }) } : {};
        return { Resources } as never;
      }
    );
    expect(seen).toEqual({ 'b.json': {}, 'grand.json': {} });
  });

  it('knows only what two rows of one template agree on', async () => {
    const child = write('c.json', MACRO);
    const root = {
      Resources: { A: row('c.json', { S: 'x', T: 'same' }), B: row('c.json', { S: 'y', T: 'same' }) },
    };
    expect(await valuesSeen(root, { A: child, B: child })).toEqual({ 'c.json': { T: 'same' } });
  });
});
