import { describe, expect, it } from 'vite-plus/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildSnapshot,
  isNotSupported,
  KNOWN_UPDATE_REQUIRES,
  parsePage,
  structPageSlug,
  typePageSlug,
} from '../../../scripts/refresh-cfn-docs-updates-not-supported.ts';
import {
  candidateKey,
  deriveCandidates,
  docsNotSupportedFrom,
  docsPageSlug,
  docsPageSlugsOfSpec,
  readDocsNotSupportedSnapshot,
} from '../../../scripts/spec-replacement-candidates.ts';
import { loadSpec } from '../../../scripts/gen-getatt-attributes.ts';

// go-to-k/cdkd#8047: the CloudFormation reference's "Updates are not
// supported" category, which `@aws-cdk/aws-service-spec` drops, is a
// spec-replacement candidate source. These pin the capture's parse, the
// page-slug mapping back to the spec, and the derivation that reads it.

/** Two property blocks as the reference renders them (KeyValueStore, 2026-12-11). */
const KVS_PAGE =
  '<h2 id="aws-resource-cloudfront-keyvaluestore-properties">Properties</h2><div class="variablelist"><dl>' +
  '<dt id="cfn-cloudfront-keyvaluestore-comment"><span class="term"><code class="code">Comment</code></span></dt><dd>\n' +
  '<p>A comment.</p>\n<p><em>Required</em>: No</p><p><em>Type</em>: String</p><p><em>Update requires</em>: ' +
  '<a href="https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/using-cfn-updating-stacks-update-behaviors.html#update-no-interrupt">No interruption</a></p></dd>' +
  '<dt id="cfn-cloudfront-keyvaluestore-importsource"><span class="term"><code class="code">ImportSource</code></span></dt><dd>\n' +
  '<p>The import source for the key value store.</p>\n<p><em>Required</em>: No</p><p><em>Type</em>: ' +
  '<a href="./aws-properties-cloudfront-keyvaluestore-importsource.html">ImportSource</a></p>' +
  '<p><em>Update requires</em>: Updates are not supported.</p></dd></dl></div>';

describe('reference "Updates are not supported" capture (go-to-k/cdkd#8047)', () => {
  it('parses each property block and the linked property pages', () => {
    const { updateRequires, links } = parsePage(KVS_PAGE);
    expect([...updateRequires]).toEqual([
      ['Comment', 'No interruption'],
      ['ImportSource', 'Updates are not supported.'],
    ]);
    expect(links).toEqual(['aws-properties-cloudfront-keyvaluestore-importsource']);
    expect(isNotSupported(updateRequires.get('ImportSource')!)).toBe(true);
    expect(isNotSupported(updateRequires.get('Comment')!)).toBe(false);
    expect(isNotSupported('Replacement')).toBe(false);
    // Exact match only: a reworded value is caught by KNOWN_UPDATE_REQUIRES
    // (the refresh fails), never half-matched here.
    expect(isNotSupported('Updates are not supported')).toBe(false);
    expect(KNOWN_UPDATE_REQUIRES.has('Updates are not supported.')).toBe(true);
  });

  it('names pages the way the derivation looks them up', () => {
    expect(typePageSlug('AWS::CloudFront::KeyValueStore')).toBe(
      docsPageSlug('AWS::CloudFront::KeyValueStore', undefined)
    );
    expect(structPageSlug('AWS::DynamoDB::Table', 'GlobalSecondaryIndex')).toBe(
      docsPageSlug('AWS::DynamoDB::Table', 'GlobalSecondaryIndex')
    );
    expect(docsPageSlug('AWS::DynamoDB::Table', 'GlobalSecondaryIndex')).toBe(
      'aws-properties-dynamodb-table-globalsecondaryindex'
    );
  });

  it('writes the pages sorted, each property list sorted', () => {
    const snapshot = buildSnapshot(
      new Map([
        ['b', ['Z', 'A']],
        ['a', ['X']],
      ])
    );
    expect(Object.keys(snapshot.pages)).toEqual(['a', 'b']);
    expect(snapshot.pages.b).toEqual(['A', 'Z']);
  });

  it('derives a candidate from the reference only where schema and spec leave it mutable', () => {
    const resources = [
      {
        cloudFormationType: 'AWS::S::T',
        properties: {
          Plain: { type: { type: 'string' } },
          Docs: { type: { type: 'string' } },
          Both: { type: { type: 'string' }, causesReplacement: 'yes' },
          Fixed: { type: { type: 'string' } },
          Struct: { type: { type: 'ref', reference: { $ref: '1' } } },
          List: { type: { type: 'array', element: { type: 'ref', reference: { $ref: '1' } } } },
        },
      },
    ];
    const defs = new Map([
      ['1', { $id: '1', name: 'Member', properties: { Inner: { type: { type: 'string' } } } }],
    ]);
    const docs = docsNotSupportedFrom(
      new Map([
        ['aws-resource-s-t', new Set(['Docs', 'Both', 'Fixed'])],
        ['aws-properties-s-t-member', new Set(['Inner'])],
      ])
    );
    const out = deriveCandidates(resources, defs, new Map([['AWS::S::T', [['Fixed']]]]), docs);
    expect(out.map((c) => `${candidateKey(c.type, c.path)} ${c.spec}`)).toEqual([
      'AWS::S::T#Both yes',
      'AWS::S::T#Docs not-supported',
      'AWS::S::T#List.*.Inner not-supported',
      'AWS::S::T#Struct.Inner not-supported',
    ]);
    // Without the reference source, only the spec's own candidate remains.
    expect(deriveCandidates(resources, defs, new Map([['AWS::S::T', [['Fixed']]]]))).toHaveLength(1);
  });

  // A captured page the spec's types never map to would drop its candidates
  // silently (a struct the reference names differently from the spec).
  it('every captured page maps to a spec type or struct, and the capture is not empty', () => {
    const snapshot = readDocsNotSupportedSnapshot();
    const { resources, typeDefinitions } = loadSpec();
    const reachable = docsPageSlugsOfSpec(resources, typeDefinitions);
    expect(snapshot.size).toBeGreaterThanOrEqual(20);
    expect(snapshot.get('aws-resource-cloudfront-keyvaluestore')?.has('ImportSource')).toBe(true);
    // Exact: structs reached only through a read-only attribute, which no
    // derivation consults and no template can set.
    expect([...snapshot.keys()].filter((slug) => !reachable.has(slug)).sort()).toEqual([
      'aws-properties-evs-environment-check',
      'aws-properties-evs-environment-secret',
    ]);
  });

  it('the committed capture is what the refresh writes (sorted, no empty page)', () => {
    const raw = JSON.parse(
      readFileSync(join(__dirname, '../../fixtures/cfn-docs-updates-not-supported.json'), 'utf8')
    ) as { pages: Record<string, string[]> };
    const rebuilt = buildSnapshot(new Map(Object.entries(raw.pages)));
    expect(rebuilt.pages).toEqual(raw.pages);
    expect(Object.values(raw.pages).every((names) => names.length > 0)).toBe(true);
  });
});
