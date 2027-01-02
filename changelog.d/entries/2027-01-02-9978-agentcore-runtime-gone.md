- **`cdkd destroy` works after an AgentCore runtime was deleted by hand** (issue
  [#9978](https://github.com/go-to-k/cdkd/issues/9978)). AWS answers the delete
  of a missing `AWS::BedrockAgentCore::Runtime` with `AccessDeniedException`, so
  the destroy failed every time and left the runtime's role in AWS. cdkd now
  reads the runtime after that answer and goes on when it is gone, as
  CloudFormation does. A runtime that is still there, or that cannot be read,
  still fails the delete.
