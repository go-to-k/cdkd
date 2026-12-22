import {
  noChangeChildrenOfRecreatedParents,
  survivesParent,
} from '../../child-of-recreated-parent.js';
import { type ResourceChange } from '../../../types/state.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { DagExecutor } from '../../dag-executor.js';
import { nearestMemberDependencies } from '../dependencies.js';
import type { DeployRun } from './run.js';

export function enqueueLostChildren(run: DeployRun, executor: DagExecutor<ResourceChange>): void {
  const { engine, changes, deleteChanges, template, newResources, conditions, progress } = run;
  const lostIds = noChangeChildrenOfRecreatedParents({
    changes,
    skip: deleteChanges,
    templateResources: template.Resources ?? {},
    recreatedUnderSameId: engine.replacementRun.recreatedUnderSameId,
    recordedTypeOf: (id) =>
      Object.hasOwn(newResources, id) ? newResources[id]?.resourceType : undefined,
    conditions,
  });
  for (const id of lostIds) {
    const change = changes.get(id)!;
    change.changeType = 'UPDATE';
    change.propertyChanges = [];
    engine.logger.info(
      survivesParent(change.resourceType)
        ? safeMsg`  ${id} was attached to a resource the update-failure fallback re-created under the same name: attaching it again`
        : safeMsg`  ${id} went with a resource the update-failure fallback re-created under the same id: re-creating it`
    );
  }
  if (progress) progress.total += lostIds.length;
  addPromotedNodes(run, executor, lostIds);
}

export function addPromotedNodes(
  run: DeployRun,
  executor: DagExecutor<ResourceChange>,
  ids: readonly string[]
): void {
  const { engine, changes, dag } = run;
  // A NO_CHANGE dep is walked through to the executor's nodes behind it.
  const lost = new Set(ids);
  const isMember = (id: string): boolean => executor.has(id) || lost.has(id);
  const dependenciesOf = (id: string): string[] => engine.dagBuilder.getDirectDependencies(dag, id);
  const lostDeps = nearestMemberDependencies(ids, dependenciesOf, isMember);
  for (const id of ids) {
    executor.add({
      id,
      dependencies: lostDeps.get(id)!,
      state: 'pending',
      data: changes.get(id)!,
    });
  }
  const pending = [...executor.values()].filter(
    (node) => node.state === 'pending' && !lost.has(node.id)
  );
  const pendingDeps = nearestMemberDependencies(
    pending.map((node) => node.id),
    dependenciesOf,
    isMember
  );
  for (const node of pending) {
    for (const dep of pendingDeps.get(node.id)!) {
      if (lost.has(dep)) node.dependencies.add(dep);
    }
  }
}
