import { TemplateParser } from '../../../analyzer/template-parser.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import type { PropertyChange, ResourceState } from '../../../types/state.js';
import { safeMsg } from '../../../utils/display-safe.js';
import type { DeployEngine } from '../../deploy-engine.js';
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
  engine: Pick<DeployEngine, 'logger'>,
  logicalId: string,
  rows: readonly PropertyChange[],
  record: ResourceState,
  desired: Readonly<Record<string, unknown>>,
  template: CloudFormationTemplate | undefined
): void {
  const parser = new TemplateParser();
  const readsNested = (node: unknown): boolean =>
    [...parser.extractReferences(node)].some(
      (id) => template?.Resources?.[id]?.Type === 'AWS::CloudFormation::Stack'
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
