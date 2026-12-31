import {
  cdkdRemedy,
  type PasteableCommand,
  pasteableCommand,
  withheldTargetClause,
  proseQuoted,
} from '../../../utils/pasteable-command.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import type { CdkdError } from '../../../utils/error-handler.js';
import type { S3StateBackend } from '../../../state/s3-state-backend.js';
import {
  maskSecretsInText,
  type RecordedSecretValues,
} from '../../../deployment/secret-redaction.js';
import { displayStackName } from '../../../utils/display-safe.js';
import type { CloudFormationTemplate } from '../../../types/resource.js';
import { inferCrossStackStackDeps } from '../../../analyzer/cross-stack-deps.js';
import { producerRecordKey } from '../../../state/malformed-resources-bag.js';
import { ScrubRefusalError } from './errors.js';
import type { SecretExpressionVerdict } from './producer-expression.js';
import { maskedIdent, proseName, proseWithholds, proseStackName } from './abandoned-scan.js';

export function orderScrubTargets<
  T extends {
    stackName: string;
    dependencyNames?: string[] | undefined;
    template: CloudFormationTemplate;
  },
>(targets: readonly T[]): T[] {
  if (targets.length < 2) return [...targets];
  const inSet = new Set(targets.map((t) => t.stackName));
  const inferred = inferCrossStackStackDeps(targets);
  const producersOf = new Map<string, Set<string>>();
  for (const target of targets) {
    const producers = new Set<string>();
    for (const dep of target.dependencyNames ?? []) {
      if (inSet.has(dep) && dep !== target.stackName) producers.add(dep);
    }
    for (const dep of inferred.get(target.stackName) ?? []) {
      if (inSet.has(dep) && dep !== target.stackName) producers.add(dep);
    }
    producersOf.set(target.stackName, producers);
  }
  const ordered: T[] = [];
  const emitted = new Set<string>();
  const pending = [...targets];
  while (pending.length > 0) {
    let index = pending.findIndex((t) =>
      [...(producersOf.get(t.stackName) ?? [])].every((p) => emitted.has(p))
    );
    if (index === -1) index = 0;
    const [next] = pending.splice(index, 1);
    if (!next) break;
    ordered.push(next);
    emitted.add(next.stackName);
  }
  return ordered;
}

export function memoizeCrossStackStateReads(
  backend: S3StateBackend,
  readOptions?: Parameters<S3StateBackend['getState']>[2]
): S3StateBackend {
  const view = Object.create(backend) as S3StateBackend;
  let listed: ReturnType<S3StateBackend['listStacks']> | undefined;
  const states = new Map<string, ReturnType<S3StateBackend['getState']>>();
  view.listStacks = (): ReturnType<S3StateBackend['listStacks']> => {
    listed ??= backend.listStacks();
    return listed;
  };
  view.getState = (
    stackName: string,
    stateRegion: string
  ): ReturnType<S3StateBackend['getState']> => {
    // The key must be collision-free: a shared promise would serve one record's state for another.
    const key = producerRecordKey(stackName, stateRegion);
    let pending = states.get(key);
    if (!pending) {
      pending = readOptions
        ? backend.getState(stackName, stateRegion, readOptions)
        : backend.getState(stackName, stateRegion);
      states.set(key, pending);
    }
    return pending;
  };
  return view;
}

/**
 * Unknown condition means suppressed, but a key in state.outputs proves it was written (scrub only
 * has parameter defaults).
 */
export function isOutputSuppressed(
  name: string,
  output: { Condition?: unknown },
  conditions: Record<string, boolean>,
  stateOutputs: Record<string, unknown>
): boolean {
  const condition = output.Condition;
  if (typeof condition !== 'string') return false;
  if (conditions[condition] === true) return false;
  // `Object.hasOwn`, not `in`: an Output can be named `constructor` or `toString`.
  return !Object.hasOwn(stateOutputs, name);
}

export const CROSS_STACK_INTRINSIC_KEYS = ['Fn::ImportValue', 'Fn::GetStackOutput'] as const;

/** Must match the order `resolveValue` dispatches in; `Condition` is deliberately absent. */
const RESOLVER_INTRINSIC_PRECEDENCE = [
  'Ref',
  'Fn::GetAtt',
  'Fn::Join',
  'Fn::Sub',
  'Fn::Select',
  'Fn::Split',
  'Fn::If',
  'Fn::Equals',
  'Fn::And',
  'Fn::Or',
  'Fn::Not',
  'Fn::ImportValue',
  'Fn::GetStackOutput',
  'Fn::FindInMap',
  'Fn::Base64',
  'Fn::GetAZs',
  'Fn::Cidr',
] as const;

export function effectiveIntrinsicKey(node: Record<string, unknown>): string | undefined {
  return RESOLVER_INTRINSIC_PRECEDENCE.find((key) => key in node);
}

export function unresolvableCrossStackReadError(
  origin: string,
  stackName: string,
  intrinsic: string,
  path: string,
  cause: unknown,
  secrets: RecordedSecretValues
): CdkdError {
  return new ScrubRefusalError(
    `Scrub of ${displayStackName(stackName)} could not resolve the ${intrinsic} in ${origin}` +
      `${path ? ` at ${maskedIdent(path, secrets)}` : ''}: ` +
      `${maskSecretsInText(describeAwsFailure(cause).detail, secrets)}. ` +
      `Refusing rather than continuing: the value that reference carries may be a secret, and ` +
      `scrub would then have no plaintext to look for — reporting the stack clean over state ` +
      `that still holds it. Deploy the producer stack (or correct the reference) and re-run ` +
      `${proseQuoted(cdkdRemedy('cdkd scrub'))}.`,
    'SCRUB_CROSS_STACK_READ_UNRESOLVED'
  );
}

export function scrubRefusalWording(
  verdict: SecretExpressionVerdict,
  loggedExportKey: string,
  loggedProducerStack: string,
  loggedVia: readonly string[],
  maskedNames: ReadonlySet<string> = new Set()
): { templateClaim: string; remedy: string; remedyCommands: string[]; withheldClause: string } {
  const chain = dedupePreservingOrder(loggedVia, 'first');
  const chainRoot = chain[chain.length - 1];
  const shownKey = proseName(loggedExportKey, 'export name');
  const shownRoot = chainRoot === undefined ? undefined : proseStackName(chainRoot);
  const through =
    chain.length > 1
      ? ` (through ${chain
          .slice(0, -1)
          .map((s) => proseStackName(s))
          .join(', ')})`
      : '';
  const templateClaim =
    verdict.kind === 'declared'
      ? `declares ${shownKey} from a {{resolve:...}} expression`
      : verdict.kind === 'chained'
        ? chainRoot !== undefined
          ? `publishes ${shownKey} by RE-EXPORTING a value that ${shownRoot} declares ` +
            `from a {{resolve:...}} expression${through}`
          : `publishes ${shownKey} by RE-EXPORTING a value another stack of this app ` +
            `declares from a {{resolve:...}} expression`
        : chainRoot !== undefined
          ? `publishes at least one output that RE-EXPORTS a value ${shownRoot} declares from ` +
            `a {{resolve:...}} expression${through} (this run could not match ` +
            `${shownKey} to a declared output, so it cannot say which)`
          : `publishes at least one output from a {{resolve:...}} expression (this run could not ` +
            `match ${shownKey} to a declared output, so it cannot say which)`;
  // Chain head is scrubbed first; keep 'last' occurrences so the direct producer stays at the end.
  const scrubOrder = dedupePreservingOrder(
    [...chain].reverse().concat(loggedProducerStack),
    'last'
  );
  const built = scrubOrder.map((name) => scrubCommandFor(name));
  const remedyCommands = built.map((b) => `Scrub with: ${b.command}`);
  // No apostrophe in the subject: clause lines must keep the quote parity of the pasted lines
  // around them.
  const subject = scrubOrder.length > 1 ? 'A producer stack name' : 'The producer stack name';
  const withheldClause = [
    ...new Set(
      built.map((b, i) =>
        b.withheld.length > 0 && maskedNames.has(scrubOrder[i]!)
          ? ` ${subject} holds a value recorded as a secret, so it is ` +
            (proseWithholds(scrubOrder[i]!) ? 'not shown above and' : 'shown masked and') +
            ` is not named in the command below; list the records as stored with ` +
            `${proseQuoted(cdkdRemedy('cdkd state list', '--long'))} and act on the record whose stack name matches.`
          : withheldTargetClause(b, 'stack', 'cdkd scrub', subject)
      )
    ),
  ].join('');
  const remedy =
    scrubOrder.length > 1
      ? `Scrub the producers first, from the head of the chain, in the order below`
      : `Scrub the producer first`;
  return { templateClaim, remedy, remedyCommands, withheldClause };
}

function scrubCommandFor(stackName: string): PasteableCommand {
  return pasteableCommand('cdkd scrub', [
    { value: stackName, hole: 'stack', opts: { patternMatched: true, plainIdent: true } },
  ]);
}

/**
 * Not the resolver's HANDLED_INTRINSIC_KEYS: that includes `Fn::Transform`, which is never
 * dispatched on.
 */
export const RESOLVER_DISPATCH_KEYS = new Set<string>(RESOLVER_INTRINSIC_PRECEDENCE);

function dedupePreservingOrder(values: readonly string[], keep: 'first' | 'last'): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const ordered = keep === 'last' ? [...values].reverse() : values;
  for (const value of ordered) {
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return keep === 'last' ? out.reverse() : out;
}

export function plaintextProducerCrossStackReadError(
  origin: string,
  stackName: string,
  intrinsic: string,
  path: string,
  producerStack: string,
  exportKey: string,
  verdict: SecretExpressionVerdict,
  secrets: RecordedSecretValues
): CdkdError {
  // Mask here: the boundary masker drops needles below MIN_NEEDLE_LENGTH, so short secrets would
  // leak.
  const loggedExportKey = maskSecretsInText(exportKey, secrets);
  const loggedProducerStack = maskSecretsInText(producerStack, secrets);
  const maskedNames = new Set<string>();
  const loggedVia = verdict.via.map((s) => {
    const logged = maskSecretsInText(s, secrets);
    if (logged !== s) maskedNames.add(logged);
    return logged;
  });
  if (loggedProducerStack !== producerStack) maskedNames.add(loggedProducerStack);
  // Dedupe is by logged spelling, so a genuine name that equals a masked one must not be treated
  // as masked.
  for (const raw of [producerStack, ...verdict.via]) maskedNames.delete(raw);
  const { templateClaim, remedy, remedyCommands, withheldClause } = scrubRefusalWording(
    verdict,
    loggedExportKey,
    loggedProducerStack,
    loggedVia,
    maskedNames
  );
  const rerun = scrubCommandFor(stackName);
  // Keep on its own line before the labelled commands, so one pasted span cannot mix a command
  // with a displayed name.
  const withheld = (
    withheldClause + withheldTargetClause(rerun, 'stack', 'cdkd scrub', 'This stack name')
  ).trim();
  return new ScrubRefusalError(
    `Scrub of ${proseStackName(stackName)} resolved the ${intrinsic} in ${origin}` +
      `${path ? ` at ${proseName(maskSecretsInText(path, secrets), 'property path')}` : ''} to a PLAINTEXT value: the producer stack ` +
      `${proseStackName(loggedProducerStack)} ` +
      `${templateClaim}, but its own state still stores ` +
      `the resolved plaintext rather than that expression. scrub has no expression to write in ` +
      `this stack's place, so it cannot redact the imported secret and must not report this ` +
      `stack clean. ${remedy}, then re-run scrub for this stack — the read will then ` +
      `return the expression and this stack is scrubbed normally.` +
      (withheld === '' ? '' : `\n${withheld}`) +
      `\n${remedyCommands.join('\n')}` +
      `\nThen re-run: ${rerun.command}`,
    'SCRUB_CROSS_STACK_PRODUCER_PLAINTEXT'
  );
}
