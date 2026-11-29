import { describe, it, expect, vi } from 'vite-plus/test';

/**
 * go-to-k/cdkd#7316 / #7324: on a stack last deployed with
 * `--prefix-user-supplied-names`, the default deploy's IAM role and managed
 * policy are renamed from `<stack>-<name>` to `<name>` by their next update
 * (and the other way for a run that keeps the prefix on a name recorded as
 * written). The diff marks each such row it plans as an UPDATE `prefixRename`
 * with its template changes `requiresReplacement`, so `cdkd diff`,
 * `--fail-on destructive` and the deploy's `--require-approval destructive`
 * count it and the engine replaces it create-first; and it promotes its
 * readers, one of which is renamed too.
 */

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    cloudFormation: {
      send: () =>
        Promise.reject(
          Object.assign(new Error('not authorized'), {
            name: 'AccessDeniedException',
            $metadata: { httpStatusCode: 403 },
          })
        ),
    },
  }),
}));

import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { findDestructiveChanges } from '../../../src/analyzer/destructive-changes.js';
import { markPrefixRenames } from '../../../src/analyzer/diff-calculator/prefix-rename.js';
import { prefixRenameIdsForPlan } from '../../../src/cli/commands/prefix-migration-check.js';
import { withSkipPrefix } from '../../../src/provisioning/resource-name.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';

const ROLE = 'AWS::IAM::Role';
const MP = 'AWS::IAM::ManagedPolicy';
const ARN = 'arn:aws:iam::123456789012:policy/';
const TRUST = { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: 'sts:AssumeRole' }] };
const DOC = { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: 'sqs:*', Resource: '*' }] };

const record = (
  physicalId: string,
  resourceType: string,
  properties: Record<string, unknown>,
  provisionedBy?: 'sdk' | 'cc-api'
): ResourceState => ({
  physicalId,
  resourceType,
  properties,
  attributes: {},
  dependencies: [],
  ...(provisionedBy && { provisionedBy }),
});

/** The stack as a `--prefix-user-supplied-names` deploy left it. */
function prefixedState(provisionedBy?: 'sdk' | 'cc-api'): StackState {
  return {
    version: 16,
    stackName: 'S',
    region: 'us-east-1',
    resources: {
      Role: record(
        'S-my-role',
        ROLE,
        { RoleName: 'my-role', AssumeRolePolicyDocument: TRUST, Description: 'd1' },
        provisionedBy
      ),
      Policy: record(`${ARN}S-my-mp`, MP, {
        ManagedPolicyName: 'my-mp',
        PolicyDocument: DOC,
        Roles: ['S-my-role'],
      }),
      Idle: record('S-idle-role', ROLE, { RoleName: 'idle-role', AssumeRolePolicyDocument: TRUST }),
    },
    outputs: {},
    lastModified: 0,
  } as StackState;
}

function template(description: string): CloudFormationTemplate {
  return {
    Resources: {
      Role: {
        Type: ROLE,
        Properties: { RoleName: 'my-role', AssumeRolePolicyDocument: TRUST, Description: description },
      },
      Policy: {
        Type: MP,
        Properties: { ManagedPolicyName: 'my-mp', PolicyDocument: DOC, Roles: [{ Ref: 'Role' }] },
      },
      Idle: { Type: ROLE, Properties: { RoleName: 'idle-role', AssumeRolePolicyDocument: TRUST } },
    },
  } as CloudFormationTemplate;
}

/** A `Ref` resolves to the recorded physical id, as the deploy's diff resolver does. */
function resolverFor(state: StackState) {
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (value !== null && typeof value === 'object') {
      const ref = (value as Record<string, unknown>)['Ref'];
      if (typeof ref === 'string' && Object.keys(value).length === 1) {
        return state.resources[ref]?.physicalId ?? value;
      }
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)]));
    }
    return value;
  };
  return async (value: unknown) => walk(value);
}

async function diff(
  state: StackState,
  desired: CloudFormationTemplate,
  skipPrefix: boolean
): Promise<Map<string, ResourceChange>> {
  return withSkipPrefix(skipPrefix, () =>
    new DiffCalculator().calculateDiff(
      state,
      desired,
      resolverFor(state),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      prefixRenameIdsForPlan('S', state)
    )
  );
}

/** A state recorded under the default naming: the declared names as written. */
function bareState(): StackState {
  const state = prefixedState();
  state.resources['Role']!.physicalId = 'my-role';
  state.resources['Policy']!.physicalId = `${ARN}my-mp`;
  state.resources['Policy']!.properties!['Roles'] = ['my-role'];
  state.resources['Idle']!.physicalId = 'idle-role';
  return state;
}

const DROPS = new Map([['Role', 'drops-prefix' as const]]);

describe('prefix-migration renames through DiffCalculator (#7316, #7324)', () => {
  it('marks an updated prefixed role a replacement, and the managed policy that reads it', async () => {
    const state = prefixedState();
    const changes = await diff(state, template('d2'), true);
    const role = changes.get('Role')!;
    expect(role.changeType).toBe('UPDATE');
    expect(role.prefixRename).toBe('drops-prefix');
    // go-to-k/cdkd#7324: the engine replaces it, so its template change says so.
    expect(role.propertyChanges?.every((pc) => pc.requiresReplacement)).toBe(true);
    expect(role.providerReplacement).toBeUndefined();
    // Its reader is promoted, and it is renamed as well.
    const policy = changes.get('Policy')!;
    expect(policy.changeType).toBe('UPDATE');
    expect(policy.prefixRename).toBe('drops-prefix');
    // An unchanged prefixed role is never handed to its provider: no rename.
    expect(changes.get('Idle')!.changeType).toBe('NO_CHANGE');
    expect(changes.get('Idle')!.prefixRename).toBeUndefined();
    const found = findDestructiveChanges('S', [...changes.values()], state.resources);
    expect(found.map((c) => [c.logicalId, c.impact, c.earlyDelete])).toEqual([
      // Create-first, the old copy deleted in the cleanup phase: no early delete.
      ['Role', 'WILL_REPLACE', undefined],
      ['Policy', 'MAY_REPLACE', undefined],
    ]);
  });

  it('marks nothing when the run keeps the prefix the records already carry', async () => {
    const state = prefixedState();
    const changes = await diff(state, template('d2'), false);
    expect(changes.get('Role')!.changeType).toBe('UPDATE');
    expect(changes.get('Role')!.prefixRename).toBeUndefined();
    expect(changes.get('Policy')!.changeType).toBe('NO_CHANGE');
    expect(findDestructiveChanges('S', [...changes.values()], state.resources)).toEqual([]);
  });

  it('marks the rename the other way when the run keeps the prefix on names recorded as written (#7324)', async () => {
    const state = bareState();
    const changes = await diff(state, template('d2'), false);
    expect(changes.get('Role')!.prefixRename).toBe('adds-prefix');
    expect(changes.get('Idle')!.prefixRename).toBeUndefined();
    expect(
      findDestructiveChanges('S', [...changes.values()], state.resources).map((c) => [c.logicalId, c.impact])
    ).toEqual([
      ['Role', 'WILL_REPLACE'],
      ['Policy', 'MAY_REPLACE'],
    ]);
    // The default naming derives the recorded names: nothing renamed.
    const kept = await diff(bareState(), template('d2'), true);
    expect([...kept.values()].some((c) => c.prefixRename !== undefined)).toBe(false);
  });

  it('marks nothing when no row is updated', async () => {
    const state = prefixedState();
    const changes = await diff(state, template('d1'), true);
    expect([...changes.values()].map((c) => [c.logicalId, c.changeType, c.prefixRename])).toEqual([
      ['Role', 'NO_CHANGE', undefined],
      ['Policy', 'NO_CHANGE', undefined],
      ['Idle', 'NO_CHANGE', undefined],
    ]);
  });

  it('marks the managed policy on its own template change, by the name in its ARN', async () => {
    const state = prefixedState();
    const desired = template('d1');
    desired.Resources['Policy']!.Properties!['PolicyDocument'] = {
      ...DOC,
      Statement: [{ Effect: 'Allow', Action: 'sns:*', Resource: '*' }],
    };
    const changes = await diff(state, desired, true);
    expect(changes.get('Policy')!.prefixRename).toBe('drops-prefix');
    expect(changes.get('Role')!.changeType).toBe('NO_CHANGE');
  });

  it('marks a NoEcho promotion only row "may be replaced", its change left for the engine to settle (#7324)', () => {
    const state = prefixedState();
    const noEcho = {
      path: 'Description',
      oldValue: 'd1',
      newValue: 'd1',
      requiresReplacement: false,
      noEchoPromoted: true as const,
    };
    const changes = new Map<string, ResourceChange>([
      ['Role', { logicalId: 'Role', changeType: 'UPDATE', resourceType: ROLE, propertyChanges: [noEcho] }],
    ]);
    expect(markPrefixRenames(changes, state.resources, DROPS, new Set())).toEqual(['Role']);
    const role = changes.get('Role')!;
    expect(role.prefixRename).toBe('drops-prefix');
    expect(role.propertyChanges).toEqual([noEcho]);
    expect(findDestructiveChanges('S', [role], state.resources).map((c) => c.impact)).toEqual([
      'MAY_REPLACE',
    ]);
  });

  it('leaves a type change, and returns a row already marked only once', () => {
    const state = prefixedState();
    const row = (extra: Partial<ResourceChange>): ResourceChange => ({
      logicalId: 'Role',
      changeType: 'UPDATE',
      resourceType: ROLE,
      propertyChanges: [{ path: 'Description', oldValue: 'd1', newValue: 'd2', requiresReplacement: false }],
      ...extra,
    });
    const retyped = new Map([['Role', row({ resourceType: 'AWS::IAM::User' })]]);
    expect(markPrefixRenames(retyped, state.resources, DROPS, new Set())).toEqual([]);
    expect(retyped.get('Role')!.prefixRename).toBeUndefined();
    const marked = new Set<string>();
    const update = new Map([['Role', row({})]]);
    expect(markPrefixRenames(update, state.resources, DROPS, marked)).toEqual(['Role']);
    expect(markPrefixRenames(update, state.resources, DROPS, marked)).toEqual([]);
  });

  it('keeps a propagated change a ceiling: "may be replaced" until the deploy reads the value', () => {
    const state = prefixedState();
    const changes = new Map<string, ResourceChange>([
      [
        'Role',
        {
          logicalId: 'Role',
          changeType: 'UPDATE',
          resourceType: ROLE,
          propertyChanges: [
            { path: 'Description', oldValue: 'a', newValue: 'a', requiresReplacement: false, inPlacePropagated: true },
          ],
        },
      ],
    ]);
    markPrefixRenames(changes, state.resources, DROPS, new Set());
    expect(changes.get('Role')!.propertyChanges![0]).toMatchObject({
      requiresReplacement: true,
      inPlacePropagated: true,
    });
    expect(findDestructiveChanges('S', [...changes.values()], state.resources).map((c) => c.impact)).toEqual([
      'MAY_REPLACE',
    ]);
  });

  it('leaves a record on Cloud Control as diffed: its update never renames', async () => {
    const state = prefixedState('cc-api');
    const changes = await diff(state, template('d2'), true);
    expect(changes.get('Role')!.changeType).toBe('UPDATE');
    expect(changes.get('Role')!.prefixRename).toBeUndefined();
    expect(changes.get('Policy')!.changeType).toBe('NO_CHANGE');
  });
});
