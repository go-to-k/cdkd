import { getLogger } from '../../../utils/logger.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { type AgentCoreInvokeResult } from '../../../local/agentcore-client.js';
import {
  type McpInvokeResult,
  type McpJsonRpcRequest,
} from '../../../local/agentcore-mcp-client.js';
import {
  type A2aInvokeResult,
  type A2aJsonRpcRequest,
} from '../../../local/agentcore-a2a-client.js';
import { type AgentCoreWsResult } from '../../../local/agentcore-ws-client.js';

export function emitResult(result: AgentCoreInvokeResult): void {
  const logger = getLogger();
  if (result.status >= 400) {
    logger.warn(`Agent /invocations returned HTTP ${result.status}.`);
    process.exitCode = 1;
  }
  if (result.streamed) {
    process.stdout.write('\n');
    return;
  }
  process.stdout.write(`${result.raw}\n`);
}

export function emitWsResult(result: AgentCoreWsResult): void {
  process.stdout.write('\n');
  getLogger().debug(`Agent /ws closed after ${result.frames} frame(s).`);
}

export function buildMcpRequest(event: unknown): McpJsonRpcRequest {
  if (event === undefined || event === null) return { method: 'tools/list', params: {} };
  if (typeof event !== 'object' || Array.isArray(event)) {
    throw new CdkdError(
      'MCP --event must be a JSON object describing a JSON-RPC request ' +
        '(e.g. {"method":"tools/call","params":{"name":"...","arguments":{...}}}).',
      'LOCAL_INVOKE_AGENTCORE_MCP_EVENT_INVALID'
    );
  }
  const obj = event as Record<string, unknown>;
  if (Object.keys(obj).length === 0) return { method: 'tools/list', params: {} };
  if (typeof obj['method'] !== 'string') {
    throw new CdkdError(
      'MCP --event must include a string "method" (a JSON-RPC method such as ' +
        `"tools/list" or "tools/call"). Got keys: ${Object.keys(obj).join(', ')}.`,
      'LOCAL_INVOKE_AGENTCORE_MCP_EVENT_INVALID'
    );
  }
  return {
    method: obj['method'],
    ...(obj['params'] !== undefined && { params: obj['params'] }),
  };
}

export function emitMcpResult(result: McpInvokeResult): void {
  if (!result.ok) {
    getLogger().warn('MCP server returned a JSON-RPC error.');
    process.exitCode = 1;
  }
  process.stdout.write(`${result.raw}\n`);
}

export function buildA2aRequest(event: unknown): A2aJsonRpcRequest {
  if (event === undefined || event === null) return { method: 'agent/getCard', params: {} };
  if (typeof event !== 'object' || Array.isArray(event)) {
    throw new CdkdError(
      'A2A --event must be a JSON object describing a JSON-RPC request ' +
        '(e.g. {"method":"tasks/send","params":{"id":"...","message":{...}}}).',
      'LOCAL_INVOKE_AGENTCORE_A2A_EVENT_INVALID'
    );
  }
  const obj = event as Record<string, unknown>;
  if (Object.keys(obj).length === 0) return { method: 'agent/getCard', params: {} };
  if (typeof obj['method'] !== 'string') {
    throw new CdkdError(
      'A2A --event must include a string "method" (a JSON-RPC method such as ' +
        `"agent/getCard" or "tasks/send"). Got keys: ${Object.keys(obj).join(', ')}.`,
      'LOCAL_INVOKE_AGENTCORE_A2A_EVENT_INVALID'
    );
  }
  return {
    method: obj['method'],
    ...(obj['params'] !== undefined && { params: obj['params'] }),
  };
}

export function emitA2aResult(result: A2aInvokeResult): void {
  if (!result.ok) {
    getLogger().warn('A2A server returned a JSON-RPC error.');
    process.exitCode = 1;
  }
  process.stdout.write(`${result.raw}\n`);
}

export function platformToArchitecture(platform: string): 'x86_64' | 'arm64' {
  return platform === 'linux/amd64' ? 'x86_64' : 'arm64';
}

export type AgentCorePlatformSource = 'flag' | 'template' | 'default' | 'unresolved';

export function resolveAgentCorePlatform(
  explicit: string | undefined,
  resource: { Properties?: Record<string, unknown> } | undefined
): { platform: string; source: AgentCorePlatformSource } {
  if (explicit !== undefined) return { platform: explicit, source: 'flag' };
  const cpu = resource?.Properties?.['CpuConfigurations'];
  if (cpu === undefined) return { platform: 'linux/arm64', source: 'default' };
  if (!Array.isArray(cpu)) return { platform: 'linux/arm64', source: 'unresolved' };
  if (cpu.length === 0) return { platform: 'linux/arm64', source: 'default' };
  const first: unknown = cpu[0];
  if (first === null || typeof first !== 'object' || Array.isArray(first)) {
    return { platform: 'linux/arm64', source: 'unresolved' };
  }
  if (Object.keys(first).some((k) => k === 'Ref' || k.startsWith('Fn::'))) {
    return { platform: 'linux/arm64', source: 'unresolved' };
  }
  const arch = (first as Record<string, unknown>)['Architecture'];
  if (arch === undefined) return { platform: 'linux/arm64', source: 'default' };
  if (arch === 'X86_64') return { platform: 'linux/amd64', source: 'template' };
  if (arch === 'ARM64') return { platform: 'linux/arm64', source: 'template' };
  return { platform: 'linux/arm64', source: 'unresolved' };
}
