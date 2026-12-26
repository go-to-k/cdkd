/**
 * go-to-k/cdkd#9386: when the deploy's re-point cannot list the old resource, the provider's
 * `beforeOldDelete` saves the `destroyUnsettled` marker instead, as before; when it can, a role's
 * own inline policies do not stop it.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { ReplacementRunState } from '../../../src/deployment/deploy-engine/replacement/run-state.js';
import { forwardInUpdateRepoint } from '../../../src/deployment/deploy-engine/update-in-place/repoint-on-copy.js';
import { supersededResourcesOf } from '../../../src/deployment/superseded-resources.js';
import type { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import type { ReplacementCopy } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

const OLD: ResourceState = {
  physicalId: 'role-a',
  resourceType: 'AWS::IAM::Role',
  properties: { RoleName: 'role-a' },
  attributes: { Arn: 'arn-a', RoleId: 'AROAOLD' },
  provisionedBy: 'sdk',
};

function setup(opts: { bound?: boolean; old?: ResourceState; policy?: 'Retain' } = {}) {
  const old = opts.old ?? OLD;
  const run = new ReplacementRunState();
  const host = { version: 19, stackName: 'S', resources: { Role: old } } as unknown as StackState;
  const resources: Record<string, ResourceState> = { Role: old };
  const bodies: StackState[] = [];
  run.supersededHost = host;
  if (opts.bound !== false) {
    run.deleteMarking.bind(
      host,
      async (onStart) => {
        onStart();
        bodies.push(structuredClone({ ...host, resources }));
      },
      'S'
    );
  }
  const engine = {
    replacementRun: run,
    replacementDeps: () => ({ options: {}, deployStateResources: () => resources }),
  } as unknown as DeployEngine;
  const repoint = forwardInUpdateRepoint(engine, {
    logicalId: 'Role',
    resourceType: 'AWS::IAM::Role',
    stackName: 'S',
    currentResource: old,
    stateResources: resources,
    resolvedProps: { RoleName: 'role-b' },
    provisionedBy: 'sdk',
    dependencies: undefined,
    template: undefined,
    typedPayloadLeaves: undefined,
    customResourceStackId: undefined,
    updateReplacePolicy: opts.policy,
    inlinePolicyClaimed: vi.fn(() => false),
  });
  return { repoint, resources, bodies, host, run };
}

const COPY: ReplacementCopy = { physicalId: 'role-b', attributes: { Arn: 'arn-b' } };

describe("the deploy's re-point before a provider's old delete (#9386)", () => {
  it('an IAM role is listed though its own inline policies claim names', async () => {
    const { repoint, bodies } = setup();
    await repoint.beforeOldDelete(COPY);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.resources['Role']).toMatchObject({
      physicalId: 'role-b',
      attributes: { Arn: 'arn-b' },
    });
    expect(supersededResourcesOf(bodies[0]!).map((e) => e.state.physicalId)).toEqual(['role-a']);
    expect(bodies[0]!.destroyUnsettled).toBeUndefined();
  });

  const fallbacks: Array<[string, Parameters<typeof setup>[0], ReplacementCopy]> = [
    [
      'a record kept on replacement whose template no longer says so',
      { old: { ...OLD, updateReplacePolicy: 'Retain' } },
      COPY,
    ],
    ['a copy with NoEcho attributes', {}, { ...COPY, noEchoAttributeNames: ['Arn'] }],
    ['a copy flagged NoEcho whole', {}, { ...COPY, noEchoAttributes: true }],
    [
      'a role record with no RoleId, which a later delete by name could not tell from a namesake',
      { old: { ...OLD, attributes: { Arn: 'arn-a' } } },
      COPY,
    ],
  ];
  for (const [name, opts, copy] of fallbacks) {
    it(`${name}: the marker names the old record and nothing is listed`, async () => {
      const { repoint, bodies, resources } = setup(opts);
      await repoint.beforeOldDelete(copy);
      expect(bodies).toHaveLength(1);
      expect(bodies[0]!.resources['Role']!.physicalId).toBe('role-a');
      expect(bodies[0]!.destroyUnsettled).toMatchObject({ inFlight: ['Role'] });
      expect(supersededResourcesOf(bodies[0]!)).toEqual([]);
      expect(resources['Role']!.physicalId).toBe('role-a');
    });
  }

  it("the template's UpdateReplacePolicy: Retain refuses the old delete: nothing saved or listed (#9397)", async () => {
    const { repoint, bodies, resources, host } = setup({ policy: 'Retain' });
    await expect(repoint.beforeOldDelete(COPY)).rejects.toThrow(
      'UpdateReplacePolicy: Retain, so cdkd sent no delete'
    );
    expect(bodies).toEqual([]);
    expect(resources['Role']!.physicalId).toBe('role-a');
    expect(supersededResourcesOf(host)).toEqual([]);
  });

  it('an unbound marker saves nothing and lists nothing', async () => {
    const { repoint, bodies, resources, host } = setup({ bound: false });
    await repoint.beforeOldDelete(COPY);
    expect(bodies).toEqual([]);
    expect(resources['Role']!.physicalId).toBe('role-a');
    expect(supersededResourcesOf(host)).toEqual([]);
  });

  it('an update() that throws after the re-point keeps it: the copy stays recorded, the old listed', async () => {
    const { repoint, resources, host } = setup();
    await expect(
      repoint.settling(
        (async () => {
          await repoint.beforeOldDelete(COPY);
          throw new Error('InternalFailure');
        })()
      )
    ).rejects.toThrow('InternalFailure');
    expect(resources['Role']!.physicalId).toBe('role-b');
    expect(supersededResourcesOf(host).map((e) => e.state.physicalId)).toEqual(['role-a']);
  });

  it('a copy naming secret attributes records the names, as the row does', async () => {
    const { repoint, bodies } = setup();
    await repoint.beforeOldDelete({ ...COPY, secretNamedAttributeNames: ['Arn'] });
    expect(bodies[0]!.resources['Role']!.secretNamedAttributes).toEqual(['Arn']);
  });

  it('a retry after a kept re-point puts it back, then re-points at its own copy', async () => {
    const { repoint, resources, host, run, bodies } = setup();
    await expect(
      repoint.settling(
        (async () => {
          await repoint.beforeOldDelete(COPY);
          throw new Error('InternalFailure');
        })()
      )
    ).rejects.toThrow('InternalFailure');
    const second: ReplacementCopy = { physicalId: 'role-c', attributes: { Arn: 'arn-c' } };
    await repoint.settling(repoint.beforeOldDelete(second));
    const saved = bodies.at(-1)!;
    expect(saved.resources['Role']!.physicalId).toBe('role-c');
    expect(supersededResourcesOf(saved).map((e) => e.state.physicalId)).toEqual(['role-a']);
    expect(resources['Role']!.physicalId).toBe('role-c');
    expect(supersededResourcesOf(host)).toEqual([]);
    // The deploy's own map of what it listed must not keep the first try's entry.
    expect(run.supersededEntries.has('Role')).toBe(false);
  });
});
