/**
 * go-to-k/cdkd#7847: two arms that masked PUBLIC values by value now ask the
 * provenance first.
 *
 * - `Fn::Base64`'s position twin (#3119) is keyed by value, so an encoding of
 *   template text equal to a piece a write of the pass masked was persisted
 *   as `***`. An input composed only of template text no longer takes it; any
 *   input reading a value source still does.
 * - The `NoEcho` attribute declaration skips an attribute equal to the
 *   unmasked public property of its name as the record persists it.
 *
 * The engine-level cases and the NoPublicMask property are in
 * `derived-secret-state-pbt.test.ts`.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import {
  composedOfTemplateText,
  echoesPublicProperty,
  fixedByTemplateText,
} from '../../../src/deployment/secret-redaction/public-provenance.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState } from '../../../src/types/state.js';
import { maskUnmovedRedactionMasks } from '../../../src/analyzer/diff-calculator/redaction-masks.js';
import { maskedPropertyFingerprint } from '../../../src/deployment/masked-property-fingerprints.js';
import {
  DISPATCH_ORDER,
  dispatchedIntrinsicKeyOf,
} from '../../../src/deployment/secret-redaction/dispatched-intrinsic.js';
import { dispatchedIntrinsics } from './_credential-log-harness.js';
import { derivedSecretTextOf } from '../../../src/deployment/secret-redaction/consumed-references.js';

vi.mock('../../../src/utils/aws-clients.js', () => {
  const values: Record<string, string> = {
    'json-7847': '{"username":"admin","password":"hunter22zz"}',
    'tiny-7847': 'q9z',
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

const JSON_REF = '{{resolve:secretsmanager:json-7847}}';
const TINY_REF = '{{resolve:secretsmanager:tiny-7847}}';
const b64 = (text: string): string => Buffer.from(text).toString('base64');

function contextFor(): ResolverContext & { recordedSecretValues: Map<string, string> } {
  const template = {
    Parameters: { Plain: { Type: 'String' } },
    Resources: { Src: { Type: 'AWS::SSM::Parameter', Properties: {} } },
  } as unknown as CloudFormationTemplate;
  return {
    template,
    resources: {
      Src: {
        physicalId: 'src',
        resourceType: 'AWS::SSM::Parameter',
        properties: {},
        attributes: { Value: 'admin' },
      },
    } as never,
    parameters: { Plain: 'admin' },
    recordedSecretValues: new Map(),
    secretNameNeedles: () => undefined,
  };
}

/** Resolve `{ 'Fn::Base64': operand }` after a write that masks the pieces of a JSON secret. */
async function encodeAfterSplit(
  operand: unknown
): Promise<{ encoded: unknown; bag: Map<string, string> }> {
  const resolver = new IntrinsicFunctionResolver('us-east-1');
  const ctx = contextFor();
  await resolver.resolve({ 'Fn::Split': ['"', JSON_REF] }, ctx);
  const encoded = await resolver.resolve({ 'Fn::Base64': operand }, ctx);
  return { encoded, bag: ctx.recordedSecretValues };
}

describe('Fn::Base64 over text a masked piece spells (go-to-k/cdkd#7847)', () => {
  it.each([
    ['a literal', 'admin'],
    ['a Select over literals', { 'Fn::Select': [0, ['admin', 'x']] }],
    ['a Sub with no value source', { 'Fn::Sub': 'admin' }],
    ['a Join over literals', { 'Fn::Join': ['', ['adm', 'in']] }],
  ])('template text (%s) is not recorded mask-only', async (_label, operand) => {
    const { encoded, bag } = await encodeAfterSplit(operand);
    expect(encoded).toBe(b64('admin'));
    expect(bag.has(b64('admin'))).toBe(false);
  });

  it.each([
    ['a resource attribute', { 'Fn::GetAtt': ['Src', 'Value'] }],
    ['a parameter', { Ref: 'Plain' }],
    ['a Sub placeholder of a parameter', { 'Fn::Sub': '${Plain}' }],
    // Review round 1: the resolver dispatches a MULTI-KEY node on its
    // intrinsic key and ignores the sibling, so it reads the value source too.
    ['a multi-key Sub of a parameter', { 'Fn::Sub': '${Plain}', Note: 'x' }],
    ['a multi-key GetAtt', { 'Fn::GetAtt': ['Src', 'Value'], Note: 'x' }],
    ['a multi-key Ref', { Ref: 'Plain', Note: 'x' }],
    ['a Join over a multi-key GetAtt', { 'Fn::Join': ['', [{ 'Fn::GetAtt': ['Src', 'Value'], Note: 'x' }]] }],
  ])('a value source (%s) still takes the position twin', async (_label, operand) => {
    const { encoded, bag } = await encodeAfterSplit(operand);
    expect(encoded).toBe(b64('admin'));
    expect(bag.get(b64('admin'))).toBe('***');
  });

  it('a multi-key Sub embedding a parameter still takes the position twin (review round 1)', async () => {
    const { encoded, bag } = await encodeAfterSplit({ 'Fn::Sub': 'port:${Plain}', Note: 'x' });
    expect(encoded).toBe(b64('port:admin'));
    expect(bag.get(b64('port:admin'))).toBe('***');
  });

  it('template text equal to a whole recorded secret under the needle floor is still recorded', async () => {
    const resolver = new IntrinsicFunctionResolver('us-east-1');
    const ctx = contextFor();
    await resolver.resolve({ 'Fn::Join': ['', ['x', TINY_REF]] }, ctx);
    expect(ctx.recordedSecretValues.has('q9z'), 'premise: the short secret is recorded').toBe(true);
    await resolver.resolve({ 'Fn::Base64': 'q9z' }, ctx);
    expect(ctx.recordedSecretValues.get(b64('q9z'))).toBe('***');
  });
});

describe('composedOfTemplateText (go-to-k/cdkd#7847)', () => {
  it.each<[string, unknown, boolean]>([
    ['a literal', 'abc', true],
    ['a number', 8, true],
    ['a dynamic reference', 'x{{resolve:ssm:/p}}', false],
    ['a pseudo parameter', { Ref: 'AWS::Region' }, true],
    ['a parameter', { Ref: 'Plain' }, false],
    ['a resource attribute', { 'Fn::GetAtt': ['Src', 'Arn'] }, false],
    ['a cross-stack read', { 'Fn::ImportValue': 'name' }, false],
    ['a stack output read', { 'Fn::GetStackOutput': { StackName: 's', OutputName: 'o' } }, false],
    ['a Sub over a pseudo parameter', { 'Fn::Sub': '${AWS::Region}-x' }, true],
    ['a Sub over a parameter', { 'Fn::Sub': 'x-${Plain}' }, false],
    ['a Sub over an attribute', { 'Fn::Sub': '${Src.Arn}' }, false],
    ['a Sub literal escape', { 'Fn::Sub': '${!Plain}' }, true],
    ['a Sub with a literal variable', { 'Fn::Sub': ['${V}', { V: 'a' }] }, true],
    ['a Sub with an attribute variable', { 'Fn::Sub': ['${V}', { V: { 'Fn::GetAtt': ['Src', 'Arn'] } }] }, false],
    ['a nested Join', { 'Fn::Join': ['-', ['a', { 'Fn::Select': [0, ['b']] }]] }, true],
    ['an If over literals', { 'Fn::If': ['C', 'a', 'b'] }, true],
    ['a FindInMap default from a parameter', { 'Fn::FindInMap': ['M', 'a', 'b', { DefaultValue: { Ref: 'Plain' } }] }, false],
    ['an unlisted intrinsic', { 'Fn::Cidr2': 'x' }, false],
    ['a multi-key Sub over a parameter', { 'Fn::Sub': '${Plain}', Note: 'x' }, false],
    ['a multi-key Ref', { Ref: 'Plain', Note: 'x' }, false],
    ['a multi-key GetAtt', { 'Fn::GetAtt': ['Src', 'Value'], Note: 'x' }, false],
    ['a multi-key Join over literals', { 'Fn::Join': ['', ['a']], Note: 'x' }, true],
    ['a property named Condition beside others', { Condition: 'x', Note: 'y' }, true],
  ])('%s', (_label, node, expected) => {
    expect(composedOfTemplateText(node)).toBe(expected);
  });
});

describe('echoesPublicProperty (go-to-k/cdkd#7847)', () => {
  it.each<[string, unknown, Record<string, unknown>, boolean]>([
    ['equal to the persisted property', 'a word', { properties: { Desc: 'a word' } }, true],
    ['equal regardless of key order', { b: 1, a: 2 }, { properties: { Desc: { a: 2, b: 1 } } }, true],
    ['the property is masked', 'a word', { properties: { Desc: '***' } }, false],
    ['the property embeds a mask', 'arn:a', { properties: { Desc: 'arn:***' } }, false],
    ['both are the mask', '***', { properties: { Desc: '***' } }, false],
    ['a NoEcho coordinate names it', 'a word', { properties: { Desc: 'a word' }, noEchoLeaves: [['Desc']] }, false],
    [
      'a masked-property fingerprint names it',
      'a word',
      { properties: { Desc: 'a word' }, maskedPropertyFingerprints: { Desc: 'h' } },
      false,
    ],
    ['different value', 'secret', { properties: { Desc: 'a word' } }, false],
    ['no such property', 'a word', { properties: { Other: 'a word' } }, false],
    ['no properties', 'a word', {}, false],
  ])('%s', (_label, value, record, expected) => {
    expect(echoesPublicProperty('Desc', value, record)).toBe(expected);
  });
});

describe('dispatchedIntrinsicKeyOf (go-to-k/cdkd#7847 review)', () => {
  it("mirrors resolveValue's dispatch, in order", () => {
    expect(DISPATCH_ORDER).toEqual(dispatchedIntrinsics());
  });

  it.each<[string, object, string | undefined]>([
    ['a single-key call', { 'Fn::Sub': 'x' }, 'Fn::Sub'],
    ['a multi-key call', { 'Fn::Sub': 'x', Note: 'y' }, 'Fn::Sub'],
    ['two dispatched keys: the resolver order', { 'Fn::Sub': 'x', Ref: 'P' }, 'Ref'],
    ['a named condition', { Condition: 'C' }, 'Condition'],
    ['a property named Condition beside others', { Condition: 'C', Note: 'y' }, undefined],
    ['a Condition object', { Condition: { a: 1 } }, undefined],
    ['an unknown single-key intrinsic (refused by the resolver)', { 'Fn::Length': [] }, 'Fn::Length'],
    ['Fn::Transform, left as authored', { 'Fn::Transform': {} }, undefined],
    ['an unknown key beside others', { 'Fn::Length': [], Note: 'y' }, undefined],
    ['a plain object', { a: 1 }, undefined],
    ['a list', [], undefined],
  ])('%s', (_label, node, expected) => {
    expect(dispatchedIntrinsicKeyOf(node)).toBe(expected);
  });
});

describe('fixedByTemplateText (go-to-k/cdkd#7847 review round 1)', () => {
  it.each<[string, unknown, boolean]>([
    ['a literal', 'abc', true],
    ['a Join over literals', { 'Fn::Join': ['-', ['a', 'b']] }, true],
    ['a Sub over the region', { 'Fn::Sub': '${AWS::Region}-x' }, true],
    ['a Sub over notification ARNs', { 'Fn::Sub': '${AWS::NotificationARNs}' }, false],
    ['the stack name', { Ref: 'AWS::StackName' }, true],
    ['a parameter', { Ref: 'Plain' }, false],
    ['an If (its verdict can move)', { 'Fn::If': ['C', 'a', 'b'] }, false],
    ['a mapping lookup (the mapping can move)', { 'Fn::FindInMap': ['M', 'a', 'b'] }, false],
    ['an AZ list', { 'Fn::GetAZs': '' }, false],
    ['a multi-key Sub over a parameter', { 'Fn::Sub': '${Plain}', Note: 'x' }, false],
    ['a dynamic reference', '{{resolve:ssm:/p}}', false],
  ])('%s', (_label, node, expected) => {
    expect(fixedByTemplateText(node)).toBe(expected);
  });
});

describe('a mask an older cdkd wrote over a template-text Fn::Base64 (go-to-k/cdkd#7847 review round 1)', () => {
  const template = { 'Fn::Base64': 'admin' };
  const record = (fingerprint: string): ResourceState =>
    ({
      physicalId: 'p',
      resourceType: 'AWS::SSM::Parameter',
      properties: { Enc: '***', Token: '***' },
      maskedPropertyFingerprints: { Enc: fingerprint, Token: maskedPropertyFingerprint('arn:new') },
    }) as unknown as ResourceState;
  const plan = (fingerprint: string, raw: unknown): Promise<Record<string, unknown>> =>
    maskUnmovedRedactionMasks(
      record(fingerprint),
      { Enc: raw, Token: 'arn:new' },
      { Enc: '***', Token: '***' },
      { Enc: b64('admin'), Token: 'arn:new' },
      Object.assign(async () => undefined, {})
    );

  it('is unchanged while the fingerprint of its text holds', async () => {
    expect((await plan(maskedPropertyFingerprint(template), template))['Enc']).toBe('***');
  });

  it('is a change once the text moved', async () => {
    const moved = { 'Fn::Base64': 'admin-2' };
    expect((await plan(maskedPropertyFingerprint(template), moved))['Enc']).toBe(b64('admin'));
  });

  it('only for an Fn::Base64: a masked literal (a ServiceToken) is compared', async () => {
    expect((await plan(maskedPropertyFingerprint(template), template))['Token']).toBe('arn:new');
  });
});

describe('a public parameter value is no derived secret text (go-to-k/cdkd#7847 review round 1)', () => {
  const password = { 'Fn::Select': [7, { 'Fn::Split': ['"', JSON_REF] }] };
  async function derivedWith(inherited: boolean): Promise<ReadonlySet<string>> {
    const ctx = contextFor();
    ctx.parameters = { Plain: 'hunter22zz-rotation' };
    if (inherited) (ctx as { inheritedSecrets?: Map<string, string> }).inheritedSecrets = new Map();
    await new IntrinsicFunctionResolver('us-east-1').resolve(password, ctx);
    return derivedSecretTextOf(ctx.recordedSecretValues);
  }

  it('in a top-level stack, a piece its value spells is public', async () => {
    expect([...(await derivedWith(false))]).not.toContain('hunter22zz');
  });

  it('in a nested child (an inherited bag), its parameters are not public', async () => {
    expect([...(await derivedWith(true))]).toContain('hunter22zz');
  });
});
