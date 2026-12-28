import {
  RESOURCE_NOT_FOUND,
  type ResourceImportInput,
  type ResourceImportResult,
  type ResourceNotFound,
} from '../../../types/resource.js';
import { logicalIdShown } from '../../composite-id.js';
import {
  isPlainImportValue,
  refusalTypeShown,
  remedyLogicalId,
  unknownParentError,
  VALUE_NOT_SHOWN,
} from '../../import-helpers.js';
import { commandHole } from '../../../utils/pasteable-command.js';

export const CLUSTER_ID = /^j-[A-Z0-9]+$/;

/** Null only when EMR says the part is gone: a caller drops its record on null. */
export async function importClusterPart(
  input: ResourceImportInput,
  part: {
    noun: 'fleet' | 'group';
    clusterProperty: string;
    roleProperty: string;
    idAttribute: string;
    read: (id: string) => Promise<Record<string, unknown> | ResourceNotFound | undefined>;
  }
): Promise<ResourceImportResult | null> {
  const id = input.knownPhysicalId;
  if (!id) return null;
  const { noun, clusterProperty, roleProperty } = part;
  const subject = `${refusalTypeShown(input.resourceType)} ${logicalIdShown(input.logicalId)}`;
  const clusterId = input.properties[clusterProperty];
  if (typeof clusterId !== 'string' || !CLUSTER_ID.test(clusterId)) {
    throw unknownParentError(input, {
      noun: 'cluster',
      property: clusterProperty,
      shape: 'a cluster id (j-...)',
    });
  }
  const live = await part.read(id);
  if (live === RESOURCE_NOT_FOUND) return null;
  if (live === undefined) {
    throw new Error(
      `Cannot tell whether ${subject} exists: EMR refused to list the instance ${noun}s of cluster ` +
        `${clusterId}. Check that this cluster exists in this account and region and uses ` +
        `instance ${noun}s, then re-run.`
    );
  }
  const declared = input.properties[roleProperty];
  const actual = live[roleProperty];
  // Destroy scales a TASK part to 0, going by the recorded role, so the role must be known to match.
  if (typeof declared !== 'string') {
    throw new Error(
      `Cannot import ${subject}: ${roleProperty} is not known during import, and cdkd destroy goes ` +
        `by it. Write its literal value in the template and import only this resource, without ` +
        `--migrate-from-cloudformation (--resource ${remedyLogicalId(input.logicalId)}=` +
        `${commandHole('physicalId')}).`
    );
  }
  if (declared !== actual) {
    const shown = (value: unknown): string =>
      typeof value === 'string' && isPlainImportValue(value) ? value : VALUE_NOT_SHOWN;
    throw new Error(
      `Refusing to import ${subject}: ${roleProperty} is ${shown(declared)} in the template, but ` +
        `${shown(actual)} on the instance ${noun} with the given id in cluster ${clusterId}. ` +
        `Re-run with --resource ${remedyLogicalId(input.logicalId)}=${commandHole('physicalId')}, ` +
        `the id of the ${noun} the template describes.`
    );
  }
  return { physicalId: id, attributes: { Id: id, [part.idAttribute]: id } };
}
