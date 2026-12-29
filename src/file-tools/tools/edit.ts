import { checkCancelled, decodeText, FileSystem } from "../filesystem.js";
import type { EditInput } from "../schemas.js";
import { fileReference } from "../references.js";
import { describeClosestText, sliceWhole } from "./closest-text.js";

type LineEnding = "\r\n" | "\n";
type Range = { start: number; end: number };

// Bounds on how much detail a result or failure returns to the model.
const MAX_LISTED_MATCHES = 10;
const MAX_REMOVED_CHARS = 8_000;

/**
 * Returns the line ending used most often in text, so inserted lines match the
 * file's convention. Ties and text without line breaks resolve to LF.
 */
function dominantLineEnding(text: string): LineEnding {
  const crlf = text.split("\r\n").length - 1;
  const lf = text.split("\n").length - 1 - crlf;
  return crlf > lf ? "\r\n" : "\n";
}

/** Counts the line breaks in text, treating CRLF as one. */
function newlineCount(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index++) if (text[index] === "\n") count++;
  return count;
}

/** Returns the 1-based number of the line containing a character offset. */
function lineAt(text: string, offset: number): number {
  return newlineCount(text.slice(0, offset)) + 1;
}

/** Builds a global pattern for literal text in which every line break matches LF or CRLF. */
function lenientPattern(literal: string): RegExp {
  const escaped = literal.replace(/\r\n/g, "\n").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(escaped.replace(/\n/g, "\\r?\\n"), "g");
}

/**
 * Finds every occurrence of wanted, including overlapping ones. Exact matches
 * are preferred; when there are none, line breaks match either LF or CRLF,
 * because callers usually send LF even for CRLF files.
 */
function findMatches(text: string, wanted: string): Range[] {
  const matches: Range[] = [];

  // Exact bytes take priority, so precise text can single out one line ending.
  for (let at = text.indexOf(wanted); at >= 0; at = text.indexOf(wanted, at + 1)) {
    matches.push({ start: at, end: at + wanted.length });
  }

  // Without line breaks there is nothing to relax, so the exact result is final.
  if (matches.length || !wanted.includes("\n")) return matches;

  // Restarting one character after each match also finds overlapping occurrences.
  const pattern = lenientPattern(wanted);
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    matches.push({ start: match.index, end: match.index + match[0].length });
    pattern.lastIndex = match.index + 1;
  }
  return matches;
}

/**
 * Finds the only occurrence of wanted. Returns an explanation instead when it is
 * missing or ambiguous, naming the closest text or the matching lines so the
 * caller can correct the edit without reading the file again. The field name
 * identifies the offending argument.
 */
function locateUnique(text: string, wanted: string, field: string): Range | string {
  const matches = findMatches(text, wanted);
  if (matches.length === 1) return matches[0]!;
  if (!matches.length) return `${field} was not found. ${describeClosestText(text, wanted, 1)}`;

  // List enough locations to choose from without flooding the result.
  const lines = matches.slice(0, MAX_LISTED_MATCHES).map((match) => lineAt(text, match.start));
  const more = matches.length > lines.length ? `, and ${matches.length - lines.length} more` : "";
  return `${field} is ambiguous: ${matches.length} matches, at lines ${lines.join(", ")}${more}. Include surrounding text to make it unique.`;
}

/**
 * Finds the text one edit replaces: either its oldText, or everything from
 * startText through the first endText after it. Returns an explanation instead
 * when the edit does not select exactly one range.
 */
function locateEdit(text: string, edit: EditInput["edits"][number]): Range | string {
  if (edit.oldText !== undefined) return locateUnique(text, edit.oldText, "oldText");
  if (edit.startText === undefined || edit.endText === undefined) {
    return "provide either oldText, or both startText and endText.";
  }

  const start = locateUnique(text, edit.startText, "startText");
  if (typeof start === "string") return start;

  // Always match line endings leniently here. Preferring exact matches could skip
  // the nearest end and silently remove more of a file with mixed line endings.
  const pattern = lenientPattern(edit.endText);
  pattern.lastIndex = start.end;
  const end = pattern.exec(text);
  if (end) return { start: start.start, end: end.index + end[0].length };

  // Search for similar text only where the end would have been accepted.
  const closest = describeClosestText(text.slice(start.end), edit.endText, lineAt(text, start.end));
  return `endText was not found after startText (line ${lineAt(text, start.start)}). ${closest}`;
}

/**
 * Rewrites the line breaks in replacement to the ending used by the text it
 * replaces, so an edit never introduces mixed line endings into a region.
 * When the replaced text has no line break, the file's dominant ending is used.
 */
function matchLineEndings(replacement: string, replaced: string, fallback: LineEnding): string {
  const ending: LineEnding = replaced.includes("\r\n")
    ? "\r\n"
    : replaced.includes("\n")
      ? "\n"
      : fallback;
  return replacement.replace(/\r?\n/g, ending);
}

/**
 * Describes the text a range edit removed, because its caller quoted only the
 * two ends. Long text keeps its beginning and end, where a wrong boundary shows.
 */
function describeRemoved(text: string, range: Range, number: number): string {
  const removed = text.slice(range.start, range.end);
  const half = MAX_REMOVED_CHARS / 2;
  const shown =
    removed.length <= MAX_REMOVED_CHARS
      ? removed
      : `${sliceWhole(removed, 0, half)}\n[${removed.length - MAX_REMOVED_CHARS} characters omitted]\n${sliceWhole(removed, removed.length - half)}`;

  const firstLine = lineAt(text, range.start);
  return `Edit ${number} removed original lines ${firstLine}-${firstLine + newlineCount(removed)}:\n${shown}`;
}

/**
 * Applies a set of non-intersecting text replacements to one file atomically.
 * Every edit is located in the original content before anything is written; if
 * any is missing, ambiguous, or intersects another, the file is left unchanged
 * and the error describes every failed edit. Line endings are matched leniently
 * and newText adopts the file's line endings. Returns a summary with links to
 * each changed location, plus the text removed by edits that selected a range.
 */
export async function editTool(
  files: FileSystem,
  input: EditInput,
  signal?: AbortSignal,
): Promise<string> {
  return files.mutate(
    input.path,
    async (target) => {
      const original = await files.snapshot(target.requested, signal);
      const text = decodeText(original.bytes);
      const fileEnding = dominantLineEnding(text);
      const ranges: Array<Range & { number: number; replacement: string }> = [];
      const failures: string[] = [];

      // Locate every range in the original content before constructing anything,
      // converting each replacement to the line endings of the text it replaces.
      for (const [index, edit] of input.edits.entries()) {
        checkCancelled(signal);
        const number = index + 1;
        const range = locateEdit(text, edit);

        if (typeof range === "string") {
          failures.push(`Edit ${number}: ${range}`);
          continue;
        }
        const replaced = text.slice(range.start, range.end);
        ranges.push({ ...range, number, replacement: matchLineEndings(edit.newText, replaced, fileEnding) });
      }

      // Report every located failure together so one retry can correct them all.
      if (failures.length) {
        throw new Error(
          `No edits applied: ${failures.length} of ${input.edits.length} edits failed.\n${failures.join("\n")}`,
        );
      }

      // Replacements are assembled in file order, which also exposes intersections.
      ranges.sort((left, right) => left.start - right.start);
      for (let index = 1; index < ranges.length; index++) {
        const previous = ranges[index - 1]!;
        const current = ranges[index]!;
        if (current.start < previous.end) {
          const [first, second] = [previous.number, current.number].sort((left, right) => left - right);
          failures.push(
            `Edits ${first} and ${second} intersect at line ${lineAt(text, current.start)}.`,
          );
        }
      }
      if (failures.length) {
        throw new Error(
          `No edits applied: edit ranges intersect. Adjacent ranges are allowed.\n${failures.join("\n")}`,
        );
      }

      let cursor = 0;
      const pieces: string[] = [];
      let line = 1;
      const locations: number[] = [];

      // Join unchanged text with replacements, tracking line numbers in the result.
      for (const range of ranges) {
        const unchanged = text.slice(cursor, range.start);
        line += newlineCount(unchanged);
        locations.push(line);
        line += newlineCount(range.replacement);
        pieces.push(unchanged, range.replacement);
        cursor = range.end;
      }

      pieces.push(text.slice(cursor));
      await files.replace(target, Buffer.from(pieces.join(""), "utf8"), original, signal);

      // A deletion at EOF can remove its starting line. Clamp links to a line
      // which still exists, including line 1 for an empty result.
      const totalLines = line + newlineCount(text.slice(cursor));
      const links = [...new Set(locations.map((location) => Math.min(location, totalLines)))].map(
        (location) => fileReference(files, target.requested, location),
      );

      // Only range edits need their removed text reported; other callers quoted it.
      const removed = ranges
        .filter((range) => input.edits[range.number - 1]!.oldText === undefined)
        .map((range) => `\n\n${describeRemoved(text, range, range.number)}`);
      return `Edited ${fileReference(files, target.requested)}: ${ranges.length} replacements applied.\nChanged locations (resulting file):\n${links.map((link) => `- ${link}`).join("\n")}${removed.join("")}`;
    },
    signal,
  );
}
