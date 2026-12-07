import { describe, it, expect } from 'vite-plus/test';
import { timingsFromReports } from '../../../scripts/refresh-unit-timings.ts';

const result = (name: string, ms: number) => ({ name, startTime: 1000, endTime: 1000 + ms });
const localFiles = (files: string[]) => (rel: string) => files.includes(rel);

describe('timingsFromReports', () => {
  it('keys by the checkout-relative path, anchored on a file the checkout has', () => {
    const reports = [
      { testResults: [result('/home/runner/work/cdkd/cdkd/tests/unit/a/x.test.ts', 12.4)] },
      { testResults: [result('/home/runner/work/cdkd/cdkd/tests/unit/b.test.ts', 0.2)] },
    ];
    expect(timingsFromReports(reports, localFiles(['tests/unit/a/x.test.ts']))).toEqual({
      'tests/unit/a/x.test.ts': 12,
      'tests/unit/b.test.ts': 1,
    });
  });

  it('takes the LONGEST existing tail, so a machine dir named like a repo dir is not mistaken for it', () => {
    const reports = [{ testResults: [result('/x/tests/repo/tests/unit/a.test.ts', 5)] }];
    expect(timingsFromReports(reports, localFiles(['tests/unit/a.test.ts', 'a.test.ts']))).toEqual({
      'tests/unit/a.test.ts': 5,
    });
  });

  it('keeps a test file outside tests/unit/ under the same root', () => {
    const reports = [
      { testResults: [result('/r/cdkd/tests/unit/a.test.ts', 5), result('/r/cdkd/src/b.test.ts', 7)] },
    ];
    expect(timingsFromReports(reports, localFiles(['tests/unit/a.test.ts']))).toEqual({
      'src/b.test.ts': 7,
      'tests/unit/a.test.ts': 5,
    });
  });

  it('anchors on a later file when the first one was deleted since the run', () => {
    const reports = [
      { testResults: [result('/r/cdkd/tests/unit/gone.test.ts', 5), result('/r/cdkd/tests/unit/b.test.ts', 7)] },
    ];
    expect(timingsFromReports(reports, localFiles(['tests/unit/b.test.ts']))).toEqual({
      'tests/unit/b.test.ts': 7,
      'tests/unit/gone.test.ts': 5,
    });
  });

  it('accepts Windows separators', () => {
    const reports = [{ testResults: [result('D:\\a\\cdkd\\cdkd\\tests\\unit\\a.test.ts', 5)] }];
    expect(timingsFromReports(reports, localFiles(['tests/unit/a.test.ts']))).toEqual({ 'tests/unit/a.test.ts': 5 });
  });

  it('skips a file with no recorded time', () => {
    const reports = [
      { testResults: [result('/r/tests/unit/a.test.ts', 5), { name: '/r/tests/unit/b.test.ts' } as never] },
    ];
    expect(timingsFromReports(reports, localFiles(['tests/unit/a.test.ts']))).toEqual({ 'tests/unit/a.test.ts': 5 });
  });

  it('refuses reports it cannot place', () => {
    expect(() => timingsFromReports([], localFiles([]))).toThrow(/no test results/);
    expect(() =>
      timingsFromReports([{ testResults: [result('/elsewhere/a.test.ts', 5)] }], localFiles(['tests/unit/a.test.ts']))
    ).toThrow(/no tail/);
    expect(() =>
      timingsFromReports(
        [{ testResults: [result('/r/tests/unit/a.test.ts', 5), result('/other/tests/unit/b.test.ts', 5)] }],
        localFiles(['tests/unit/a.test.ts'])
      )
    ).toThrow(/outside the checkout root/);
  });
});
