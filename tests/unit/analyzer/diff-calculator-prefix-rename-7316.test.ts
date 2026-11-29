import { describe, it, expect, vi } from 'vite-plus/test';

/**
 * go-to-k/cdkd#7316: on a stack last deployed with
 * `--prefix-user-supplied-names`, the default deploy's IAM role and managed
 * policy providers rename `<stack>-<name>` to `<name>` inside `update()`,
 * creating the new resource and deleting the old one. The diff marks each such
 * row it plans as an UPDATE a replacement (`providerReplacement`), so
 * `cdkd diff`, `--fail-on destructive` and the deploy's
 * `--require-approval destructive` count it, and promotes its readers, one of
 * which the provider then renames too.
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
import {
  PREFIX_RENAME_REASON,
  markPrefixRenames,
} from '../../../src/analyzer/diff-calculator/prefix-rename.js';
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

describe('prefix-migration renames through DiffCalculator (#7316)', () => {
  it('marks an updated prefixed role a replacement, and the managed policy that reads it', async () => {
    const state = prefixedState();
    const changes = await diff(state, template('d2'), true);
    const role = changes.get('Role')!;
    expect(role.changeType).toBe('UPDATE');
    expect(role.providerReplacement).toBe(PREFIX_RENAME_REASON);
    // The provider renames; the engine is not told to replace it.
    expect(role.propertyChanges?.some((pc) => pc.requiresReplacement)).toBe(false);
    // Its reader is promoted, and its own provider renames it as well.
    const policy = changes.get('Policy')!;
    expect(policy.changeType).toBe('UPDATE');
    expect(policy.providerReplacement).toBe(PREFIX_RENAME_REASON);
    // An unchanged prefixed role is never handed to its provider: no rename.
    expect(changes.get('Idle')!.changeType).toBe('NO_CHANGE');
    expect(changes.get('Idle')!.providerReplacement).toBeUndefined();
    const impacts = findDestructiveChanges('S', [...changes.values()], state.resources).map(
      (c) => [c.logicalId, c.impact]
    );
    expect(impacts).toEqual([
      ['Role', 'WILL_REPLACE'],
      ['Policy', 'WILL_REPLACE'],
    ]);
  });

  it('marks nothing when the run keeps the legacy prefix (--prefix-user-supplied-names)', async () => {
    const state = prefixedState();
    const changes = await diff(state, template('d2'), false);
    expect(changes.get('Role')!.changeType).toBe('UPDATE');
    expect(changes.get('Role')!.providerReplacement).toBeUndefined();
    expect(changes.get('Policy')!.changeType).toBe('NO_CHANGE');
    expect(findDestructiveChanges('S', [...changes.values()], state.resources)).toEqual([]);
  });

  it('marks nothing when no row is updated', async () => {
    const state = prefixedState();
    const changes = await diff(state, template('d1'), true);
    expect([...changes.values()].map((c) => [c.logicalId, c.changeType, c.providerReplacement])).toEqual([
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
    expect(changes.get('Policy')!.providerReplacement).toBe(PREFIX_RENAME_REASON);
    expect(changes.get('Role')!.changeType).toBe('NO_CHANGE');
  });

  it('leaves a row the engine may not hand to the provider: a NoEcho promotion only, or a type change', () => {
    const state = prefixedState();
    const row = (extra: Partial<ResourceChange>): ResourceChange => ({
      logicalId: 'Role',
      changeType: 'UPDATE',
      resourceType: ROLE,
      propertyChanges: [
        { path: 'Description', oldValue: 'd1', newValue: 'd1', requiresReplacement: false, noEchoPromoted: true },
      ],
      ...extra,
    });
    const noEchoOnly = new Map([['Role', row({})]]);
    expect(markPrefixRenames(noEchoOnly, state.resources, new Set(['Role']), new Set())).toEqual([]);
    expect(noEchoOnly.get('Role')!.providerReplacement).toBeUndefined();
    // A real property change, so only the type check can leave it.
    const retyped = new Map([
      [
        'Role',
        row({
          resourceType: 'AWS::IAM::User',
          propertyChanges: [{ path: 'Path', oldValue: '/', newValue: '/a/', requiresReplacement: false }],
        }),
      ],
    ]);
    expect(markPrefixRenames(retyped, state.resources, new Set(['Role']), new Set())).toEqual([]);
    // A row already marked is not returned again.
    const marked = new Set<string>();
    const update = new Map([
      ['Role', row({ propertyChanges: [{ path: 'Description', oldValue: 'd1', newValue: 'd2', requiresReplacement: false }] })],
    ]);
    expect(markPrefixRenames(update, state.resources, new Set(['Role']), marked)).toEqual(['Role']);
    expect(markPrefixRenames(update, state.resources, new Set(['Role']), marked)).toEqual([]);
  });

  it("keeps the mark over a NoEcho promotion's ceiling, which is never replaced on", async () => {
    const { dropSupersededProviderReplacements } = await import(
      '../../../src/analyzer/diff-calculator/provider-replacement.js'
    );
    const change: ResourceChange = {
      logicalId: 'Role',
      changeType: 'UPDATE',
      resourceType: ROLE,
      providerReplacement: PREFIX_RENAME_REASON,
      propertyChanges: [
        { path: 'Description', oldValue: 'd1', newValue: 'd2', requiresReplacement: false },
        { path: 'Path', oldValue: '/', newValue: '/', requiresReplacement: true, noEchoPromoted: true },
      ],
    };
    const changes = new Map([['Role', change]]);
    dropSupersededProviderReplacements(changes);
    expect(change.providerReplacement).toBe(PREFIX_RENAME_REASON);
  });

  it('leaves a record on Cloud Control as diffed: its update never renames', async () => {
    const state = prefixedState('cc-api');
    const changes = await diff(state, template('d2'), true);
    expect(changes.get('Role')!.changeType).toBe('UPDATE');
    expect(changes.get('Role')!.providerReplacement).toBeUndefined();
    expect(changes.get('Policy')!.changeType).toBe('NO_CHANGE');
  });
});
