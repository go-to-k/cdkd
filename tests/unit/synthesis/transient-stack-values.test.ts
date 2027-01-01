import { describe, it, expect } from 'vite-plus/test';
import {
  newSentinelToken,
  numberSentinel,
  restoreTransientValues,
  stringSentinel,
  type TransientValue,
} from '../../../src/synthesis/transient-stack-values.js';

const NAME = 'cdkd-macro-expand-eea8ffb4-3580-42';
const ARN = `arn:aws-us-gov:cloudformation:us-gov-west-1:123456789012:stack/${NAME}/34182080-0065-11f2-a9f7-0ee6188a468b`;

function resolveJoin(node: unknown, env: Record<string, string>): unknown {
  if (Array.isArray(node)) return node.map((n) => resolveJoin(n, env));
  if (node === null || typeof node !== 'object') return node;
  const r = node as Record<string, unknown>;
  if ('Ref' in r) return env[r['Ref'] as string];
  if ('Fn::Join' in r) {
    const [sep, parts] = r['Fn::Join'] as [string, unknown[]];
    return parts.map((p) => resolveJoin(p, env)).join(sep);
  }
  if ('Fn::Sub' in r) {
    const sub = r['Fn::Sub'];
    const text = Array.isArray(sub) ? (sub[0] as string) : (sub as string);
    return text.replace(/\$\{([^}]+)\}/g, (_, k: string) => env[k] ?? `\${${k}}`);
  }
  return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, resolveJoin(v, env)]));
}

describe('restoreTransientValues — every placement of every transient value', () => {
  const token = newSentinelToken();
  const values: TransientValue[] = [
    { sentinel: stringSentinel(token, '0'), ref: 'A' },
    { sentinel: stringSentinel(token, '10'), ref: 'B' },
    { sentinel: numberSentinel(token, 1), ref: 'N' },
  ];
  const transient: Record<string, string> = {
    'AWS::StackName': NAME,
    'AWS::StackId': ARN,
    A: values[0]!.sentinel,
    B: values[1]!.sentinel,
    N: values[2]!.sentinel,
  };
  const real: Record<string, string> = {
    'AWS::StackName': 'MyStack',
    'AWS::StackId': 'arn:aws:cloudformation:us-east-1:111111111111:stack/MyStack/abc',
    A: 'alpha',
    B: 'beta',
    N: '42',
  };
  const refs = Object.keys(transient);
  const shapes: Array<(v: string) => string> = [
    (v) => v,
    (v) => `${v}-suffix`,
    (v) => `prefix/${v}`,
    (v) => `{"k":"${v}","n":1}`,
    (v) => `${v}${v}`,
  ];

  for (const ref of refs) {
    for (const [i, shape] of shapes.entries()) {
      for (const other of refs) {
        it(`${ref} in shape ${i} beside ${other}`, () => {
          const literal = `${shape(transient[ref]!)}|${transient[other]}`;
          const expected = `${shape(real[ref]!)}|${real[other]}`;
          const out = restoreTransientValues(
            {
              Resources: {
                R: { Properties: { Plain: literal, List: [literal], Sub: { 'Fn::Sub': literal } } },
              },
              Outputs: { O: { Value: literal } },
            },
            NAME,
            values
          );
          const resolved = resolveJoin(out, real) as {
            Resources: { R: { Properties: Record<string, unknown> } };
            Outputs: { O: { Value: unknown } };
          };
          expect(resolved.Resources.R.Properties).toEqual({
            Plain: expected,
            List: [expected],
            Sub: expected,
          });
          expect(resolved.Outputs.O.Value).toBe(expected);
          expect(JSON.stringify(out)).not.toContain(transient[ref]!);
        });
      }
    }
  }

  it('restores a numeric sentinel the expansion wrote as a JSON number', () => {
    const out = restoreTransientValues(
      { Resources: { R: { Properties: { Size: Number(values[2]!.sentinel), Other: 7 } } } },
      NAME,
      values
    );
    expect(out.Resources.R.Properties).toEqual({ Size: { Ref: 'N' }, Other: 7 });
  });

  it('leaves Parameters and a template without transient values unchanged', () => {
    const tpl = {
      Parameters: { A: { Type: 'String', Default: NAME } },
      Resources: { R: { Properties: { X: 'cdkd-macro-expand', Y: 3, Z: null, W: true } } },
    };
    expect(restoreTransientValues(tpl, NAME, values)).toEqual(tpl);
  });

  it('keeps sentinels of different indexes apart', () => {
    for (let i = 0; i < 200; i++) {
      for (const j of [i + 1, i * 10, i * 10 + 1]) {
        if (j === i) continue;
        expect(stringSentinel(token, String(j))).not.toContain(stringSentinel(token, String(i)));
        expect(numberSentinel(token, j)).not.toContain(numberSentinel(token, i));
      }
    }
  });
});
