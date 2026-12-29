// Lines longer than this are shortened when quoted or compared.
const MAX_QUOTED_CHARS = 200;
const MAX_COMPARED_CHARS = 1_000;

// Lines repeated more often than this, such as closing braces, say little about location.
const MAX_LINE_REPEATS = 100;

// Weaker candidates are not reported, because a wrong hint is worse than none.
const MIN_MATCHING_LINES = 0.25;
const MIN_LINE_SIMILARITY = 0.6;

/** Slices text like String.slice, dropping halves of surrogate pairs split at either end. */
export function sliceWhole(text: string, start: number, end?: number): string {
  return text.slice(start, end).replace(/^[\udc00-\udfff]|[\ud800-\udbff]$/g, "");
}

/**
 * Checks whether a file line satisfies one line of the wanted text. The wanted
 * text can begin and end partway through a line, so its first line only has to
 * end the file line, and its last line only has to begin it.
 */
function lineMatches(actual: string, wanted: string, first: boolean, last: boolean): boolean {
  if (first && last) return actual.includes(wanted);
  if (first) return actual.endsWith(wanted);
  if (last) return actual.startsWith(wanted);
  return actual === wanted;
}

/**
 * Finds where the wanted lines best line up with the file by counting lines they
 * share, ignoring indentation. Returns the file index aligned with the first
 * wanted line, which can be negative, or undefined if too little is shared.
 */
function alignBySharedLines(fileLines: string[], wantedLines: string[]): number | undefined {
  // Index the file positions of each distinct nonblank wanted line.
  const wantedKeys = wantedLines.map((line) => line.trim());
  const positions = new Map<string, number[]>();
  for (const key of wantedKeys) if (key) positions.set(key, []);
  fileLines.forEach((line, index) => positions.get(line.trim())?.push(index));

  // Each shared line votes for its alignment, weighted by length to favor distinctive lines.
  const votes = new Map<number, number>();
  let best: number | undefined;
  let bestVotes = 0;
  wantedKeys.forEach((key, wantedIndex) => {
    const found = positions.get(key) ?? [];
    if (found.length > MAX_LINE_REPEATS) return;

    for (const fileIndex of found) {
      const offset = fileIndex - wantedIndex;
      const total = (votes.get(offset) ?? 0) + key.length;
      votes.set(offset, total);
      if (total > bestVotes) {
        best = offset;
        bestVotes = total;
      }
    }
  });

  const wantedLength = wantedKeys.reduce((sum, key) => sum + key.length, 0);
  return bestVotes >= wantedLength * MIN_MATCHING_LINES ? best : undefined;
}

/** Returns the distinct adjacent character pairs in a line, ignoring its indentation. */
function characterPairs(line: string): Set<string> {
  const value = line.trim().slice(0, MAX_COMPARED_CHARS);
  const pairs = new Set<string>();
  for (let index = 0; index + 1 < value.length; index++) pairs.add(value.slice(index, index + 2));
  return pairs;
}

/**
 * Lines up the longest wanted line with the most similar file line, which finds
 * text containing a typo. Similarity is the share of the wanted line's character
 * pairs present in the file line. Returns the same offset as alignBySharedLines.
 */
function alignBySimilarLine(fileLines: string[], wantedLines: string[]): number | undefined {
  let longest = 0;
  wantedLines.forEach((line, index) => {
    if (line.trim().length > wantedLines[longest]!.trim().length) longest = index;
  });
  const wantedPairs = characterPairs(wantedLines[longest]!);
  if (!wantedPairs.size) return undefined;

  let best: number | undefined;
  let bestScore = 0;
  fileLines.forEach((line, index) => {
    const pairs = characterPairs(line);
    let shared = 0;
    for (const pair of wantedPairs) if (pairs.has(pair)) shared++;
    const score = shared / wantedPairs.size;

    // Among equally similar lines, prefer the one with the least unrelated text.
    const shorter = best !== undefined && line.length < fileLines[best]!.length;
    if (score >= MIN_LINE_SIMILARITY && (score > bestScore || (score === bestScore && shorter))) {
      best = index;
      bestScore = score;
    }
  });
  return best === undefined ? undefined : best - longest;
}

/**
 * Explains why wanted text is missing by describing the most similar passage and
 * quoting the first line that differs, so the caller can correct its request
 * without reading the file again. firstLine is the file line number at which text
 * begins, for searches covering only part of a file. LF and CRLF are equivalent.
 */
export function describeClosestText(text: string, wanted: string, firstLine: number): string {
  const fileLines = text.split(/\r?\n/);
  const wantedLines = wanted.split(/\r?\n/);
  const offset = alignBySharedLines(fileLines, wantedLines) ?? alignBySimilarLine(fileLines, wantedLines);
  if (offset === undefined) return "No similar text was found.";

  const location = `The closest text starts at line ${firstLine + Math.max(0, offset)}`;
  for (let index = 0; index < wantedLines.length; index++) {
    const expected = wantedLines[index]!;
    const actual = fileLines[offset + index];
    const first = index === 0;
    const last = index === wantedLines.length - 1;
    if (actual !== undefined && lineMatches(actual, expected, first, last)) continue;

    // The wanted text can extend past either end of the searched text.
    if (actual === undefined) {
      const edge = offset + index < 0 ? "before the start" : "past the end";
      return `${location}, but the requested text extends ${edge} of the searched text.`;
    }

    // Whitespace mistakes are common and hard to see, so call them out.
    const compact = (line: string) => line.replace(/\s+/g, "");
    const whitespace = lineMatches(compact(actual), compact(expected), first, last)
      ? " (only in whitespace)"
      : "";

    // Start long quotes shortly before the difference. JSON quoting makes tabs visible.
    let common = 0;
    while (common < expected.length && expected[common] === actual[common]) common++;
    const from = Math.max(0, common - MAX_QUOTED_CHARS / 4);
    const quote = (line: string) => JSON.stringify(sliceWhole(line, from, from + MAX_QUOTED_CHARS));
    return `${location} and first differs at line ${firstLine + offset + index}${whitespace}:\n  expected: ${quote(expected)}\n  actual:   ${quote(actual)}`;
  }
  return `${location}.`;
}
