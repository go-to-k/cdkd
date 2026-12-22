const NAME = `[A-Za-z_][A-Za-z0-9_]*`;

export interface TrapClassification {
  hasCleanupExitTrap: boolean;
  hasCorrectIntTrap: boolean;
  hasCorrectTermTrap: boolean;
  hasResumingSignalTrap: boolean;
  definedFunctions: string[];
}

interface TrapStatement {
  body: string;
  bare: boolean;
  signals: string[];
  disarm: boolean;
}

export function joinMultilineTraps(content: string): string[] {
  const lines = content.split('\n');
  const joined: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const opener = /^\s*trap\s+(['"])/.exec(line);
    if (opener && (line.match(new RegExp(opener[1]!, 'g')) ?? []).length === 1) {
      const quote = opener[1]!;
      const parts = [line.trim()];
      while (++i < lines.length) {
        parts.push(lines[i]!.trim());
        if (lines[i]!.includes(quote)) break;
      }
      joined.push(parts.join(' '));
      continue;
    }
    joined.push(line.trim());
  }

  return joined;
}

function parseTraps(content: string): TrapStatement[] {
  return joinMultilineTraps(content)
    .filter((l) => /^trap\s/.test(l))
    .map((line): TrapStatement | null => {
      const disarm = /^trap\s+-\s+/.exec(line);
      if (disarm) {
        return { body: '', bare: true, signals: line.slice(disarm[0].length).split(/\s+/), disarm: true };
      }
      const quoted = /^trap\s+(['"])([\s\S]*)\1\s+(.*)$/.exec(line);
      if (quoted) {
        return { body: quoted[2]!, bare: false, signals: quoted[3]!.split(/\s+/), disarm: false };
      }
      const bare = new RegExp(`^trap\\s+(${NAME})\\s+(.*)$`).exec(line);
      if (bare) {
        return { body: bare[1]!, bare: true, signals: bare[2]!.split(/\s+/), disarm: false };
      }
      return null;
    })
    .filter((t): t is TrapStatement => t !== null);
}

export function classifyVerifyScript(content: string): TrapClassification {
  const definedFunctions = [...content.matchAll(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(\)\s*\{/gm)].map(
    (m) => m[1]!,
  );
  const traps = parseTraps(content).filter((t) => !t.disarm);

  const callsOwnFunction = (body: string) =>
    definedFunctions.some((fn) => new RegExp(`\\b${fn}\\b`).test(body));

  const armsFor = (sig: string) => traps.filter((t) => t.signals.includes(sig));

  /**
   * `(exit N)` seeds `$?` for cleanup's `rc=$?`; nothing may run between the seed and the handler
   * call.
   */
  const isCorrectSignalHandler = (t: TrapStatement, code: number) => {
    if (t.bare) return false;
    const seed = new RegExp(`\\(exit ${code}\\);\\s*(${NAME})\\b`).exec(t.body);
    if (!seed || !definedFunctions.includes(seed[1]!)) return false;
    return new RegExp(`exit ${code}\\s*;?\\s*$`).test(t.body.trim());
  };

  const correctFor = (sig: string, code: number) => {
    const arms = armsFor(sig);
    return arms.length > 0 && arms.every((t) => isCorrectSignalHandler(t, code));
  };

  const hasResumingSignalTrap = traps.some((t) => {
    if (!t.signals.some((s) => s === 'INT' || s === 'TERM')) return false;
    if (t.bare) return true;
    return !/\bexit\b/.test(t.body);
  });

  return {
    hasCleanupExitTrap: armsFor('EXIT').some((t) => callsOwnFunction(t.body)),
    hasCorrectIntTrap: correctFor('INT', 130),
    hasCorrectTermTrap: correctFor('TERM', 143),
    hasResumingSignalTrap,
    definedFunctions,
  };
}
