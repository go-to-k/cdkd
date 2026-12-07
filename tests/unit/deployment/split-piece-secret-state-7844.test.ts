/**
 * go-to-k/cdkd#7844: a property that TRANSFORMS a `{{resolve:...}}` secret
 * (an `Fn::Split` piece, the whole split list, a `Fn::Join` / `Fn::Sub` over
 * a piece, `Fn::Base64` over it) persisted the derived plaintext in state:
 * redaction matched the resolved secret by VALUE, and no needle spells a
 * piece. The real resolver and the real create-path scrub, per shape.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import {
  scrubResourceRecord,
  markSameGenerationBag,
  redactionClaimOf,
} from '../../../src/deployment/secret-redaction.js';
import { markWrittenFromDeployedTemplate } from '../../../src/deployment/masked-property-fingerprints.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

const SECRET = 'pieceonevalue7844-piecetwovalue7844';
const REF = '{{resolve:secretsmanager:split-probe-7844}}';

vi.mock('../../../src/utils/aws-clients.js', () => {
  const clients = {
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async () => ({
        SecretString: 'pieceonevalue7844-piecetwovalue7844',
        ARN: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:split-probe-7844-AbCdEf',
      }),
    },
  };
  return { getAwsClients: () => clients };
});

const piece = (i: number): unknown => ({ 'Fn::Select': [i, { 'Fn::Split': ['-', REF] }] });

const SHAPES: Record<string, unknown> = {
  Piece0: piece(0),
  Piece1: piece(1),
  JoinedPiece: { 'Fn::Join': [':', ['prefix', piece(0)]] },
  SubPiece: { 'Fn::Sub': ['host=${P}', { P: piece(1) }] },
  WholeList: { 'Fn::Split': ['-', REF] },
  Base64Whole: { 'Fn::Base64': REF },
  Base64Piece: { 'Fn::Base64': piece(0) },
  JoinWholeAndPiece: { 'Fn::Join': ['/', [REF, piece(1)]] },
  NestedJoinInSub: {
    'Fn::Sub': ['a=${A};b=${B}', { A: { 'Fn::Join': ['', ['x', piece(0)]] }, B: 'plain' }],
  },
  SelectOfJoinedList: {
    'Fn::Select': [0, { 'Fn::Split': [':', { 'Fn::Join': [':', [piece(1), 'tail']] }] }],
  },
  Nested: { Inner: piece(0) },
  ListOfPieces: [piece(0), 'literal', piece(1)],
};

function floorRuns(text: string): string[] {
  const out: string[] = [];
  for (let i = 0; i + 4 <= text.length; i++) out.push(text.slice(i, i + 4));
  return out;
}

/** Every string leaf, plus its base64 decoding where it decodes to printable text. */
function persistedTexts(value: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === 'string') {
      out.push(v);
      if (/^[A-Za-z0-9+/]+={0,2}$/.test(v) && v.length % 4 === 0) {
        out.push(Buffer.from(v, 'base64').toString('latin1'));
      }
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v !== null && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(value);
  return out;
}

async function scrubbedFor(properties: Record<string, unknown>): Promise<unknown> {
  const ctx: ResolverContext = {
    template: { Resources: {} } as unknown as CloudFormationTemplate,
    resources: {},
    parameters: {},
    recordedSecretValues: new Map(),
    secretNameNeedles: () => undefined,
  };
  const resolved = (await new IntrinsicFunctionResolver('us-east-1').resolve(properties, ctx)) as Record<
    string,
    unknown
  >;
  const written = markWrittenFromDeployedTemplate(markSameGenerationBag(resolved));
  const record = { physicalId: 'phys', resourceType: 'AWS::SSM::Parameter', properties: written };
  return scrubResourceRecord(record, ctx.recordedSecretValues!, properties, undefined, {
    properties: redactionClaimOf(record.properties),
    observed: 'unproven',
  }).properties;
}

describe('a transformed dynamic-reference secret is never persisted (#7844)', () => {
  const runs = floorRuns(SECRET.replaceAll('-', ''));
  for (const [name, shape] of Object.entries(SHAPES)) {
    it(`${name}: no four-character run of the secret in the scrubbed properties`, async () => {
      const persisted = await scrubbedFor({ [name]: shape, Desc: 'plain-text' });
      const texts = persistedTexts(persisted);
      const leaked = runs.filter((run) => texts.some((t) => t.includes(run)));
      expect(leaked, JSON.stringify(persisted)).toEqual([]);
      // A plain sibling stays as resolved.
      expect((persisted as Record<string, unknown>)['Desc']).toBe('plain-text');
    });
  }

  it('a whole reference still persists as its token', async () => {
    const persisted = (await scrubbedFor({ Whole: REF })) as Record<string, unknown>;
    expect(persisted['Whole']).toBe(REF);
  });
});
