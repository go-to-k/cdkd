import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as path from 'node:path';
import { describe, it, expect } from 'vite-plus/test';
import { readLocalInvokeSource } from './_local-invoke-source.js';
import { readLocalRunTaskSource } from './_local-run-task-source.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const COMMANDS_DIR = path.join(__dirname, '../../../src/cli/commands');
const SRC_LOCAL_DIR = path.join(__dirname, '../../../src/local');
const readCmd = (file: string): string => readFileSync(path.join(COMMANDS_DIR, file), 'utf-8');
const readLocal = (file: string): string => readFileSync(path.join(SRC_LOCAL_DIR, file), 'utf-8');

/**
 * Source-level check: Docker Desktop resolves host.docker.internal natively, so integ cannot catch
 * dropped wiring.
 */
describe('host.docker.internal reachability wired at every cdkd-owned container run site', () => {
  it('docker-version.ts re-exports resolveHostGatewayExtraHosts from cdk-local', () => {
    const src = readLocal('docker-version.ts');
    expect(src).toMatch(/resolveHostGatewayExtraHosts/);
    expect(src).toMatch(/from 'cdk-local\/internal'/);
  });

  it('cdkd local invoke resolves the mapping and passes it to runDetached as extraHosts', () => {
    const src = readLocalInvokeSource();
    expect(src).toMatch(/resolveHostGatewayExtraHosts\(\)/);
    expect(src).toMatch(/extraHosts:\s*hostGatewayExtraHosts/);
  });

  it('cdkd local run-task resolves the mapping and sets it on the runEcsTask options', () => {
    const src = readLocalRunTaskSource();
    expect(src).toMatch(/resolveHostGatewayExtraHosts\(\)/);
    expect(src).toMatch(/runOpts\.hostGatewayExtraHosts\s*=/);
    expect(src).toMatch(/runEcsTask\(/);
  });

  it('ecs-task-runner merges the host-gateway mapping into the per-container --add-host flags', () => {
    const src = readLocal('ecs-task-runner.ts');
    expect(src).toMatch(/mergeHostGatewayAddHostFlags\(/);
    expect(src).toMatch(/hostGatewayExtraHosts/);
  });
});
