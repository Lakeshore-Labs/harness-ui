"use client";

import { CheckIcon, CopyIcon, XIcon } from "lucide-react";
import type * as React from "react";
import { useEffect, useState } from "react";
import { tv, type VariantProps } from "tailwind-variants";

import { cn } from "@harness-ui/ui/lib/utils";
import { Button } from "@harness-ui/ui/components/button";

const TRAILING_NEWLINE = /\n$/;

const codeBlockVariants = tv({
  base: "rounded-lg text-sm data-[size=sm]:text-xs has-[>[data-slot=code-block-content]:focus-visible]:ring-3 has-[>[data-slot=code-block-content]:focus-visible]:ring-ring/50 group/code-block relative flex w-full min-w-0 flex-col overflow-hidden",
  defaultVariants: {
    variant: "default",
  },
  variants: {
    variant: {
      default: "border border-input text-foreground dark:bg-input/30 has-[>[data-slot=code-block-content]:focus-visible]:border-ring",
      destructive: "border border-destructive/30 text-destructive dark:border-destructive/40",
    },
  },
});

function CodeBlock({
  className,
  variant = "default",
  size = "default",
  ...props
}: React.ComponentProps<"div"> &
  VariantProps<typeof codeBlockVariants> & { size?: "default" | "sm" }) {
  return (
    <div
      className={cn(codeBlockVariants({ variant }), className)}
      data-size={size}
      data-slot="code-block"
      data-variant={variant}
      {...props}
    />
  );
}

function CodeBlockHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "gap-2 px-3 pt-3 text-muted-foreground group-data-[variant=destructive]/code-block:text-destructive group-data-[size=sm]/code-block:px-2.5 group-data-[size=sm]/code-block:pt-2.5 flex min-w-0 shrink-0 items-center *:has-[>[data-slot=code-block-title]]:min-w-0",
        className
      )}
      data-slot="code-block-header"
      {...props}
    />
  );
}

function CodeBlockTitle({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "font-sans text-sm font-medium text-foreground group-data-[variant=destructive]/code-block:text-destructive *:[svg]:me-1.5 [&_svg:not([class*='size-'])]:size-3.5 group-data-[size=sm]/code-block:text-xs min-w-0 truncate [&_svg]:pointer-events-none [&_svg]:inline-block [&_svg]:align-middle",
        className
      )}
      data-slot="code-block-title"
      {...props}
    />
  );
}

function CodeBlockActions({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "-my-1 -me-1.5 gap-1 [[data-slot=code-block]>&]:m-0 [[data-slot=code-block]>&]:top-2 [[data-slot=code-block]>&]:end-2 group-data-[size=sm]/code-block:[[data-slot=code-block]>&]:top-1.5 group-data-[size=sm]/code-block:[[data-slot=code-block]>&]:end-1.5 [[data-slot=code-block]>&]:*:[button]:bg-background [[data-slot=code-block]>&]:*:[button]:ring-1 [[data-slot=code-block]>&]:*:[button]:ring-foreground/10 ms-auto flex shrink-0 items-center [[data-slot=code-block]>&]:absolute [[data-slot=code-block]>&]:z-10 [[data-slot=code-block]>&]:opacity-0 [[data-slot=code-block]>&]:pointer-coarse:opacity-100 [[data-slot=code-block]>&]:transition-opacity [[data-slot=code-block]>&]:group-focus-within/code-block:opacity-100 [[data-slot=code-block]>&]:group-hover/code-block:opacity-100",
        className
      )}
      data-slot="code-block-actions"
      {...props}
    />
  );
}

function CodeBlockCopyButton({
  value,
  variant = "ghost",
  size = "icon-xs",
  className,
  onClick,
  ...props
}: React.ComponentProps<typeof Button> & { value: string }) {
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");

  useEffect(() => {
    if (status === "idle") {
      return;
    }

    const timeout = setTimeout(() => setStatus("idle"), 2000);
    return () => clearTimeout(timeout);
  }, [status]);

  return (
    <>
      <Button
        aria-label={status === "copied" ? "Copied" : "Copy"}
        className={cn("", className)}
        data-copied={status === "copied" || undefined}
        data-failed={status === "failed" || undefined}
        data-slot="code-block-copy-button"
        onClick={(event) => {
          onClick?.(event);
          // Browsers only expose the Clipboard API on a secure origin (HTTPS
          // or localhost), so a page served over plain HTTP has none.
          if (!navigator.clipboard) {
            setStatus("failed");
            return;
          }
          navigator.clipboard.writeText(value).then(
            () => setStatus("copied"),
            () => setStatus("failed")
          );
        }}
        size={size}
        variant={variant}
        {...props}
      >
        {status === "copied" && <CheckIcon aria-hidden />}
        {status === "failed" && <XIcon aria-hidden />}
        {status === "idle" && <CopyIcon aria-hidden />}
      </Button>
      <span aria-live="polite" className="sr-only">
        {status === "copied" ? "Copied" : null}
        {status === "failed" ? "Couldn't copy" : null}
      </span>
    </>
  );
}

function CodeBlockContent({
  className,
  children,
  style,
  wrap = false,
  lineNumbers = false,
  startLine = 1,
  ...props
}: React.ComponentProps<"pre"> & {
  /** Wrap long lines instead of scrolling. */
  wrap?: boolean;
  /**
   * Number each line. `children` is split into lines when it is a string;
   * anything else needs one `CodeBlockLine` per line.
   */
  lineNumbers?: boolean;
  /** The number of the first line, when `lineNumbers` is set. */
  startLine?: number;
}) {
  return (
    <pre
      className={cn(
        "px-3 py-3 leading-relaxed group-has-data-[slot=code-block-header]/code-block:pt-2 group-has-data-[slot=code-block-footer]/code-block:pb-2 group-data-[size=sm]/code-block:px-2.5 group-data-[size=sm]/code-block:py-2.5 group-data-[size=sm]/code-block:group-has-data-[slot=code-block-header]/code-block:pt-1.5 scroll-fade-x scrollbar-thin data-wrap:scroll-fade-y data-wrap:wrap-break-word min-h-0 min-w-0 overflow-auto text-start font-mono outline-none data-wrap:whitespace-pre-wrap",
        className
      )}
      data-numbered={lineNumbers || undefined}
      data-slot="code-block-content"
      data-wrap={wrap || undefined}
      dir="ltr"
      style={{ counterReset: `line ${startLine - 1}`, ...style }}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the content scrolls, so a keyboard can focus and scroll it.
      tabIndex={0}
      {...props}
    >
      <code
        className="grid min-h-lh in-data-wrap:min-w-0 min-w-max in-data-numbered:grid-cols-[auto_1fr] content-start [font-variant-ligatures:none]"
        data-slot="code-block-code"
      >
        {/* biome-ignore lint/suspicious/noLeakedRender: children is what the content shows, as it is. */}
        {lineNumbers && typeof children === "string"
          ? children
              .replace(TRAILING_NEWLINE, "")
              .split("\n")
              .map((line, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: a line is its place in the code.
                <CodeBlockLine key={index}>{line}</CodeBlockLine>
              ))
          : children}
      </code>
    </pre>
  );
}

const codeBlockLineVariants = tv({
  base: "-mx-3 px-3 in-data-numbered:gap-x-3 before:min-w-6 before:text-end before:text-muted-foreground after:start-1 after:text-muted-foreground group-data-[size=sm]/code-block:-mx-2.5 group-data-[size=sm]/code-block:px-2.5 relative in-data-numbered:col-span-2 block in-data-numbered:grid min-h-lh in-data-numbered:grid-cols-subgrid in-data-numbered:[counter-increment:line] in-data-numbered:before:select-none in-data-numbered:before:content-[counter(line)] after:absolute after:top-0 after:select-none in-data-numbered:supports-[content:counter(line)_/_'']:before:content-[counter(line)_/_'']",
  defaultVariants: {
    variant: "default",
  },
  variants: {
    variant: {
      added: "bg-muted after:content-['+']",
      default: "cn-code-block-line-variant-default",
      highlighted: "bg-muted",
      removed: "bg-destructive/10 after:text-destructive after:content-['−']",
    },
  },
});

function CodeBlockLine({
  className,
  variant = "default",
  children,
  ...props
}: React.ComponentProps<"span"> & VariantProps<typeof codeBlockLineVariants>) {
  // An empty line holds a newline so copying a selection keeps blank lines.
  const empty =
    children === undefined ||
    children === null ||
    children === "" ||
    (Array.isArray(children) && children.length === 0);
  const content = empty ? "\n" : children;

  return (
    <span
      className={cn(codeBlockLineVariants({ variant }), className)}
      data-slot="code-block-line"
      data-variant={variant}
      {...props}
    >
      <span className="min-w-0" data-slot="code-block-line-content">
        {content}
      </span>
    </span>
  );
}

function CodeBlockFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "gap-2 px-3 pb-3 text-muted-foreground group-data-[size=sm]/code-block:px-2.5 group-data-[size=sm]/code-block:pb-2.5 flex min-w-0 shrink-0 items-center",
        className
      )}
      data-slot="code-block-footer"
      {...props}
    />
  );
}

export {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockFooter,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
  codeBlockLineVariants,
  codeBlockVariants,
};
