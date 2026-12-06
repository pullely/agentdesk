// The secret check (design §12): a seatbelt, not a guarantee. A value that
// looks like a credential is refused with looks_like_secret and a pointer
// to the vault.

import { DatastoreError } from "./rules";

const PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: "a PEM private key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "an sk- API key", re: /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}/ },
  { name: "a Slack token", re: /(?<![A-Za-z0-9])xox[abpr]-[A-Za-z0-9-]{10,}/ },
  { name: "a GitHub token", re: /(?<![A-Za-z0-9])(ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/ },
  { name: "an AWS access key", re: /(?<![A-Z0-9])AKIA[0-9A-Z]{16}(?![A-Z0-9])/ },
  { name: "a JWT", re: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/ },
];

/** The kind of credential a serialized value seems to hold, or null. */
export function secretKind(serialized: string): string | null {
  for (const { name, re } of PATTERNS) {
    const m = re.exec(serialized);
    if (!m) continue;
    // A JWT counts only past 100 characters: short eyJ… strings are common.
    if (name === "a JWT" && m[0].length <= 100) continue;
    return name;
  }
  return null;
}

export function checkNoSecret(serialized: string): void {
  const kind = secretKind(serialized);
  if (kind) {
    throw new DatastoreError(
      "looks_like_secret",
      `The value looks like ${kind}. Stores are not for secrets: keep credentials in the vault (the agent's secrets or a connector) instead.`,
      { kind },
    );
  }
}
