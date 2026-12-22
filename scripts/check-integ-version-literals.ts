/**
 * Lambda version numbers per function or layer name never reset, even after delete and re-create,
 * so literal versions fail on re-run.
 */

const ALLOW_COMMENT = 'allow-version-literal';

export type VersionLiteralKind =
  | 'literal-qualifier'
  | 'literal-version-number'
  | 'literal-compare';

export interface VersionLiteralFinding {
  kind: VersionLiteralKind;
  text: string;
}

export interface VersionLiteralClassification {
  findings: VersionLiteralFinding[];
  lambdaQualifierArgs: number;
  variableQualifierArgs: number;
  aliasLiteralQualifierArgs: number;
  versionNumberArgs: number;
  versionCaptureVars: string[];
  versionCaptureCompares: number;
}

export function joinContinuedLines(content: string): string[] {
  const lines = content.split('\n');
  const joined: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    while (line.endsWith('\\') && i + 1 < lines.length) {
      line = `${line.slice(0, -1).trimEnd()} ${lines[++i]!.trim()}`;
    }
    joined.push(line);
  }
  return joined;
}

function optionValue(statement: string, option: string): string | null {
  const m = new RegExp(`${option}[= ]+("([^"]*)"|'([^']*)'|([^\\s'"]+))`).exec(statement);
  if (!m) return null;
  return m[2] ?? m[3] ?? m[4] ?? null;
}

const ALL_DIGITS = /^[0-9]+$/;
const HAS_VARIABLE = /\$/;

/** A `length(...)` query is a count, not a version. */
function isVersionishQuery(query: string): boolean {
  if (/length\s*\(/.test(query)) return false;
  return /(^|\.|\[)FunctionVersion($|\W)|(^|\.)Version($|\W)/.test(query);
}

export function classifyVerifyScript(content: string): VersionLiteralClassification {
  const statements = joinContinuedLines(content);
  const findings: VersionLiteralFinding[] = [];

  let lambdaQualifierArgs = 0;
  let variableQualifierArgs = 0;
  let aliasLiteralQualifierArgs = 0;
  let versionNumberArgs = 0;
  const versionCaptureVars: string[] = [];
  let versionCaptureCompares = 0;

  const classifyQualifier = (statement: string, qualifier: string) => {
    lambdaQualifierArgs++;
    if (ALL_DIGITS.test(qualifier)) {
      if (!statement.includes(ALLOW_COMMENT)) {
        findings.push({ kind: 'literal-qualifier', text: statement.trim() });
      }
    } else if (HAS_VARIABLE.test(qualifier)) {
      variableQualifierArgs++;
    } else {
      aliasLiteralQualifierArgs++;
    }
  };

  for (const statement of statements) {
    if (!/\baws\s+lambda\s/.test(statement)) continue;

    const functionName = optionValue(statement, '--function-name');
    if (functionName && functionName.includes(':')) {
      const qualifier = functionName.slice(functionName.lastIndexOf(':') + 1);
      const beforeQualifier = functionName.slice(0, functionName.lastIndexOf(':'));
      const insideExpansion = /\$\{[^}]*$/.test(beforeQualifier);
      if (qualifier.length > 0 && !insideExpansion) classifyQualifier(statement, qualifier);
    }

    const qualifierOpt = optionValue(statement, '--qualifier');
    if (qualifierOpt) classifyQualifier(statement, qualifierOpt);

    const versionNumber = optionValue(statement, '--version-number');
    if (versionNumber) {
      versionNumberArgs++;
      if (ALL_DIGITS.test(versionNumber) && !statement.includes(ALLOW_COMMENT)) {
        findings.push({ kind: 'literal-version-number', text: statement.trim() });
      }
    }

    const capture = /^\s*(?:local\s+)?([A-Za-z_][A-Za-z0-9_]*)=["']?\$\(\s*aws\s+lambda\s/.exec(
      statement,
    );
    if (capture) {
      const query = optionValue(statement, '--query');
      if (query && isVersionishQuery(query)) versionCaptureVars.push(capture[1]!);
    }
  }

  for (const statement of statements) {
    for (const varName of versionCaptureVars) {
      const varRef = `"?\\$\\{?${varName}\\}?"?`;
      const compare = new RegExp(
        `\\[\\[?\\s+${varRef}\\s+(!=|==|=|-eq|-ne|-gt|-ge|-lt|-le)\\s+("?)([^\\s\\]]+)\\2\\s+\\]?\\]`,
      ).exec(statement);
      if (!compare) continue;
      versionCaptureCompares++;
      if (ALL_DIGITS.test(compare[3]!) && !statement.includes(ALLOW_COMMENT)) {
        findings.push({ kind: 'literal-compare', text: statement.trim() });
      }
    }
  }

  return {
    findings,
    lambdaQualifierArgs,
    variableQualifierArgs,
    aliasLiteralQualifierArgs,
    versionNumberArgs,
    versionCaptureVars,
    versionCaptureCompares,
  };
}
