import {
  CrossPrefixReadError,
  CrossPrefixScanCache,
  isAccessDenied,
  isNotImplemented,
  type CrossPrefixScanResult,
  type CrossPrefixScanTarget,
} from './cross-prefix-stack-scan.js';

function unwrapReadError(error: unknown): unknown {
  return error instanceof CrossPrefixReadError ? error.cause : error;
}

export interface RegistryTarget extends CrossPrefixScanTarget {
  getRegistryMarker(
    stackName: string,
    region: string
  ): Promise<{ prefix: string; etag: string } | null>;
  claimRegistryMarker(
    stackName: string,
    region: string,
    ifMatch?: string
  ): Promise<'claimed' | 'conflict'>;
  lockUnderPrefix(prefix: string, stackName: string, region: string): Promise<boolean>;
}

type Marker = { prefix: string; etag: string } | null;

export function topLevelStackName(stackName: string): string {
  return stackName.split('~')[0]!;
}

export class CrossPrefixGuard {
  readonly scan: CrossPrefixScanCache;
  private readonly backend: RegistryTarget;
  private readonly readOnly: boolean;
  private readonly markers = new Map<string, Promise<Marker>>();
  private readonly answers = new Map<string, Promise<CrossPrefixScanResult>>();

  constructor(
    backend: RegistryTarget,
    opts: { readOnly?: boolean; scan?: CrossPrefixScanCache } = {}
  ) {
    this.backend = backend;
    this.readOnly = opts.readOnly === true;
    this.scan = opts.scan ?? new CrossPrefixScanCache(backend);
  }

  get target(): CrossPrefixScanCache['target'] {
    return this.scan.target;
  }

  full(
    stackName: string,
    region: string,
    when: 'prestart' | 'now' = 'now'
  ): Promise<CrossPrefixScanResult> {
    const key = JSON.stringify([stackName, region]);
    let answer = this.answers.get(key);
    if (answer === undefined) {
      answer = this.evaluate(stackName, region, false, when);
      this.answers.set(key, answer);
    } else if (when === 'now') {
      this.scan.target.rank(stackName, region, 'now');
    }
    return answer;
  }

  firstDeploy(stackName: string, region: string): Promise<CrossPrefixScanResult> {
    const key = JSON.stringify([stackName, region]);
    const answer = this.evaluate(stackName, region, true, 'now');
    this.answers.set(key, answer);
    return answer;
  }

  async knownMarker(stackName: string, region: string): Promise<Marker | undefined> {
    const read = this.markers.get(JSON.stringify([topLevelStackName(stackName), region]));
    if (read === undefined) return undefined;
    return read.catch(() => undefined);
  }

  private marker(top: string, region: string, fresh = false): Promise<Marker> {
    const key = JSON.stringify([top, region]);
    let read = fresh ? undefined : this.markers.get(key);
    if (read === undefined) {
      read = this.backend.getRegistryMarker(top, region);
      this.markers.set(key, read);
    }
    return read;
  }

  private async evaluate(
    stackName: string,
    region: string,
    firstDeploy: boolean,
    when: 'prestart' | 'now'
  ): Promise<CrossPrefixScanResult> {
    const top = topLevelStackName(stackName);
    const claimable = top === stackName && !this.readOnly;
    // A failed claim must still fall through to the read: a read-only identity must honor another
    // prefix's marker.
    if (firstDeploy && claimable && !this.markers.has(JSON.stringify([top, region]))) {
      const claimed = await this.claim(top, region);
      if (claimed === 'claimed') return { kind: 'clear' };
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      let marker: Marker;
      try {
        marker = await this.marker(top, region, attempt > 0);
      } catch (error) {
        return this.fallback(stackName, region, when, error);
      }

      if (marker === null) {
        if (firstDeploy) {
          if (!claimable) return { kind: 'clear' };
          const claimed = await this.claim(top, region);
          if (claimed === 'conflict') continue;
          if (claimed !== 'claimed') return this.fallback(stackName, region, when, claimed.error);
          return { kind: 'clear' };
        }
        const scanned = await this.scan.full(stackName, region, when);
        if (scanned.kind === 'clear' && claimable) {
          const claimed = await this.claim(top, region);
          if (claimed === 'conflict') continue;
        }
        return scanned;
      }

      if (marker.prefix === this.backend.prefix) return { kind: 'clear' };

      let held: Awaited<ReturnType<RegistryTarget['recordUnderPrefix']>>;
      let locked: boolean;
      try {
        held = await this.backend.recordUnderPrefix(marker.prefix, stackName, region);
        locked =
          held === 'holder'
            ? false
            : await this.backend.lockUnderPrefix(marker.prefix, top, region);
      } catch (error) {
        return isAccessDenied(error)
          ? { kind: 'denied', error, stage: 'probe' }
          : { kind: 'failed', error };
      }
      if (held === 'holder') return { kind: 'found', prefixes: [marker.prefix] };
      if (locked) return { kind: 'in-progress', prefix: marker.prefix };
      const stale = held === 'empty' ? [marker.prefix] : [];
      // Scan before taking over a stale marker: pairs predating the registry must not be hidden.
      const scanned = await this.scan.full(stackName, region, when);
      if (scanned.kind !== 'clear') return scanned;
      const allStale = [...new Set([...stale, ...(scanned.stale ?? [])])];
      const answer: CrossPrefixScanResult = {
        kind: 'clear',
        ...(allStale.length > 0 && { stale: allStale }),
      };
      if (!claimable) return answer;
      const claimed = await this.claim(top, region, marker.etag);
      if (claimed === 'conflict') continue;
      return answer;
    }
    return {
      kind: 'failed',
      error: new CrossPrefixReadError(
        `_cdkd-registry/${region}/${top}.json`,
        Object.assign(new Error('the marker changed twice while cdkd was claiming it'), {
          name: 'ConcurrentClaim',
        })
      ),
    };
  }

  private async claim(
    top: string,
    region: string,
    ifMatch?: string
  ): Promise<'claimed' | 'conflict' | { error: unknown }> {
    try {
      const result = await this.backend.claimRegistryMarker(top, region, ifMatch);
      if (result === 'claimed') {
        this.markers.set(
          JSON.stringify([top, region]),
          Promise.resolve({ prefix: this.backend.prefix, etag: '' })
        );
      }
      return result;
    } catch (error) {
      return { error };
    }
  }

  private async fallback(
    stackName: string,
    region: string,
    when: 'prestart' | 'now',
    error: unknown
  ): Promise<CrossPrefixScanResult> {
    if (!isAccessDenied(error) && !isNotImplemented(unwrapReadError(error))) {
      return { kind: 'failed', error };
    }
    const scanned = await this.scan.full(stackName, region, when);
    return scanned.kind === 'clear'
      ? { kind: 'denied', error, stage: 'registry', ...(scanned.stale && { stale: scanned.stale }) }
      : scanned;
  }
}
