import { describe, it, expect, beforeEach, afterEach } from 'vite-plus/test';
import { AwsClients } from '../../../src/utils/aws-clients.js';

describe('AwsClients — region-scoped siblings (issue #1957)', () => {
  let savedRegion: string | undefined;
  let savedDefaultRegion: string | undefined;

  beforeEach(() => {
    savedRegion = process.env['AWS_REGION'];
    savedDefaultRegion = process.env['AWS_DEFAULT_REGION'];
    delete process.env['AWS_REGION'];
    delete process.env['AWS_DEFAULT_REGION'];
  });

  afterEach(() => {
    if (savedRegion === undefined) delete process.env['AWS_REGION'];
    else process.env['AWS_REGION'] = savedRegion;
    if (savedDefaultRegion === undefined) delete process.env['AWS_DEFAULT_REGION'];
    else process.env['AWS_DEFAULT_REGION'] = savedDefaultRegion;
  });

  describe('configuredRegion', () => {
    it('reports the explicitly configured region', () => {
      expect(new AwsClients({ region: 'ap-northeast-1' }).configuredRegion).toBe('ap-northeast-1');
    });

    it('does NOT consult the environment', () => {
      process.env['AWS_REGION'] = 'eu-west-1';
      expect(new AwsClients({}).configuredRegion).toBeUndefined();
      expect(new AwsClients({ region: 'ap-northeast-1' }).configuredRegion).toBe('ap-northeast-1');
    });

    it('treats an empty configured region as unset', () => {
      expect(new AwsClients({ region: '' }).configuredRegion).toBeUndefined();
    });
  });

  describe('credentialConfig', () => {
    it('carries profile and explicit credentials but NEVER the region', () => {
      const credentials = { accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'secret' };
      const config = new AwsClients({ region: 'us-east-1', profile: 'p', credentials })
        .credentialConfig;
      expect(config).toEqual({ profile: 'p', credentials });
      expect(config).not.toHaveProperty('region');
    });

    it('omits absent halves rather than emitting undefined values', () => {
      expect(new AwsClients({ region: 'us-east-1' }).credentialConfig).toEqual({});
    });

    it('CLONES the credentials so a caller cannot mutate the source instance', () => {
      const credentials = { accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'secret' };
      const ambient = new AwsClients({ region: 'us-east-1', credentials });
      const taken = ambient.credentialConfig.credentials;
      expect(taken).not.toBe(credentials);
      taken!.accessKeyId = 'AKIAMUTATED';
      expect(ambient.credentialConfig.credentials?.accessKeyId).toBe('AKIAEXAMPLE');
    });
  });

  describe('withRegion', () => {
    it('overrides ONLY the region and hands the credential config to the real SDK client', async () => {
      const credentials = { accessKeyId: 'AKIAEXAMPLE', secretAccessKey: 'secret' };
      const ambient = new AwsClients({ region: 'us-east-1', credentials });

      const scoped = ambient.withRegion('ap-northeast-1');

      expect(scoped).not.toBe(ambient);
      expect(scoped.configuredRegion).toBe('ap-northeast-1');
      await expect(scoped.ssm.config.region()).resolves.toBe('ap-northeast-1');
      await expect(scoped.secretsManager.config.region()).resolves.toBe('ap-northeast-1');
      await expect(scoped.ssm.config.credentials()).resolves.toMatchObject(credentials);
      expect(ambient.configuredRegion).toBe('us-east-1');
      await expect(ambient.ssm.config.region()).resolves.toBe('us-east-1');

      ambient.destroy();
      scoped.destroy();
    });

    it('passes the --profile key through to the derived client', async () => {
      const ambient = new AwsClients({ region: 'us-east-1', profile: 'cdkd-lane-1957' });
      const scoped = ambient.withRegion('ap-northeast-1');

      expect(scoped.credentialConfig).toEqual({ profile: 'cdkd-lane-1957' });
      await expect(scoped.ssm.config.region()).resolves.toBe('ap-northeast-1');
      expect(scoped.ssm.config.profile).toBe('cdkd-lane-1957');

      ambient.destroy();
      scoped.destroy();
    });

    it('overrides a region the ambient resolved from the environment', async () => {
      process.env['AWS_REGION'] = 'us-east-1';
      const ambient = new AwsClients({ profile: 'cdkd-lane-1957' });
      const scoped = ambient.withRegion('ap-northeast-1');

      await expect(scoped.ssm.config.region()).resolves.toBe('ap-northeast-1');
      expect(scoped.credentialConfig).toEqual({ profile: 'cdkd-lane-1957' });

      ambient.destroy();
      scoped.destroy();
    });
  });
});
