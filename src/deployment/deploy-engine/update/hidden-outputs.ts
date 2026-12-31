import { TemplateParser } from '../../../analyzer/template-parser.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { PropertyChange, ResourceState } from '../../../types/state.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { DeployEngine } from '../../deploy-engine.js';
import { nestedChildStackName } from '../../nested-child-journal.js';
import { attributeReads, comparesOutput, outputDigestOf } from '../../nested-output-digests.js';
import { holdsMaskLeaf } from '../../secret-redaction/recorded-secrecy.js';

const isBag = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isIntrinsic = (value: Record<string, unknown>): boolean => {
  const [key, ...others] = Object.keys(value);
  return others.length === 0 && (key === 'Ref' || key?.startsWith('Fn::') === true);
};

/** Whether a value that the record hides whole or in part is made of what `reads` accepts. */
function hidesA(reads: (node: unknown) => boolean, node: unknown, recorded: unknown): boolean {
  if (!holdsMaskLeaf(recorded)) return false;
  if (Array.isArray(node) && Array.isArray(recorded) && node.length === recorded.length) {
    return node.some((item, at) => hidesA(reads, item, recorded[at]));
  }
  if (isBag(node) && isBag(recorded) && !isIntrinsic(node)) {
    return Object.keys(node).some((key) => hidesA(reads, node[key], recorded[key]));
  }
  return reads(node);
}

/**
 * Names each planned change that is not sent because the record hides which reference the output of
 * a nested stack stood for: nothing else tells that AWS can hold the value of the one before.
 */
export function warnOfHiddenOutputs(
  engine: Pick<DeployEngine, 'logger' | 'replacementRun' | 'secretsRun' | 'stackRegion'>,
  logicalId: string,
  rows: readonly PropertyChange[],
  record: ResourceState,
  desired: Readonly<Record<string, unknown>>,
  {
    template,
    stackName,
    resources,
  }: {
    template: CloudFormationTemplate | undefined;
    stackName: string;
    resources: Readonly<Record<string, ResourceState>>;
  }
): void {
  const parser = new TemplateParser();
  /** Whether the record of the reader already tells that output from another. */
  const told = (id: string, attribute: string | undefined): boolean =>
    attribute !== undefined &&
    comparesOutput(
      engine.secretsRun.outputDigestsBefore.get(id)?.[attribute],
      outputDigestOf(
        resources[id],
        nestedChildStackName(stackName, id),
        engine.stackRegion,
        attribute
      )
    );
  // An output stands for something else only where this deploy gave its stack other inputs.
  const givenOthers = (id: string): boolean => {
    const { plan, updateWasReplaced } = engine.replacementRun;
    const row = plan?.get(id);
    if (row?.changeType === 'CREATE') return true;
    // A `NoEcho` value nothing can compare is sent every time.
    return (
      updateWasReplaced.has(id) &&
      row?.propertyChanges?.some(({ noEchoPromoted }) => noEchoPromoted !== true) === true
    );
  };
  const readsNested = (node: unknown): boolean =>
    [...parser.extractReferences(node)].some(
      (id) =>
        template?.Resources?.[id]?.Type === 'AWS::CloudFormation::Stack' &&
        givenOthers(id) &&
        !attributeReads(node).every(([read, attribute]) => read !== id || told(id, attribute))
    );
  for (const { path, noEchoPromoted } of rows) {
    if (noEchoPromoted === true || !hidesA(readsNested, desired[path], record.properties[path])) {
      continue;
    }
    engine.logger.warn(
      safeMsg`${logicalId}: ${path} reads an output of a nested stack that state holds only as ***, so cdkd cannot tell whether that output now stands for another secret or reference, and ${path} is treated as unchanged. If it does, deploy with --recreate-via-cc-api ${logicalId} or --recreate-via-sdk-provider ${logicalId} to send it.`
    );
  }
}
