/** Skip `Metadata` when walking: CloudFormation does not expand transforms there. */
export function containsMacro(template: unknown): boolean {
  if (!template || typeof template !== 'object' || Array.isArray(template)) {
    return false;
  }
  const t = template as Record<string, unknown>;
  if (hasTopLevelTransform(t)) {
    return true;
  }
  for (const section of ['Resources', 'Outputs', 'Mappings', 'Conditions', 'Rules'] as const) {
    const sub = t[section];
    if (sub && typeof sub === 'object' && hasFnTransformDeep(sub)) {
      return true;
    }
  }
  return false;
}

export function enumerateMacros(template: unknown): string[] {
  if (!template || typeof template !== 'object' || Array.isArray(template)) {
    return [];
  }
  const t = template as Record<string, unknown>;
  const seen = new Set<string>();
  const result: string[] = [];

  const top = t['Transform'];
  if (typeof top === 'string') {
    pushName(top, seen, result);
  } else if (Array.isArray(top)) {
    for (const entry of top) {
      if (typeof entry === 'string') {
        pushName(entry, seen, result);
      } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const name = (entry as Record<string, unknown>)['Name'];
        if (typeof name === 'string') pushName(name, seen, result);
      }
    }
  } else if (top && typeof top === 'object' && !Array.isArray(top)) {
    const name = (top as Record<string, unknown>)['Name'];
    if (typeof name === 'string') pushName(name, seen, result);
  }

  for (const section of ['Resources', 'Outputs', 'Mappings', 'Conditions', 'Rules'] as const) {
    const sub = t[section];
    if (sub && typeof sub === 'object') {
      collectFnTransformNames(sub, seen, result);
    }
  }
  return result;
}

function pushName(name: string, seen: Set<string>, out: string[]): void {
  if (seen.has(name)) return;
  seen.add(name);
  out.push(name);
}

function hasTopLevelTransform(t: Record<string, unknown>): boolean {
  const top = t['Transform'];
  if (top === undefined || top === null) return false;
  if (Array.isArray(top) && top.length === 0) return false;
  return true;
}

function hasFnTransformDeep(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (hasFnTransformDeep(item)) return true;
    }
    return false;
  }
  const obj = value as Record<string, unknown>;
  if (obj['Fn::Transform'] !== undefined && obj['Fn::Transform'] !== null) {
    return true;
  }
  for (const [key, sub] of Object.entries(obj)) {
    if (key === 'Metadata') continue;
    if (hasFnTransformDeep(sub)) return true;
  }
  return false;
}

function collectFnTransformNames(value: unknown, seen: Set<string>, out: string[]): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectFnTransformNames(item, seen, out);
    return;
  }
  const obj = value as Record<string, unknown>;
  const fnT = obj['Fn::Transform'];
  if (fnT && typeof fnT === 'object' && !Array.isArray(fnT)) {
    const name = (fnT as Record<string, unknown>)['Name'];
    if (typeof name === 'string') pushName(name, seen, out);
  }
  for (const [key, sub] of Object.entries(obj)) {
    if (key === 'Metadata') continue;
    collectFnTransformNames(sub, seen, out);
  }
}
