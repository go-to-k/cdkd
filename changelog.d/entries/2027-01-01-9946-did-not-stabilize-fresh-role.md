- **An AppSync merged API deploys with its own execution role** (issue
  [#9946](https://github.com/go-to-k/cdkd/issues/9946), recurrence of
  [#8106](https://github.com/go-to-k/cdkd/issues/8106)). When AWS refuses a
  Cloud Control create without saying why and the resource uses an IAM role the
  same deploy made seconds earlier, cdkd sends the create again. It did not do so
  for the sentence `Resource of type '...' with identifier '...' did not
  stabilize.`, so the associations of an API built with
  `appsync.Definition.fromSourceApis` failed on the first try and every deploy
  rolled back. cdkd now treats that sentence, and the two others with which
  CloudFormation's handler framework reports an internal error, as giving no
  reason. Without a new role the deploy still fails at once.
  Changed: `src/deployment/retryable-errors/fresh-principal-provenance.ts`.
