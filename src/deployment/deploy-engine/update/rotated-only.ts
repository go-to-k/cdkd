import { readsAcrossStacks } from '../../../analyzer/read-provenance-promotion.js';
import { TemplateParser } from '../../../analyzer/template-parser.js';
import type { ResourceState } from '../../../types/state.js';
import type { DeployEngine } from '../../deploy-engine.js';
import { provesSameReferences } from '../../masked-property-fingerprints.js';
import {
  noEchoMacParametersOf,
  noEchoMacVerdict,
  noEchoValueMacsOf,
} from '../../noecho-value-macs.js';
import type { FreshNoEchoLeaf } from '../../secret-redaction/fresh-noecho.js';
import type { NoEchoPositionSources } from '../../secret-redaction.js';
import { mentionsDynamicReference } from '../../secret-redaction/recorded-secrecy.js';
import { valueAtCoordinate } from '../../secret-redaction.js';
import { earlierSentOf } from '../earlier-run.js';

function decoded(text: string): string | undefined {
  const plain = Buffer.from(text, 'base64').toString('utf8');
  return Buffer.from(plain, 'utf8').toString('base64') === text ? plain : undefined;
}

const holdsReferenceText = (text: unknown): boolean => {
  if (typeof text !== 'string') return false;
  if (mentionsDynamicReference(text)) return true;
  const inner = text === '' ? undefined : decoded(text);
  return inner !== undefined && holdsReferenceText(inner);
};

/**
 * Whether the record proves every input of the property unchanged, so that AWS holds another value
 * only because a secret was rotated, and an earlier cdkd sent the text of its reference, which a
 * rotation never changed. A rotated secret it sent the value of is sent again, as before.
 */
export async function differsOnlyByRotation(
  engine: Pick<DeployEngine, 'secretsRun' | 'noEchoRun' | 'earlier'>,
  args: {
    logicalId: string;
    stackName: string;
    key: string;
    record: ResourceState;
    resources: Record<string, ResourceState>;
    live: Record<string, unknown>;
    leaves: readonly FreshNoEchoLeaf[];
    noEcho: NoEchoPositionSources | undefined;
    template: { Resources: Record<string, unknown> };
    /** The property as the template writes it. */
    expression: unknown;
  }
): Promise<boolean> {
  const { key, leaves, record, expression } = args;
  const { earlier } = engine;
  if (leaves.length === 0 || earlier === undefined) return false;
  const spelled = engine.secretsRun.perResourceSpelledFingerprints.get(args.logicalId)?.[key];
  if (!provesSameReferences(record, key, spelled)) return false;
  // The record does not name what a resource or another stack gives.
  if (readsAcrossStacks(expression)) return false;
  const reads = new TemplateParser().extractReferences(expression);
  if ([...reads].some((id) => Object.hasOwn(args.template.Resources, id))) return false;
  const noEcho = noEchoMacParametersOf(expression, args.noEcho);
  const recorded = noEchoValueMacsOf(record).get(key);
  const current = engine.noEchoRun.noEchoMacs?.settled();
  if (noEcho.length > 0 && noEchoMacVerdict(recorded, noEcho, current) !== 'confirmed') {
    return false;
  }
  const at = (value: unknown, { path }: FreshNoEchoLeaf): unknown => valueAtCoordinate(value, path);
  const held = args.live[key];
  if (leaves.some((leaf) => holdsReferenceText(at(held, leaf)))) return false;
  // Under the untrimmed binding and, where it differs, the trimmed one a record this version wrote.
  const runs = [
    earlier,
    ...(earlier.trimmed
      ? [
          {
            ...earlier,
            engine: earlier.trimmed.engine,
            parameterValues: earlier.trimmed.parameterValues,
          },
        ]
      : []),
  ];
  const sent = await Promise.all(
    runs.map((run) => earlierSentOf(run, args.resources, args.stackName, expression))
  ).catch(() => undefined);
  return (
    sent !== undefined &&
    sent.every(
      (each) =>
        leaves.every((leaf) => at(each, leaf) !== at(held, leaf)) &&
        leaves.some((leaf) => at(each, leaf) !== leaf.plaintext)
    )
  );
}
