- **`cdkd drift --revert` no longer turns removed audit logging back on for a Cloud Control-routed Redshift cluster** (#8807). The old behavior:
  - Removing `LoggingProperties` from the template left the logging bucket in Cloud Control's read model.
  - Reverting any other drift, such as a maintenance window changed outside cdkd, then sent the read-back bag with that bucket in it.
  - The handler turned logging back on.

  The read model looks the same whether logging is on or off. When the template sets no logging, the revert now asks Redshift `DescribeLoggingStatus`:
  - Logging off: the revert sends `LoggingProperties` removed, as a deploy has since #8800.
  - Logging on (turned on outside cdkd, or accepted): the revert leaves it on.
  - Status unreadable: that cluster is not reverted and nothing is sent. The summary counts it as `feature status unreadable`; the read needs `redshift:DescribeLoggingStatus`.

  The change is in `src/cli/commands/drift/revert-off-feature-settings.ts` and `src/cli/commands/drift/revert-apply.ts`.
