import { describe, it, expect } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { verbatimEchoDriftKeys } from '../../../src/analyzer/drift-verbatim-paths.js';

const TYPE = 'AWS::IAM::Role';
const SUB = 'token.actions.githubusercontent.com:sub';
const MAIN = 'repo:go-to-k/cdkd:ref:refs/heads/main';
const IMMUTABLE = 'repo:go-to-k@24818752/cdkd@1191203392:ref:refs/heads/main';

function trust(sub: unknown): Record<string, unknown> {
  return {
    AssumeRolePolicyDocument: {
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Principal: {
            Federated: 'arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com',
          },
          Action: 'sts:AssumeRoleWithWebIdentity',
          Condition: { StringLike: { [SUB]: sub } },
        },
      ],
    },
  };
}

function drift(baseline: unknown, aws: unknown, observed: boolean) {
  return calculateResourceDrift(trust(baseline), trust(aws), {
    unionWalkObjects: observed,
    unionWalkPaths: verbatimEchoDriftKeys(TYPE),
    resourceType: TYPE,
  });
}

describe.each([
  ['observedProperties baseline', true],
  ['properties baseline', false],
])('IAM trust condition scalar vs array (#6842) — %s', (_label, observed) => {
  it('reports a two-element baseline against a scalar in AWS', () => {
    const changes = drift([MAIN, IMMUTABLE], MAIN, observed);
    expect(changes).toHaveLength(1);
    expect(changes[0]!.path).toBe('AssumeRolePolicyDocument.Statement');
    expect(JSON.stringify(changes[0]!.stateValue)).toContain(IMMUTABLE);
    expect(JSON.stringify(changes[0]!.awsValue)).not.toContain(IMMUTABLE);
  });

  it('reports a scalar baseline against a two-element array in AWS (the widened direction)', () => {
    expect(drift(MAIN, [MAIN, IMMUTABLE], observed)).toHaveLength(1);
  });

  it('reports a one-element baseline against the scalar spelling (a rewrite of a verbatim-echo document)', () => {
    expect(drift([MAIN], MAIN, observed)).toHaveLength(1);
  });

  it('is clean when both sides hold the same shape', () => {
    expect(drift(MAIN, MAIN, observed)).toEqual([]);
    expect(drift([MAIN, IMMUTABLE], [MAIN, IMMUTABLE], observed)).toEqual([]);
  });
});
