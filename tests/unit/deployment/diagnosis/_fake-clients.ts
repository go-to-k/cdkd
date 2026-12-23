import type { DiagnosisClients, DiagnosisContext } from '../../../../src/deployment/diagnosis/context.js';

export type Answers = Record<string, (input: Record<string, unknown>) => unknown>;

export function awsError(name: string, message = 'AWS message'): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

export function fakeClients(answers: Answers): {
  clients: DiagnosisClients;
  calls: { name: string; input: Record<string, unknown> }[];
} {
  const calls: { name: string; input: Record<string, unknown> }[] = [];
  const client = {
    send: async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      const name = command.constructor.name.replace(/Command$/, '');
      calls.push({ name, input: command.input });
      const answer = answers[name];
      if (answer === undefined) throw awsError('AccessDeniedException', 'User: arn:x is denied');
      return answer(command.input);
    },
    destroy: () => undefined,
  };
  const get = async (): Promise<never> => client as never;
  return {
    clients: { ecs: get, logs: get, lambda: get, cloudTrail: get, destroy: () => undefined },
    calls,
  };
}

export function fakeContext(
  answers: Answers,
  mask: (text: string) => string = (t) => t
): { ctx: DiagnosisContext; calls: { name: string; input: Record<string, unknown> }[] } {
  const { clients, calls } = fakeClients(answers);
  return {
    ctx: {
      region: 'us-east-1',
      clients,
      mask,
      signal: new AbortController().signal,
      sleep: () => new Promise((resolve) => setImmediate(resolve)),
    },
    calls,
  };
}
