import { checkCancelled, decodeText, FileSystem } from "../filesystem.js";
import type { EditInput } from "../schemas.js";
import { fileReference } from "../references.js";

type LineEnding = "\r\n" | "\n";

/**
 * Returns the line ending used most often in text, so inserted lines match the
 * file's convention. Ties and text without line breaks resolve to LF.
 */
function dominantLineEnding(text: string): LineEnding {
  const crlf = text.split("\r\n").length - 1;
  const lf = text.split("\n").length - 1 - crlf;
  return crlf > lf ? "\r\n" : "\n";
}

/**
 * Finds the single range of text that oldText refers to. An exact match is
 * preferred; when there is none, line breaks in oldText match either LF or CRLF,
 * because callers usually send LF even for CRLF files. Overlapping occurrences
 * count as ambiguous. Throws when the text is missing or ambiguous.
 */
function locate(text: string, oldText: string, index: number): { start: number; end: number } {
  const notFound = () => new Error(`Edit ${index + 1}: oldText was not found; no edits applied.`);
  const ambiguous = () =>
    new Error(
      `Edit ${index + 1}: oldText is ambiguous (multiple occurrences, including overlaps); no edits applied.`,
    );

  // Exact bytes take priority so existing precise edits behave unchanged.
  const exact = text.indexOf(oldText);
  if (exact >= 0) {
    if (text.indexOf(oldText, exact + 1) >= 0) throw ambiguous();
    return { start: exact, end: exact + oldText.length };
  }

  // Without line breaks there is nothing to relax, so the exact miss is final.
  const normalized = oldText.replace(/\r\n/g, "\n");
  if (!normalized.includes("\n")) throw notFound();

  // Treat every line break as LF-or-CRLF and require exactly one match.
  // Restarting one character later also detects overlapping occurrences.
  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(escaped.replace(/\n/g, "\\r?\\n"), "g");
  const first = pattern.exec(text);
  if (!first) throw notFound();

  pattern.lastIndex = first.index + 1;
  if (pattern.exec(text)) throw ambiguous();
  return { start: first.index, end: first.index + first[0].length };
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
 * Applies a set of non-intersecting text replacements to one file atomically.
 * Every oldText is located in the original content before anything is written;
 * if any is missing, ambiguous, or intersects another, the file is left unchanged.
 * Line endings in oldText are matched leniently and newText adopts the file's
 * line endings. Returns a summary with links to each changed location.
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

      // Locate every range in the original content before constructing anything,
      // converting each replacement to the line endings of the text it replaces.
      const ranges = input.edits
        .map((edit, index) => {
          checkCancelled(signal);
          const { start, end } = locate(text, edit.oldText, index);
          const replacement = matchLineEndings(edit.newText, text.slice(start, end), fileEnding);
          return { start, end, replacement };
        })
        .sort((left, right) => left.start - right.start);

      for (let index = 1; index < ranges.length; index++) {
        if (ranges[index]!.start < ranges[index - 1]!.end) {
          throw new Error("Edit ranges intersect; no edits applied. Adjacent ranges are allowed.");
        }
      }

      let cursor = 0;
      const pieces: string[] = [];
      let line = 1;
      const locations: number[] = [];
      const newlineCount = (value: string) => {
        let count = 0;
        for (let index = 0; index < value.length; index++) if (value[index] === "\n") count++;
        return count;
      };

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
      return `Edited ${fileReference(files, target.requested)}: ${ranges.length} replacements applied.\nChanged locations (resulting file):\n${links.map((link) => `- ${link}`).join("\n")}`;
    },
    signal,
  );
}
