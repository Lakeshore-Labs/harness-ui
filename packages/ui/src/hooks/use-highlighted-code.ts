import { type ReactNode, useMemo, useState } from "react";

import {
  createLineCache,
  getCodeLanguage,
  renderCodeLine,
  tokenizeCode,
} from "@harness-ui/ui/lib/highlighter";

/**
 * Highlights `value` in `language` (a name, an alias or `"ansi"`) and
 * returns one React node per line, for `CodeBlockLine`. A language that
 * isn't listed comes back as plain lines.
 *
 * Highlighting is synchronous, so the first render (and the server's) is
 * already highlighted. While code streams, each update re-tokenizes it all
 * (about half a millisecond for a 300-line file), and a line that didn't
 * change keeps the same nodes, so React skips it.
 */
export function useHighlightedCode(
  value: string,
  language: string
): ReactNode[] {
  // A trailing newline would render as an extra empty line.
  const code = value.endsWith("\n") ? value.slice(0, -1) : value;
  const [render] = useState(() => createLineCache(renderCodeLine));

  return useMemo(
    () =>
      getCodeLanguage(language)
        ? render(tokenizeCode(code, language))
        : code.split("\n"),
    [code, language, render]
  );
}
