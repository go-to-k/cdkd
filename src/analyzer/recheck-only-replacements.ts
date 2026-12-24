import type { CloudFormationTemplate } from '../types/resource.js';
import type { PropertyChange, ResourceChange, ResourceState } from '../types/state.js';
import { isRecheckRow } from './diff-calculator/in-place-promotion.js';
import { TemplateParser } from './template-parser.js';

/** Each can replace its resource inside an update without a chance to ask first. */
const ASKED_ONLY_BEFORE_DEPLOY = new Set([
  'AWS::CloudFormation::Stack',
  'AWS::CloudFormation::CustomResource',
  'AWS::Route53::RecordSet',
]);

/**
 * The resources whose every possible replacement comes from re-checking a `NoEcho` parameter,
 * directly or through another such resource, each with those it reads. The caller must still ask
 * before replacing one.
 */
export function recheckOnlyReplacements(input: {
  changes: readonly ResourceChange[];
  records: Readonly<Record<string, ResourceState>>;
  template: CloudFormationTemplate;
  targets: ReadonlySet<string>;
}): Map<string, ReadonlySet<string>> {
  const { changes, records, template, targets } = input;
  const parser = new TemplateParser();
  const ceilingsOf = (change: ResourceChange): PropertyChange[] =>
    (change.propertyChanges ?? []).filter((pc) => pc.requiresReplacement);
  const otherwiseReplaced = (change: ResourceChange): boolean =>
    targets.has(change.logicalId) ||
    change.providerReplacement !== undefined ||
    change.prefixRename !== undefined ||
    (Object.hasOwn(records, change.logicalId) &&
      records[change.logicalId]?.resourceType !== change.resourceType);
  const replacing = new Set(
    changes
      .filter(
        (change) =>
          change.changeType !== 'NO_CHANGE' &&
          (change.changeType !== 'UPDATE' ||
            otherwiseReplaced(change) ||
            ceilingsOf(change).length > 0)
      )
      .map((change) => change.logicalId)
  );
  const found = new Map<string, Set<string>>();
  const rowsOf = new Map<string, PropertyChange[]>();
  for (const change of changes) {
    const rows = ceilingsOf(change);
    if (
      change.changeType !== 'UPDATE' ||
      ASKED_ONLY_BEFORE_DEPLOY.has(change.resourceType) ||
      change.resourceType.startsWith('Custom::') ||
      otherwiseReplaced(change) ||
      rows.length === 0 ||
      rows.some((pc) => pc.updatePolicyReplacement === true)
    ) {
      continue;
    }
    rowsOf.set(change.logicalId, rows);
    found.set(change.logicalId, new Set());
  }
  const resources = template.Resources;
  const upstreamsOf = (logicalId: string, pc: PropertyChange): string[] => {
    const resource = Object.hasOwn(resources, logicalId) ? resources[logicalId] : undefined;
    return [...parser.extractReferences(resource?.Properties?.[pc.path])].filter(
      (id) => id !== logicalId && replacing.has(id)
    );
  };
  for (let settled = false; !settled;) {
    settled = true;
    for (const [logicalId, reads] of found) {
      reads.clear();
      const holds = rowsOf.get(logicalId)!.every((pc) => {
        const upstreams = upstreamsOf(logicalId, pc);
        for (const id of upstreams) reads.add(id);
        return (
          upstreams.every((id) => found.has(id)) &&
          (pc.noEchoPromoted === true ||
            isRecheckRow(pc) ||
            (pc.replacementPropagated === true && upstreams.length > 0))
        );
      });
      if (!holds) {
        found.delete(logicalId);
        settled = false;
      }
    }
  }
  return found;
}
