import { describe, it, expect } from 'vite-plus/test';
import { timingsFromReports } from '../../../scripts/refresh-unit-timings.ts';

const result = (name: string, ms: number) => ({ name, startTime: 1000, endTime: 1000 + ms });
const localDirs = (dirs: string[]) => (rel: string) => dirs.includes(rel);

describe('timingsFromReports', () => {
  it('keys by the checkout-relative path when every file shares tests/unit/', () => {
    const reports = [
      { testResults: [result('/home/runner/work/cdkd/cdkd/tests/unit/a/x.test.ts', 12.4)] },
      { testResults: [result('/home/runner/work/cdkd/cdkd/tests/unit/b.test.ts', 0.2)] },
    ];
    expect(timingsFromReports(reports, localDirs(['tests/unit', 'tests']))).toEqual({
      'tests/unit/a/x.test.ts': 12,
      'tests/unit/b.test.ts': 1,
    });
  });

  it('takes the LONGEST existing tail, so a checkout dir named like a repo dir is not mistaken for it', () => {
    // `/x/tests/` is the machine's path; `tests/unit` is the repository's.
    const reports = [{ testResults: [result('/x/tests/repo/tests/unit/a.test.ts', 5)] }];
    expect(timingsFromReports(reports, localDirs(['tests/unit', 'tests']))).toEqual({ 'tests/unit/a.test.ts': 5 });
  });

  it('accepts Windows separators', () => {
    const reports = [{ testResults: [result('D:\\a\\cdkd\\cdkd\\tests\\unit\\a.test.ts', 5)] }];
    expect(timingsFromReports(reports, localDirs(['tests/unit']))).toEqual({ 'tests/unit/a.test.ts': 5 });
  });

  it('refuses reports it cannot place', () => {
    expect(() => timingsFromReports([], localDirs([]))).toThrow(/no test results/);
    expect(() =>
      timingsFromReports([{ testResults: [result('/elsewhere/a.test.ts', 5)] }], localDirs(['tests/unit']))
    ).toThrow(/no tail/);
  });
});
