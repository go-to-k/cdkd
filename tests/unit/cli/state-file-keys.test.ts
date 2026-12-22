import { describe, it, expect } from 'vite-plus/test';
import {
  describeStateKey,
  STATE_FILE_SUFFIX,
  LOCK_FILE_SUFFIX,
  DEFAULT_STATE_PREFIX,
} from '../../../src/cli/commands/state-file-keys.js';
import { LEGACY_KEY_DEPTH } from '../../../src/state/s3-state-backend.js';

describe('DIFFERENTIAL vs the pre-fix behaviour — the change is exactly three classes', () => {
  const PRE_FIX_REGION = /^[a-z]{2}(-[a-z]+)+-\d+$/;
  function preFixDescribe(key: string, suffix: string): string {
    const segments = key.slice(0, -suffix.length).split('/');
    const last = segments[segments.length - 1] ?? key;
    const secondLast = segments[segments.length - 2];
    if (secondLast !== undefined && PRE_FIX_REGION.test(last)) return `${secondLast} (${last})`;
    return last;
  }

  // `cdkd/` (trailing empty segment) is the only way the walk reaches the empty-segment class.
  const PREFIXES = ['cdkd', 'cdkd/team-a', 'myteam', 'myteam/sub', 'cdkd-backup', 'cdkd/'];
  const TAILS = [
    'MyStack',
    'demo-app-1',
    'api-prod-1',
    'db-prod-1',
    'mystack-foo-1',
    'us-east-1',
    'eusc-de-east-1',
    'us-gov-west-1',
    'not-a-region',
  ];

  it('differs from pre-fix ONLY on eusc regions, known-prefix legacy repairs and empty segments', () => {
    const unexpected: string[] = [];
    let eusc = 0;
    let legacyRepair = 0;
    let emptySegment = 0;

    for (const suffix of [STATE_FILE_SUFFIX, LOCK_FILE_SUFFIX]) {
      for (const prefix of PREFIXES) {
        for (const tail of TAILS) {
          for (const key of [`${prefix}/${tail}${suffix}`, `${prefix}/Stack/${tail}${suffix}`]) {
            const now = describeStateKey(key, suffix, DEFAULT_STATE_PREFIX);
            const before = preFixDescribe(key, suffix);
            if (now === before) continue;

            const segments = key.slice(0, -suffix.length).split('/');
            const last = segments[segments.length - 1];
            const secondLast = segments[segments.length - 2];
            const record = `${key}: ${JSON.stringify(before)} -> ${JSON.stringify(now)}`;

            if (tail === 'eusc-de-east-1' && secondLast !== undefined && secondLast !== '') {
              if (now === `${secondLast} (${last})`) eusc += 1;
              else unexpected.push(record);
            } else if (key === `${DEFAULT_STATE_PREFIX}/${tail}${suffix}`) {
              if (now === tail) legacyRepair += 1;
              else unexpected.push(record);
            } else if (secondLast === '') {
              if (now === last) emptySegment += 1;
              else unexpected.push(record);
            } else {
              unexpected.push(record);
            }
          }
        }
      }
    }

    expect(unexpected).toEqual([]);
    expect(eusc).toBeGreaterThan(0);
    expect(legacyRepair).toBeGreaterThan(0);
    expect(emptySegment).toBeGreaterThan(0);
  });
});

describe('the legacy-layout depth constant agrees with the state backend', () => {
  // `state-file-keys.ts` keeps its own constant, one less than `LEGACY_KEY_DEPTH`, because a value
  // import breaks suites that mock the backend.
  it('a key at LEGACY_KEY_DEPTH takes the legacy arm', () => {
    const underPrefix = LEGACY_KEY_DEPTH - 1;
    expect(underPrefix).toBe(1);
    const stack = 'demo-app-1';
    const key = `cdkd/${'/'.repeat(0)}${stack}${STATE_FILE_SUFFIX}`;
    expect(key.slice('cdkd/'.length, -STATE_FILE_SUFFIX.length).split('/')).toHaveLength(
      underPrefix
    );
    // Region-shaped on purpose: the shape heuristic would answer differently, so this proves the
    // legacy arm ran.
    expect(describeStateKey(key, STATE_FILE_SUFFIX, DEFAULT_STATE_PREFIX)).toBe(stack);
  });
});

describe('describeStateKey region-segment recognition (issue #2001)', () => {
  const key = (stack: string, region: string): string =>
    `cdkd/${stack}/${region}/${'state.json'}`;

  const REGIONS = [
    'us-east-1',
    'ap-northeast-1',
    'ap-southeast-7',
    'mx-central-1',
    'il-central-1',
    'us-gov-west-1',
    'cn-north-1',
    'us-iso-east-1',
    'us-isob-east-1',
    'eu-isoe-west-1',
    'us-isof-south-1',
    'eusc-de-east-1',
  ];

  it.each(REGIONS)('%s is recognised as the region segment', (region) => {
    expect(describeStateKey(key('MyStack', region))).toBe(`MyStack (${region})`);
  });

  it('names the STACK, not the region, for a European Sovereign Cloud key', () => {
    const described = describeStateKey(key('PaymentsApi', 'eusc-de-east-1'));
    expect(described).toContain('PaymentsApi');
    expect(described).not.toBe('eusc-de-east-1');
  });

  it('recognises the region under a custom --state-prefix, at any depth', () => {
    expect(describeStateKey('team/infra/prod/Api/eusc-de-east-1/state.json')).toBe(
      'Api (eusc-de-east-1)'
    );
  });

  it('describes a lock key with the same recognition', () => {
    expect(describeStateKey(`cdkd/MyStack/eusc-de-east-1/lock.json`, LOCK_FILE_SUFFIX)).toBe(
      'MyStack (eusc-de-east-1)'
    );
  });

  describe('NEGATIVE — what must still NOT be read as a region', () => {
    it('a legacy region-less key returns the stack name alone', () => {
      expect(describeStateKey('cdkd/MyStack/state.json')).toBe('MyStack');
    });

    it.each([
      'mystack-foo-1',
      'demo-app-1',
      'api-prod-1',
      'dev-api-1',
      'core-api-1',
      'test-stack-2',
      'data-eu-west-2',
    ])('stack name %s is not region-shaped — NO known prefix, so the pattern alone must hold', (stack) => {
      expect(describeStateKey(`anyprefix/${stack}/state.json`)).toBe(stack);
      expect(describeStateKey(`team/nested/${stack}/state.json`)).toBe(stack);
    });

    it('a segment with no trailing number is not a region', () => {
      expect(describeStateKey('cdkd/MyStack/not-a-region/state.json')).toBe('not-a-region');
    });

    it('a segment with no hyphen group is not a region', () => {
      expect(describeStateKey('cdkd/MyStack/useast1/state.json')).toBe('useast1');
    });

    it('an uppercase segment is not a region', () => {
      expect(describeStateKey('cdkd/Stack/EUSC-DE-EAST-1/state.json')).toBe('EUSC-DE-EAST-1');
    });
  });

  describe('EXACT classification when the caller knows its prefix', () => {
    it('reads the legacy layout correctly for a TWO-LETTER region-shaped stack name', () => {
      const key = 'cdkd/db-prod-1/state.json';
      expect(describeStateKey(key, STATE_FILE_SUFFIX, DEFAULT_STATE_PREFIX)).toBe('db-prod-1');
      expect(describeStateKey(key)).toBe('cdkd (db-prod-1)');
    });

    it.each(['prod-api-1', 'api-gw-2', 'data-eu-west-2', 'core-api-1', 'demo-app-1'])(
      'legacy stack name %s is not mistaken for a region, with OR without a known prefix',
      (stack) => {
        expect(
          describeStateKey(`cdkd/${stack}/state.json`, STATE_FILE_SUFFIX, DEFAULT_STATE_PREFIX)
        ).toBe(stack);
        expect(describeStateKey(`cdkd/${stack}/state.json`)).toBe(stack);
      }
    );

    it('still pairs stack and region in the v2 layout', () => {
      expect(
        describeStateKey('cdkd/MyStack/eusc-de-east-1/state.json', STATE_FILE_SUFFIX, DEFAULT_STATE_PREFIX)
      ).toBe('MyStack (eusc-de-east-1)');
    });

    it('does NOT claim the two-segment case — a nested custom prefix is legacy there', () => {
      expect(
        describeStateKey('cdkd/team-a/MyStack/state.json', STATE_FILE_SUFFIX, DEFAULT_STATE_PREFIX)
      ).toBe('MyStack');
      expect(
        describeStateKey(
          'cdkd/MyStack/eusc-de-east-1/state.json',
          STATE_FILE_SUFFIX,
          DEFAULT_STATE_PREFIX
        )
      ).toBe('MyStack (eusc-de-east-1)');
    });

    it('applies to lock keys in both layouts', () => {
      expect(
        describeStateKey('cdkd/demo-app-1/lock.json', LOCK_FILE_SUFFIX, DEFAULT_STATE_PREFIX)
      ).toBe('demo-app-1');
      expect(
        describeStateKey('cdkd/MyStack/eusc-de-east-1/lock.json', LOCK_FILE_SUFFIX, DEFAULT_STATE_PREFIX)
      ).toBe('MyStack (eusc-de-east-1)');
    });

    it('a FOREIGN-prefix legacy key is protected by the pattern, not by this rule', () => {
      expect(
        describeStateKey('myteam/demo-app-1/state.json', STATE_FILE_SUFFIX, DEFAULT_STATE_PREFIX)
      ).toBe('demo-app-1');
      expect(
        describeStateKey('myteam/sub/api-prod-1/state.json', STATE_FILE_SUFFIX, DEFAULT_STATE_PREFIX)
      ).toBe('api-prod-1');
      expect(
        describeStateKey('cdkd-backup/demo-app-1/state.json', STATE_FILE_SUFFIX, DEFAULT_STATE_PREFIX)
      ).toBe('demo-app-1');
      expect(
        describeStateKey('myteam/api-prod-1/lock.json', LOCK_FILE_SUFFIX, DEFAULT_STATE_PREFIX)
      ).toBe('api-prod-1');
      expect(
        describeStateKey('cdkd/team-a/demo-app-1/state.json', STATE_FILE_SUFFIX, DEFAULT_STATE_PREFIX)
      ).toBe('demo-app-1');
    });

    it('FALLS BACK to shape for a key under a FOREIGN prefix', () => {
      const key = 'team/infra/prod/Api/eusc-de-east-1/state.json';
      expect(describeStateKey(key, STATE_FILE_SUFFIX, DEFAULT_STATE_PREFIX)).toBe(
        'Api (eusc-de-east-1)'
      );
    });

    it('falls back to shape at a depth cdkd never writes', () => {
      expect(
        describeStateKey('cdkd/a/b/c/state.json', STATE_FILE_SUFFIX, DEFAULT_STATE_PREFIX)
      ).toBe('c');
    });

    it('tolerates a knownPrefix spelled with a trailing slash', () => {
      expect(describeStateKey('cdkd/demo-app-1/state.json', STATE_FILE_SUFFIX, 'cdkd/')).toBe(
        'demo-app-1'
      );
      expect(
        describeStateKey('cdkd/MyStack/eusc-de-east-1/state.json', STATE_FILE_SUFFIX, 'cdkd/')
      ).toBe('MyStack (eusc-de-east-1)');
    });

    it('an empty knownPrefix does not disable the whole-bucket fallback', () => {
      expect(describeStateKey('cdkd/MyStack/us-east-1/state.json', STATE_FILE_SUFFIX, '')).toBe(
        'MyStack (us-east-1)'
      );
    });

    it('a NESTED custom prefix still pairs via the shape heuristic', () => {
      expect(
        describeStateKey('cdkd/team/Api/eusc-de-east-1/state.json', STATE_FILE_SUFFIX, DEFAULT_STATE_PREFIX)
      ).toBe('Api (eusc-de-east-1)');
    });

    it('an empty segment falls through rather than pairing onto nothing', () => {
      expect(
        describeStateKey('cdkd//us-east-1/state.json', STATE_FILE_SUFFIX, DEFAULT_STATE_PREFIX)
      ).toBe('us-east-1');
    });
  });

  it('STATE_FILE_SUFFIX is the default suffix', () => {
    expect(describeStateKey(`cdkd/S/eusc-de-east-1${STATE_FILE_SUFFIX}`)).toBe(
      'S (eusc-de-east-1)'
    );
  });
});
