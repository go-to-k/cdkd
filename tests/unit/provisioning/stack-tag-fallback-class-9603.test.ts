/**
 * go-to-k/cdkd#9603: a failed DescribeType lookup answers the tag target a successful one would, for
 * every registry type, and for a type cdkd's snapshot lacks the stack tags a record holds stay.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';

const mockSend = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ cloudFormation: { send: mockSend } }),
}));

import { describeTypeRetryDelays } from '../../../src/provisioning/describe-type.js';
import {
  applyStackTagsToTemplate,
  clearStackTagTargetCache,
  getStackTagTarget,
} from '../../../src/provisioning/stack-tag-targets.js';
import { extractTagSchema } from '../../../scripts/refresh-registry-create-only-paths.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const capture = (name: string): Record<string, unknown> =>
  (
    JSON.parse(
      readFileSync(join(process.cwd(), `tests/fixtures/cfn-registry-${name}.json`), 'utf8')
    ) as { types: Record<string, unknown> }
  ).types;
const TAG_SCHEMAS = capture('tag-schemas');
const TYPES = Object.keys(TAG_SCHEMAS);

const failure = (name: string, message: string, httpStatusCode: number) => (): Promise<never> =>
  Promise.reject(Object.assign(new Error(message), { name, $metadata: { httpStatusCode } }));
const throttled = failure('ThrottlingException', 'Rate exceeded', 400);
const denied = failure('AccessDeniedException', 'not authorized to perform', 403);
const unreachable = (): Promise<never> =>
  Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { name: 'Error' }));
const FAILURES = [
  ['throttled', throttled],
  ['denied', denied],
  ['unreachable', unreachable],
] as const;

beforeEach(() => {
  describeTypeRetryDelays.sleep = async () => {};
  mockSend.mockReset();
  clearStackTagTargetCache();
});
afterEach(() => {
  delete describeTypeRetryDelays.sleep;
});

describe('the bundled tag targets cover the registry', () => {
  it('the capture lists every type the create-only capture lists', () => {
    expect(TYPES.sort()).toEqual(Object.keys(capture('create-only-paths')).sort());
    expect(TYPES.length).toBeGreaterThan(1900);
  });

  it.each(FAILURES)('a %s lookup answers as a live one, for every type', async (_name, fail) => {
    mockSend.mockImplementation(async (command: { input: { TypeName: string } }) => ({
      Schema: JSON.stringify(TAG_SCHEMAS[command.input.TypeName]),
    }));
    const live = new Map(
      await Promise.all(TYPES.map(async (type) => [type, await getStackTagTarget(type)] as const))
    );
    clearStackTagTargetCache();
    mockSend.mockImplementation(fail);
    const differ: string[] = [];
    for (const type of TYPES) {
      const { unread: _unread, ...target } = { unread: undefined, ...(await getStackTagTarget(type)) };
      if (JSON.stringify(target) !== JSON.stringify(live.get(type))) differ.push(type);
    }
    expect(differ).toEqual([]);
    const kinds = [...live.values()].map((target) => target.kind);
    expect(kinds.filter((kind) => kind === 'apply').length).toBeGreaterThan(1000);
    expect(kinds.filter((kind) => kind === 'skip').length).toBeGreaterThan(400);
    expect(kinds.filter((kind) => kind === 'unknown').length).toBeGreaterThan(5);
  });

  it('the capture keeps what decides the answer, through a $ref', () => {
    expect(
      extractTagSchema(
        JSON.stringify({
          typeName: 'AWS::X::Y',
          description: 'dropped',
          tagging: { taggable: true, tagProperty: '/properties/YTags', permissions: ['x:Tag'] },
          createOnlyProperties: ['/properties/Name', '/properties/YTags'],
          properties: { Name: { type: 'string' }, YTags: { $ref: '#/definitions/Tags' } },
          definitions: {
            Tags: { type: 'array', items: { $ref: '#/definitions/Tag' } },
            Tag: {
              type: 'object',
              properties: { Value: { type: 'string' }, Key: { type: 'string' } },
              required: ['Key'],
            },
          },
        })
      )
    ).toEqual({
      tagging: { taggable: true, tagProperty: '/properties/YTags' },
      createOnlyProperties: ['/properties/YTags'],
      properties: {
        YTags: {
          type: 'array',
          items: { type: 'object', properties: { Key: {}, Value: {} }, required: ['Key'] },
        },
      },
    });
  });
});

type Tags = Record<string, string>;
const NEW_TYPE = 'AWS::NotInTheSnapshot::Thing';
const SPELLINGS = ['Tags', 'ThingTags'].flatMap((property) =>
  (['array', 'object'] as const).map((shape) => ({ property, shape }))
);
const RECORDED: Tags[] = [
  {},
  { owner: 'a' },
  { owner: 'a', env: 'dev' },
  { owner: 'a', gone: 'x' },
  { gone: 'x' },
  { mine: '1' },
  { mine: '1', owner: 'a', env: 'dev' },
  { own: 'z', owner: 'a' },
];
const DECLARED: Tags[] = [{}, { mine: '1' }, { mine: '1', owner: 'mine' }];
const STACK: Tags[] = [{ owner: 'a', env: 'dev' }, { owner: 'b' }, { env: 'prod', cost: '1' }, {}];

const spell = (shape: 'array' | 'object', tags: Tags): unknown =>
  shape === 'object' ? tags : Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));
const bag = (property: string, shape: 'array' | 'object', tags: Tags): Record<string, unknown> =>
  Object.keys(tags).length === 0
    ? { Name: 'n' }
    : { Name: 'n', [property]: spell(shape, tags) };
const read = (value: unknown): Tags =>
  Array.isArray(value)
    ? Object.fromEntries(value.map((entry: { Key: string; Value: string }) => [entry.Key, entry.Value]))
    : ((value ?? {}) as Tags);

describe('a type the snapshot lacks keeps the stack tags its record holds', () => {
  const cases = SPELLINGS.flatMap((spelling) =>
    RECORDED.flatMap((recorded) =>
      DECLARED.flatMap((declared) => STACK.map((stack) => ({ ...spelling, recorded, declared, stack })))
    )
  );

  it.each(FAILURES)('%s: every record x template x stack tag case', async (_name, fail) => {
    const seen = { asLive: 0, untouched: 0 };
    for (const { property, shape, recorded, declared, stack } of cases) {
      const template: CloudFormationTemplate = {
        Resources: { R: { Type: NEW_TYPE, Properties: bag(property, shape, declared) } },
      };
      const records = {
        R: { resourceType: NEW_TYPE, properties: bag(property, shape, recorded) },
      };
      mockSend.mockImplementation(fail);
      const warnings: string[] = [];
      const out = await applyStackTagsToTemplate(template, stack, (w) => warnings.push(w), records);
      const got = read(out.Resources['R']!.Properties![property]);
      const label = JSON.stringify({ property, shape, recorded, declared, stack, got });

      clearStackTagTargetCache();
      mockSend.mockResolvedValue({
        Schema: JSON.stringify({
          properties: {
            [property]: {
              type: shape,
              ...(shape === 'array' && { items: { properties: { Key: {}, Value: {} } } }),
            },
          },
          tagging: { taggable: true, tagProperty: `/properties/${property}` },
        }),
      });
      const live = await applyStackTagsToTemplate(template, stack, () => {}, records);
      clearStackTagTargetCache();

      const held = Object.keys(recorded).some((key) => key in stack && !(key in declared));
      if (held) {
        seen.asLive++;
        expect(out, label).toEqual(live);
        expect(warnings, label).toEqual([]);
      } else {
        seen.untouched++;
        expect(out, label).toBe(template);
        expect(warnings.length, label).toBe(Object.keys(stack).length === 0 ? 0 : 1);
      }
      for (const key of Object.keys(recorded)) {
        // Only a tag the user dropped from both the resource and the stack may go.
        expect(key in got, label).toBe(key in declared || key in stack);
      }
    }
    expect(seen.asLive).toBeGreaterThan(50);
    expect(seen.untouched).toBeGreaterThan(50);
  });

  it.each<[string, Record<string, unknown>]>([
    ['no record', {}],
    ['a record of another type', { R: { resourceType: 'AWS::Other::Type', properties: { Tags: { owner: 'a' } } } }],
    ['a map that is not a tag property', { R: { resourceType: NEW_TYPE, properties: { Env: { owner: 'a' } } } }],
    ['a list with other members', { R: { resourceType: NEW_TYPE, properties: { Tags: [{ Key: 'owner', Value: 'a', Extra: 1 }] } } }],
    ['nested values', { R: { resourceType: NEW_TYPE, properties: { Tags: { owner: { a: 1 } } } } }],
  ])('%s is no evidence', async (_name, records) => {
    mockSend.mockImplementation(throttled);
    const template = { Resources: { R: { Type: NEW_TYPE, Properties: {} } } };
    const warn = vi.fn();
    expect(await applyStackTagsToTemplate(template, { owner: 'a' }, warn, records)).toBe(template);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('a live answer is never second-guessed from the record', async () => {
    mockSend.mockResolvedValue({ Schema: JSON.stringify({ tagging: { taggable: false } }) });
    const template = { Resources: { R: { Type: NEW_TYPE, Properties: {} } } };
    const records = { R: { resourceType: NEW_TYPE, properties: { Tags: { owner: 'a' } } } };
    expect(await applyStackTagsToTemplate(template, { owner: 'a' }, () => {}, records)).toBe(template);
  });

  it('a type AWS made taggable after the snapshot keeps its recorded stack tags', async () => {
    const type = TYPES.find((t) => JSON.stringify(TAG_SCHEMAS[t]).includes('"taggable":false'))!;
    mockSend.mockImplementation(throttled);
    const out = await applyStackTagsToTemplate(
      { Resources: { R: { Type: type, Properties: {} } } },
      { owner: 'a' },
      () => {},
      { R: { resourceType: type, properties: { Tags: { owner: 'a' } } } }
    );
    expect(out.Resources['R']!.Properties).toEqual({ Tags: { owner: 'a' } });
  });
});

describe('the warning names the cause of the failed lookup', () => {
  it.each([
    ['throttled', throttled, 'AWS throttled the lookup', 'Grant'],
    ['denied', denied, 'Grant cloudformation:DescribeType', 'throttled'],
    ['unreachable', unreachable, 'Run the command again once', 'Grant'],
  ] as const)('%s', async (_name, fail, says, never) => {
    mockSend.mockImplementation(fail);
    const target = await getStackTagTarget(NEW_TYPE);
    const reason = target.kind === 'unknown' ? target.reason : '';
    expect(reason).toContain(says);
    expect(reason).not.toContain(never);
    expect(reason).toContain('keeps them');
  });
});
