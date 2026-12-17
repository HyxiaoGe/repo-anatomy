export interface SecretFinding {
  rule: string;
  line: number;
  redacted: string;
  /** Which input the finding came from, e.g. "report.md" or "draft.json". */
  source?: string;
}

interface SecretRule {
  name: string;
  regex: RegExp;
}

const SECRET_RULES: readonly SecretRule[] = [
  { name: "google-api-key", regex: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  { name: "github-classic-token", regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g },
  { name: "github-fine-grained-pat", regex: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/g },
  { name: "aws-access-key", regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "openai-or-anthropic-key", regex: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}\b/g },
  { name: "private-key-block", regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g },
  { name: "slack-token", regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  {
    name: "bearer-token",
    regex: /Authorization:\s*Bearer\s+[A-Za-z0-9._-]{20,}/gi,
  },
  {
    name: "env-secret-assignment",
    regex: /\b(?:GEMINI_API_KEY|GITHUB_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY)\s*=\s*["']?[A-Za-z0-9._-]{16,}["']?/g,
  },
];

function redactMatch(value: string): string {
  if (value.length <= 10) return "***";
  return `${value.slice(0, 4)}***${value.slice(-3)}`;
}

/**
 * Scans text for leaked credentials or private keys.
 * Any non-empty result MUST quarantine the artifact immediately (never hand back to the LLM).
 */
export function scanForSecrets(content: string, source?: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const lines = content.split("\n");

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const rule of SECRET_RULES) {
      rule.regex.lastIndex = 0;
      for (const match of line.matchAll(rule.regex)) {
        findings.push({
          rule: rule.name,
          line: i + 1,
          redacted: redactMatch(match[0]),
          ...(source ? { source } : {}),
        });
      }
    }
  }

  return findings;
}

/**
 * Removes CommonMark backslash escapes ("AIza\-abc\_def" -> "AIza-abc_def"). The analyzer escapes
 * ASCII punctuation in plain-text fields, which would otherwise break the secret patterns.
 */
export function unescapeMarkdown(markdown: string): string {
  return markdown.replace(/\\([!-/:-@[-`{-~])/g, "$1");
}

/** Scans every input and de-duplicates findings that several inputs share. */
export function scanSources(sources: Array<{ name: string; content: string }>): SecretFinding[] {
  const seen = new Set<string>();
  const findings: SecretFinding[] = [];
  for (const { name, content } of sources) {
    for (const finding of scanForSecrets(content, name)) {
      const key = `${finding.rule}:${finding.redacted}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push(finding);
    }
  }
  return findings;
}
