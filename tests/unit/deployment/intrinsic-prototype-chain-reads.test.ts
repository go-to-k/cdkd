import { describe, it, expect, vi } from 'vite-plus/test';
import {
  IntrinsicFunctionResolver,
  type ResolverContext,
} from '../../../src/deployment/intrinsic-function-resolver.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';

// Unknown attributes fall through to constructed-attribute AWS calls; every send must reject.
vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    sts: { send: vi.fn().mockRejectedValue(new Error('no AWS in unit tests')) },
    ec2: { send: vi.fn().mockRejectedValue(new Error('no AWS in unit tests')) },
    cloudformation: { send: vi.fn().mockRejectedValue(new Error('no AWS in unit tests')) },
    s3: { send: vi.fn().mockRejectedValue(new Error('no AWS in unit tests')) },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => ({
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  }),
}));

const emptyContext = (): ResolverContext => ({
  template: { Resources: {} } as unknown as CloudFormationTemplate,
  resources: {},
});

const resolveError = async (
  resolver: IntrinsicFunctionResolver,
  value: unknown,
  context: ResolverContext
): Promise<Error> => {
  try {
    await resolver.resolve(value, context);
  } catch (error) {
    return error as Error;
  }
  throw new Error(`expected ${JSON.stringify(value)} to throw`);
};

describe('template-controlled bag reads do not walk the prototype chain (#2767)', () => {
  describe('resolveValue object walk', () => {
    it('keeps a __proto__ property in the resolved bag handed to the provider', async () => {
      const resolver = new IntrinsicFunctionResolver();
      // Keep `JSON.parse`: it makes `__proto__` an own key, while an object literal would set the
      // prototype.
      const properties = JSON.parse('{"__proto__": "kept", "Ordinary": "also-kept"}') as Record<
        string,
        unknown
      >;

      const resolved = (await resolver.resolve(properties, emptyContext())) as Record<
        string,
        unknown
      >;

      expect(Object.keys(resolved).sort()).toEqual(['Ordinary', '__proto__']);
      expect(Object.hasOwn(resolved, '__proto__')).toBe(true);
      expect(resolved['__proto__']).toBe('kept');
      expect(resolved.Ordinary).toBe('also-kept');
    });

    it('still resolves intrinsics inside a bag carrying a __proto__ key', async () => {
      const resolver = new IntrinsicFunctionResolver();
      // Use `Fn::Join`, not a pseudo parameter: `AWS::Region` calls `getAccountInfo` and trips the
      // AWS fence.
      const properties = JSON.parse('{"__proto__": {"Fn::Join": ["-", ["a", "b"]]}}') as Record<
        string,
        unknown
      >;

      const resolved = (await resolver.resolve(properties, emptyContext())) as Record<
        string,
        unknown
      >;

      expect(resolved['__proto__']).toBe('a-b');
    });
  });

  describe('the resolved bag stays coercible', () => {
    it('keeps String() on a resolved object at [object Object]', async () => {
      const resolver = new IntrinsicFunctionResolver();

      // Pinned via `Fn::Join`, which coerces without catching; `Fn::Sub` would swallow a coercion
      // throw.
      const result = await resolver.resolve(
        { 'Fn::Join': ['-', ['a', JSON.parse('{"__proto__":"x","k":"v"}')]] },
        emptyContext()
      );

      expect(result).toBe('a-[object Object]');
    });
  });

  describe('resolveIf and condition references', () => {
    it('treats an Object.prototype member as an UNKNOWN condition, not a true one', async () => {
      const resolver = new IntrinsicFunctionResolver();

      const result = await resolver.resolve(
        { 'Fn::If': ['constructor', 'TRUE-BRANCH', 'FALSE-BRANCH'] },
        { ...emptyContext(), conditions: {} } as ResolverContext
      );

      expect(result).toBe('FALSE-BRANCH');
    });

    it('evaluates a condition DECLARED under an Object.prototype member name', async () => {
      const resolver = new IntrinsicFunctionResolver();
      const template = JSON.parse(
        '{"Resources":{},"Conditions":{' +
          '"constructor":{"Fn::Equals":["a","b"]},' +
          '"__proto__":{"Fn::Equals":["a","a"]}}}'
      ) as CloudFormationTemplate;

      const conditions = await resolver.evaluateConditions({
        template,
        resources: {},
      } as ResolverContext);

      expect(Object.keys(conditions).sort()).toEqual(['__proto__', 'constructor']);
      expect(conditions['constructor']).toBe(false);
      expect(conditions['__proto__']).toBe(true);
    });

    it('treats a REFERENCE to an undeclared Object.prototype name as not-declared', async () => {
      const resolver = new IntrinsicFunctionResolver();
      const template = JSON.parse(
        '{"Resources":{},"Conditions":{"A":{"Fn::Not":[{"Condition":"constructor"}]}}}'
      ) as CloudFormationTemplate;

      // A prototype walk would find `constructor` declared and evaluate A; an own-key test refuses
      // the reference as undeclared, as CloudFormation does (#9391).
      await expect(
        resolver.evaluateConditions({ template, resources: {} } as ResolverContext)
      ).rejects.toThrow('condition A references undeclared condition constructor');
    });

    it('still resolves a condition that is genuinely declared', async () => {
      const resolver = new IntrinsicFunctionResolver();

      expect(
        await resolver.resolve({ 'Fn::If': ['IsProd', 'YES', 'NO'] }, {
          ...emptyContext(),
          conditions: { IsProd: true },
        } as ResolverContext)
      ).toBe('YES');
    });
  });

  describe('resolveFindInMap', () => {
    const mapContext = (): ResolverContext =>
      ({
        template: {
          Resources: {},
          Mappings: { Sizes: { small: { cpu: '256' } } },
        } as unknown as CloudFormationTemplate,
        resources: {},
      }) as ResolverContext;

    // Assert exact messages and keep `__proto__` as the top-level key: there `constructor` throws
    // the same message with or without the own-key lookup.
    it.each([
      [
        'the map name',
        { 'Fn::FindInMap': ['constructor', 'small', 'cpu'] },
        "Fn::FindInMap: mapping 'constructor' not found in Mappings section",
      ],
      [
        'the top-level key',
        { 'Fn::FindInMap': ['Sizes', '__proto__', 'cpu'] },
        "Fn::FindInMap: top-level key '__proto__' not found in mapping 'Sizes'",
      ],
      [
        'the second-level key',
        { 'Fn::FindInMap': ['Sizes', 'small', 'constructor'] },
        "Fn::FindInMap: second-level key 'constructor' not found in mapping 'Sizes' under top-level key 'small'",
      ],
    ])('refuses an Object.prototype member in %s', async (_label, value, message) => {
      const resolver = new IntrinsicFunctionResolver();

      const error = await resolveError(resolver, value, mapContext());

      expect(error.message).toBe(message);
    });


    it('falls back to DefaultValue when Mappings is null, rather than throwing a TypeError', async () => {
      const resolver = new IntrinsicFunctionResolver();
      const template = JSON.parse('{"Resources":{},"Mappings":null}') as CloudFormationTemplate;

      const result = await resolver.resolve(
        { 'Fn::FindInMap': ['Sizes', 'small', 'cpu', { DefaultValue: 'fallback' }] },
        { template, resources: {} } as ResolverContext
      );

      expect(result).toBe('fallback');
    });

    it('raises the NAMED refusal for a null Mappings with no DefaultValue', async () => {
      const resolver = new IntrinsicFunctionResolver();
      const template = JSON.parse('{"Resources":{},"Mappings":null}') as CloudFormationTemplate;

      const error = await resolveError(
        resolver,
        { 'Fn::FindInMap': ['Sizes', 'small', 'cpu'] },
        { template, resources: {} } as ResolverContext
      );

      expect(error.message).toBe('Fn::FindInMap: no Mappings section found in template');
      expect(error.message).not.toContain('Cannot convert');
    });

    it('still resolves a genuine mapping lookup', async () => {
      const resolver = new IntrinsicFunctionResolver();

      expect(
        await resolver.resolve({ 'Fn::FindInMap': ['Sizes', 'small', 'cpu'] }, mapContext())
      ).toBe('256');
    });
  });

  describe('resolveRef', () => {
    it('refuses a Ref naming an Object.prototype member instead of rendering undefined', async () => {
      const resolver = new IntrinsicFunctionResolver();

      const error = await resolveError(resolver, { Ref: 'constructor' }, emptyContext());

      expect(error.message).toBe('Ref constructor not found');
      expect(isMarkedNonRetryable(error)).toBe(true);
    });

    it('does not read an Object.prototype member as a bound parameter', async () => {
      const resolver = new IntrinsicFunctionResolver();

      const error = await resolveError(resolver, { Ref: 'constructor' }, {
        ...emptyContext(),
        parameters: {},
      } as ResolverContext);

      expect(error.message).toBe('Ref constructor not found');
    });

    it('keeps a DECLARED parameter whose value is undefined on the parameter arm', async () => {
      const resolver = new IntrinsicFunctionResolver();

      const result = await resolver.resolve({ 'Fn::Sub': 'x-${Stage}' }, {
        template: {
          Parameters: { Stage: { Type: 'String' } },
          Resources: {},
        } as unknown as CloudFormationTemplate,
        resources: {},
        parameters: { Stage: undefined },
      } as ResolverContext);

      expect(result).toBe('x-undefined');
    });

    it('resolves a Ref to a resource genuinely named constructor', async () => {
      const resolver = new IntrinsicFunctionResolver();
      const context: ResolverContext = {
        template: {
          Resources: { constructor: { Type: 'AWS::S3::Bucket' } },
        } as unknown as CloudFormationTemplate,
        resources: {
          constructor: { physicalId: 'phys-ctor', resourceType: 'AWS::S3::Bucket', properties: {} },
        },
      };

      expect(await resolver.resolve({ Ref: 'constructor' }, context)).toBe('phys-ctor');
    });
  });

  describe('resolveGetAtt attribute reads', () => {
    const withAttributes = (): ResolverContext =>
      ({
        template: {
          Resources: { Bucket: { Type: 'AWS::S3::Bucket' } },
        } as unknown as CloudFormationTemplate,
        resources: {
          Bucket: {
            physicalId: 'b',
            resourceType: 'AWS::S3::Bucket',
            properties: {},
            attributes: JSON.parse('{"Arn":"arn:aws:s3:::b","Endpoint":{"Host":"h"}}') as Record<
              string,
              unknown
            >,
          },
        },
      }) as ResolverContext;

    it.each([
      ['the flat attribute read', 'constructor'],
      ['the nested-path walk', 'Endpoint.constructor'],
    ])('does not answer from Object.prototype through %s', async (_label, attributeName) => {
      const resolver = new IntrinsicFunctionResolver();

      await expect(
        resolver.resolve({ 'Fn::GetAtt': ['Bucket', attributeName] }, withAttributes())
      ).rejects.toThrow(/schema declares no property/);
    });
    it('still resolves genuine attributes, including one named constructor', async () => {
      const resolver = new IntrinsicFunctionResolver();
      const own = withAttributes();
      (own.resources['Bucket']!.attributes as Record<string, unknown>)['constructor'] = 'own-value';

      expect(await resolver.resolve({ 'Fn::GetAtt': ['Bucket', 'Arn'] }, own)).toBe(
        'arn:aws:s3:::b'
      );
      expect(await resolver.resolve({ 'Fn::GetAtt': ['Bucket', 'Endpoint.Host'] }, own)).toBe('h');
      expect(await resolver.resolve({ 'Fn::GetAtt': ['Bucket', 'constructor'] }, own)).toBe(
        'own-value'
      );
    });
  });

  describe('resolveGetAtt', () => {
    it('refuses a GetAtt naming an Object.prototype member with the ordinary not-found error', async () => {
      const resolver = new IntrinsicFunctionResolver();

      const error = await resolveError(
        resolver,
        { 'Fn::GetAtt': ['constructor', 'Arn'] },
        emptyContext()
      );

      expect(error.message).toBe('Resource constructor not found for Fn::GetAtt');
      expect(isMarkedNonRetryable(error)).toBe(true);
    });

    it('resolves a GetAtt against a resource genuinely named constructor', async () => {
      const resolver = new IntrinsicFunctionResolver();
      const context: ResolverContext = {
        template: {
          Resources: { constructor: { Type: 'AWS::S3::Bucket' } },
        } as unknown as CloudFormationTemplate,
        resources: {
          constructor: {
            physicalId: 'phys-ctor',
            resourceType: 'AWS::S3::Bucket',
            properties: {},
            attributes: { Arn: 'arn:aws:s3:::phys-ctor' },
          },
        },
      };

      expect(await resolver.resolve({ 'Fn::GetAtt': ['constructor', 'Arn'] }, context)).toBe(
        'arn:aws:s3:::phys-ctor'
      );
    });
  });

  describe('Fn::Sub placeholders naming an Object.prototype member', () => {
    it.each([
      ['the one-argument form', { 'Fn::Sub': 'arn:${constructor}' }, 'arn:${constructor}'],
      [
        'the two-argument form',
        { 'Fn::Sub': ['arn:${constructor}', { Lit: 'y' }] },
        'arn:${constructor}',
      ],
      ['the two-argument form, another member', { 'Fn::Sub': ['arn:${toString}', {}] }, 'arn:${toString}'],
    ])('keeps the placeholder on %s rather than rendering a prototype member', async (_l, value, expected) => {
      const resolver = new IntrinsicFunctionResolver();

      expect(await resolver.resolve(value, emptyContext())).toBe(expected);
    });

    it('substitutes a variable-map entry genuinely named constructor', async () => {
      const resolver = new IntrinsicFunctionResolver();
      const value = JSON.parse('{"Fn::Sub":["arn:${constructor}",{"constructor":"own"}]}') as {
        'Fn::Sub': [string, Record<string, unknown>];
      };

      expect(await resolver.resolve(value, emptyContext())).toBe('arn:own');
    });

    it('resolves a placeholder naming a resource genuinely called constructor, on both forms', async () => {
      const resolver = new IntrinsicFunctionResolver();
      const context: ResolverContext = {
        template: {
          Resources: { constructor: { Type: 'AWS::S3::Bucket' } },
        } as unknown as CloudFormationTemplate,
        resources: {
          constructor: {
            physicalId: 'phys-ctor',
            resourceType: 'AWS::S3::Bucket',
            properties: {},
            attributes: { Arn: 'arn:aws:s3:::phys-ctor' },
          },
        },
      };

      for (const [value, expected] of [
        [{ 'Fn::Sub': 'x-${constructor}' }, 'x-phys-ctor'],
        [{ 'Fn::Sub': ['x-${constructor}', { Lit: 'y' }] }, 'x-phys-ctor'],
        [{ 'Fn::Sub': 'x-${constructor.Arn}' }, 'x-arn:aws:s3:::phys-ctor'],
      ] as const) {
        expect(await resolver.resolve(value, context)).toBe(expected);
      }
    });
  });

  describe('Fn::Sub template-string guard', () => {
    it.each([
      ['a number first element', { 'Fn::Sub': [5, {}] }, 'the first element', 'number'],
      ['a null first element', { 'Fn::Sub': [null, {}] }, 'the first element', 'null'],
      ['an object first element', { 'Fn::Sub': [{ Ref: 'X' }, {}] }, 'the first element', 'object'],
      ['an array first element', { 'Fn::Sub': [['a'], {}] }, 'the first element', 'array'],
      ['an empty pair', { 'Fn::Sub': [] }, 'the first element', 'undefined'],
      ['a number scalar', { 'Fn::Sub': 5 }, 'the template', 'number'],
      ['a boolean scalar', { 'Fn::Sub': false }, 'the template', 'boolean'],
      ['a null scalar', { 'Fn::Sub': null }, 'the template', 'null'],
      ['an object scalar', { 'Fn::Sub': { Ref: 'X' } }, 'the template', 'object'],
    ])('refuses %s by name, non-retryably', async (_label, value, subject, kind) => {
      const resolver = new IntrinsicFunctionResolver();

      const error = await resolveError(resolver, value, emptyContext());

      expect(error.message).toBe(`Fn::Sub: ${subject} must be a string, got ${kind}`);
      expect(isMarkedNonRetryable(error)).toBe(true);
    });

    it('checks the template before the variable map', async () => {
      const resolver = new IntrinsicFunctionResolver();

      const error = await resolveError(resolver, { 'Fn::Sub': [5, null] }, emptyContext());

      expect(error.message).toBe('Fn::Sub: the first element must be a string, got number');
    });

    it('still resolves an EMPTY template string on both forms', async () => {
      const resolver = new IntrinsicFunctionResolver();

      expect(await resolver.resolve({ 'Fn::Sub': '' }, emptyContext())).toBe('');
      expect(await resolver.resolve({ 'Fn::Sub': ['', {}] }, emptyContext())).toBe('');
    });
  });

  describe('sites the enumeration reached that no review round named', () => {
    it('treats an Object.prototype member as an UNBOUND declared parameter', async () => {
      const template = JSON.parse(
        '{"Resources":{},"Parameters":{"constructor":{"Type":"String"}}}'
      ) as CloudFormationTemplate;
      const resolver = new IntrinsicFunctionResolver();

      const error = await resolveError(resolver, { Ref: 'constructor' }, {
        template,
        resources: {},
        parameters: {},
      } as ResolverContext);

      expect(error.message).toContain('constructor');
    });

    it('does not read an Object.prototype member as a user-supplied parameter', async () => {
      const template = JSON.parse(
        '{"Resources":{},"Parameters":{"constructor":{"Type":"String","Default":"from-default"}}}'
      ) as CloudFormationTemplate;
      const resolver = new IntrinsicFunctionResolver();

      const resolved = await resolver.resolveParameters(template, {});

      expect(resolved['constructor']).toBe('from-default');
    });
  });
});
