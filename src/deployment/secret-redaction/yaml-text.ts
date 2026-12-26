import { parse as parseYaml } from 'yaml';

/** Undefined for no YAML, and for an alias that stands inside its own anchor. */
export function parsedYaml(text: string): unknown {
  try {
    const yaml = parseYaml(text, { logLevel: 'error' }) as unknown;
    JSON.stringify(yaml);
    return yaml;
  } catch {
    return undefined;
  }
}
