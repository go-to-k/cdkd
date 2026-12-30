/**
 * go-to-k/cdkd#8636, the class #6855 and #7635 were instances of: a delete AWS
 * refused for the resource's deletion protection reached the user without the
 * cause, or with a remedy (`cdkd destroy deletes it`, "a re-run retries it")
 * that fails the same way. Two halves:
 *
 * 1. The renderers, over their whole input space (every type
 *    `--remove-protection` covers and some it does not, each measured refusal
 *    text wrapped as providers wrap it, other failures, the flag passed or not,
 *    each command): a protection refusal always names the cause, names the
 *    flag exactly when it can help, and never keeps the plain remedy.
 * 2. A fence over the code (per FILE, not per call: the catch fence below
 *    narrows it for the kept remedy): every call that sends a provider delete outside
 *    the providers is found by AST, and its file either renders the failure
 *    through those renderers or hands the error to a printer that does. A new
 *    delete call that prints its failure on its own fails here.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript-v6';
import { describe, expect, it } from 'vite-plus/test';
import {
  markRethrownDeleteFailure,
  protectionRefusalNote,
  protectionRefusalWayOut,
} from '../../../src/provisioning/protection-refusal.js';
import { removeProtectionTypes } from '../../../src/provisioning/remove-protection-types.js';
import {
  protectionRefusalHint,
  supersededDestroyRemedy,
} from '../../../src/cli/commands/destroy-runner/protection-refusal-hint.js';
import { supersededKeptRemedy } from '../../../src/deployment/superseded-resources.js';
import { rollbackFailedLine } from '../../../src/deployment/rollback-executor/failed-line.js';
import { ProvisioningError } from '../../../src/utils/error-handler.js';

const REPO = join(import.meta.dirname, '../../..');
const CAUSE = 'deletion protection is on for this resource';
const PLAIN_KEPT = supersededKeptRemedy('not-sent');

function awsError(name: string, message: string): Error {
  const error = new Error(message);
  error.name = name;
  (error as Error & { $metadata: unknown }).$metadata = { httpStatusCode: 400 };
  return error;
}
function wrapDepth(base: Error, depth: number): Error {
  let error: Error = base;
  for (let i = 0; i < depth; i++) {
    error = new ProvisioningError(`Failed to delete X: ${base.name}.`, 'AWS::Logs::LogGroup', 'X', 'phys', error);
  }
  return error;
}
function ccFailure(message: string): Error {
  const error = new Error(message);
  error.name = 'CloudControlOperationFailedError';
  return error;
}

// AWS's own texts, as measured (destroy-protection-refusal-hint.test.ts).
const REFUSALS: Array<[string, () => Error]> = [
  ['Cognito', () => awsError('InvalidParameterException', 'The user pool cannot be deleted because deletion protection is activated.')],
  ['ALB', () => awsError('OperationNotPermittedException', "Load balancer 'arn:aws:elasticloadbalancing:us-east-1:1:loadbalancer/app/x/y' cannot be deleted because deletion protection is enabled")],
  ['EC2', () => awsError('OperationNotPermitted', "The instance 'i-0' may not be terminated. Modify its 'disableApiTermination' instance attribute and try again.")],
  ['log group', () => awsError('InvalidParameterException', 'LogGroup has delete protection enabled.')],
  ['DynamoDB', () => awsError('ValidationException', 'Resource cannot be deleted as it is currently protected against deletion. Disable deletion protection first.')],
  ['EMR', () => awsError('ValidationException', 'Could not shut down one or more job flows since they are termination protected.')],
  ['Cloud Control', () => ccFailure('DELETION_PROTECTION_ENABLED: the resource is protected')],
];
const NOT_REFUSALS: Array<[string, () => unknown]> = [
  ['another AWS failure', () => awsError('AccessDeniedException', 'User is not authorized to perform: logs:DeleteLogGroup')],
  ["cdkd's own text", () => new Error('deletion protection is on (cdkd wrote this)')],
  ['the phrase only in the physical id', () => awsError('ResourceInUseException', 'Table deletion-protection-demo is in use')],
  ['a non-error', () => 'deletion protection'],
];
const PHYS = 'deletion-protection-demo';
const COVERED = removeProtectionTypes();
const UNCOVERED = ['AWS::S3::Bucket', 'AWS::SQS::Queue', 'Custom::Thing'];
const ERRORS: Array<[string, () => unknown, boolean]> = [
  ...REFUSALS.flatMap(([label, make]) =>
    [0, 1, 2].map((depth): [string, () => unknown, boolean] => [`${label} @${depth}`, () => wrapDepth(make() as Error, depth), true])
  ),
  ...NOT_REFUSALS.map(([label, make]): [string, () => unknown, boolean] => [label, make, false]),
];

describe('every delete-failure renderer over its input space (go-to-k/cdkd#8636)', () => {
  it('has a non-empty space', () => {
    expect(COVERED.length).toBeGreaterThan(10);
    expect(ERRORS.filter(([, , r]) => r).length).toBe(REFUSALS.length * 3);
  });

  for (const resourceType of [...COVERED, ...UNCOVERED]) {
    const covered = COVERED.includes(resourceType);
    it(`${resourceType}: cause always named, flag named exactly when it helps`, () => {
      for (const [label, make, refusal] of ERRORS) {
        for (const removeProtection of [undefined, false, true] as const) {
          const error = make();
          const flagHelps = refusal && covered && removeProtection !== true;
          const why = `${label}, removeProtection=${String(removeProtection)}`;
          expect(protectionRefusalWayOut(error, resourceType, PHYS, removeProtection), why).toBe(
            !refusal ? undefined : flagHelps ? 'flag' : 'manual'
          );

          // The destroy's line and its superseded remedy.
          const hint = protectionRefusalHint(error, resourceType, removeProtection, PHYS);
          expect(hint !== undefined, why).toBe(flagHelps);
          if (hint !== undefined) expect(hint, why).toContain('--remove-protection');
          const destroyRemedy = supersededDestroyRemedy(error, resourceType, removeProtection, PHYS);
          // A plain re-run only for another failure: a refusal the flag cannot
          // clear names the console (go-to-k/cdkd#8636 review).
          expect(destroyRemedy.includes('a re-run of the destroy retries it'), why).toBe(!refusal);
          expect(destroyRemedy.includes('--remove-protection'), why).toBe(flagHelps);
          if (refusal && !flagHelps) expect(destroyRemedy, why).toContain('in the console');

          // The deploy's and the rollback's clause, with and without a command.
          for (const command of ['destroy', 'rollback'] as const) {
            const note = protectionRefusalNote(error, PHYS, { command, resourceType, removeProtection });
            if (!refusal) {
              expect(note, why).toBe('');
              continue;
            }
            expect(note, why).toContain(CAUSE);
            expect(note.includes('--remove-protection'), why).toBe(flagHelps);
            if (flagHelps) {
              expect(note, why).toContain(command === 'destroy' ? 'the destroy' : '`cdkd rollback');
            } else {
              expect(note, why).toContain('in the console');
            }
          }
          const bare = protectionRefusalNote(error, PHYS);
          expect(bare === '', why).toBe(!refusal);
          expect(bare, why).not.toContain('--remove-protection');
        }

        // The kept remedy: never the plain one for a refusal.
        const kept = supersededKeptRemedy({ error: make(), resourceType, physicalId: PHYS });
        if (!refusal) {
          expect(kept, label).toBe(PLAIN_KEPT);
        } else {
          expect(kept, label).not.toBe(PLAIN_KEPT);
          expect(kept.includes('`cdkd destroy --remove-protection`'), label).toBe(covered);
          if (!covered) expect(kept, label).toContain('once its deletion protection is turned off');
        }
      }
    });
  }

  it("the rollback line names the replay's command for a failed CREATE, and the console for a marked UPDATE delete", () => {
    const mask = (s: string): string => s;
    const create = { logicalId: 'T', resourceType: 'AWS::DynamoDB::Table', changeType: 'CREATE', physicalId: 't' };
    const refusal = (): Error => wrapDepth(REFUSALS[4]![1]() as Error, 1);
    expect(rollbackFailedLine('', create, refusal(), mask, { removeProtectionCommand: 'destroy' })).toContain(
      're-running the destroy with --remove-protection'
    );
    expect(rollbackFailedLine('', create, refusal(), mask, { removeProtectionCommand: 'rollback' })).toContain(
      '`cdkd rollback --remove-protection`'
    );
    expect(rollbackFailedLine('', create, refusal(), mask)).toContain('in the console');
    const update = { ...create, changeType: 'UPDATE' };
    expect(rollbackFailedLine('', update, refusal(), mask)).not.toContain(CAUSE);
    const marked = rollbackFailedLine('', update, markRethrownDeleteFailure(refusal(), 't'), mask, {
      removeProtectionCommand: 'rollback',
    });
    expect(marked).toContain(CAUSE);
    expect(marked).not.toContain('--remove-protection');
  });
});

/** Identifiers that render a delete failure's protection verdict. */
const RENDERERS = new Set([
  'protectionRefusalNote',
  'protectionRefusalHint',
  'protectionRefusalWayOut',
  'supersededDestroyRemedy',
  'supersededKeptRemedy',
  'rollbackFailedLine',
  'isRethrownDeleteFailure',
]);

/**
 * A delete call whose file does not print the failure itself: the error leaves
 * the file, and `printers` are where it is printed. `marks`: the site must
 * mark the error (`markRethrownDeleteFailure`), which those printers read.
 */
const GATE = 'src/deployment/rollback-executor/delete-gate.ts';
/** Sends for the delete sites that wrap their provider in it, which this scan sees themselves. */
const HOLD = 'src/deployment/same-id-holder.ts';
const GATED = new Set(['sendGatedDelete', 'gatedDeleteSend']);

const HANDED_OFF: Record<string, { printers: string[]; marks?: true; why: string }> = {
  'src/deployment/superseded-resources.ts': {
    printers: ['src/deployment/deploy-engine/superseded-retry.ts', 'src/cli/commands/destroy-runner/under-lock.ts'],
    why: '`deleteSupersededEntry` returns the failure as `outcome.error` to its two callers',
  },
  'src/deployment/deploy-engine/delete.ts': {
    printers: ['src/deployment/deploy-engine/execute/removal-delete-kept.ts'],
    why: 'a removed resource: rethrown to the cleanup pass, which keeps its record',
  },
  'src/deployment/deploy-engine/update-in-place/replace-fallback.ts': {
    printers: ['src/deployment/deploy-engine/provision.ts'],
    marks: true,
    why: "the update fallback's delete-first: rethrown to the generic failure line",
  },
  'src/deployment/rollback-executor/replay-failed.ts': {
    printers: ['src/deployment/rollback-executor/failed-line.ts'],
    why: "a failed CREATE's rollback delete: the op's `Rollback failed for` line",
  },
  'src/deployment/rollback-executor/replay-orphan-delete.ts': {
    printers: ['src/deployment/rollback-executor/failed-line.ts'],
    why: "a completed CREATE's rollback delete: the op's `Rollback failed for` line",
  },
  'src/deployment/rollback-executor/replay-revert.ts': {
    printers: ['src/deployment/rollback-executor/failed-line.ts'],
    marks: true,
    why: "an UPDATE reversal's delete of the new copy: the op's line reads the mark",
  },
  'src/deployment/rollback-executor/replay-reverse-replacement/recreate.ts': {
    printers: ['src/deployment/rollback-executor/failed-line.ts'],
    marks: true,
    why: "an UPDATE reversal's delete of the new copy: the op's line reads the mark",
  },
};

interface Scanned {
  deleteCalls: number[];
  /** Every function called by its bare name. */
  called: Set<string>;
  /** Every string and template part the file renders (comments excluded). */
  literals: string[];
}

function scan(file: string): Scanned {
  const text = readFileSync(join(REPO, file), 'utf8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const deleteCalls: number[] = [];
  const literals: string[] = [];
  const called = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateLiteralToken(node)) {
      literals.push(node.text);
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isIdentifier(callee)) called.add(callee.text);
      // A provider's `delete(logicalId, physicalId, resourceType, ...)`; a Map's
      // or a Set's `delete` takes one argument.
      const providerDelete =
        ts.isPropertyAccessExpression(callee) && callee.name.text === 'delete' && node.arguments.length >= 3;
      const supersededDelete = ts.isIdentifier(callee) && callee.text === 'deleteSupersededEntry';
      // The rollback's delete gate sends the provider delete for its caller, which prints it.
      const gatedDelete = ts.isIdentifier(callee) && GATED.has(callee.text);
      if (((providerDelete || gatedDelete) && file !== GATE && file !== HOLD) || supersededDelete) {
        deleteCalls.push(sf.getLineAndCharacterOfPosition(node.getStart()).line + 1);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { deleteCalls, called, literals };
}

/** Every `src/` file outside `src/provisioning/` (whose deletes are a provider's own, rethrown to these). */
function sourceFiles(): string[] {
  return (readdirSync(join(REPO, 'src'), { recursive: true, encoding: 'utf8' }) as string[])
    .filter((f) => f.endsWith('.ts') && !f.startsWith('provisioning/'))
    .map((f) => `src/${f.split('\\').join('/')}`);
}

describe('every provider delete outside the providers prints its failure through the renderers (go-to-k/cdkd#8636)', () => {
  const sites = sourceFiles()
    .map((file) => ({ file, ...scan(file) }))
    .filter((s) => s.deleteCalls.length > 0);
  const rendersItself = (s: Scanned): boolean => [...RENDERERS].some((r) => s.called.has(r));

  it('finds the population (a scanner that finds none would pass everything)', () => {
    expect(sites.length).toBeGreaterThanOrEqual(18);
  });

  it.each(sourceFiles().filter((f) => scan(f).deleteCalls.length > 0))('%s', (file) => {
    const scanned = scan(file);
    const handedOff = HANDED_OFF[file];
    if (handedOff === undefined) {
      expect(
        rendersItself(scanned),
        `${file}:${scanned.deleteCalls.join(',')} sends a provider delete and renders no protection verdict: ` +
          'print its failure through protectionRefusalNote / protectionRefusalHint / supersededKeptRemedy, ' +
          'or add it to HANDED_OFF naming the file that prints it'
      ).toBe(true);
      return;
    }
    if (handedOff.marks === true) expect(scanned.called.has('markRethrownDeleteFailure'), file).toBe(true);
    for (const printer of handedOff.printers) expect(rendersItself(scan(printer)), printer).toBe(true);
  });

  it("a kept remedy printed in a failed delete's catch passes that delete's error", () => {
    const checked: string[] = [];
    const wrong: string[] = [];
    for (const file of sourceFiles()) {
      const sf = ts.createSourceFile(file, readFileSync(join(REPO, file), 'utf8'), ts.ScriptTarget.Latest, true);
      const at = (n: ts.Node): string => `${file}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`;
      const sendsDelete = (block: ts.Node): boolean => {
        let found = false;
        const walk = (n: ts.Node): void => {
          if (
            ts.isCallExpression(n) &&
            ((ts.isPropertyAccessExpression(n.expression) &&
              n.expression.name.text === 'delete' &&
              n.arguments.length >= 3) ||
              (ts.isIdentifier(n.expression) &&
                (n.expression.text === 'deleteSupersededEntry' || GATED.has(n.expression.text))))
          ) {
            found = true;
          }
          if (!found) ts.forEachChild(n, walk);
        };
        walk(block);
        return found;
      };
      const visit = (node: ts.Node): void => {
        if (ts.isTryStatement(node) && node.catchClause?.variableDeclaration && sendsDelete(node.tryBlock)) {
          const caught = node.catchClause.variableDeclaration.name.getText(sf);
          const inCatch = (n: ts.Node): void => {
            if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'supersededKeptRemedy') {
              checked.push(at(n));
              const arg = n.arguments[0];
              const error =
                arg !== undefined && ts.isObjectLiteralExpression(arg)
                  ? arg.properties.find((p) => p.name?.getText(sf) === 'error')
                  : undefined;
              const passes =
                error !== undefined &&
                ((ts.isPropertyAssignment(error) && error.initializer.getText(sf) === caught) ||
                  (ts.isShorthandPropertyAssignment(error) && caught === 'error'));
              if (!passes) wrong.push(at(n));
            }
            ts.forEachChild(n, inCatch);
          };
          inCatch(node.catchClause.block);
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
    expect(checked.length, 'the kept-remedy population').toBeGreaterThanOrEqual(4);
    expect(wrong).toEqual([]);
  });

  it("each rollback replay names the command it runs under (removeProtectionCommand)", () => {
    // The journal sweep runs under `cdkd destroy` / `cdkd state destroy`, the
    // replay under `cdkd rollback`; anywhere else the line must name the console.
    const expected = (file: string): string | undefined =>
      file.startsWith('src/cli/commands/destroy-runner/')
        ? 'destroy'
        : file.startsWith('src/cli/commands/rollback/')
          ? 'rollback'
          : undefined;
    const found: string[] = [];
    for (const file of sourceFiles()) {
      const sf = ts.createSourceFile(file, readFileSync(join(REPO, file), 'utf8'), ts.ScriptTarget.Latest, true);
      const visit = (n: ts.Node): void => {
        if (ts.isPropertyAssignment(n) && n.name.getText(sf) === 'removeProtectionCommand') {
          const value = ts.isStringLiteral(n.initializer) ? n.initializer.text : n.initializer.getText(sf);
          found.push(`${file}=${value}`);
          expect(value, file).toBe(expected(file));
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    expect(found.some((f) => f.endsWith('=destroy')), found.join(', ')).toBe(true);
    expect(found.some((f) => f.endsWith('=rollback')), found.join(', ')).toBe(true);
  });

  it('a deferred delete that records a failure message also records its error, for the kept remedy', () => {
    const builders: string[] = [];
    const missing: string[] = [];
    // `DeferredReplacedDelete`'s builders (a lock release's `failureMessage` is another struct).
    for (const file of sourceFiles().filter((f) => f.startsWith('src/deployment/deploy-engine/replacement/'))) {
      const sf = ts.createSourceFile(file, readFileSync(join(REPO, file), 'utf8'), ts.ScriptTarget.Latest, true);
      const visit = (n: ts.Node): void => {
        if (ts.isObjectLiteralExpression(n)) {
          const names = n.properties.map((p) => p.name?.getText(sf));
          const message = n.properties.find((p) => p.name?.getText(sf) === 'failureMessage');
          if (message !== undefined && ts.isPropertyAssignment(message) && message.initializer.getText(sf) !== 'undefined') {
            const at = `${file}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`;
            builders.push(at);
            if (!names.includes('failureError')) missing.push(at);
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    expect(builders.length, 'the deferred-delete builders').toBeGreaterThanOrEqual(1);
    expect(missing).toEqual([]);
  });

  it('names no HANDED_OFF entry that no longer sends a delete', () => {
    for (const file of Object.keys(HANDED_OFF)) expect(sites.map((s) => s.file), file).toContain(file);
  });

  it('spells the plain kept remedy in one place, so no printer can promise it on its own', () => {
    const holders = sourceFiles()
      .concat(['src/provisioning/protection-refusal.ts'])
      .filter((f) => scan(f).literals.some((l) => l.includes('`cdkd destroy` deletes it')));
    expect(holders).toEqual(['src/deployment/superseded-resources.ts']);
  });
});
