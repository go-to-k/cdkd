import { describe, expect, it } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';

const role = (name: string) => `arn:aws:iam::123456789012:role/${name}`;
const RULES = [
  { Claim: 'dept', MatchType: 'Equals', Value: 'admin', RoleARN: role('admin') },
  { Claim: 'dept', MatchType: 'StartsWith', Value: 'a', RoleARN: role('user') },
];
const attachment = (rules: unknown[]) => ({
  RoleMappings: { pool: { Type: 'Rules', RulesConfiguration: { Rules: rules } } },
});
const drift = (type: string, before: Record<string, unknown>, after: Record<string, unknown>) =>
  calculateResourceDrift(before, after, { resourceType: type });

describe('a list AWS evaluates in order (#9151)', () => {
  it('reports swapped Cognito role-mapping rules', () => {
    const type = 'AWS::Cognito::IdentityPoolRoleAttachment';
    expect(drift(type, attachment(RULES), attachment([...RULES].reverse()))).not.toEqual([]);
    expect(drift(type, attachment(RULES), attachment(structuredClone(RULES)))).toEqual([]);
  });

  it('reports swapped transformer entries that carry a Key', () => {
    const type = 'AWS::Logs::Transformer';
    const config = (Entries: unknown[]) => ({ TransformerConfig: [{ RenameKeys: { Entries } }] });
    const entries = [
      { Key: 'a', RenameTo: 'b' },
      { Key: 'b', RenameTo: 'c' },
    ];
    expect(drift(type, config(entries), config([...entries].reverse()))).not.toEqual([]);
  });
});
