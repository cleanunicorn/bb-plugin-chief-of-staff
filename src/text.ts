// Small text helpers shared by the runtime and the dashboard. No imports: the
// UI bundles this file too. "Character" means a UTF-16 code unit (String.length).

/** Keeps the start: at most `max` characters, the "…" included, with trailing whitespace trimmed before it. */
export function clipStart(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** Keeps the end (where an error usually is): at most `max` characters, the "…" included. */
export function clipEnd(text: string, max: number): string {
  // Not slice(-(max - 1)): at max = 1 that is slice(-0), the whole text.
  return text.length > max ? `…${text.slice(text.length - max + 1)}` : text;
}

/** A thrown value's message. */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** "acme/app" → "app". */
export function repoName(repo: string): string {
  return repo.split("/")[1] ?? repo;
}
