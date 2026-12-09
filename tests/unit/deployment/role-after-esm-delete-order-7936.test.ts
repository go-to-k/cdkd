/**
 * go-to-k/cdkd#7936: an IAM role is deleted after an event source mapping
 * deleted in the same pass, even where no record orders them: the role's
 * delete waits for the mapping's VPC interfaces only once the mapping's
 * delete has registered. The cleanup pass after a deploy is where they meet
 * with no edge: an old role a replacement superseded, beside a mapping the
 * template removed (or two removals).
 */
import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({}),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

import { cleanupDeleteOrder } from '../../../src/deployment/deploy-engine/replacement/cleanup-order.js';
import { addImplicitDeleteDependencies } from '../../../src/deployment/deploy-engine/dependencies.js';
import { typesDeletedBefore } from '../../../src/analyzer/implicit-delete-deps.js';
import type { StackState } from '../../../src/types/state.js';

const ROLE = 'AWS::IAM::Role';
const ESM = 'AWS::Lambda::EventSourceMapping';

describe('a role is deleted after an event source mapping of the same pass (#7936)', () => {
  it('the type pair is declared', () => {
    expect(typesDeletedBefore(ROLE)).toContain(ESM);
  });

  it('cleanup pass: an old (superseded) role waits for a removed mapping', () => {
    const order = cleanupDeleteOrder([
      { id: 'deferred#FnRole', kind: 'deferred', logicalId: 'FnRole', resourceType: ROLE, dependencies: [] },
      { id: 'removal#Esm', kind: 'removal', logicalId: 'Esm', resourceType: ESM, dependencies: [] },
    ]);
    expect([...order.get('deferred#FnRole')!]).toEqual(['removal#Esm']);
    expect(order.get('removal#Esm')!.size).toBe(0);
  });

  it('removals / destroy: a removed role waits for a removed mapping with no recorded edge', () => {
    const state = {
      resources: {
        OldRole: { resourceType: ROLE, physicalId: 'old-role', properties: {}, dependencies: [] },
        Esm: { resourceType: ESM, physicalId: 'uuid', properties: {}, dependencies: [] },
      },
    } as unknown as StackState;
    const dependedBy = new Map<string, Set<string>>();
    addImplicitDeleteDependencies(new Set(['OldRole', 'Esm']), state, dependedBy, { debug: () => {} });
    expect([...(dependedBy.get('OldRole') ?? [])]).toEqual(['Esm']);
    expect(dependedBy.get('Esm')?.size ?? 0).toBe(0);
  });

  it('never against the recorded order: a mapping recorded as needing the role keeps it', () => {
    // A (contrived) mapping recorded as deleted AFTER the role: the type pair yields.
    const state = {
      resources: {
        FnRole: { resourceType: ROLE, physicalId: 'r', properties: {}, dependencies: [] },
        Esm: { resourceType: ESM, physicalId: 'uuid', properties: {}, dependencies: [] },
      },
    } as unknown as StackState;
    const dependedBy = new Map<string, Set<string>>([['Esm', new Set(['FnRole'])]]);
    addImplicitDeleteDependencies(new Set(['FnRole', 'Esm']), state, dependedBy, { debug: () => {} });
    expect(dependedBy.get('FnRole')?.has('Esm') ?? false).toBe(false);
  });
});
