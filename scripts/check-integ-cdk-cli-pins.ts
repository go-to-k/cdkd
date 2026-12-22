const CDK_VERBS =
  'deploy|synth|synthesize|bootstrap|destroy|diff|migrate|import|watch|ls|list|context|acknowledge|doctor|version|gc|rollback|init|drift|notices|metadata|--version';

const PROSE_COMMANDS =
  /^(?:echo|printf|grep|egrep|fgrep|cat|sed|awk|jq|python3?|node|comm|diff|read)\b/;

function joinContinuations(script: string): string {
  return script.replace(/\\\n\s*/g, ' ');
}

function stripHeredocs(script: string): string {
  const out: string[] = [];
  const lines = script.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    out.push(line);
    const m = line.match(/<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/);
    if (!m) continue;
    const terminator = m[1];
    const endRe = new RegExp(`^\\s*${terminator}\\s*$`);
    i += 1;
    while (i < lines.length && !endRe.test(lines[i])) i += 1;
    if (i < lines.length) out.push(lines[i]);
  }
  return out.join('\n');
}

function stripComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '\\' && inDouble) {
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(line[i - 1])) return line.slice(0, i);
    }
  }
  return line;
}

function commandSegments(line: string): string[] {
  const segments: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '\\' && inDouble) {
      current += ch + (line[i + 1] ?? '');
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (!inSingle && !inDouble && /[;&|()`]/.test(ch)) {
      segments.push(current);
      current = '';
      continue;
    }
    if (!inSingle && !inDouble && ch === '$' && line[i + 1] === '(') {
      segments.push(current);
      current = '';
      i += 1;
      continue;
    }
    current += ch;
  }
  segments.push(current);
  return segments.map((s) => s.trim()).filter((s) => s.length > 0);
}

function stripToCommandWord(segment: string): string {
  let s = segment;
  let prev;
  do {
    prev = s;
    s = s.replace(/^\{\s+/, '');
    s = s.replace(/^(?:!|if|then|else|elif|do|while|until|time)\s+/, '');
    s = s.replace(/^timeout\s+(?:-\S+\s+)*\d+\S*\s+/, '');
    s = s.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, '');
  } while (s !== prev);
  return s;
}

export interface CdkCliUsage {
  bareInvocations: number;
  npxInvocations: number;
  explicitBinInvocations: number;
  hasPathPrepend: boolean;
  hasFixtureInstall: boolean;
  installIsConditional: boolean;
  hasCdkBinGuard: boolean;
  cdkBinPointsAtLocalBin: boolean;
}

export function classifyCdkCliUsage(script: string): CdkCliUsage {
  const lines = stripHeredocs(joinContinuations(script))
    .split('\n')
    .map(stripComment)
    .filter((l) => l.trim().length > 0);

  let bare = 0;
  let npx = 0;
  let explicitBin = 0;
  let hasPathPrepend = false;
  let hasFixtureInstall = false;
  let installIsConditional = false;
  let hasCdkBinGuard = false;
  const binVarsUsed = new Set<string>();
  const binVarsLocal = new Set<string>();
  const binDirVars = new Set<string>();

  const verbRe = new RegExp(
    `^cdk\\s+(?:[-\\w]+\\s+(?:"[^"]*"|'[^']*'|\\S+)\\s+)*?(?:${CDK_VERBS})\\b`,
  );
  const npxRe = new RegExp(
    `^(?:npx(?:\\s+--\\S+)*|pnpm\\s+(?:exec|dlx)|npm\\s+exec|yarn(?:\\s+run)?)\\s+(?:aws-cdk@\\S+|cdk)\\s+(?:${CDK_VERBS})\\b`,
  );
  const binRe = new RegExp(`^"?\\$\\{?(\\w*CDK_BIN\\w*)\\}?"?\\s+(?:${CDK_VERBS})\\b`);

  const namesLocalBin = (text: string, suffix: string): boolean => {
    if (new RegExp(`node_modules/\\.bin${suffix}`).test(text)) return true;
    return [...binDirVars].some((v) =>
      new RegExp(`\\$\\{?${v}\\}?${suffix}`).test(text),
    );
  };

  for (const line of lines) {
    for (const rawSegment of commandSegments(line)) {
      const segment = stripToCommandWord(rawSegment);
      if (PROSE_COMMANDS.test(segment)) continue;

      const binDef = segment.match(/^(\w*CDK_BIN\w*)=["']?[^"'\n]*node_modules\/\.bin\/cdk/);
      if (binDef) binVarsLocal.add(binDef[1]);
      const dirDef = segment.match(/^(\w+)=["']?[^"'\n]*node_modules\/\.bin["']?\s*$/);
      if (dirDef) binDirVars.add(dirDef[1]);

      if (/^export\s+PATH=/.test(segment) && namesLocalBin(segment, ':')) {
        hasPathPrepend = true;
      }
      if (/^(?:\[\[?|test)\s/.test(segment) && /-[xfe]\s/.test(segment) && namesLocalBin(segment, '/cdk')) {
        hasCdkBinGuard = true;
      }
      if (/^command\s+-v\s+cdk\b/.test(segment)) hasCdkBinGuard = true;

      if (/^(?:npm|pnpm|yarn|vp)\s+(?:install|i)\b/.test(segment)) {
        const rootScoped = /REPO_ROOT|ROOT_DIR/.test(rawSegment) || /REPO_ROOT|ROOT_DIR/.test(line);
        if (!rootScoped) {
          hasFixtureInstall = true;
          if (/\|\||&&|^\s*(?:if|while|until)\b|;\s*then\b/.test(line)) {
            installIsConditional = true;
          }
        }
      }

      if (npxRe.test(segment)) {
        npx += 1;
      } else if (verbRe.test(segment)) {
        bare += 1;
      } else {
        const m = segment.match(binRe);
        if (m) {
          explicitBin += 1;
          binVarsUsed.add(m[1]);
        }
      }
    }
  }

  const cdkBinPointsAtLocalBin =
    binVarsUsed.size > 0 && [...binVarsUsed].every((v) => binVarsLocal.has(v));

  return {
    bareInvocations: bare,
    npxInvocations: npx,
    explicitBinInvocations: explicitBin,
    hasPathPrepend,
    hasFixtureInstall,
    installIsConditional,
    hasCdkBinGuard,
    cdkBinPointsAtLocalBin,
  };
}

export interface FixtureVerdict extends CdkCliUsage {
  invokesUpstreamCdk: boolean;
  hasAwsCdkPin: boolean;
  violations: string[];
}

function isRealVersionRange(spec: unknown): boolean {
  if (typeof spec !== 'string') return false;
  const s = spec.trim();
  if (s === '' || s === '*' || s === 'latest' || /^x(\.x)*$/i.test(s)) return false;
  return /\d/.test(s);
}

export function checkFixture(
  verifySh: string,
  packageJson: string | undefined,
): FixtureVerdict {
  const usage = classifyCdkCliUsage(verifySh);
  const invokes =
    usage.bareInvocations + usage.npxInvocations + usage.explicitBinInvocations > 0;

  let hasAwsCdkPin = false;
  if (packageJson !== undefined) {
    try {
      const pkg = JSON.parse(packageJson) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      hasAwsCdkPin = isRealVersionRange(
        pkg.dependencies?.['aws-cdk'] ?? pkg.devDependencies?.['aws-cdk'],
      );
    } catch {
      hasAwsCdkPin = false;
    }
  }

  const violations: string[] = [];
  if (invokes) {
    if (!hasAwsCdkPin) {
      violations.push(
        'invokes the upstream cdk CLI but package.json does not pin aws-cdk at a real version range',
      );
    }
    if (!usage.hasFixtureInstall) {
      violations.push(
        "no install of the FIXTURE's own deps — node_modules is gitignored and a repo-root install does not populate fixture dirs, so the pin stays inert",
      );
    } else if (usage.installIsConditional && !usage.hasCdkBinGuard) {
      violations.push(
        'the fixture install is conditional but its guard does not test for node_modules/.bin/cdk — a node_modules left over from before the pin skips the install',
      );
    }
    if (usage.bareInvocations + usage.npxInvocations > 0 && !usage.hasPathPrepend) {
      violations.push(
        'bare/npx cdk invocation without `export PATH="<fixture>/node_modules/.bin:${PATH}"` — resolution can fall through to a stale global cdk',
      );
    }
    // No PATH-prepend escape here: a CDK_BIN holding an absolute path bypasses PATH.
    if (usage.explicitBinInvocations > 0 && !usage.cdkBinPointsAtLocalBin) {
      violations.push(
        'CDK_BIN-style invocation whose variable is not defined to a node_modules/.bin/cdk',
      );
    }
  }

  return { ...usage, invokesUpstreamCdk: invokes, hasAwsCdkPin, violations };
}
