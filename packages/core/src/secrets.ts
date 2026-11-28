/** A tripwire, not a scanner: catch obvious pasted credentials and key blocks. */
const SECRET_PATTERNS: readonly RegExp[] = [
  /(?:api[_-]?key|secret|token|password|passwd|private[_-]?key|access[_-]?key)\s*=/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /^\s*[A-Z][A-Z0-9_]{2,}\s*=\s*\S+/m,
];

/** One canonical check for agent-written text before it becomes mail or a live note. */
export function containsSecretMaterial(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}
