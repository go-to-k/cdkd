import { describe, it, expect } from 'vite-plus/test';
import {
  redactDriftChanges,
  recordedLiteralsAt,
  restoreRecordedLiterals,
} from '../../../src/cli/commands/drift/redaction.js';
import { SECRET_MASK } from '../../../src/deployment/secret-redaction.js';
import type { PropertyDrift } from '../../../src/analyzer/drift-calculator.js';

// go-to-k/cdkd#7351: the drift report re-spelled a declared literal that
// CONTAINS a recorded secret's text (`postgresql` beside the generated username
// `postgres`) as `{{resolve:...}}ql`. The invariant, over secret values x
// literal positions: a reported leaf EQUAL to a plain string the record's
// `properties` holds at that path is shown as written, on both sides; every
// other occurrence of the secret is still redacted.

const ref = (key: string): string =>
  `{{resolve:secretsmanager:arn:aws:secretsmanager:us-east-1:123456789012:secret:Db-AbCdEf:SecretString:${key}::}}`;

const SECRETS = ['postgres', 'admin', 'master', 'dbuser01', 'root'];

/** Literal spellings containing (or equal to) `secret`. */
const literalsFor = (secret: string): string[] => [
  `${secret}ql`,
  `default:${secret}-16`,
  `x-${secret}`,
  secret,
];

/** A recorded literal at `path`, in each of the shapes a property takes. */
const SHAPES: Array<{
  name: string;
  path: string;
  wrap: (literal: string) => unknown;
}> = [
  { name: 'scalar', path: 'Description', wrap: (l) => l },
  { name: 'list element', path: 'EnableCloudwatchLogsExports', wrap: (l) => [l] },
  { name: 'nested object', path: 'Config', wrap: (l) => ({ Inner: { Name: l } }) },
  { name: 'list of objects', path: 'Items', wrap: (l) => [{ Key: 'k', Value: l }] },
];

function redact(
  change: PropertyDrift,
  secret: string,
  properties: Record<string, unknown>,
  secretPaths: Set<string> = new Set()
): PropertyDrift {
  const secrets = new Map([[secret, ref('username')]]);
  const out = redactDriftChanges([change], secrets, secretPaths, new Set(), properties);
  expect(out.changes).toHaveLength(1);
  return out.changes[0]!;
}

describe('drift report: a recorded literal containing a secret is shown as written (#7351)', () => {
  for (const secret of SECRETS) {
    for (const literal of literalsFor(secret)) {
      for (const shape of SHAPES) {
        it(`${JSON.stringify(literal)} as a ${shape.name}, secret ${JSON.stringify(secret)}`, () => {
          const declared = shape.wrap(literal);
          const properties = { [shape.path]: declared };
          // Removed out of band: the state side is the literal.
          const removed = redact(
            { path: shape.path, stateValue: declared, awsValue: undefined },
            secret,
            properties
          );
          expect(removed.stateValue).toEqual(declared);
          // Restored with an extra element: the readback's copy is the literal too.
          const extended = redact(
            { path: shape.path, stateValue: declared, awsValue: [declared, 'other'] },
            secret,
            properties
          );
          expect(extended.awsValue).toEqual([declared, 'other']);
        });

        it(`still redacts ${JSON.stringify(secret)} in a readback the record does not hold (${shape.name}, ${JSON.stringify(literal)})`, () => {
          const properties = { [shape.path]: shape.wrap(literal) };
          const other = `${literal}-changed`;
          const out = redact(
            { path: shape.path, stateValue: shape.wrap(literal), awsValue: shape.wrap(other) },
            secret,
            properties
          );
          expect(JSON.stringify(out.awsValue)).not.toContain(secret);
          expect(JSON.stringify(out.awsValue)).toContain('{{resolve:');
        });
      }
    }

    it(`redacts ${JSON.stringify(secret)} everywhere when properties holds it only as a reference`, () => {
      // The secret's own position: the record holds the token, so the
      // readback's plaintext (or a rotated value) is never a recorded literal.
      const properties = { MasterUsername: ref('username'), Description: `${secret}ql` };
      const out = redact(
        { path: 'MasterUsername', stateValue: secret, awsValue: `${secret}-rotated` },
        secret,
        properties,
        new Set(['MasterUsername'])
      );
      expect(out.stateValue).toBe(ref('username'));
      expect(out.awsValue).toBe(SECRET_MASK);
    });

    it(`does not take a literal from a sibling path (${JSON.stringify(secret)})`, () => {
      const properties = { Description: `${secret}ql`, Other: 'x' };
      const out = redact(
        { path: 'Other', stateValue: 'x', awsValue: `${secret}ql` },
        secret,
        properties
      );
      expect(out.awsValue).not.toBe(`${secret}ql`);
    });
  }
});

describe('recordedLiteralsAt', () => {
  it('collects plain strings at and under the path, never a reference or the mask', () => {
    const properties = {
      Config: { A: 'postgresql', B: [ref('username'), 'x', SECRET_MASK, `pre-${SECRET_MASK}`], C: 3 },
    };
    expect([...recordedLiteralsAt(properties, 'Config').literals].sort()).toEqual(['postgresql', 'x']);
    expect([...recordedLiteralsAt(properties, 'Config.A').literals]).toEqual(['postgresql']);
    expect(recordedLiteralsAt(properties, 'Missing').literals.size).toBe(0);
  });

  it('reads nothing through a key containing a dot', () => {
    const properties = { 'a.b': 'postgresql', a: { b: 'other' } };
    expect(recordedLiteralsAt(properties, 'a.b').literals.size).toBe(0);
  });

  it('reads own keys only', () => {
    const properties = JSON.parse('{"x": 1}') as Record<string, unknown>;
    expect(recordedLiteralsAt(properties, '__proto__').literals.size).toBe(0);
    expect(recordedLiteralsAt(properties, 'toString').literals.size).toBe(0);
  });
});

describe('restoreRecordedLiterals', () => {
  const literals = { literals: new Set(['postgresql']), spellings: new Set<string>() };

  it('puts back a literal the value scan re-spelled with a reference', () => {
    expect(restoreRecordedLiterals(['postgresql'], [`${ref('username')}ql`], literals)).toEqual([
      'postgresql',
    ]);
  });

  it('never undoes a mask, even over a recorded literal', () => {
    expect(restoreRecordedLiterals('postgresql', SECRET_MASK, literals)).toBe(SECRET_MASK);
    expect(restoreRecordedLiterals(['postgresql'], [SECRET_MASK], literals)).toEqual([SECRET_MASK]);
  });

  it('returns the redacted value whole when the shapes differ', () => {
    const redacted = [`${ref('username')}ql`];
    expect(restoreRecordedLiterals(['postgresql', 'x'], redacted, literals)).toBe(redacted);
  });
});
