- **A request AWS refuses on its shape is no longer retried as IAM propagation**
  ([#9056](https://github.com/go-to-k/cdkd/issues/9056), `src/deployment/retry.ts`,
  `src/deployment/retryable-errors/fresh-principal-provenance.ts`). When a resource used a role the same deploy
  created, `cdkd deploy` retried every 4xx refusal of it for about 48 seconds, including
  `1 validation error detected: ... failed to satisfy constraint: Member must ...`, for example for a one-character
  Lambda environment variable name. The deploy now fails on the first answer. Other refusals of such a resource are
  retried as before.
