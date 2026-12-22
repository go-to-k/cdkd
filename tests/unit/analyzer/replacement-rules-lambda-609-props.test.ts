import { describe, it, expect } from 'vite-plus/test';
import {
  ReplacementRulesRegistry,
  durableConfigPresenceToggled,
} from '../../../src/analyzer/replacement-rules.js';

const LAMBDA = 'AWS::Lambda::Function';

describe('ReplacementRulesRegistry — Lambda Function #609 properties', () => {
  const registry = new ReplacementRulesRegistry();

  describe('TenancyConfig (create-only)', () => {
    it('is classified explicitly', () => {
      expect(registry.isClassified(LAMBDA, 'TenancyConfig')).toBe(true);
    });

    it('requires replacement when the isolation mode changes', () => {
      expect(
        registry.requiresReplacement(
          LAMBDA,
          'TenancyConfig',
          { TenantIsolationMode: 'PER_TENANT' },
          { TenantIsolationMode: 'NONE' }
        )
      ).toBe(true);
    });

    it('requires replacement when the block is added to an existing function', () => {
      expect(
        registry.requiresReplacement(LAMBDA, 'TenancyConfig', undefined, {
          TenantIsolationMode: 'PER_TENANT',
        })
      ).toBe(true);
    });
  });

  describe('DurableConfig (conditional on presence)', () => {
    it('is classified explicitly', () => {
      expect(registry.isClassified(LAMBDA, 'DurableConfig')).toBe(true);
    });

    it('does NOT require replacement for an in-place edit of an existing block', () => {
      expect(
        registry.requiresReplacement(
          LAMBDA,
          'DurableConfig',
          { ExecutionTimeout: 3600, RetentionPeriodInDays: 14 },
          { ExecutionTimeout: 7200, RetentionPeriodInDays: 21 }
        )
      ).toBe(false);
    });

    it('REQUIRES replacement when the block is added (AWS rejects the in-place add)', () => {
      expect(
        registry.requiresReplacement(LAMBDA, 'DurableConfig', undefined, {
          ExecutionTimeout: 3600,
        })
      ).toBe(true);
    });

    it('REQUIRES replacement when the block is removed (omission keeps the live value)', () => {
      expect(
        registry.requiresReplacement(
          LAMBDA,
          'DurableConfig',
          { ExecutionTimeout: 7200 },
          undefined
        )
      ).toBe(true);
    });

    it('treats null like absent on both sides', () => {
      expect(durableConfigPresenceToggled(null, { ExecutionTimeout: 3600 })).toBe(true);
      expect(durableConfigPresenceToggled({ ExecutionTimeout: 3600 }, null)).toBe(true);
      expect(durableConfigPresenceToggled(null, undefined)).toBe(false);
    });

    it('does not fire when both sides are absent', () => {
      expect(durableConfigPresenceToggled(undefined, undefined)).toBe(false);
    });

    it('compares an unresolved intrinsic on presence alone (conservative)', () => {
      expect(durableConfigPresenceToggled({ Ref: 'Param' }, { ExecutionTimeout: 3600 })).toBe(
        false
      );
      expect(durableConfigPresenceToggled(undefined, { Ref: 'Param' })).toBe(true);
    });
  });

  describe('in-place control-plane properties', () => {
    it('classifies CodeSigningConfigArn as updateable', () => {
      expect(registry.isClassified(LAMBDA, 'CodeSigningConfigArn')).toBe(true);
      expect(
        registry.requiresReplacement(LAMBDA, 'CodeSigningConfigArn', 'arn:csc:a', 'arn:csc:b')
      ).toBe(false);
    });

    it('classifies RuntimeManagementConfig as updateable', () => {
      expect(registry.isClassified(LAMBDA, 'RuntimeManagementConfig')).toBe(true);
      expect(
        registry.requiresReplacement(
          LAMBDA,
          'RuntimeManagementConfig',
          { UpdateRuntimeOn: 'Auto' },
          { UpdateRuntimeOn: 'FunctionUpdate' }
        )
      ).toBe(false);
    });
  });
});
