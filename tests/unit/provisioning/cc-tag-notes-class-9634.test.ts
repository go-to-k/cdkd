/**
 * go-to-k/cdkd#9634: a Cloud Control type whose tags cdkd changes through the service sends the changed
 * tags alone, so it must note which. The population is the source: every tag client opened there.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { S3Client } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import { CREATE_ONLY_TAG_ROWS } from '../../../src/provisioning/cloud-control/create-only-tag-services.js';
import { OMICS_WORKFLOW_FIELDS } from '../../../src/provisioning/cloud-control/omics-workflow-update.js';
import { SERVICE_TAG_TYPES } from '../../../src/provisioning/cloud-control/service-tag-types.js';
import {
  collectingTagSends, OWN_TAGS, tagsNotSentIn, tagsRemovedIn, type TagSend,
} from '../../../src/provisioning/tag-sends.js';

type Bag = Record<string, unknown>;
type Tags = Record<string, string>;
const DIR = join(import.meta.dirname, '../../../src/provisioning/cloud-control');
const { types: schemas } = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../fixtures/cfn-registry-tag-schemas.json'), 'utf8')
) as { types: Record<string, { properties?: Record<string, { type?: string }> }> };
const isTagWrite = (name: string): boolean => /Tag\w*Command$/i.test(name) && !/^(List|Get|Describe)/.test(name);

/** Takes dropped tags out after Cloud Control sent every kept one, so it leaves no changed tag alone. */
const ONLY_REMOVES = 'tag-entry-removals.ts';

/** `file client` of each import of a tag write, and the tag writes no such import explains. */
function tagClients(): { found: string[]; unexplained: string[] } {
  const [found, unexplained]: [string[], string[]] = [[], []];
  for (const entry of readdirSync(DIR, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
    const file = relative(DIR, join(entry.parentPath, entry.name));
    if (file === ONLY_REMOVES) continue;
    const text = readFileSync(join(DIR, file), 'utf8');
    const imported = new Set<string>();
    for (const [, dynamic, fixed] of text.matchAll(
      /(?:const \{([^}]*)\}\s*=\s*await import\(|import \{([^}]*)\} from )\s*'@aws-sdk\/client-/g
    )) {
      const names = (dynamic ?? fixed ?? '').split(',').map((name) => name.trim());
      if (!names.some(isTagWrite)) continue;
      names.filter(isTagWrite).forEach((name) => imported.add(name));
      found.push(...names.filter((name) => name.endsWith('Client')).map((client) => `${file} ${client}`));
    }
    for (const [, name] of text.matchAll(/\bnew (\w+)\(/g)) {
      if (isTagWrite(name!) && !imported.has(name!)) unexplained.push(`${file} ${name}`);
    }
  }
  return { found: found.sort(), unexplained };
}

const SEGMENT = 'AWS::CustomerProfiles::SegmentDefinition';
const createOnly = CREATE_ONLY_TAG_ROWS.map(([type]) => type);
/** The types each file sends tags for. */
const CASES: Record<string, string[]> = {
  'create-only-tag-services.ts': createOnly,
  'omics-workflow-update.ts': [...OMICS_WORKFLOW_FIELDS.keys()],
  'segment-tags.ts': [SEGMENT],
  'service-tag-types.ts': [...SERVICE_TAG_TYPES.keys()].filter((type) => !createOnly.includes(type)),
};
/** Tags inside a write-only property: no read follows that a note could explain. */
const WRITE_ONLY_TAGS = ['deployment-stage.ts APIGatewayClient'];
const cases = Object.entries(CASES).flatMap(([file, types]) => types.map((type) => ({ file, type })));

const FROM: Tags = { color: 'red', team: 'core', old: 'o' };
const TO: Tags = { color: 'blue', team: 'core' };
const ARN = 'arn:aws:service:us-east-1:123456789012:thing/1';
const list = (tags: Tags): Bag[] => Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));
const spell = (type: string, tags: Tags): unknown =>
  schemas[type]?.properties?.['Tags']?.type === 'object' ? tags : list(tags);

/** What Cloud Control reads, but for the tags. */
function modelOf(type: string): { id: string; model: Bag } {
  if (type === SEGMENT) {
    const Dimensions = [{ ProfileAttributes: {}, CalculatedAttributes: {} }];
    const names = { DomainName: 'd', SegmentDefinitionName: 's', SegmentDefinitionArn: ARN };
    return { id: 'd|s', model: { ...names, SegmentGroups: { Groups: [{ Dimensions }] } } };
  }
  if (type === 'AWS::Omics::Workflow') return { id: 'w', model: { Id: 'w', Arn: ARN } };
  if (type === 'AWS::Omics::WorkflowVersion') {
    return { id: ARN, model: { Arn: ARN, WorkflowId: 'w', VersionName: 'v' } };
  }
  const read: string[] = [];
  SERVICE_TAG_TYPES.get(type)?.arn?.(new Proxy({}, { get: (_, name) => read.push(String(name)) }));
  return { id: ARN, model: Object.fromEntries(read.map((name) => [name, ARN])) };
}

let type = '';
let live: Tags = {};
const sent: { client: string; name: string; text: string }[] = [];
const reached = new Set<string>();
const base = Object.getPrototypeOf(S3Client.prototype) as { send: unknown };
const realSend = base.send;

function answer(client: string, name: string, input: Bag): Bag {
  if (name === 'GetResourceCommand') {
    const { id, model } = modelOf(type);
    const Properties = JSON.stringify({ ...model, Tags: spell(type, live) });
    return { ResourceDescription: { Identifier: id, Properties } };
  }
  if (name === 'ListTagsForResourceCommand') return { Tags: client === 'DetectiveClient' ? live : list(live) };
  if (!isTagWrite(name)) throw Object.assign(new Error(`${name} denied`), { name: 'AccessDeniedException' });
  sent.push({ client, name, text: JSON.stringify(input) });
  const set = input['tags'] ?? input['Tags'] ?? {};
  for (const [key, value] of Array.isArray(set)
    ? (set as Tags[]).map((tag) => [tag['Key'] ?? tag['key']!, tag['Value'] ?? tag['value']!] as const)
    : Object.entries(set as Tags)) live[key] = value;
  for (const key of (input['tagKeys'] ?? input['TagKeys'] ?? []) as string[]) delete live[key];
  return {};
}

beforeAll(() => {
  vi.stubEnv('AWS_REGION', 'us-east-1');
  base.send = async function (this: object, command: { input: Bag; constructor: { name: string } }) {
    return Promise.resolve(answer(this.constructor.name, command.constructor.name, command.input));
  };
});
afterAll(() => {
  base.send = realSend;
  vi.unstubAllEnvs();
});
beforeEach(() => {
  sent.length = 0;
  live = { ...FROM };
});

describe('a Cloud Control type tagged through its service', () => {
  it.each(cases)('$type notes the tags it left alone', async (row) => {
    type = row.type;
    const { id, model } = modelOf(type);
    const provider = new CloudControlProvider();
    provider.sleep = () => Promise.resolve();
    const sends: TagSend[] = [];
    const [to, from] = [TO, FROM].map((tags) => ({ ...model, Tags: spell(type, tags) }));
    await collectingTagSends(sends, () =>
      provider.update('R', id, type, to!, from!, { changedProperties: new Set(['Tags']) } as never)
    );
    for (const { client } of sent) reached.add(`${row.file} ${client}`);
    const text = sent.map((call) => call.text).join();
    expect([text.includes('blue'), text.includes('old'), text.includes('core')]).toEqual([true, true, false]);
    expect(live).toEqual(TO);
    expect(tagsNotSentIn(sends, OWN_TAGS, new Map(Object.entries(TO)))).toEqual(new Set(['team']));
    expect(tagsRemovedIn(sends, OWN_TAGS, new Set(Object.keys(TO)))).toEqual(new Set(['old']));
  });

  it('covers every tag client the source opens', () => {
    const { found, unexplained } = tagClients();
    expect(unexplained).toEqual([]);
    expect(found.length).toBeGreaterThan(8);
    expect([...reached, ...WRITE_ONLY_TAGS].sort()).toEqual([...new Set(found)]);
  });
});
