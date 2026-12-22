import { getLogger } from '../utils/logger.js';

export type PatchOperation = 'add' | 'remove' | 'replace' | 'test';

export interface JsonPatchOp {
  op: PatchOperation;
  path: string;
  value?: unknown;
}

export class JsonPatchGenerator {
  private logger = getLogger().child('JsonPatchGenerator');

  generatePatch(
    previousProperties: Record<string, unknown>,
    desiredProperties: Record<string, unknown>
  ): JsonPatchOp[] {
    const patches: JsonPatchOp[] = [];

    for (const [key, value] of Object.entries(desiredProperties)) {
      // Own-key read: an inherited member such as `constructor` is not a previous value.
      const previousValue = Object.hasOwn(previousProperties, key)
        ? previousProperties[key]
        : undefined;

      if (previousValue === undefined) {
        patches.push({
          op: 'add',
          path: `/${this.escapeJsonPointer(key)}`,
          value,
        });
      } else if (!this.deepEqual(previousValue, value)) {
        // `add`, never `replace`: Cloud Control's read model can omit the key, failing the whole
        // patch.
        patches.push({
          op: 'add',
          path: `/${this.escapeJsonPointer(key)}`,
          value,
        });
      }
    }

    for (const key of Object.keys(previousProperties)) {
      if (!Object.hasOwn(desiredProperties, key)) {
        patches.push({
          op: 'remove',
          path: `/${this.escapeJsonPointer(key)}`,
        });
      }
    }

    this.logger.debug(`Generated ${patches.length} patch operations`);

    return patches;
  }

  generateFullReplacementPatch(properties: Record<string, unknown>): JsonPatchOp[] {
    return [
      {
        op: 'replace',
        path: '/',
        value: properties,
      },
    ];
  }

  private escapeJsonPointer(str: string): string {
    return str.replace(/~/g, '~0').replace(/\//g, '~1');
  }

  private deepEqual(a: unknown, b: unknown): boolean {
    if (a === b) return true;

    if (typeof a !== typeof b) return false;

    if (a === null || b === null) return false;

    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) return false;
      return a.every((item, index) => this.deepEqual(item, b[index]));
    }

    if (typeof a === 'object' && typeof b === 'object') {
      const aObj = a as Record<string, unknown>;
      const bObj = b as Record<string, unknown>;

      const aKeys = Object.keys(aObj);
      const bKeys = Object.keys(bObj);

      if (aKeys.length !== bKeys.length) return false;

      return aKeys.every((key) => Object.hasOwn(bObj, key) && this.deepEqual(aObj[key], bObj[key]));
    }

    return false;
  }
}
