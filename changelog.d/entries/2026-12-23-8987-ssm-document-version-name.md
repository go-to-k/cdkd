- **A document with a `VersionName` can be rolled back** (issue [#8987](https://github.com/go-to-k/cdkd/issues/8987)):
  an `AWS::SSM::Document` under `UpdateMethod: NewVersion` could not return to an earlier `VersionName`, because
  Systems Manager never reuses a version name and answers `DuplicateDocumentVersionName`. A rollback, a deploy of the
  old template and `cdkd drift --revert` all failed. cdkd now reads the version that has the name and, when it holds
  the content and every declared value being sent, makes it the default version instead of creating another one.
  CloudFormation fails here (`UPDATE_ROLLBACK_FAILED`). When that version differs, or declares attachments (AWS does
  not return their source), cdkd refuses, names the version and what differs, and asks for another `VersionName`;
  `cdkd rollback` then names `cdkd deploy` and `--orphan` instead of a re-run. A rollback or `cdkd drift --revert` of
  a document recorded without `UpdateMethod: NewVersion` now goes back in place instead of being
  refused; `--revert` still refuses one whose template declares `Attachments`, which would go out without them. The
  extra read happens only after AWS's refusal. Files: `src/provisioning/providers/ssm-document-provider.ts`,
  `src/deployment/retryable-errors/marks.ts`,
  `src/deployment/rollback-executor/replay-completed-settle.ts`.
