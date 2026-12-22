import { bold, gray, green, red, yellow } from './colors.js';
import { displaySafe } from './display-safe.js';

export type ResourceOp = 'created' | 'updated' | 'deleted' | 'skipped';

export function formatResourceLine(
  op: ResourceOp,
  logicalId: string,
  resourceType: string,
  verbOverride?: string
): string {
  const body = `${bold(displaySafe(logicalId))} ${gray(`(${displaySafe(resourceType)})`)}`;
  const verb = verbOverride === undefined ? undefined : displaySafe(verbOverride);
  switch (op) {
    case 'created':
      return `${green('✓')} ${body} ${green(verb ?? 'created')}`;
    case 'updated':
      return `${yellow('✓')} ${body} ${yellow(verb ?? 'updated')}`;
    case 'deleted':
      return `${green('✓')} ${body} ${red(verb ?? 'deleted')}`;
    case 'skipped':
      return `${yellow('⚠')} ${body} ${yellow(verb ?? 'skipped')}`;
  }
}
