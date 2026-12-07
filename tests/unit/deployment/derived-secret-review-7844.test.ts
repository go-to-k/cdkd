/**
 * go-to-k/cdkd#7844 review round 1: the derived-secret arms mask what a secret
 * produced and nothing a public value spells.
 *
 * - A: a value derived from a secret is a persist needle only as the WHOLE
 *   value a template position holds, only where it carries the secret's text,
 *   and never where the template spells it; public siblings (a JSON key, a
 *   word, an AZ-like or CIDR value another call produced) stay as resolved.
 * - B: pieces under the needle floor in a readback list AWS reordered are
 *   masked by the list arm alone.
 * - D: the cross-stack read-name refusal reads only the values a name can
 *   carry (a selected `Fn::If` branch, never a public-domain lookup's key).
 * - I: a pass that consumed no secret walks nothing.
 *
 * The real resolver and the real create-path scrub.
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
  SECRET_MASK,
} from '../../../src/deployment/secret-redaction.js';
import { markWrittenFromDeployedTemplate } from '../../../src/deployment/masked-property-fingerprints.js';
import {
  derivesTransformedSecret,
  flattenDerivedSecretText,
  recordDerivedSecretText,
} from '../../../src/deployment/secret-redaction/derived-secret-leaves.js';
import { derivedSecretTextOf } from '../../../src/deployment/secret-redaction/consumed-references.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import { secretNameNeedlesOf } from '../../../src/deployment/secret-name-needles.js';

const JSON_SECRET = '{"username":"admin","password":"hunter22zz"}';
const SHORT_SECRET = 'k7-m3';
const CIDR_SECRET = '10.0.0.0/16-PZ7Q2K9W';

vi.mock('../../../src/utils/aws-clients.js', () => {
  const values: Record<string, string> = {
    'json-7844': '{"username":"admin","password":"hunter22zz"}',
    'short-7844': 'k7-m3',
    'cidr-7844': '10.0.0.0/16-PZ7Q2K9W',
  };
  const clients = {
    sts: { send: async () => ({ Account: '123456789012' }) },
    secretsManager: {
      send: async (command: { input?: { SecretId?: string } }) => {
        const id = command.input?.SecretId ?? '';
        return {
          SecretString: values[id],
          ARN: `arn:aws:secretsmanager:us-east-1:123456789012:secret:${id}-AbCdEf`,
        };
      },
    },
  };
  return { getAwsClients: () => clients };
});

const JSON_REF = '{{resolve:secretsmanager:json-7844}}';
const SHORT_REF = '{{resolve:secretsmanager:short-7844}}';
const CIDR_REF = '{{resolve:secretsmanager:cidr-7844}}';

interface Scrubbed {
  properties: Record<string, unknown>;
  attributes?: Record<string, unknown>;
  observedProperties?: Record<string, unknown>;
}

/**
 * Resolve `properties` in a template that holds them, then scrub a record whose
 * attributes ECHO the resolved properties (an SSM parameter's `Value`) and
 * whose readback is `observed(resolved)`.
 */
async function scrubbed(
  properties: Record<string, unknown>,
  observed?: (resolved: Record<string, unknown>) => Record<string, unknown>
): Promise<{ resolved: Record<string, unknown>; out: Scrubbed }> {
  const template = {
    Resources: { R: { Type: 'AWS::SSM::Parameter', Properties: properties } },
  } as unknown as CloudFormationTemplate;
  const ctx: ResolverContext = {
    template,
    resources: {},
    parameters: {},
    recordedSecretValues: new Map(),
    secretNameNeedles: () => undefined,
  };
  const resolved = (await new IntrinsicFunctionResolver('us-east-1').resolve(
    properties,
    ctx
  )) as Record<string, unknown>;
  const written = markWrittenFromDeployedTemplate(markSameGenerationBag(structuredClone(resolved)));
  const record = {
    physicalId: 'phys',
    resourceType: 'AWS::SSM::Parameter',
    properties: written,
    attributes: structuredClone(resolved),
    ...(observed && { observedProperties: observed(structuredClone(resolved)) }),
  };
  const out = scrubResourceRecord(record, ctx.recordedSecretValues!, properties, undefined, {
    properties: redactionClaimOf(record.properties),
    observed: 'unproven',
  }) as Scrubbed;
  return { resolved, out };
}

const piece = (ref: string, delimiter: string, i: number): unknown => ({
  'Fn::Select': [i, { 'Fn::Split': [delimiter, ref] }],
});

describe('A: only secret text is a persist needle (go-to-k/cdkd#7844 review)', () => {
  it("the reviewer's probe: a password split out of a JSON secret masks no public sibling", async () => {
    const { resolved, out } = await scrubbed({
      Pw: piece(JSON_REF, '"', 7),
      Desc: 'admin user, username lookup',
      Name: '/app/password-rotation',
    });
    expect(resolved['Pw']).toBe('hunter22zz');
    expect(out.properties).toEqual({
      Pw: SECRET_MASK,
      Desc: 'admin user, username lookup',
      Name: '/app/password-rotation',
    });
    // The echo of the password is masked; the public echoes are not.
    expect(out.attributes).toEqual(out.properties);
  });

  it('a sibling the template spells is no needle, even equal to a split-out piece (kills: drop the literal check)', async () => {
    const { out } = await scrubbed({ Parts: { 'Fn::Split': ['"', JSON_REF] }, User: 'admin' });
    expect(out.properties['Parts']).toBe(SECRET_MASK);
    expect(out.properties['User']).toBe('admin');
    expect(out.attributes!['User']).toBe('admin');
    // The password piece's echo is still masked.
    expect(JSON.stringify(out.attributes)).not.toContain('hunter22zz');
  });

  it('a public-domain call over a piece registers nothing (kills: Fn::Cidr / Fn::GetAZs / Fn::FindInMap as secret text)', async () => {
    const { resolved, out } = await scrubbed({
      Subnet: { 'Fn::Select': [0, { 'Fn::Cidr': [piece(CIDR_REF, '-', 0), 2, 8] }] },
      Public: { 'Fn::Select': [0, { 'Fn::Cidr': ['10.0.0.0/16', 2, 8] }] },
    });
    expect(resolved['Subnet']).toBe(resolved['Public']);
    expect(out.properties['Subnet']).toBe(SECRET_MASK);
    expect(out.properties['Public']).toBe(resolved['Public']);
    expect(out.attributes!['Public']).toBe(resolved['Public']);
  });

  it('a list element that carries no secret text is no needle (kills: every element a needle)', async () => {
    const { resolved, out } = await scrubbed({
      Parts: {
        'Fn::Split': [
          '|',
          { 'Fn::Join': ['|', [{ 'Fn::Select': [0, { 'Fn::Cidr': ['10.0.0.0/16', 2, 8] }] }, JSON_REF]] },
        ],
      },
      Public: { 'Fn::Select': [0, { 'Fn::Cidr': ['10.0.0.0/16', 2, 8] }] },
    });
    expect(out.properties['Parts']).toBe(SECRET_MASK);
    expect(out.properties['Public']).toBe(resolved['Public']);
    expect(out.attributes!['Public']).toBe(resolved['Public']);
    expect(JSON.stringify(out.attributes)).not.toContain('hunter22zz');
  });

  it('a piece of a reference CDK ASSEMBLES with Fn::Join is masked, echo included (the integ shape)', async () => {
    // `secret.secretValue` renders the token as a join over the secret's Ref;
    // the token is no template string, so only the join's own stamp says it.
    const assembled = { 'Fn::Join': ['', ['{{resolve:secretsmanager:', 'json-7844', '}}']] };
    const { out } = await scrubbed({
      Piece: { 'Fn::Select': [7, { 'Fn::Split': ['"', assembled] }] },
      Rejoined: { 'Fn::Join': [':', { 'Fn::Split': ['"', assembled] }] },
    });
    expect(out.properties).toEqual({ Piece: SECRET_MASK, Rejoined: SECRET_MASK });
    expect(JSON.stringify(out.attributes)).not.toContain('hunter22zz');
  });

  it('a derived list persists as ONE mask: no piece count (review item E)', async () => {
    const { out } = await scrubbed({ Parts: { 'Fn::Split': ['"', JSON_REF] } });
    expect(out.properties['Parts']).toBe(SECRET_MASK);
  });
});

describe('B: short pieces in a readback list AWS reordered (go-to-k/cdkd#7844 review)', () => {
  it('are masked by the unpaired-list arm', async () => {
    const { resolved, out } = await scrubbed(
      { Short: [piece(SHORT_REF, '-', 0), piece(SHORT_REF, '-', 1), 'x'] },
      (r) => ({ Short: [...(r['Short'] as unknown[])].reverse() })
    );
    expect(resolved['Short']).toEqual(['k7', 'm3', 'x']);
    const observed = JSON.stringify(out.observedProperties);
    expect(observed).not.toContain('k7');
    expect(observed).not.toContain('m3');
    expect(SHORT_SECRET.length).toBeGreaterThan(3);
  });

  it('are masked in a keyed list where the readback carries an element no key pairs', async () => {
    const { out } = await scrubbed(
      { Tags: [{ Key: 'k1', Value: piece(SHORT_REF, '-', 0) }] },
      () => ({
        Tags: [
          { Key: 'k1', Value: 'k7' },
          { Key: 'aws:echo', Value: 'm3' },
        ],
      })
    );
    const observed = JSON.stringify(out.observedProperties);
    expect(observed).not.toContain('"k7"');
    expect(observed).not.toContain('"m3"');
  });
});

describe('D: the cross-stack read-name refusal (go-to-k/cdkd#7844 review)', () => {
  const context = (conditions?: Record<string, boolean>): ResolverContext =>
    ({
      template: {
        Parameters: { Np: { Type: 'String', NoEcho: true } },
        Mappings: { Map: { 'np-value-7844': { k: 'mapped-export' } } },
        Resources: {},
      } as unknown as CloudFormationTemplate,
      resources: {},
      parameters: { Np: 'np-value-7844' },
      recordedSecretValues: new Map(),
      secretNameNeedles: () => undefined,
      ...(conditions && { conditions }),
    }) as ResolverContext;
  const refusal = async (name: unknown, conditions?: Record<string, boolean>): Promise<string> => {
    try {
      await new IntrinsicFunctionResolver('us-east-1').resolve(
        { 'Fn::ImportValue': name },
        context(conditions)
      );
      return 'resolved';
    } catch (error) {
      return (error as Error).message;
    }
  };
  const REFUSED = /derived from a secret/;

  it('refuses a name reading a NoEcho parameter or a split piece', async () => {
    expect(await refusal({ 'Fn::Join': ['', ['x-', { Ref: 'Np' }]] })).toMatch(REFUSED);
    expect(await refusal({ 'Fn::Sub': 'x-${Np}' })).toMatch(REFUSED);
    expect(await refusal(piece(JSON_REF, '"', 3))).toMatch(REFUSED);
  });

  it('does not refuse a branch the verdict did not select, or a public-domain lookup over the value', async () => {
    expect(
      await refusal({ 'Fn::If': ['UseNp', { Ref: 'Np' }, 'plain-export'] }, { UseNp: false })
    ).not.toMatch(REFUSED);
    expect(await refusal({ 'Fn::FindInMap': ['Map', { Ref: 'Np' }, 'k'] })).not.toMatch(REFUSED);
  });

  it('still refuses the selected branch, and an unknown verdict reads both', async () => {
    expect(
      await refusal({ 'Fn::If': ['UseNp', { Ref: 'Np' }, 'plain-export'] }, { UseNp: true })
    ).toMatch(REFUSED);
    expect(await refusal({ 'Fn::If': ['UseNp', { Ref: 'Np' }, 'plain-export'] })).toMatch(REFUSED);
  });
});

describe('I: a pass that consumed no secret walks nothing (go-to-k/cdkd#7844 review)', () => {
  const untouchable = new Proxy(
    {},
    {
      ownKeys() {
        throw new Error('walked');
      },
      get() {
        throw new Error('walked');
      },
    }
  );
  it('derivesTransformedSecret and the last persist pass return before reading the value', () => {
    expect(derivesTransformedSecret(untouchable, new Map())).toBe(false);
    expect(flattenDerivedSecretText(untouchable, new Map())).toBe(untouchable);
  });

  it('a NoEcho parameter declared but not read by the value records nothing and never reads the result', () => {
    const bag = new Map<string, string>();
    recordDerivedSecretText(
      { 'Fn::Split': ['-', 'plain-a-b'] },
      untouchable,
      bag,
      true,
      () => new Map([['Np', ['np-value-7844']]])
    );
    expect(derivedSecretTextOf(bag).size).toBe(0);
  });
});

describe('H: a resource NAMED from a split piece prints its id masked (go-to-k/cdkd#7844 review)', () => {
  const PIECE_NAME = 'hunter22zz';
  const queueUrl = `https://sqs.us-east-1.amazonaws.com/123456789012/${PIECE_NAME}`;

  it('during the deploy that resolved it (the piece is a log-only needle of its bag)', async () => {
    const bag = new Map<string, string>();
    const resolved = (await new IntrinsicFunctionResolver('us-east-1').resolve(
      { QueueName: piece(JSON_REF, '"', 7) },
      {
        template: { Resources: {} } as unknown as CloudFormationTemplate,
        resources: {},
        parameters: {},
        recordedSecretValues: bag,
        secretNameNeedles: () => undefined,
      } as ResolverContext
    )) as Record<string, unknown>;
    expect(resolved['QueueName']).toBe(PIECE_NAME);
    const needles = secretNameNeedlesOf(
      'Q',
      { resourceType: 'AWS::SQS::Queue', physicalId: queueUrl, properties: resolved },
      bag
    );
    expect([...(needles ?? [])].some((n) => n.includes(PIECE_NAME))).toBe(true);
  });

  it('from state, where the name persists as the mask', () => {
    const needles = secretNameNeedlesOf(
      'Q',
      {
        resourceType: 'AWS::SQS::Queue',
        physicalId: queueUrl,
        properties: { QueueName: SECRET_MASK },
      },
      new Map()
    );
    expect([...(needles ?? [])].some((n) => n.includes(PIECE_NAME))).toBe(true);
  });
});
