/**
 * Zero-Leak Secret Redactor (V2.0 · Inspired by AgentHerd security boundary).
 *
 * Strips API keys, OAuth/PAT tokens, private keys, and KEY/TOKEN/SECRET/PASSWORD
 * assignments before anything enters approval cards, SQLite audit logs, or prompts.
 */
const SECRET_REGEXES: Array<{ re: RegExp; replacement: string }> = [
  {
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replacement: "«redacted»",
  },
  { re: /AIzaSy[0-9A-Za-z_-]{20,}/g, replacement: "«redacted»" },
  { re: /sk-(?:proj-)?[0-9A-Za-z_-]{20,}/g, replacement: "«redacted»" },
  { re: /\b(?:ghp|gho|ghu|ghs|xoxb|xoxp)_[0-9A-Za-z_-]{16,}\b/g, replacement: "«redacted»" },
  { re: /(Bearer\s+)[A-Za-z0-9._-]{12,}/gi, replacement: "$1«redacted»" },
  {
    re: /\b([A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD)[A-Z0-9_]*)\s*=\s*([^\s"'`;]+)/gi,
    replacement: "$1=«redacted»",
  },
];

export function redactSensitiveText(input: string): string {
  let out = input;
  for (const { re, replacement } of SECRET_REGEXES) {
    out = out.replace(re, replacement);
  }
  return out;
}
