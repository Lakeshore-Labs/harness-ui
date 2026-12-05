"use client";

// Edited: a reply's markdown as shadcn.io draws it: Prose's typography on the whole text (ui/prose, one class rather
// than a component per element), and each fenced block shadcn.io's Code Block, highlighted as the Code Block's
// Markdown demo does (useHighlightedCode, @tanstack/highlight): its language and a Copy button in the header.
import {
  MarkdownTextPrimitive,
  type MarkdownTextPrimitiveProps,
  memoizeMarkdownComponents,
  type SyntaxHighlighterProps,
} from "@assistant-ui/react-markdown";
import remarkGfm from "remark-gfm";
// Edited: remark-breaks, so one newline in an answer is a line break, as chat replies read ("1\n2\n3" is three lines).
import remarkBreaks from "remark-breaks";
import ReactMarkdown from "react-markdown";
import { Children, type FC, lazy, memo, type ReactElement, Suspense, useMemo, useState } from "react";
import type { TextMessagePartProps } from "@assistant-ui/react";

import { Prose } from "@harness-ui/ui/components/prose";
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
} from "@harness-ui/ui/components/shadcnio/code-block";
import { useHighlightedCode } from "@harness-ui/ui/hooks/use-highlighted-code";

type MarkdownTextProps = Partial<TextMessagePartProps> & {
  components?: Parameters<typeof memoizeMarkdownComponents>[0];
  componentsByLanguage?: MarkdownTextPrimitiveProps["componentsByLanguage"];
};

const isShallowEqual = (
  a: Record<string, unknown> | undefined,
  b: Record<string, unknown> | undefined,
) =>
  a !== undefined &&
  b !== undefined &&
  Object.keys(a).length === Object.keys(b).length &&
  Object.keys(b).every((key) => a[key] === b[key]);

const useShallowStable = <T extends Record<string, unknown> | undefined>(
  value: T,
): T => {
  const [stable, setStable] = useState(value);
  if (value !== stable && !isShallowEqual(stable, value)) {
    setStable(value);
    return value;
  }
  return stable;
};

const MarkdownTextImpl: FC<MarkdownTextProps> = ({
  components,
  componentsByLanguage,
}) => {
  const stableComponents = useShallowStable(components);
  const stableComponentsByLanguage = useShallowStable(componentsByLanguage);
  const markdownComponents = useMemo(() => {
    if (!stableComponents) return defaultComponents;
    return {
      ...defaultComponents,
      ...memoizeMarkdownComponents(stableComponents),
    };
  }, [stableComponents]);
  // Edited: mermaid diagrams (registry mermaid-diagram) unless the caller overrides the language.
  const markdownComponentsByLanguage = useMemo(
    () => ({ ...defaultComponentsByLanguage, ...stableComponentsByLanguage }),
    [stableComponentsByLanguage],
  );

  return (
    // A reply fills its column: Prose's reading width and centring are for a page. Its size is the message's, text-sm
    // as shadcn.io's Message and the Chat demo's reply (_base/message:28), not Prose's page size (typeset-docs 16px).
    <Prose className="aui-md mx-0 max-w-none [--typeset-size:1em]">
      <MarkdownTextPrimitive
        remarkPlugins={[remarkGfm, remarkBreaks]}
        components={markdownComponents}
        componentsByLanguage={markdownComponentsByLanguage}
        defer
      />
    </Prose>
  );
};

export const MarkdownText = memo(MarkdownTextImpl);

// A fenced block as the Code Block Markdown demo's MarkdownCodeBlock: its language as the title, Copy, the lines.
export const MarkdownCodeBlock: FC<Pick<SyntaxHighlighterProps, "code" | "language">> = ({ code, language }) => {
  const lines = useHighlightedCode(code, language ?? "");
  return (
    <CodeBlock className="aui-md-code-block not-typeset my-3">
      <CodeBlockHeader>
        <CodeBlockTitle>{language || "text"}</CodeBlockTitle>
        <CodeBlockActions>
          <CodeBlockCopyButton value={code} />
        </CodeBlockActions>
      </CodeBlockHeader>
      <CodeBlockContent>
        {lines.map((line, index) => (
          <CodeBlockLine key={index}>{line}</CodeBlockLine>
        ))}
      </CodeBlockContent>
    </CodeBlock>
  );
};

// Edited: the diagram renderer loads when an answer first shows a diagram (it is most of the bundle otherwise);
// meanwhile the code shows plain.
const MermaidLoaded = lazy(() =>
  import("@harness-ui/ui/components/assistant-ui/elements/mermaid-diagram.aui").then((m) => ({ default: m.MermaidDiagram })),
);
const MermaidDiagram: FC<SyntaxHighlighterProps> = (props) => (
  <Suspense fallback={<MarkdownCodeBlock {...props} />}>
    <MermaidLoaded {...props} />
  </Suspense>
);

// Edited: mermaid diagrams (registry mermaid-diagram).
const defaultComponentsByLanguage = {
  mermaid: { SyntaxHighlighter: MermaidDiagram },
};

// The block is the Code Block, header included, so the kit's separate header goes.
const defaultComponents = memoizeMarkdownComponents({
  CodeHeader: () => null,
  SyntaxHighlighter: MarkdownCodeBlock,
});

// Markdown that isn't a message part (a tool call's ACP text, an approval's): the same Prose and Code Block.
export function Markdown({ text }: { text: string }) {
  return (
    <Prose className="mx-0 max-w-none text-sm">
      <ReactMarkdown
        components={{
          pre: ({ children }) => {
            const code = Children.toArray(children)[0] as ReactElement<{ className?: string; children?: unknown }> | undefined;
            if (!code?.props) return <pre>{children}</pre>;
            const language = /language-(\S+)/.exec(code.props.className ?? "")?.[1] ?? "";
            return <MarkdownCodeBlock code={String(code.props.children ?? "").replace(/\n$/, "")} language={language} />;
          },
        }}
        remarkPlugins={[remarkGfm, remarkBreaks]}
      >
        {text}
      </ReactMarkdown>
    </Prose>
  );
}
