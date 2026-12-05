"use client";

import { CheckIcon, CopyIcon, EyeIcon, EyeOffIcon } from "lucide-react";
import type * as React from "react";
import { createContext, useContext, useEffect, useState } from "react";

import { cn } from "@harness-ui/ui/lib/utils";
import { Badge } from "@harness-ui/ui/components/badge";
// Edited: the project's Button exports no ButtonProps type; its props are read from it instead.
import { Button } from "@harness-ui/ui/components/button";
import { Switch } from "@harness-ui/ui/components/switch";

/** A masked value shows this many dots at most, whatever its length. */
const MASK_LENGTH = 20;

interface EnvironmentVariablesContextValue {
  setShowValues: (show: boolean) => void;
  /** Whether the values show, or a dot per character. */
  showValues: boolean;
}

const EnvironmentVariablesContext =
  createContext<EnvironmentVariablesContextValue>({
    setShowValues: () => undefined,
    showValues: false,
  });

interface EnvironmentVariableContextValue {
  name: string;
  value: string;
}

const EnvironmentVariableContext =
  createContext<EnvironmentVariableContextValue>({
    name: "",
    value: "",
  });

export interface EnvironmentVariablesProps extends React.ComponentProps<"div"> {
  /**
   * Whether the values show at first, when uncontrolled.
   *
   * @default false
   */
  defaultShowValues?: boolean;
  /** Called with `true` when the values are shown and `false` when hidden. */
  onShowValuesChange?: (show: boolean) => void;
  /** Whether the values show (controlled). */
  showValues?: boolean;
}

/**
 * A card of environment variables, their values masked until the toggle in
 * the header shows them all.
 */
function EnvironmentVariables({
  showValues,
  defaultShowValues = false,
  onShowValuesChange,
  className,
  children,
  ...props
}: EnvironmentVariablesProps) {
  const [uncontrolled, setUncontrolled] = useState(defaultShowValues);
  const shown = showValues ?? uncontrolled;

  const setShowValues = (show: boolean) => {
    if (showValues === undefined) {
      setUncontrolled(show);
    }
    onShowValuesChange?.(show);
  };

  return (
    <EnvironmentVariablesContext.Provider
      value={{ setShowValues, showValues: shown }}
    >
      <div
        className={cn(
          "w-full min-w-0 overflow-hidden rounded-lg border bg-card text-card-foreground",
          className
        )}
        data-shown={shown || undefined}
        data-slot="environment-variables"
        {...props}
      >
        {children}
      </div>
    </EnvironmentVariablesContext.Provider>
  );
}

function EnvironmentVariablesHeader({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "flex min-w-0 items-center justify-between gap-4 border-b px-4 py-3",
        className
      )}
      data-slot="environment-variables-header"
      {...props}
    />
  );
}

/** The card's heading: "Environment variables" unless you give it words. */
function EnvironmentVariablesTitle({
  className,
  children,
  ...props
}: React.ComponentProps<"h3">) {
  return (
    <h3
      className={cn("min-w-0 truncate font-medium text-sm", className)}
      data-slot="environment-variables-title"
      {...props}
    >
      {children ?? "Environment variables"}
    </h3>
  );
}

/**
 * The Switch that shows and hides every value, with an eye that says which.
 * Its props go to the Switch; `className` to the row around it.
 */
function EnvironmentVariablesToggle({
  className,
  ...props
}: React.ComponentProps<typeof Switch>) {
  const { showValues, setShowValues } = useContext(EnvironmentVariablesContext);

  return (
    <div
      className={cn(
        "flex shrink-0 items-center gap-2 text-muted-foreground",
        className
      )}
      data-slot="environment-variables-toggle"
    >
      {showValues ? (
        <EyeIcon aria-hidden="true" className="size-3.5" />
      ) : (
        <EyeOffIcon aria-hidden="true" className="size-3.5" />
      )}
      <Switch
        aria-label="Show values"
        checked={showValues}
        onCheckedChange={(checked) => setShowValues(checked)}
        size="sm"
        {...props}
      />
    </div>
  );
}

function EnvironmentVariablesContent({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      className={cn("flex flex-col divide-y", className)}
      data-slot="environment-variables-content"
      {...props}
    />
  );
}

export interface EnvironmentVariableProps extends React.ComponentProps<"div"> {
  /** The variable's name, as code reads it: `DATABASE_URL`. */
  name: string;
  /** Its value, masked until the card shows its values. */
  value: string;
}

/**
 * One variable: a row with its name and its value. Without children, it
 * shows the name, then the value.
 */
function EnvironmentVariable({
  name,
  value,
  className,
  children,
  ...props
}: EnvironmentVariableProps) {
  return (
    <EnvironmentVariableContext.Provider value={{ name, value }}>
      <div
        className={cn(
          "flex min-w-0 items-center justify-between gap-4 px-4 py-3",
          className
        )}
        data-slot="environment-variable"
        {...props}
      >
        {children ?? (
          <>
            <EnvironmentVariableName className="shrink-0" />
            <EnvironmentVariableValue />
          </>
        )}
      </div>
    </EnvironmentVariableContext.Provider>
  );
}

/** A row of parts in a variable: its name and badge, or its value and copy button. */
function EnvironmentVariableGroup({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      className={cn("flex min-w-0 items-center gap-2", className)}
      data-slot="environment-variable-group"
      {...props}
    />
  );
}

/** The variable's name, in mono: its `name` unless you give it words. */
function EnvironmentVariableName({
  className,
  children,
  ...props
}: React.ComponentProps<"span">) {
  const { name } = useContext(EnvironmentVariableContext);

  return (
    <span
      className={cn("font-medium font-mono text-sm", className)}
      data-slot="environment-variable-name"
      dir="ltr"
      {...props}
    >
      {children ?? name}
    </span>
  );
}

/**
 * The variable's value, or a dot per character (20 at most) while the card
 * hides its values. Screen readers hear "Hidden" instead of the dots.
 */
function EnvironmentVariableValue({
  className,
  children,
  ...props
}: React.ComponentProps<"span">) {
  const { value } = useContext(EnvironmentVariableContext);
  const { showValues } = useContext(EnvironmentVariablesContext);

  return (
    <span
      className={cn(
        "min-w-0 truncate font-mono text-muted-foreground text-sm data-masked:select-none",
        className
      )}
      data-masked={showValues ? undefined : ""}
      data-slot="environment-variable-value"
      dir="ltr"
      title={showValues ? value : undefined}
      {...props}
    >
      {children}
      {children === undefined && showValues ? value : null}
      {children === undefined && !showValues ? (
        <>
          <span aria-hidden="true">
            {"•".repeat(Math.min(value.length, MASK_LENGTH))}
          </span>
          <span className="sr-only">Hidden</span>
        </>
      ) : null}
    </span>
  );
}

export interface EnvironmentVariableCopyButtonProps
  extends Omit<React.ComponentProps<typeof Button>, "onCopy" | "onError"> {
  /**
   * What it copies: the `value`, the `name`, or both as a shell line,
   * `export NAME='value'`.
   *
   * @default "value"
   */
  copyFormat?: "export" | "name" | "value";
  /** Called once the text is on the clipboard. */
  onCopy?: () => void;
  /**
   * Called when the clipboard refuses the text, or there is none (a page
   * not served over HTTPS).
   */
  onError?: (error: Error) => void;
  /**
   * How long the check stays before the copy icon comes back, in
   * milliseconds.
   *
   * @default 2000
   */
  timeout?: number;
}

/** What each format copies, and what the button says it copies. */
const copyOf = (
  format: "export" | "name" | "value",
  name: string,
  value: string
) => {
  if (format === "name") {
    return { label: `Copy ${name}`, text: name };
  }
  if (format === "export") {
    return {
      label: `Copy ${name} as an export line`,
      // Single quotes keep $, backticks, backslashes and double quotes literal in
      // a POSIX shell; a single quote in the value ends them, adds an escaped
      // one and opens them again.
      text: `export ${name}='${value.replaceAll("'", "'\\''")}'`,
    };
  }
  return { label: `Copy the value of ${name}`, text: value };
};

/**
 * An icon Button that copies the variable, even while its value is hidden,
 * and shows a check for `timeout` milliseconds.
 */
function EnvironmentVariableCopyButton({
  copyFormat = "value",
  onCopy,
  onError,
  timeout = 2000,
  variant = "ghost",
  size = "icon-xs",
  className,
  children,
  onClick,
  ...props
}: EnvironmentVariableCopyButtonProps) {
  const { name, value } = useContext(EnvironmentVariableContext);
  const [copied, setCopied] = useState(false);
  const copy = copyOf(copyFormat, name, value);

  useEffect(() => {
    if (!copied) {
      return;
    }
    const timer = setTimeout(() => setCopied(false), timeout);
    return () => clearTimeout(timer);
  }, [copied, timeout]);

  return (
    <>
      <Button
        aria-label={copied ? "Copied" : copy.label}
        className={cn("shrink-0 text-muted-foreground", className)}
        data-copied={copied || undefined}
        data-slot="environment-variable-copy-button"
        onClick={(event) => {
          onClick?.(event);
          if (typeof navigator === "undefined" || !navigator.clipboard) {
            onError?.(new Error("The clipboard isn't available"));
            return;
          }
          navigator.clipboard
            .writeText(copy.text)
            .then(() => {
              setCopied(true);
              onCopy?.();
            })
            .catch((error: unknown) =>
              onError?.(
                error instanceof Error ? error : new Error(String(error))
              )
            );
        }}
        size={size}
        variant={variant}
        {...props}
      >
        {children ??
          (copied ? (
            <CheckIcon aria-hidden="true" />
          ) : (
            <CopyIcon aria-hidden="true" />
          ))}
      </Button>
      <span aria-live="polite" className="sr-only">
        {copied ? "Copied" : ""}
      </span>
    </>
  );
}

/** A "Required" Badge for a variable the app won't start without. */
function EnvironmentVariableRequired({
  className,
  children,
  variant = "secondary",
  ...props
}: React.ComponentProps<typeof Badge>) {
  return (
    <Badge
      className={cn("shrink-0", className)}
      data-slot="environment-variable-required"
      variant={variant}
      {...props}
    >
      {children ?? "Required"}
    </Badge>
  );
}

export {
  EnvironmentVariable,
  EnvironmentVariableCopyButton,
  EnvironmentVariableGroup,
  EnvironmentVariableName,
  EnvironmentVariableRequired,
  EnvironmentVariables,
  EnvironmentVariablesContent,
  EnvironmentVariablesHeader,
  EnvironmentVariablesTitle,
  EnvironmentVariablesToggle,
  EnvironmentVariableValue,
};
