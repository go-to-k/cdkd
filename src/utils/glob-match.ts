/**
 * Never compile to a RegExp: several `*` backtrack exponentially, and other characters must stay
 * literal.
 */
export function globMatches(pattern: string, subject: string): boolean {
  const segments = pattern.split('*');
  if (segments.length === 1) return pattern === subject;

  const head = segments[0]!;
  const tail = segments[segments.length - 1]!;
  if (subject.length < head.length + tail.length) return false;
  if (!subject.startsWith(head) || !subject.endsWith(tail)) return false;

  const end = subject.length - tail.length;
  let cursor = head.length;
  for (let i = 1; i < segments.length - 1; i++) {
    const segment = segments[i]!;
    if (segment === '') continue;
    const at = subject.indexOf(segment, cursor);
    if (at === -1 || at + segment.length > end) return false;
    cursor = at + segment.length;
  }
  return true;
}

export function pathGlobMatches(pattern: string, subject: string): boolean {
  const p = pattern.split('/');
  const s = subject.split('/');
  let can: boolean[] = s.map(() => false).concat(true);
  for (let i = p.length - 1; i >= 0; i--) {
    const next: boolean[] = new Array<boolean>(s.length + 1).fill(false);
    if (p[i] === '**') {
      for (let j = s.length; j >= 0; j--) next[j] = can[j]! || (j < s.length && next[j + 1]!);
    } else {
      for (let j = 0; j < s.length; j++) next[j] = can[j + 1]! && globMatches(p[i]!, s[j]!);
    }
    can = next;
  }
  return can[0]!;
}
