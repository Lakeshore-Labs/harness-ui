"use client";

import { Progress as ProgressPrimitive } from "@base-ui/react/progress";
import { cn } from "@harness-ui/ui/lib/utils";

export const Progress = (props: ProgressPrimitive.Root.Props) => {
  const { className, children, value, ...rest } = props;

  return (
    <ProgressPrimitive.Root
      className={cn("flex flex-wrap gap-3", className)}
      data-slot="progress"
      value={value}
      {...rest}
    >
      {children}
      <ProgressTrack>
        <ProgressIndicator />
      </ProgressTrack>
    </ProgressPrimitive.Root>
  );
};

export const ProgressTrack = (props: ProgressPrimitive.Track.Props) => {
  const { className, ...rest } = props;

  return (
    <ProgressPrimitive.Track
      className={cn(
        "bg-muted h-1 rounded-full relative flex w-full items-center overflow-x-hidden",
        className
      )}
      data-slot="progress-track"
      {...rest}
    />
  );
};

export const ProgressIndicator = (props: ProgressPrimitive.Indicator.Props) => {
  const { className, ...rest } = props;

  return (
    <ProgressPrimitive.Indicator
      className={cn(
        "bg-primary h-full transition-all",
        // With a `null` value, Base UI gives the indicator no width. A full,
        // pulsing fill reads as neither empty nor done. The pulse is a fade,
        // not movement, and the only thing telling this state from a full
        // bar, so it keeps running under reduced motion.
        "data-indeterminate:w-full data-indeterminate:animate-pulse",
        className
      )}
      data-slot="progress-indicator"
      {...rest}
    />
  );
};

export const ProgressRange = ProgressIndicator;

export const ProgressLabel = (props: ProgressPrimitive.Label.Props) => {
  const { className, ...rest } = props;

  return (
    <ProgressPrimitive.Label
      className={cn("text-sm font-medium", className)}
      data-slot="progress-label"
      {...rest}
    />
  );
};

export const ProgressValue = (props: ProgressPrimitive.Value.Props) => {
  const { className, ...rest } = props;

  return (
    <ProgressPrimitive.Value
      className={cn("text-muted-foreground ms-auto text-sm tabular-nums", className)}
      data-slot="progress-value"
      {...rest}
    />
  );
};
