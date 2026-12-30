- **A state machine, event rule or SSM document with invalid content fails at once**
  (issue [#9783](https://github.com/go-to-k/cdkd/issues/9783), recurrence of
  [#9056](https://github.com/go-to-k/cdkd/issues/9056)). When the same deploy
  created the resource's role, cdkd took `InvalidDefinition` (Step Functions),
  `InvalidEventPatternException` (EventBridge) and `InvalidDocumentContent` (SSM)
  for a role that had not propagated: it retried 26 times over 48 seconds and then
  blamed IAM propagation. These codes are about the sent document alone, so the
  deploy now fails on AWS's first answer. A refusal over the role is retried as
  before. Changed: `src/deployment/retryable-errors/fresh-principal-provenance.ts`.
