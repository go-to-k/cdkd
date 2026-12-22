import type { RecordedSecretValues } from '../../../deployment/secret-redaction.js';

/**
 * Writes go to `target`, live, not a copy; recorded pairs stay on this instance. Every
 * `Map.prototype` entry method must be overridden.
 */
export class SharedEntriesSecrets extends Map<string, string> {
  private readonly target: RecordedSecretValues;

  constructor(target: RecordedSecretValues) {
    super();
    this.target = target;
  }

  override get size(): number {
    return this.target.size;
  }

  override get(plaintext: string): string | undefined {
    return this.target.get(plaintext);
  }

  override has(plaintext: string): boolean {
    return this.target.has(plaintext);
  }

  override set(plaintext: string, expression: string): this {
    this.target.set(plaintext, expression);
    return this;
  }

  override delete(plaintext: string): boolean {
    return this.target.delete(plaintext);
  }

  override clear(): void {
    this.target.clear();
  }

  override keys(): MapIterator<string> {
    return this.target.keys();
  }

  override values(): MapIterator<string> {
    return this.target.values();
  }

  override entries(): MapIterator<[string, string]> {
    return this.target.entries();
  }

  override forEach(
    callback: (value: string, key: string, map: Map<string, string>) => void,
    thisArg?: unknown
  ): void {
    this.target.forEach((value, key) => callback.call(thisArg, value, key, this));
  }

  override [Symbol.iterator](): MapIterator<[string, string]> {
    return this.target[Symbol.iterator]();
  }

  getOrInsert(plaintext: string, expression: string): string {
    if (!this.target.has(plaintext)) this.target.set(plaintext, expression);
    return this.target.get(plaintext) as string;
  }

  getOrInsertComputed(plaintext: string, compute: (plaintext: string) => string): string {
    if (!this.target.has(plaintext)) this.target.set(plaintext, compute(plaintext));
    return this.target.get(plaintext) as string;
  }
}
