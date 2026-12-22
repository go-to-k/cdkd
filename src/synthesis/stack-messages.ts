import { readFileSync } from 'node:fs';
import type { ArtifactManifest, MetadataEntry } from '../types/assembly.js';
import { displayStackName } from '../utils/display-safe.js';
import {
  describeFileReadFailure,
  displayAssemblyPath,
  renderAssemblyPathEscape,
  resolveAssemblyPath,
} from '../utils/assembly-path.js';
import { SynthesisError } from '../utils/error-handler.js';
import type { StackInfo } from './assembly-reader.js';

interface MessageLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface StackMessageOptions {
  strict?: boolean;

  ignoreErrors?: boolean;
}

export type StackMessageLevel = 'error' | 'warning' | 'info';

export interface StackMessage {
  level: StackMessageLevel;

  path: string;

  message: string;
}

const MESSAGE_ENTRY_TYPES: Record<string, StackMessageLevel> = {
  'aws:cdk:error': 'error',
  'aws:cdk:warning': 'warning',
  'aws:cdk:info': 'info',
};

export function collectStackMessages(
  assemblyDir: string,
  artifact: ArtifactManifest
): StackMessage[] {
  return stackMessagesFromMetadata(readMergedStackMetadata(assemblyDir, artifact));
}

export function readMergedStackMetadata(
  assemblyDir: string,
  artifact: ArtifactManifest
): Record<string, MetadataEntry[]> {
  const merged: Record<string, MetadataEntry[]> = { ...(artifact.metadata ?? {}) };

  if (artifact.additionalMetadataFile) {
    const resolved = resolveAssemblyPath(assemblyDir, artifact.additionalMetadataFile);
    if (!resolved.contained) {
      throw new SynthesisError(
        `Stack metadata file ${displayAssemblyPath(artifact.additionalMetadataFile)} ` +
          `${renderAssemblyPathEscape(resolved, assemblyDir)}`
      );
    }
    const metadataPath = resolved.path;
    let sideFile: Record<string, MetadataEntry[]>;
    try {
      sideFile = JSON.parse(readFileSync(metadataPath, 'utf-8')) as Record<string, MetadataEntry[]>;
      if (sideFile === null || typeof sideFile !== 'object' || Array.isArray(sideFile)) {
        throw new Error('expected a JSON object mapping construct paths to metadata entry arrays');
      }
      for (const [path, entries] of Object.entries(sideFile)) {
        if (!Array.isArray(entries)) {
          throw new Error(`entry for path ${displayStackName(path)} is not an array`);
        }
        merged[path] = [...(merged[path] ?? []), ...entries];
      }
    } catch (error) {
      // No `cause`: formatError would print Node's errno text on a `Caused by:` line, repeating
      // the path that `describeFileReadFailure` removes.
      throw new SynthesisError(
        `Failed to read stack metadata file ${displayAssemblyPath(metadataPath)}: ${describeFileReadFailure(error, metadataPath)}`
      );
    }
  }
  return merged;
}

export function stackMessagesFromMetadata(merged: Record<string, MetadataEntry[]>): StackMessage[] {
  const messages: StackMessage[] = [];
  for (const [path, entries] of Object.entries(merged)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      const type = entry?.type ?? '';
      const level = Object.hasOwn(MESSAGE_ENTRY_TYPES, type)
        ? MESSAGE_ENTRY_TYPES[type]
        : undefined;
      if (!level) continue;
      messages.push({
        level,
        path,
        message:
          typeof entry.data === 'string'
            ? entry.data
            : entry.data === undefined
              ? ''
              : JSON.stringify(entry.data),
      });
    }
  }
  return messages;
}

/**
 * Call after stack selection, so an error annotation in an unselected stack does not block the
 * run.
 */
export function processStackMessages(
  stacks: StackInfo[],
  logger: MessageLogger,
  options: StackMessageOptions = {}
): void {
  let hasErrors = false;
  let hasWarnings = false;

  for (const stack of stacks) {
    for (const msg of stack.messages ?? []) {
      switch (msg.level) {
        case 'warning':
          hasWarnings = true;
          logger.warn(`[Warning at ${msg.path}] ${msg.message}`);
          break;
        case 'info':
          logger.info(`[Info at ${msg.path}] ${msg.message}`);
          break;
        case 'error':
          hasErrors = true;
          logger.error(`[Error at ${msg.path}] ${msg.message}`);
          break;
      }
    }
  }

  const failAt: 'error' | 'none' | 'warn' = options.strict
    ? 'warn'
    : options.ignoreErrors
      ? 'none'
      : 'error';

  if (hasErrors && failAt !== 'none') {
    throw new SynthesisError('Found errors');
  }
  if (hasWarnings && failAt === 'warn') {
    throw new SynthesisError('Found warnings (--strict mode)');
  }
}
