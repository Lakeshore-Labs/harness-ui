"use client";

// Edited: shadcn.io's Suggestion (ui/suggestion's demos): one row of outline buttons above the composer, scrolling
// sideways with faded edges (scroll-fade-x) when it overflows. The welcome's suggestions and the agent's follow-ups
// share it; the follow-ups go while a run is going, so old ones don't sit under a new question (the Follow-ups demo).
import { AuiIf, SuggestionPrimitive, ThreadPrimitive, useAuiState } from "@assistant-ui/react";
import type { FC } from "react";
import { Button } from "@harness-ui/ui/components/button";

const ROW = "scrollbar-none scroll-fade-x flex min-h-8 gap-2 overflow-x-auto overscroll-x-contain";
const ITEM = <Button className="aui-thread-followup-suggestion shrink-0" size="sm" variant="outline" />;

const FollowupRow: FC = () => {
  const suggestions = useAuiState((s) => s.thread.suggestions);
  return (
    <div className={`aui-thread-followup-suggestions ${ROW}`}>
      {suggestions.map((suggestion, idx) => (
        <ThreadPrimitive.Suggestion key={idx} prompt={suggestion.prompt} render={ITEM} send>
          {suggestion.title ?? suggestion.prompt}
          {suggestion.label ? <span className="text-muted-foreground">{suggestion.label}</span> : null}
        </ThreadPrimitive.Suggestion>
      ))}
    </div>
  );
};

/** The agent's follow-ups (the thread's suggestions), after a turn. */
export const ThreadFollowupSuggestions: FC = () => (
  <AuiIf condition={(s) => !s.thread.isEmpty && !s.thread.isRunning && s.thread.suggestions.length > 0}>
    <FollowupRow />
  </AuiIf>
);

/** The host's starter prompts (assistant-ui's suggestions scope), on a new thread. */
export const ThreadWelcomeSuggestions: FC = () => (
  <div className={`aui-thread-welcome-suggestions empty:hidden ${ROW}`}>
    <ThreadPrimitive.Suggestions>
      {() => (
        <SuggestionPrimitive.Trigger render={ITEM} send>
          <SuggestionPrimitive.Title />
          <SuggestionPrimitive.Description className="text-muted-foreground empty:hidden" />
        </SuggestionPrimitive.Trigger>
      )}
    </ThreadPrimitive.Suggestions>
  </div>
);
