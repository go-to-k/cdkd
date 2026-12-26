import { describe, expect, it } from 'vite-plus/test';
import {
  nestedStackNameSuffix,
  previewStackNameResolverFor,
  resolvedChildStackName,
  resolvedStackNameFrom,
  resolvedStackNameOf,
  stackNameResolverFor,
} from '../../../src/state/nested-stack-name.js';
import { MalformedStackInstanceIdError } from '../../../src/state/stack-instance-id.js';
import { cfnStackIdTailOf, stackIdTailOf } from '../../../src/state/stack-id-tail.js';
import { stackInstanceIdCarriedFrom } from '../../../src/types/state/helpers.js';

const ID_A = '11111111-2222-4333-8444-555555555555';
const ID_B = '66666666-7777-4888-9999-aaaaaaaaaaaa';

describe('nestedStackNameSuffix (#9320)', () => {
  it('is 12 uppercase alphanumerics, stable for one instance id, distinct across ids', () => {
    const a = nestedStackNameSuffix({ stackInstanceId: ID_A }, 'Root~Kid');
    expect(a).toMatch(/^[A-Z0-9]{12}$/);
    expect(nestedStackNameSuffix({ stackInstanceId: ID_A }, 'Other~Name')).toBe(a);
    expect(nestedStackNameSuffix({ stackInstanceId: ID_B }, 'Root~Kid')).not.toBe(a);
  });

  it('pins the derivation: a deployed child keeps the name its resources were built from', () => {
    expect(nestedStackNameSuffix({}, 'Root~Child')).toBe('ZIGS2TSDI3K3');
    expect(resolvedStackNameFrom('Root~Middle~Grandchild', () => undefined)).toBe(
      'Root-Middle-YF031P3KGQA6-Grandchild-ADEG3E5DKT2M'
    );
    expect(nestedStackNameSuffix({ stackInstanceId: ID_A }, 'Root~Kid')).toBe('RUI17JTYNSCW');
    const records: Record<string, { stackInstanceId: string }> = {
      'Root~Kid': { stackInstanceId: ID_A },
      'Root~Kid~Grand': { stackInstanceId: ID_B },
    };
    expect(resolvedStackNameFrom('Root~Kid~Grand', (name) => records[name])).toBe(
      'Root-Kid-RUI17JTYNSCW-Grand-747YZPQRLI9F'
    );
  });

  it('derives a legacy record (no instance id) from its record name', () => {
    const legacy = nestedStackNameSuffix({}, 'Root~Kid');
    expect(legacy).toMatch(/^[A-Z0-9]{12}$/);
    expect(nestedStackNameSuffix(null, 'Root~Kid')).toBe(legacy);
    expect(nestedStackNameSuffix({}, 'Root~Other')).not.toBe(legacy);
    expect(nestedStackNameSuffix({ stackInstanceId: ID_A }, 'Root~Kid')).not.toBe(legacy);
  });

  it('refuses a malformed instance id rather than turning the record legacy', () => {
    expect(() => nestedStackNameSuffix({ stackInstanceId: 'nope' }, 'Root~Kid')).toThrow(
      MalformedStackInstanceIdError
    );
  });
});

describe('resolvedChildStackName (#9320)', () => {
  it("is CloudFormation's <Parent>-<LogicalId>-<SUFFIX>, with no '~'", () => {
    const name = resolvedChildStackName('Root', 'Kid', { stackInstanceId: ID_A }, 'Root~Kid');
    expect(name).toMatch(/^Root-Kid-[A-Z0-9]{12}$/);
    expect(name).not.toContain('~');
  });

  it('keeps the whole name within 128 characters, cutting the prefix and keeping the suffix', () => {
    const parent = `P${'a'.repeat(120)}`;
    const name = resolvedChildStackName(parent, 'Kid', { stackInstanceId: ID_A }, `${parent}~Kid`);
    expect(name).toHaveLength(128);
    expect(name.endsWith(`-${nestedStackNameSuffix({ stackInstanceId: ID_A }, 'x')}`)).toBe(true);
    expect(name.startsWith(parent.slice(0, 100))).toBe(true);
  });
});

describe('resolvedStackNameOf / resolvedStackNameFrom (#9320)', () => {
  const records: Record<string, { stackInstanceId?: string }> = {
    'Root~Kid': { stackInstanceId: ID_A },
    'Root~Kid~Grand': { stackInstanceId: ID_B },
  };
  const recordOf = (name: string) => records[name];

  it('a root name resolves to itself without reading anything', async () => {
    const read = (): never => {
      throw new Error('no read expected');
    };
    expect(await resolvedStackNameOf('Root', undefined, read)).toBe('Root');
    expect(resolvedStackNameFrom('Root', read)).toBe('Root');
  });

  it("a grandchild's prefix is its parent child's resolved name", async () => {
    const kid = resolvedStackNameFrom('Root~Kid', recordOf);
    const grand = await resolvedStackNameOf('Root~Kid~Grand', records['Root~Kid~Grand'], recordOf);
    expect(grand).toBe(resolvedStackNameFrom('Root~Kid~Grand', recordOf));
    expect(grand.startsWith(`${kid}-Grand-`)).toBe(true);
  });

  it('a depth-1 child reads no ancestor', async () => {
    let reads = 0;
    const name = await resolvedStackNameOf('Root~Kid', records['Root~Kid'], () => {
      reads += 1;
      return undefined;
    });
    expect(reads).toBe(0);
    expect(name).toBe(resolvedStackNameFrom('Root~Kid', recordOf));
  });

  it('stackNameResolverFor reads ancestors once, and only when called', async () => {
    let reads = 0;
    const resolve = stackNameResolverFor('Root~Kid~Grand', records['Root~Kid~Grand'], (name) => {
      reads += 1;
      return recordOf(name);
    });
    expect(reads).toBe(0);
    expect(await resolve()).toBe(resolvedStackNameFrom('Root~Kid~Grand', recordOf));
    await resolve();
    expect(reads).toBe(1);
  });
});

describe('a migrated child keeps its CloudFormation name (#9357)', () => {
  const child = { stackInstanceId: ID_A, migratedStackName: 'Src-Kid-1ABCDEFGHIJK' };

  it('serves the recorded name, never a derived one, whatever the parent resolves to', () => {
    expect(resolvedChildStackName('Root', 'Kid', child, 'Root~Kid')).toBe('Src-Kid-1ABCDEFGHIJK');
    expect(resolvedChildStackName('Other', 'Kid', child, 'Root~Kid')).toBe('Src-Kid-1ABCDEFGHIJK');
  });

  it('a child added under it later nests under the recorded name', () => {
    const records: Record<string, object> = { 'Root~Kid': child, 'Root~Kid~New': { stackInstanceId: ID_B } };
    expect(resolvedStackNameFrom('Root~Kid~New', (n) => records[n])).toMatch(
      /^Src-Kid-1ABCDEFGHIJK-New-[A-Z0-9]{12}$/
    );
  });

  it('refuses a malformed recorded name rather than deriving another', () => {
    for (const bad of ['', 'Root~Kid', '1abc', 'a'.repeat(129), 7, null, {}]) {
      expect(() =>
        resolvedChildStackName('Root', 'Kid', { stackInstanceId: ID_A, migratedStackName: bad }, 'Root~Kid')
      ).toThrow(/holds a migratedStackName that is not a CloudFormation stack name/);
    }
  });

  it('a preview of a migrated child with no resources yet is not a first deploy', async () => {
    const resolve = previewStackNameResolverFor('Root~Kid', { migratedStackName: 'Src-Kid-1ABCDEFGHIJK', resources: {} }, () => undefined);
    expect(await resolve()).toBe('Src-Kid-1ABCDEFGHIJK');
  });
});

describe('stackInstanceIdCarriedFrom and migratedStackName (go-to-k/cdkd#9357)', () => {
  it('carries it verbatim, a malformed value too, so its reader refuses rather than renames', () => {
    expect(stackInstanceIdCarriedFrom({ migratedStackName: 'Src-Kid-X' })).toEqual({
      migratedStackName: 'Src-Kid-X',
    });
    expect(stackInstanceIdCarriedFrom({ migratedStackName: 7 } as never)).toEqual({
      migratedStackName: 7,
    });
    expect(Object.hasOwn(stackInstanceIdCarriedFrom(undefined), 'migratedStackName')).toBe(false);
  });
});

describe('migratedStackId (go-to-k/cdkd#9363)', () => {
  const ARN = 'arn:aws-cn:cloudformation:cn-north-1:123456789012:stack/Src-Kid-1ABC/0a1b2c3d-1111-4222-8333-444455556666';

  it('is carried verbatim, a malformed value too, so its reader refuses rather than derives', () => {
    expect(stackInstanceIdCarriedFrom({ migratedStackId: ARN })).toEqual({ migratedStackId: ARN });
    expect(stackInstanceIdCarriedFrom({ migratedStackId: 7 } as never)).toEqual({
      migratedStackId: 7,
    });
    expect(Object.hasOwn(stackInstanceIdCarriedFrom(undefined), 'migratedStackId')).toBe(false);
  });

  it("wins over the derived tail and the legacy one, and a malformed value refuses", () => {
    const tail = '0a1b2c3d-1111-4222-8333-444455556666';
    expect(stackIdTailOf({ migratedStackId: ARN }, 'Root~Kid')).toBe(tail);
    expect(
      stackIdTailOf({ migratedStackId: ARN, stackInstanceId: ID_A, stackIdFromInstance: true }, 'Root~Kid')
    ).toBe(tail);
    expect(cfnStackIdTailOf(ARN)).toBe(tail);
    for (const bad of [7, '', 'arn:aws:cloudformation:us-east-1:1:stack/Src', `${ARN}/x`, 'not-an-arn']) {
      expect(cfnStackIdTailOf(bad)).toBeUndefined();
      expect(() => stackIdTailOf({ migratedStackId: bad }, 'Root~Kid')).toThrow(
        /holds a migratedStackId that is not a CloudFormation StackId/
      );
    }
  });
});
