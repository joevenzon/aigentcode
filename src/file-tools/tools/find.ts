import { discover } from "../discovery.js";
import { FileSystem } from "../filesystem.js";
import type { FindInput } from "../schemas.js";
import { fileReference } from "../references.js";

/**
 * List workspace files whose paths match a glob, in deterministic path order,
 * as display references followed by a count line. Honors `.gitignore` unless
 * the caller sets `includeIgnored`; `.git` metadata is never listed.
 */
export async function findTool(
  files: FileSystem,
  input: FindInput,
  signal?: AbortSignal,
): Promise<string> {
  const found: string[] = [];
  let truncated = false;

  for await (const candidate of discover(files, input.path ?? ".", {
    gitignore: !input.includeIgnored,
    glob: input.pattern,
    signal,
  })) {
    if (found.length === input.limit) {
      truncated = true;
      break;
    }

    found.push(fileReference(files, candidate.absolute));
  }

  return `${found.join("\n")}${found.length ? "\n\n" : ""}${found.length} files.${truncated ? " Truncated; increase limit or narrow the pattern." : ""}`;
}
