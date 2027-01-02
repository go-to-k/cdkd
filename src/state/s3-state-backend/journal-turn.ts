const turns = new WeakMap<object, Map<string, Promise<unknown>>>();

/** A journal rewrite reads the object and puts it back with no condition: one at a time per stack. */
export function inJournalTurn<T>(
  backend: object,
  stackName: string,
  region: string,
  rewrite: () => Promise<T>
): Promise<T> {
  const held = turns.get(backend) ?? new Map<string, Promise<unknown>>();
  turns.set(backend, held);
  const key = JSON.stringify([stackName, region]);
  const before = held.get(key);
  const turn = before === undefined ? Promise.resolve(rewrite()) : before.then(rewrite);
  const settled = turn.then(
    () => undefined,
    () => undefined
  );
  held.set(key, settled);
  void settled.then(() => {
    if (held.get(key) === settled) held.delete(key);
  });
  return turn;
}
