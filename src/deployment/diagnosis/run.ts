import { startInterruptWatch } from '../../provisioning/interrupt-watch.js';
import { investigateCustomResource } from './custom-resource.js';
import {
  shownLines,
  type DiagnosisClients,
  type DiagnosisContext,
  type DiagnosisSection,
  createDiagnosisClients,
} from './context.js';
import { investigateEcsService } from './ecs-service.js';
import type { TextMasker } from './log-text.js';
import type { FailureToDiagnose } from './target.js';

export type InvestigationEnd = 'finished' | 'timed-out' | 'interrupted';

const INTERRUPT_POLL_MS = 100;
const MAX_FAILURES = 5;

/**
 * Runs lookups under one time limit and never throws. A lookup that ignores the abort is left
 * behind, and nothing it reports afterwards is kept.
 */
export async function withinDiagnosisBudget(
  options: {
    region: string;
    mask: TextMasker;
    budgetMs: number;
    clients?: DiagnosisClients;
    sleep?: (ms: number) => Promise<void>;
  },
  investigate: (ctx: DiagnosisContext) => Promise<void>
): Promise<InvestigationEnd> {
  const controller = new AbortController();
  const watch = startInterruptWatch('the failure diagnosis');
  const clients = options.clients ?? createDiagnosisClients(options.region);
  let timer: NodeJS.Timeout | undefined;
  let poll: NodeJS.Timeout | undefined;
  try {
    const stopped = new Promise<InvestigationEnd>((resolve) => {
      timer = setTimeout(() => resolve('timed-out'), options.budgetMs);
      poll = setInterval(() => {
        if (watch.isInterrupted()) resolve('interrupted');
      }, INTERRUPT_POLL_MS);
    });
    const work = investigate({
      region: options.region,
      clients,
      mask: options.mask,
      signal: controller.signal,
      sleep: options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    }).then(
      (): InvestigationEnd => 'finished',
      (): InvestigationEnd => 'finished'
    );
    return await Promise.race([work, stopped]);
  } finally {
    clearTimeout(timer);
    clearInterval(poll);
    controller.abort();
    watch.dispose();
    clients.destroy();
  }
}

export interface DiagnosedFailure {
  failure: FailureToDiagnose;
  sections: DiagnosisSection[];
}

export async function investigateFailures(
  failures: readonly FailureToDiagnose[],
  options: {
    region: string;
    mask: TextMasker;
    budgetMs: number;
    clients?: DiagnosisClients;
    sleep?: (ms: number) => Promise<void>;
  }
): Promise<{ diagnosed: DiagnosedFailure[]; end: InvestigationEnd; omitted: number }> {
  const diagnosed: DiagnosedFailure[] = failures
    .slice(0, MAX_FAILURES)
    .map((failure) => ({ failure, sections: [] }));
  let open = true;
  const end = await withinDiagnosisBudget(options, async (ctx) => {
    await Promise.allSettled(
      diagnosed.map(({ failure, sections }) => {
        const report = (section: DiagnosisSection): void => {
          if (!open) return;
          sections.push({ ...section, source: shownLines(ctx, section.source).join(' ') });
        };
        return failure.target.kind === 'ecs-service'
          ? investigateEcsService(ctx, failure, report)
          : investigateCustomResource(ctx, failure, report);
      })
    );
  });
  open = false;
  for (const { sections } of diagnosed) {
    sections.sort((a, b) => Number(a.secondary ?? false) - Number(b.secondary ?? false));
    for (const section of sections) delete section.secondary;
  }
  return { diagnosed, end, omitted: failures.length - diagnosed.length };
}

export function renderSections(sections: readonly DiagnosisSection[], indent: string): string[] {
  return sections.flatMap((section) => [
    `${indent}${section.source}:`,
    ...section.lines.map((line) => `${indent}  ${line}`),
  ]);
}
