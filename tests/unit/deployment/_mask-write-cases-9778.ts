import { describe, expect, it } from 'vite-plus/test';
import { SOURCES, textsOf, type SourceName } from './_mask-write-app-9778.js';
import { changes, outcomes, pathsOf, type Outcome } from './_mask-write-scenario-9778.js';

/** `other`: another stack holds the value. `same`: a resource answers it. `nested`: a nested stack does. */
type Kind = 'parameter' | 'other' | 'same' | 'nested';

/** The deploys in which cdkd has only the mask to read, so that a changed reader is refused. */
function readsOnlyTheMask(kind: Kind, { edit, scope }: Outcome['step']): boolean {
  // A run of the nested stack gives the value again.
  if (kind === 'parameter' || kind === 'nested' || edit === 'nothing' || edit === 'the secret') return false;
  return kind === 'other' ? scope !== undefined && scope !== 'all' : edit !== "the source's stack too";
}

/** Its nested stack is marked to run again: a deploy that has the value puts it back. */
const IN_NESTED_STACK = 'text inside the nested stack that is given it';

/** The deploys that exit 0 while AWS holds another value than the app asks for. */
function leavesAnotherValue(kind: Kind, path: string, text: string): boolean {
  // As in CloudFormation: a stack that is not deployed does not hand its new value on.
  if (path === "the reader's stack alone, the secret") return kind === 'other';
  // A rollback keeps the newer value under a mask, and nothing records that AWS holds it.
  if (path === 'the old app after a rollback, the text') {
    return kind === 'other' && text !== 'whole' && text !== IN_NESTED_STACK;
  }
  if (path === 'the old app after a rollback, the secret') return kind === 'same';
  return false;
}

function expectOutcomes(kind: Kind, path: string, text: string, steps: readonly Outcome[]): void {
  steps.forEach(({ step, exitCode, planned, sent, refused, holds, holdsFirst }, index) => {
    const at = `${text}, step ${index + 1} (${step.does})`;
    const blind = step.does === 'deploy' && readsOnlyTheMask(kind, step);
    const changed = changes(text, step.edit);
    expect(exitCode, `${at}: exit code`).toBe(blind || step.fails ? 1 : 0);
    if (step.does === 'revert') {
      expect(sent, `${at}: writes`).toBe(1);
      return;
    }
    if (step.does === 'rollback') {
      // The deploy sent nothing it was refused, and else changed a public property or the value.
      const reached = changed && !readsOnlyTheMask(kind, step);
      const isPublic = step.edit === 'another property' || step.edit === "the source's stack too";
      expect(sent, `${at}: writes`).toBe(reached && isPublic ? 1 : 0);
      if (reached) expect(holds, `${at}: AWS holds the deploy's value`).toBe(true);
      expect(holdsFirst, `${at}: AWS holds the value from before`).toBe(!reached || isPublic);
      return;
    }
    expect(refused, `${at}: refused with the source named`).toBe(blind && changed);
    if (blind || !changed) expect(sent, `${at}: writes`).toBe(resends(kind, path, text, index));
    else if (index === 0 && !leavesAnotherValue(kind, path, text)) {
      expect(sent, `${at}: writes`).toBeGreaterThan(0);
    }
    if (exitCode === 0) {
      expect(holds, `${at}: AWS holds the value`).toBe(!leavesAnotherValue(kind, path, text));
    }
    if (step.fails) return;
    // `cdkd diff` does not see that a secret changed, unless its source changes in the same stack.
    const unseen = step.edit === 'the secret' && kind !== 'same' && kind !== 'nested';
    if (index === 0) expect(planned, `${at}: in the plan`).toBe(changed && !unseen);
  });
}

/** The old app after a rollback sends the value again: the rollback could not put it back. */
const resends = (kind: Kind, path: string, text: string, index: number): number =>
  index === 1 &&
  ((path === 'the old app after a rollback, the text' &&
    (kind === 'parameter' || kind === 'nested' || (kind === 'other' && text === IN_NESTED_STACK)) &&
    text !== 'whole') ||
    (path === 'the old app after a rollback, the secret' && kind !== 'same'))
    ? 1
    : 0;

export function describeMaskWrites(kind: Kind, sources: readonly SourceName[]): void {
  describe.each(sources)('no mask is written: %s', (source) => {
    it.each(Object.keys(pathsOf(SOURCES[source])))('%s', { timeout: 120_000 }, async (path) => {
      const { byText, problems, saved } = await outcomes(source, path);
      expect(problems).toEqual([]);
      const failed = pathsOf(SOURCES[source])[path]!.some(({ fails }) => fails);
      const files = ['state', 'exports', ...(failed ? ['rollback-journal'] : [])];
      expect([...saved]).toEqual(expect.arrayContaining(files));
      expect(Object.keys(byText)).toEqual(textsOf(SOURCES[source]));
      for (const [text, steps] of Object.entries(byText)) {
        expect(steps).toHaveLength(pathsOf(SOURCES[source])[path]!.length);
        expectOutcomes(kind, path, text, steps);
      }
    });
  });
}
