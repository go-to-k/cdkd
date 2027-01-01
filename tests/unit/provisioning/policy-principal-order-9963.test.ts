import { describe, expect, it } from 'vite-plus/test';
import { policyContentKey } from '../../../src/provisioning/policy-document-content.js';
import { policyDocumentMatchesDeclared } from '../../../src/provisioning/settle-after-own-write.js';

const SERVICES = ['lambda.amazonaws.com', 'states.amazonaws.com', 'codebuild.amazonaws.com'];
const ACCOUNTS = ['111111111111', 'arn:aws:iam::222222222222:role/b', '333333333333'];
const KINDS = { AWS: ACCOUNTS, Service: SERVICES, Federated: ['b.example', 'a.example'] };
const reversed = (list: string[]): string[] => [...list].reverse();
const doc = (statement: Record<string, unknown>) => ({
  Version: '2012-10-17',
  Statement: [{ Effect: 'Allow', Action: ['sts:AssumeRole', 'sts:TagSession'], ...statement }],
});

describe('principal lists in the order a service returns them (#9963)', () => {
  const cells = ['Principal', 'NotPrincipal'].flatMap((member) =>
    Object.keys(KINDS).map((kind) => [member, kind] as const)
  );
  it.each(cells)('%s.%s matches in any order, and not with another principal', (member, kind) => {
    const list = KINDS[kind as keyof typeof KINDS];
    const declared = doc({ [member]: { ...KINDS } });
    const answer = doc({ [member]: { ...KINDS, [kind]: reversed(list) } });
    expect(policyDocumentMatchesDeclared(answer, declared)).toBe(true);
    expect(policyDocumentMatchesDeclared(JSON.stringify(answer), declared)).toBe(true);
    for (const other of [list.slice(1), [...list, 'x'], [...list.slice(1), 'x']]) {
      const changed = doc({ [member]: { ...KINDS, [kind]: other } });
      expect(policyDocumentMatchesDeclared(changed, declared)).toBe(false);
    }
  });

  it('matches an account spelled as its root ARN at another place in the list', () => {
    const answer = ['arn:aws:iam::333333333333:root', ACCOUNTS[1]!, 'arn:aws:iam::111111111111:root'];
    expect(policyContentKey(doc({ Principal: { AWS: answer } }))).toBe(
      policyContentKey(doc({ Principal: { AWS: ACCOUNTS } }))
    );
  });

  it('still compares actions in order, which services return as sent', () => {
    const declared = doc({ Principal: '*' });
    const answer = doc({ Principal: '*', Action: ['sts:TagSession', 'sts:AssumeRole'] });
    expect(policyDocumentMatchesDeclared(answer, declared)).toBe(false);
  });
});
