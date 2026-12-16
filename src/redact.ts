const REPLACEMENTS: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    "[redacted private key]",
  ],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, "[redacted api key]"],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/g, "[redacted github token]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[redacted aws key]"],
  [/\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g, "[redacted slack token]"],
  [/\bnpm_[A-Za-z0-9]{30,}/g, "[redacted npm token]"],
  [/\bAIza[A-Za-z0-9_-]{30,}/g, "[redacted google key]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g, "[redacted jwt]"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/gi, "$1 [redacted]"],
  [/([a-z][a-z0-9+.-]*:\/\/[^\s:/@]*):[^\s@/]+@/gi, "$1:[redacted]@"],
  [
    /\b([A-Za-z0-9_-]*(?:password|passwd|secret|token|api[_-]?key)[A-Za-z0-9_-]*\\?["']?\s*[:=]\s*\\?["']?)(?!\[redacted)[^\s"'\\,;&]{8,}/gi,
    "$1[redacted]",
  ],
];

/** Removes recognisable credentials. Pattern-based, so it lowers the risk and cannot rule it out. */
export function redact(text: string): string {
  return REPLACEMENTS.reduce((current, [pattern, to]) => current.replace(pattern, to), text);
}
