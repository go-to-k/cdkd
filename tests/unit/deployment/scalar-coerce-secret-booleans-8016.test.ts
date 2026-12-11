/**
 * go-to-k/cdkd#8016, the boundary half: CloudFormation reads a schema-boolean
 * member spelled `"True"` / `"FALSE"` as the boolean. Since #7897 every bag
 * cdkd sends to a provider goes through `convertScalars`
 * (`scalar-coerce-callers-7896.test.ts` fences the call sites), but its secret
 * skip left a WHOLE top-level key as resolved when a secret sat anywhere in
 * it, so a `'True'` beside a secret (an ECS container's `Essential` next to a
 * `{{resolve:secretsmanager:...}}` environment value) reached the provider as
 * a string, and providers that matched only `'true'` dropped it.
 *
 * Generated over EVERY boolean path of EVERY registry type the shipped table
 * holds: the path is spelled `"True"` under a top-level key that also carries
 * a recorded secret, and must arrive as `true` while the secret's own text is
 * untouched. A leaf that IS a secret stays as resolved.
 */
import { describe, it, expect } from 'vite-plus/test';
import { PROPERTY_SCALAR_TYPES } from '../../../src/provisioning/property-scalar-types.generated.js';
import { NOT_COERCED, type ScalarTypeTree } from '../../../src/provisioning/schema-scalar-coerce.js';
import { convertScalars, convertReplayedScalars } from '../../../src/deployment/scalar-coerce.js';
import { possiblyMaskedKeys } from '../../../src/deployment/masked-property-fingerprints.js';
import { addDerivedSecretText } from '../../../src/deployment/secret-redaction/consumed-references.js';

const ITEMS = '[]';
const SECRET = 'cdkd-probe-secret-8016-plaintext';
const corpus = (): Map<string, string> => new Map([[SECRET, '{{resolve:secretsmanager:probe}}']]);

function* booleanPaths(tree: ScalarTypeTree, steps: readonly string[] = []): Generator<string[]> {
  for (const [key, child] of Object.entries(tree)) {
    if (typeof child === 'string') {
      if (child === 'b') yield [...steps, key];
    } else yield* booleanPaths(child, [...steps, key]);
  }
}

/** The top-level value holding `leaf` at `steps` (arrays take one element). */
function valueAt(steps: readonly string[], leaf: unknown): unknown {
  let value: unknown = leaf;
  for (let i = steps.length - 1; i >= 1; i--) {
    value = steps[i] === ITEMS ? [value] : { [steps[i]!]: value };
  }
  return value;
}

/** The same value with a secret beside it, in a member no schema names. */
function withSecretBeside(value: unknown): unknown {
  if (Array.isArray(value)) return [...value, SECRET];
  return { ...(value as Record<string, unknown>), CdkdProbe8016: SECRET };
}

function read(bag: Record<string, unknown>, steps: readonly string[]): unknown {
  let node: unknown = bag;
  for (const step of steps) node = step === ITEMS ? (node as unknown[])[0] : (node as Record<string, unknown>)[step];
  return node;
}

const cases: Array<{ type: string; steps: string[] }> = [];
for (const [type, text] of PROPERTY_SCALAR_TYPES) {
  const exempt = NOT_COERCED.get(type);
  for (const steps of booleanPaths(JSON.parse(text) as ScalarTypeTree)) {
    if (exempt?.has(steps.join('.').replaceAll('.[]', '[]'))) continue;
    cases.push({ type, steps });
  }
}

describe('a boolean beside a secret is converted, the secret is not (go-to-k/cdkd#8016)', () => {
  it('walks a real population (a literal floor)', () => {
    // Measured 2026-12-11 on the shipped table: 1709 nested boolean paths.
    expect(cases.filter((c) => c.steps.length > 1).length).toBeGreaterThanOrEqual(1700);
    expect(new Set(cases.map((c) => c.type)).size).toBeGreaterThanOrEqual(400);
  });

  it('converts every nested boolean path spelled "True" / "FALSE" under a secret-bearing key', async () => {
    const wrong: string[] = [];
    for (const { type, steps } of cases) {
      if (steps.length === 1) continue;
      for (const [spelled, want] of [
        ['True', true],
        ['FALSE', false],
      ] as const) {
        const bag = { [steps[0]!]: withSecretBeside(valueAt(steps, spelled)) };
        // The premise: the secret makes this key one the skip covers.
        if (!possiblyMaskedKeys(bag, [corpus()]).includes(steps[0]!)) {
          wrong.push(`${type} ${steps.join('.')}: key not skipped`);
          continue;
        }
        for (const [route, out] of [
          ['deploy', (await convertScalars(type, bag, { secretCorpora: [corpus()] })).properties],
          ['replay', await convertReplayedScalars(type, bag, [corpus()])],
        ] as const) {
          if (read(out, steps) !== want) wrong.push(`${route} ${type} ${steps.join('.')}=${spelled}`);
          const top = out[steps[0]!];
          const secretKept = Array.isArray(top)
            ? top.at(-1) === SECRET
            : (top as Record<string, unknown>)['CdkdProbe8016'] === SECRET;
          if (!secretKept) wrong.push(`${route} ${type} ${steps.join('.')}: secret changed`);
        }
      }
    }
    expect(wrong.slice(0, 20), `${wrong.length} wrong`).toEqual([]);
  });

  it('leaves a boolean leaf that IS the secret as resolved, on the deploy and replay routes', async () => {
    const secrets = new Map([['True', '{{resolve:secretsmanager:flag}}']]);
    const bag = { NetworkInterfaces: [{ DeviceIndex: '0', AssociatePublicIpAddress: 'True' }] };
    const out = (await convertScalars('AWS::EC2::Instance', bag, { secretCorpora: [secrets] })).properties;
    expect(out).toEqual(bag);
    expect(await convertReplayedScalars('AWS::EC2::Instance', bag, [secrets])).toEqual(bag);
  });

  it('leaves a schema-boolean leaf holding a secret beside a converted one', async () => {
    // The secret sits on a schema BOOLEAN path itself, not on an unknown member.
    const secrets = new Map([['TRUE', '{{resolve:secretsmanager:flag}}']]);
    const bag = {
      NetworkInterfaces: [{ DeviceIndex: '0', AssociatePublicIpAddress: 'TRUE', DeleteOnTermination: 'True' }],
    };
    for (const out of [
      (await convertScalars('AWS::EC2::Instance', bag, { secretCorpora: [secrets] })).properties,
      await convertReplayedScalars('AWS::EC2::Instance', bag, [secrets]),
    ]) {
      expect(out).toEqual({
        NetworkInterfaces: [{ DeviceIndex: '0', AssociatePublicIpAddress: 'TRUE', DeleteOnTermination: true }],
      });
    }
  });

  it('converts only booleans in a secret-bearing key, never an integer', async () => {
    // `Ipv6AddressCount` is a schema integer: the skip keeps its text.
    const bag = {
      NetworkInterfaces: [
        { DeviceIndex: '0', Ipv6AddressCount: '2', AssociatePublicIpAddress: 'True', Description: SECRET },
      ],
    };
    const out = (await convertScalars('AWS::EC2::Instance', bag, { secretCorpora: [corpus()] })).properties;
    expect(out).toEqual({
      NetworkInterfaces: [
        { DeviceIndex: '0', Ipv6AddressCount: '2', AssociatePublicIpAddress: true, Description: SECRET },
      ],
    });
  });

  // go-to-k/cdkd#8016 security review: a PERSIST-ONLY derived secret piece
  // (`!Select [0, !Split [",", "{{resolve:secretsmanager:cfg}}"]]` over a
  // secret `true,xyz`) is masked by the save only while it is a STRING
  // (`flattenDerivedSecretText`); converted to `true` it would reach state.
  it.each([
    ['a top-level boolean', { DisableApiTermination: 'true' }],
    ['a nested boolean', { NetworkInterfaces: [{ DeviceIndex: '0', AssociatePublicIpAddress: 'true' }] }],
  ])('leaves %s that is a derived secret piece as a string, deploy and replay', async (_label, bag) => {
    const derivedOnly = new Map<string, string>();
    addDerivedSecretText(derivedOnly, 'true');
    expect((await convertScalars('AWS::EC2::Instance', bag, { secretCorpora: [derivedOnly] })).properties).toEqual(bag);
    expect(await convertReplayedScalars('AWS::EC2::Instance', bag, [derivedOnly])).toEqual(bag);
  });
});
