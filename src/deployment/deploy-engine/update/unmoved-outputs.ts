import { readsAcrossStacks } from '../../../analyzer/read-provenance-promotion.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { ResourceState } from '../../../types/state.js';
import type { DeployEngine } from '../../deploy-engine.js';
import { maskedInputSources } from '../resolver-context.js';
import { conditionVerdict, provesSameReferences } from '../../masked-property-fingerprints.js';
import { nestedChildStackName } from '../../nested-child-journal.js';
import {
  attributeReads,
  comparesOutput,
  outputDigestOf,
  ownIdentity,
} from '../../nested-output-digests.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../../rollback-executor/types.js';
import { nestedRunSentNothing } from '../../secret-redaction/fresh-noecho.js';
import { noEchoParametersReadBy } from '../../secret-redaction/noecho-leaves.js';

const conditionNames = (node: unknown): string[] =>
  node === null || typeof node !== 'object'
    ? []
    : Object.entries(node).flatMap(([key, value]) => [
        ...(key === 'Fn::If' && Array.isArray(value) ? [String(value[0])] : []),
        ...conditionNames(value),
      ]);

/**
 * Whether the secrets a property reads come from nested stacks that ran and changed no resource, now or in an unfinished run before,
 * and the record proves the property was sent what they are built from. A run that did change one
 * can have given a secret another value under the same reference.
 */
export function readsOnlyUnmovedOutputs(
  engine: Pick<
    DeployEngine,
    'secretsRun' | 'noEchoRun' | 'replacementRun' | 'resolverContextDeps' | 'stackRegion'
  >,
  read: {
    logicalId: string;
    key: string;
    /** The property as the template writes it. */
    expression: unknown;
    record: ResourceState;
    template: CloudFormationTemplate;
    resources: Readonly<Record<string, ResourceState>>;
    stackName: string;
    conditions: Readonly<Record<string, boolean>> | undefined;
    noEchoParameters: ReadonlySet<string> | undefined;
  }
): boolean {
  const { expression, resources, stackName } = read;
  const spelled = engine.secretsRun.perResourceSpelledFingerprints.get(read.logicalId)?.[read.key];
  if (!provesSameReferences(read.record, read.key, spelled) || readsAcrossStacks(expression)) {
    return false;
  }
  // The record does not tell which branch such a condition took when it was sent.
  const inputs = maskedInputSources(
    engine.resolverContextDeps(),
    read.template,
    resources as Record<string, ResourceState>,
    read.conditions as Record<string, boolean> | undefined,
    stackName
  );
  const hidden = (condition: string): boolean =>
    inputs === undefined || typeof conditionVerdict(condition, inputs) !== 'boolean';
  if (conditionNames(expression).some(hidden)) return false;
  const parameters = new Set([
    ...(read.noEchoParameters ?? []),
    ...engine.noEchoRun.passedSecretParameters,
  ]);
  if (noEchoParametersReadBy(expression, { parameters }).length > 0) return false;
  const reads = attributeReads(expression, read.conditions);
  return (
    reads.length > 0 &&
    reads.every(([id, attribute]) => {
      const row = resources[id];
      if (row === undefined || attribute === undefined) return false;
      if (row.resourceType !== NESTED_STACK_RESOURCE_TYPE) {
        return engine.replacementRun.plan?.get(id)?.changeType === 'NO_CHANGE';
      }
      const child = nestedChildStackName(stackName, id);
      return (
        !engine.replacementRun.unfinishedChildren.has(id) &&
        nestedRunSentNothing(ownIdentity(), child, engine.stackRegion) &&
        comparesOutput(
          engine.secretsRun.outputDigestsBefore.get(id)?.[attribute],
          outputDigestOf(row, child, engine.stackRegion, attribute)
        )
      );
    })
  );
}
