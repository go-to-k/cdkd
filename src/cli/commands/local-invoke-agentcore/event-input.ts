import { readFileSync } from 'node:fs';
import { readEnvVarsFileText } from 'cdk-local/internal';
import { getLogger } from '../../../utils/logger.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import {
  describeJsonParseFailure,
  parseFailureDebugDetail,
  utf8ByteLength,
} from '../../../utils/json-parse-failure.js';
import { safeMsg } from '../../../utils/display-safe.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { type EnvOverrideFile } from '../../../local/env-resolver.js';
import type { LocalInvokeAgentCoreOptions } from './types.js';

export async function readEvent(options: LocalInvokeAgentCoreOptions): Promise<unknown> {
  if (options.event && options.eventStdin) {
    throw new CdkdError(
      '--event and --event-stdin are mutually exclusive.',
      'LOCAL_INVOKE_AGENTCORE_EVENT_FLAG_CONFLICT'
    );
  }
  if (options.eventStdin) {
    return parseEvent(await readStdin(), '<stdin>');
  }
  if (options.event) {
    let raw: string;
    try {
      raw = readFileSync(options.event, 'utf-8');
    } catch (err) {
      throw new CdkdError(
        `Failed to read --event file '${options.event}': ${describeAwsFailure(err).detail}`,
        'LOCAL_INVOKE_AGENTCORE_EVENT_READ_FAILED'
      );
    }
    return parseEvent(raw, options.event);
  }
  return {};
}

export function parseEvent(raw: string, source: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (err) {
    // V8's `SyntaxError` quotes the payload, so its text goes to `debug` only.
    getLogger().debug(safeMsg`Event payload failed to parse: ${parseFailureDebugDetail(err)}`);
    throw new CdkdError(
      `Failed to parse event payload from ${source} as JSON: ${describeJsonParseFailure(err, utf8ByteLength(raw))}`,
      'LOCAL_INVOKE_AGENTCORE_EVENT_PARSE_FAILED'
    );
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin as AsyncIterable<Buffer | string>) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf-8');
}

export async function* readStdinLines(): AsyncIterable<string> {
  const { createInterface } = await import('node:readline');
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      // Skip only empty lines; whitespace-only lines can be a deliberate signal to the agent.
      if (line.length === 0) continue;
      yield line;
    }
  } finally {
    rl.close();
  }
}

export const WS_REPL_PROMPT = '> ';

/**
 * Gate the prompt on stdin AND stdout TTY: a redirected stdout is the raw payload a consumer
 * parses.
 */
export function wrapWsOnMessage(
  sink: (text: string) => void,
  promptOnStdout: boolean
): (text: string) => void {
  if (!promptOnStdout) return sink;
  return (text) => {
    sink(text.endsWith('\n') ? text : `${text}\n`);
    sink(WS_REPL_PROMPT);
  };
}

export function readEnvOverridesFile(filePath: string | undefined): EnvOverrideFile | undefined {
  if (!filePath) return undefined;
  let raw: string;
  try {
    // A pipe-backed path (`<(...)`, `/dev/stdin`) is readable once; cdk-local's reader shares it
    // with the mixed-mode scan.
    raw = readEnvVarsFileText(filePath);
  } catch (err) {
    throw new CdkdError(
      `Failed to read --env-vars file '${filePath}': ${describeAwsFailure(err).detail}`,
      'LOCAL_INVOKE_AGENTCORE_ENV_VARS_READ_FAILED'
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    // V8's `SyntaxError` quotes env values (often secrets), so its text goes to `debug` only.
    getLogger().debug(safeMsg`--env-vars file failed to parse: ${parseFailureDebugDetail(err)}`);
    throw new CdkdError(
      `Failed to parse --env-vars file '${filePath}' as JSON: ${describeJsonParseFailure(err, utf8ByteLength(raw))}`,
      'LOCAL_INVOKE_AGENTCORE_ENV_VARS_PARSE_FAILED'
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CdkdError(
      `--env-vars file '${filePath}' must contain a JSON object at the top level.`,
      'LOCAL_INVOKE_AGENTCORE_ENV_VARS_NOT_OBJECT'
    );
  }
  return parsed as EnvOverrideFile;
}
