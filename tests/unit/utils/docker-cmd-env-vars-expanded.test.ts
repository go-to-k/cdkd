// go-to-k/cdkd#7993: an `--env-vars` value a `${NAME}` reference filled from
// cdkd's own environment is usually a credential, so `partitionSensitiveEnv`
// keeps it off the `docker run` argv without the caller listing it. The file is
// read through cdk-local's real reader, which records the filled names; each
// case uses its own variable names because that record is process-wide.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { readEnvVarsFileText } from 'cdk-local/internal';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  partitionSensitiveEnv,
  resetFinchArgvWarningsForTest,
} from '../../../src/utils/docker-cmd.js';
import { getLogger } from '../../../src/utils/logger.js';

function readEnvVars(body: unknown): unknown {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'cdkd-env-vars-')), 'env.json');
  writeFileSync(file, JSON.stringify(body));
  return JSON.parse(readEnvVarsFileText(file));
}

describe('partitionSensitiveEnv: --env-vars values filled by ${NAME}', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetFinchArgvWarningsForTest();
  });

  it('sends a filled value as a value-less -e KEY, never on the argv', () => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    vi.stubEnv('CDKD_TEST_7993_PW', 'filled-secret');
    expect(
      readEnvVars({ app: { FILLED_7993: '${CDKD_TEST_7993_PW}', LITERAL_7993: '$${X}' } })
    ).toEqual({ app: { FILLED_7993: 'filled-secret', LITERAL_7993: '${X}' } });

    const { flags, sensitiveEnv, collisions } = partitionSensitiveEnv(
      { FILLED_7993: 'filled-secret', LITERAL_7993: '${X}', HOST_7993: 'db' },
      new Set(),
      { platform: 'linux' }
    );
    expect(flags).toEqual(['-e', 'FILLED_7993', '-e', 'LITERAL_7993=${X}', '-e', 'HOST_7993=db']);
    expect(flags.join(' ')).not.toContain('filled-secret');
    expect(sensitiveEnv).toEqual({ FILLED_7993: 'filled-secret' });
    expect(collisions).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps a filled value whose name the spawn env cannot carry on the argv instead of dropping it, and warns once', () => {
    const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => undefined);
    vi.stubEnv('CDKD_TEST_7993_HOST', 'tcp://example:2375');
    readEnvVars({ app: { DOCKER_HOST: '${CDKD_TEST_7993_HOST}' } });

    const { flags, sensitiveEnv, collisions } = partitionSensitiveEnv(
      { DOCKER_HOST: 'tcp://example:2375' },
      new Set(),
      { platform: 'linux' }
    );
    expect(flags).toEqual(['-e', 'DOCKER_HOST=tcp://example:2375']);
    expect(sensitiveEnv).toEqual({});
    expect(collisions).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    const text = String(warn.mock.calls[0]?.[0]);
    expect(text).toContain('DOCKER_HOST');
    expect(text).toContain('passed on the docker run command line');
    expect(text).not.toContain('tcp://example:2375');

    partitionSensitiveEnv({ DOCKER_HOST: 'tcp://example:2375' }, new Set(), { platform: 'linux' });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('leaves a caller-marked secret on its own path (a docker-client name is still dropped)', () => {
    vi.stubEnv('CDKD_TEST_7993_PATH', '/opt/bin');
    readEnvVars({ app: { PATH: '${CDKD_TEST_7993_PATH}' } });

    const { flags, collisions } = partitionSensitiveEnv({ PATH: '/opt/bin' }, new Set(['PATH']), {
      platform: 'linux',
    });
    expect(flags).toEqual([]);
    expect(collisions).toEqual(['PATH']);
  });
});
