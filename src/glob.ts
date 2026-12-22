export interface GlobOptions {
  /** When false (default) `*`, `**` and `?` never match a path segment that starts with a dot. */
  readonly dot?: boolean;
  /** Case-insensitive matching. Off by default so scope checks are identical on every platform. */
  readonly ignoreCase?: boolean;
}

/**
 * Matches a repo-relative path against a glob.
 *
 * Supported: `*` (within a segment), `?` (one character), `**` (zero or more segments; a trailing
 * `/**` needs at least one), `[abc]` / `[a-z]` / `[!abc]`, and `{a,b}` alternatives.
 * Backslashes are treated as separators in both the path and the glob, so Windows paths work, which
 * means a backslash cannot be used as an escape character.
 * Absolute paths, drive letters and `..` segments never match.
 *
 * This is deliberately ONE self-contained function with no references to its module scope: the
 * generated hook scripts embed `matchesGlob.toString()`, so the hooks and `validate` can never drift apart.
 */
export function matchesGlob(filePath: string, glob: string, options: GlobOptions = {}): boolean {
  const dot = options.dot === true;
  const ignoreCase = options.ignoreCase === true;

  const normalise = (value: string): string => value.replace(/\\/g, "/").replace(/^(\.\/)+/, "");
  const path = normalise(filePath);
  const pattern = normalise(glob);
  if (path === "" || pattern === "") return false;
  if (path.startsWith("/") || /^[a-zA-Z]:/.test(path)) return false;
  const pathSegments = path.split("/");
  if (pathSegments.includes("..") || pathSegments.includes("")) return false;

  const expandBraces = (value: string): string[] => {
    const match = /\{([^{}]*)\}/.exec(value);
    if (!match) return [value];
    const before = value.slice(0, match.index);
    const after = value.slice(match.index + match[0].length);
    return match[1].split(",").flatMap((option) => expandBraces(before + option + after));
  };

  const segmentRegex = (segment: string): RegExp => {
    let source = "";
    for (let i = 0; i < segment.length; i++) {
      const char = segment[i];
      if (char === "*") {
        while (segment[i + 1] === "*") i++;
        source += "[^/]*";
      } else if (char === "?") {
        source += "[^/]";
      } else if (char === "[") {
        const close = segment.indexOf("]", i + 2);
        if (close === -1) {
          source += "\\[";
        } else {
          let body = segment.slice(i + 1, close);
          const negate = body.startsWith("!") || body.startsWith("^");
          if (negate) body = body.slice(1);
          source += `[${negate ? "^" : ""}${body.replace(/[\\\]^]/g, "\\$&")}]`;
          i = close;
        }
      } else {
        source += char.replace(/[.+^${}()|\\/]/g, "\\$&");
      }
    }
    return new RegExp(`^${source}$`, ignoreCase ? "i" : "");
  };

  const dotBlocked = (segment: string): boolean => !dot && segment.startsWith(".");

  const matchOne = (globText: string): boolean => {
    const globSegments = globText.split("/");
    const regexCache = new Map<string, RegExp>();
    const matchSegment = (segment: string, segmentGlob: string): boolean => {
      if (dotBlocked(segment) && !segmentGlob.startsWith(".")) return false;
      let regex = regexCache.get(segmentGlob);
      if (!regex) {
        regex = segmentRegex(segmentGlob);
        regexCache.set(segmentGlob, regex);
      }
      return regex.test(segment);
    };

    const walk = (pathIndex: number, globIndex: number): boolean => {
      if (globIndex === globSegments.length) return pathIndex === pathSegments.length;
      const current = globSegments[globIndex];
      if (current === "**") {
        if (globIndex === globSegments.length - 1) {
          if (pathIndex >= pathSegments.length) return false;
          return pathSegments.slice(pathIndex).every((segment) => !dotBlocked(segment));
        }
        for (let skip = pathIndex; skip <= pathSegments.length; skip++) {
          if (skip > pathIndex && dotBlocked(pathSegments[skip - 1])) break;
          if (walk(skip, globIndex + 1)) return true;
        }
        return false;
      }
      if (pathIndex >= pathSegments.length) return false;
      return matchSegment(pathSegments[pathIndex], current) && walk(pathIndex + 1, globIndex + 1);
    };

    return walk(0, 0);
  };

  return expandBraces(pattern).some(matchOne);
}

export function matchesAny(filePath: string, globs: readonly string[], options: GlobOptions = {}): boolean {
  return globs.some((glob) => matchesGlob(filePath, glob, options));
}
