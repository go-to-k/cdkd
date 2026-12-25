import { readsAcrossStacks } from '../../../analyzer/read-provenance-promotion.js';
import { TemplateParser } from '../../../analyzer/template-parser.js';
import type { ResourceState } from '../../../types/state.js';
import type { DeployEngine } from '../../deploy-engine.js';
import type { ResolverContext } from '../../intrinsic-resolver/context.js';
import { provesSameReferences } from '../../masked-property-fingerprints.js';
import { passProvenanceFor } from '../../secret-redaction/reference-provenance.js';
import { MIN_NEEDLE_LENGTH } from '../../secret-redaction/rules.js';
import type { FreshNoEchoLeaf } from '../../secret-redaction/fresh-noecho.js';
import type { RecordedSecretValues } from '../../secret-redaction/pairs.js';
import { referenceTokensIn } from '../../reference-provenance-record.js';
import { valueAtCoordinate } from '../../secret-redaction.js';
import { mentionsDynamicReference } from '../../secret-redaction/recorded-secrecy.js';

function decoded(text: string): string | undefined {
  const plain = Buffer.from(text, 'base64').toString('utf8');
  return Buffer.from(plain, 'utf8').toString('base64') === text ? plain : undefined;
}

const holdsReferenceText = (text: string): boolean => {
  if (mentionsDynamicReference(text)) return true;
  const inner = text === '' ? undefined : decoded(text);
  return inner !== undefined && holdsReferenceText(inner);
};

/** Whether `live` is the text around the secrets, with any value but a reference where they stand. */
function matchesAround(live: string, wanted: string, secrets: readonly string[]): boolean {
  const pieces = secrets.reduce<string[]>(
    (all, secret) => all.flatMap((piece) => piece.split(secret)),
    [wanted]
  );
  const [first, ...rest] = pieces;
  if (rest.length === 0 || !live.startsWith(first!)) return false;
  let at = first!.length;
  for (const [i, piece] of rest.entries()) {
    const found = i === rest.length - 1 ? live.length - piece.length : live.indexOf(piece, at);
    if (found < at || !live.startsWith(piece, found)) return false;
    if (holdsReferenceText(live.slice(at, found))) return false;
    at = found + piece.length;
  }
  return true;
}

/** The value of each parameter that holds a reference to a secret. */
async function heldParameterValues(
  engine: Pick<DeployEngine, 'options' | 'resolver'>,
  parameterValues: Record<string, unknown> | undefined,
  context: ResolverContext
): Promise<unknown[]> {
  const values: unknown[] = [];
  for (const [name, value] of Object.entries(parameterValues ?? {})) {
    if (engine.options.passedParameterClasses?.get(name) === 'held') values.push(value);
    else if (typeof value === 'string' && mentionsDynamicReference(value)) {
      const own: ResolverContext = {
        ...context,
        recordedSecretValues: new Map(),
        provenanceSuppressed: true,
      };
      values.push(await engine.resolver.resolve({ Ref: name }, own).catch(() => undefined));
    }
  }
  return values;
}

/**
 * Whether AWS holds each leaf but for a secret that a parameter or a mapping holds, and the record
 * proves that the reference is the one it was sent with: the secret was rotated, which is no
 * change of the template.
 */
export async function differsOnlyByRotation(
  engine: Pick<DeployEngine, 'options' | 'resolver' | 'secretsRun'>,
  args: {
    logicalId: string;
    key: string;
    record: ResourceState;
    live: Record<string, unknown>;
    leaves: readonly FreshNoEchoLeaf[];
    pairs: RecordedSecretValues | undefined;
    parameterValues: Record<string, unknown> | undefined;
    context: ResolverContext;
    /** The property as the template writes it. */
    expression: unknown;
  }
): Promise<boolean> {
  const { key, pairs, leaves } = args;
  const spelled = engine.secretsRun.perResourceSpelledFingerprints.get(args.logicalId)?.[key];
  if (leaves.length === 0 || !provesSameReferences(args.record, key, spelled)) return false;
  // The record does not name what a resource or another stack gives.
  const { Resources } = args.context.template;
  const reads = new TemplateParser().extractReferences(args.expression);
  if (readsAcrossStacks(args.expression)) return false;
  if ([...reads].some((id) => Object.hasOwn(Resources, id))) return false;
  const named = [...(pairs ?? [])]
    .filter(([, expression]) =>
      [...referenceTokensIn(expression)].some(
        (token) => passProvenanceFor(pairs, token)?.throughParameter === true
      )
    )
    .map(([plain]) => plain);
  const held = await heldParameterValues(engine, args.parameterValues, args.context);
  const secrets = [...named, ...held]
    .filter((value): value is string => typeof value === 'string')
    .flatMap((plain) => [plain, Buffer.from(plain, 'utf8').toString('base64')])
    .filter((text) => text.length >= MIN_NEEDLE_LENGTH)
    .sort((a, b) => b.length - a.length);
  return leaves.every(({ path, plaintext }) => {
    const at = valueAtCoordinate(args.live[key], path);
    if (at === plaintext) return true;
    if (typeof at !== 'string' || typeof plaintext !== 'string') return false;
    if (matchesAround(at, plaintext, secrets)) return true;
    const [from, to] = [decoded(at), decoded(plaintext)];
    return from !== undefined && to !== undefined && matchesAround(from, to, secrets);
  });
}
