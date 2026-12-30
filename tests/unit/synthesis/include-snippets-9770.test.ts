import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { includeAssetLookup, stageIncludeSnippets } from '../../../src/synthesis/include-snippets.js';

const BUCKET = 'cdk-hnb659fds-assets-${AWS::AccountId}-${AWS::Region}';
const LOCATION = `s3://${BUCKET}/abc.yaml`;

let dir: string;
let manifestPath: string;

function writeManifest(files: Record<string, unknown>): void {
  writeFileSync(manifestPath, JSON.stringify({ version: '1', files, dockerImages: {} }));
}

const file = (path: string, objectKey: string, packaging = 'file', bucketName = BUCKET) => ({
  displayName: 'Spec',
  source: { path, packaging },
  destinations: { d: { bucketName, objectKey } },
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cdkd-include-'));
  manifestPath = join(dir, 'Stack.assets.json');
  writeManifest({
    abc: file('asset.abc.yaml', 'abc.yaml'),
    zipped: file('asset.zipped', 'zipped.zip', 'zip'),
    template: file('Stack.template.json', 'template.json'),
  });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('includeAssetLookup', () => {
  it('finds the local source of a file asset by its s3 location', () => {
    expect(includeAssetLookup([{ assetManifestPath: manifestPath }])(LOCATION)).toBe(
      join(dir, 'asset.abc.yaml')
    );
  });

  it.each([
    ['another bucket', 's3://my-snippets/abc.yaml'],
    ['another key', `s3://${BUCKET}/other.yaml`],
    ['a zip asset', `s3://${BUCKET}/zipped.zip`],
    ["the stack's own template", `s3://${BUCKET}/template.json`],
  ])('leaves %s alone', (_what, location) => {
    expect(includeAssetLookup([{ assetManifestPath: manifestPath }])(location)).toBeUndefined();
  });

  it('takes a source without `packaging` as a file, the default of the manifest schema', () => {
    writeManifest({
      abc: { ...file('x', 'abc.yaml'), source: { path: 'asset.abc.yaml' } },
    });
    expect(includeAssetLookup([{ assetManifestPath: manifestPath }])(LOCATION)).toBe(
      join(dir, 'asset.abc.yaml')
    );
  });

  it('finds an asset another stack of the app owns', () => {
    const user = join(dir, 'User.assets.json');
    writeFileSync(user, JSON.stringify({ version: '1', files: {}, dockerImages: {} }));
    const lookup = includeAssetLookup([
      { assetManifestPath: user },
      { assetManifestPath: manifestPath },
    ]);
    expect(lookup(LOCATION)).toBe(join(dir, 'asset.abc.yaml'));
  });

  it('passes over an asset that a command builds', () => {
    writeManifest({
      built: { ...file('x', 'built.zip'), source: { executable: ['build.sh'] } },
      abc: file('asset.abc.yaml', 'abc.yaml'),
    });
    const lookup = includeAssetLookup([{ assetManifestPath: manifestPath }]);
    expect(lookup(LOCATION)).toBe(join(dir, 'asset.abc.yaml'));
    expect(lookup(`s3://${BUCKET}/built.zip`)).toBeUndefined();
  });

  it('finds nothing without a manifest', () => {
    expect(includeAssetLookup([{}])(LOCATION)).toBeUndefined();
    expect(
      includeAssetLookup([{ assetManifestPath: join(dir, 'none.assets.json') }])(LOCATION)
    ).toBeUndefined();
  });

  it('accepts a Stage asset staged in the app outdir and refuses one outside it', () => {
    const stage = join(dir, 'assembly-Prod');
    mkdirSync(stage);
    manifestPath = join(stage, 'Stack.assets.json');
    writeManifest({
      abc: file('../asset.abc.yaml', 'abc.yaml'),
      evil: file('../../evil.yaml', 'evil.yaml'),
    });
    const lookup = includeAssetLookup([{ assetManifestPath: manifestPath, assetOutdir: dir }]);
    expect(lookup(LOCATION)).toBe(join(dir, 'asset.abc.yaml'));
    expect(() => lookup(`s3://${BUCKET}/evil.yaml`)).toThrow(/evil\.yaml/);
  });
});

describe('stageIncludeSnippets', () => {
  const STAGED = 's3://state/tmp.yaml';
  const lookup = (location: string) => (location === LOCATION ? '/out/asset.abc.yaml' : undefined);
  const include = (location: unknown, name = 'AWS::Include') => ({
    Name: name,
    Parameters: { Location: location },
  });

  // Where CloudFormation accepts a transform, by how CDK may spell the location.
  const places: Record<string, (t: unknown) => Record<string, unknown>> = {
    'the top level': (t) => ({ Transform: t, Resources: {} }),
    'the Metadata of a resource': (t) => ({
      Resources: { A: { Metadata: { Init: { 'Fn::Transform': t } } } },
    }),
    'a top-level list': (t) => ({ Transform: ['AWS::Serverless-2016-10-31', t], Resources: {} }),
    ...Object.fromEntries(
      ['Resources', 'Outputs', 'Mappings', 'Conditions', 'Rules', 'Metadata'].map((section) => [
        section,
        (t: unknown) => ({ [section]: { A: { Properties: [{ Body: { 'Fn::Transform': t } }] } } }),
      ])
    ),
  };
  const spellings: Record<string, unknown> = {
    'a string': LOCATION,
    'Fn::Sub': { 'Fn::Sub': LOCATION },
    'Fn::Sub with variables': {
      'Fn::Sub': ['s3://${B}/${K}', { B: { 'Fn::Sub': BUCKET }, K: 'abc.yaml' }],
    },
    'Fn::Join over the bucket': {
      'Fn::Join': ['', ['s3://', { 'Fn::Sub': BUCKET }, '/abc.yaml']],
    },
    'Fn::Join over Refs': {
      'Fn::Join': [
        '',
        [
          's3://cdk-hnb659fds-assets-',
          { Ref: 'AWS::AccountId' },
          '-',
          { Ref: 'AWS::Region' },
          '/abc.yaml',
        ],
      ],
    },
  };

  for (const [place, at] of Object.entries(places)) {
    for (const [spelling, location] of Object.entries(spellings)) {
      it(`replaces the location in ${place}, written as ${spelling}`, async () => {
        const template = at(include(location));
        const before = structuredClone(template);
        const stage = vi.fn(async () => STAGED);
        const out = await stageIncludeSnippets(template, lookup, stage);
        expect(out).toEqual(at(include(STAGED)));
        expect(stage).toHaveBeenCalledExactlyOnceWith('/out/asset.abc.yaml');
        expect(template).toEqual(before);
      });
    }
  }

  it.each([
    ['another macro', at(include(LOCATION, 'MyMacro'))],
    ['a location that is no asset', at(include('s3://my-snippets/abc.yaml'))],
    ['a location only the deploy knows', at(include({ Ref: 'SnippetParameter' }))],
    [
      'a variable only the deploy knows',
      at(include({ 'Fn::Sub': ['${L}', { L: { 'Fn::GetAtt': ['A', 'Arn'] } }] })),
    ],
  ])('returns the template itself for %s', async (_what, template) => {
    const stage = vi.fn(async () => STAGED);
    expect(await stageIncludeSnippets(template, lookup, stage)).toBe(template);
    expect(stage).not.toHaveBeenCalled();
  });

  it('keeps the location, and tries once, when the snippet cannot be staged', async () => {
    const template = {
      Transform: include(LOCATION),
      Resources: { A: { 'Fn::Transform': include(LOCATION) } },
    };
    const stage = vi.fn(async () => undefined);
    expect(await stageIncludeSnippets(template, lookup, stage)).toBe(template);
    expect(stage).toHaveBeenCalledTimes(1);
  });

  it('stages one snippet once, however often it is included', async () => {
    const stage = vi.fn(async () => STAGED);
    const out = await stageIncludeSnippets(
      {
        Transform: include(LOCATION),
        Resources: { A: { 'Fn::Transform': include({ 'Fn::Sub': LOCATION }) } },
      },
      lookup,
      stage
    );
    expect(out).toEqual({
      Transform: include(STAGED),
      Resources: { A: { 'Fn::Transform': include(STAGED) } },
    });
    expect(stage).toHaveBeenCalledTimes(1);
  });

  function at(t: unknown): Record<string, unknown> {
    return { Resources: { A: { Properties: { Body: { 'Fn::Transform': t } } } } };
  }
});
