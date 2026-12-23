/**
 * go-to-k/cdkd#7061: `secretDerivedNamePairs` derives the rewritten spellings of
 * a recorded name only from a name that IS one. A name that is the mask or holds
 * a dynamic reference derives nothing: `***` would derive the stack prefix as a
 * needle, which then masks every mention of the stack in the op's text.
 */
import { describe, expect, it } from 'vite-plus/test';
import { displayIdent } from '../../../src/utils/display-safe.js';
import { secretDerivedNamePairs } from '../../../src/deployment/rollback-executor/names.js';

const ROLE = 'AWS::IAM::Role';

describe('secretDerivedNamePairs (go-to-k/cdkd#7061)', () => {
  it('derives the rewritten spellings of a plain recorded name (control)', () => {
    const pairs = secretDerivedNamePairs({
      resourceType: ROLE,
      properties: { RoleName: 'my-plain-role' },
      logicalId: 'Role',
      physicalIds: [],
    });
    expect(pairs.length).toBeGreaterThan(0);
    expect(pairs.every(([value]) => value === 'my-plain-role')).toBe(true);
  });

  it.each([
    ['the mask', '***'],
    ['a dynamic reference', '{{resolve:secretsmanager:n:SecretString:role}}'],
  ])('derives nothing from a name that is %s', (_what, name) => {
    const pairs = secretDerivedNamePairs({
      resourceType: ROLE,
      properties: { RoleName: name },
      logicalId: 'Role',
      physicalIds: [],
    });
    expect(pairs).toEqual([]);
  });

  it.each([
    ['AWS::Glue::Connection', 'ConnectionInput', 'Name'],
    ['AWS::Glue::Database', 'DatabaseInput', 'Name'],
    ['AWS::Glue::Table', 'TableInput', 'Name'],
    ['AWS::Budgets::Budget', 'Budget', 'BudgetName'],
  ])('pairs the nested name of %s with its physical id (#9017)', (resourceType, block, key) => {
    const physicalId = 'cat|My-Secret-Name';
    const pairsOf = (properties: Record<string, unknown>) =>
      secretDerivedNamePairs({ resourceType, properties, logicalId: 'Thing', physicalIds: [physicalId] });
    expect(pairsOf({ [block]: { [key]: 'My-Secret-Name' } })).toContainEqual([
      'My-Secret-Name',
      physicalId,
    ]);
    const spellings = secretDerivedNamePairs({
      resourceType,
      properties: { [block]: { [key]: 'demo"value' } },
      logicalId: 'Thing',
      physicalIds: ['demo"value'],
    }).map(([, spelling]) => spelling);
    expect(spellings).toEqual(expect.arrayContaining(['demo"value', displayIdent('demo"value')]));
    for (const block_ of [{}, { [key]: '' }, 'x']) expect(pairsOf({ [block]: block_ })).toEqual([]);
  });
});
