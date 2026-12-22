import { Option } from 'commander';
import { awsEmulatorEnvName } from 'cdk-local/internal';

export function awsEmulatorOption(): Option {
  return new Option(
    '--aws-emulator [url]',
    'Run against a local AWS Emulator (default https://127.0.0.1:9297; the port selects ' +
      "~/.aws/emulator/<port>/): every AWS call uses the emulator's endpoint, CA and keys " +
      `only; --profile, --role-arn and credential env vars are ignored (env: ${awsEmulatorEnvName()})`
  );
}
