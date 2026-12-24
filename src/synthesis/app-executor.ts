import { withoutInjectedAwsRegion } from '../utils/injected-aws-region.js';
import { spawn } from 'node:child_process';
import { childProcessAwsEnv } from '../utils/child-process-aws-env.js';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getLogger } from '../utils/logger.js';
import { SynthesisError } from '../utils/error-handler.js';

export interface AppExecutorOptions {
  app: string;

  outputDir: string;

  context: Record<string, unknown>;

  region?: string;

  /** The region the user named with --region, which beats the shell's AWS_REGION. */
  namedRegion?: string;

  accountId?: string;
}

const CDK_ASM_VERSION = '38.0.0';

const CONTEXT_OVERFLOW_LIMIT = 32 * 1024;

function stripSurroundingQuotes(token: string): string {
  const quote = token[0];
  if (token.length >= 2 && (quote === '"' || quote === "'") && token.endsWith(quote)) {
    return token.slice(1, -1);
  }
  return token;
}

export class AppExecutor {
  private logger = getLogger().child('AppExecutor');

  async execute(options: AppExecutorOptions): Promise<void> {
    const { app, outputDir, context, region, namedRegion, accountId } = options;

    this.logger.debug('Executing CDK app:', app);
    this.logger.debug('Output directory:', outputDir);

    const env: Record<string, string> = {
      ...childProcessAwsEnv(withoutInjectedAwsRegion({ ...process.env }) as Record<string, string>),
      CDK_OUTDIR: outputDir,
    };

    if (region) {
      env['CDK_DEFAULT_REGION'] = region;
    }
    if (namedRegion) {
      env['AWS_REGION'] = namedRegion;
      env['AWS_DEFAULT_REGION'] = namedRegion;
    }
    if (accountId) {
      env['CDK_DEFAULT_ACCOUNT'] = accountId;
    }

    env['CDK_CLI_ASM_VERSION'] = CDK_ASM_VERSION;
    env['CDK_CLI_VERSION'] = '2.1000.0';

    let contextTempDir: string | undefined;
    const contextJson = JSON.stringify(context);

    if (Buffer.byteLength(contextJson, 'utf-8') > CONTEXT_OVERFLOW_LIMIT) {
      contextTempDir = mkdtempSync(join(tmpdir(), 'cdkd-context-'));
      const contextFile = join(contextTempDir, 'context.json');
      writeFileSync(contextFile, contextJson, 'utf-8');
      env['CONTEXT_OVERFLOW_LOCATION_ENV'] = contextFile;
      this.logger.debug('Context overflow: written to temp file');
    } else {
      env['CDK_CONTEXT_JSON'] = contextJson;
    }

    const commandLine = this.guessExecutable(app);
    this.logger.debug('Command line:', commandLine);

    try {
      await this.spawn(commandLine, env);
      this.logger.debug('CDK app execution completed');
    } finally {
      if (contextTempDir) {
        try {
          rmSync(contextTempDir, { recursive: true, force: true });
        } catch {
          // Ignore cleanup errors
        }
      }
    }
  }

  private guessExecutable(app: string): string {
    const trimmed = app.trim();
    const parts = trimmed.split(/\s+/);
    const first = parts[0];

    if (first === undefined || first === '') {
      return trimmed;
    }

    // Test only the first token: checking the whole command turns `node bin/app.js` into `"node"
    // "node" bin/app.js`.
    const entrypoint = stripSurroundingQuotes(first);
    if (entrypoint.endsWith('.js')) {
      parts[0] = `"${process.execPath}" "${entrypoint}"`;
      return parts.join(' ');
    }

    return trimmed;
  }

  private spawn(commandLine: string, env: Record<string, string>): Promise<void> {
    return new Promise((resolve, reject) => {
      const proc = spawn(commandLine, {
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: true,
        env,
        cwd: process.cwd(),
      });

      const stderrChunks: string[] = [];

      proc.stdout?.on('data', (data: Buffer) => {
        const line = data.toString().trim();
        if (line) {
          this.logger.debug('[app stdout]', line);
        }
      });

      proc.stderr?.on('data', (data: Buffer) => {
        const line = data.toString().trim();
        if (line) {
          stderrChunks.push(line);
          this.logger.info(line);
        }
      });

      proc.on('error', (error) => {
        reject(new SynthesisError(`Failed to execute CDK app: ${error.message}`, error));
      });

      proc.on('close', (code) => {
        if (code === 0) {
          resolve();
        } else {
          const stderr = stderrChunks.join('\n');
          reject(
            new SynthesisError(
              `CDK app exited with code ${code}${stderr ? `\n\nstderr:\n${stderr}` : ''}`
            )
          );
        }
      });
    });
  }
}
