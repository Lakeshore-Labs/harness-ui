import type * as React from "react";

import {
  type CodeLine,
  getCodeLanguage,
  tokenizeCode,
} from "@harness-ui/ui/lib/highlighter-core";

/**
 * The languages are listed in `lib/highlighter-core.ts`. Highlighting is
 * synchronous: `loadHighlighter` and `highlightCode` keep their async
 * signatures and resolve at once.
 */

/** Where highlighting left off: the code before the next part. */
export interface HighlightState {
  code: string;
}

/** One line's tokens as React nodes: a span per colored token. */
export function renderCodeLine(line: CodeLine): React.ReactNode[] {
  return line.map((token, index) =>
    token.className ? (
      // biome-ignore lint/suspicious/noArrayIndexKey: a line's tokens are fixed, each one its place.
      <span className={token.className} key={index}>
        {token.value}
      </span>
    ) : (
      token.value
    )
  );
}

function countLines(code: string) {
  let count = 0;
  for (
    let at = code.indexOf("\n");
    at !== -1;
    at = code.indexOf("\n", at + 1)
  ) {
    count += 1;
  }
  return count;
}

// Returns a highlighter for a language, or null for a language that is not
// listed.
export function loadHighlighter(language: string) {
  const lang = getCodeLanguage(language);

  if (!lang) {
    return Promise.resolve(null);
  }

  return Promise.resolve({
    // Returns one React node per line, and where the code left off. Pass
    // that state back to continue: a string or a comment that started
    // before it keeps its color.
    highlight(code: string, state?: HighlightState) {
      const before = state?.code ?? "";
      const lines = tokenizeCode(before + code, lang).slice(countLines(before));

      return {
        lines: lines.map(renderCodeLine),
        state: { code: `${before}${code}\n` } satisfies HighlightState,
      };
    },
  });
}

// Returns one React node per line, or null for a language that is not listed.
export async function highlightCode(code: string, language: string) {
  const highlighter = await loadHighlighter(language);

  return highlighter ? highlighter.highlight(code).lines : null;
}

// The core, for a hook or a component of your own.
export {
  type CodeLine,
  createLineCache,
  getCodeLanguage,
  stripAnsi,
  tokenizeCode,
} from "@harness-ui/ui/lib/highlighter-core";
