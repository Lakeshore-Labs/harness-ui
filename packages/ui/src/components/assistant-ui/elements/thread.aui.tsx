"use client";

import {
  ComposerAddAttachment,
  ComposerAttachments,
  UserMessageAttachments,
} from "@harness-ui/ui/components/assistant-ui/elements/attachment.aui";
import { File, getFileHref } from "@harness-ui/ui/components/assistant-ui/elements/file";
import { ThreadFollowupSuggestions, ThreadWelcomeSuggestions } from "@harness-ui/ui/components/assistant-ui/elements/follow-up-suggestions.aui";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@harness-ui/ui/components/empty";
import { Image } from "@harness-ui/ui/components/assistant-ui/elements/image";
import { MarkdownText } from "@harness-ui/ui/components/assistant-ui/elements/markdown-text";
import { ComposerQuotePreview, QuoteBlock, SelectionToolbar } from "@harness-ui/ui/components/assistant-ui/elements/quote.aui";
import { ToolFallback } from "@harness-ui/ui/components/assistant-ui/elements/tool-fallback.aui";
import { TooltipIconButton } from "@harness-ui/ui/components/assistant-ui/elements/tooltip-icon-button";
import { didOf } from "@harness-ui/ui/components/tool";
import { useInterrupts } from "@harness-ui/react";
import { InputGroup, InputGroupAddon, InputGroupButton } from "@harness-ui/ui/components/input-group";
import { Button } from "@harness-ui/ui/components/button";
import { Skeleton } from "@harness-ui/ui/components/skeleton";
import { Bubble, BubbleContent } from "@harness-ui/ui/components/bubble";
import { Message, MessageContent, MessageFooter } from "@harness-ui/ui/components/message";
import { SubagentCard, useSubagents } from "@harness-ui/ui/components/subagents";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@harness-ui/ui/components/trace";
import { cn } from "@harness-ui/ui/lib/utils";
import {
  ActionBarMorePrimitive,
  ActionBarPrimitive,
  AuiIf,
  type AssistantState,
  ComposerPrimitive,
  ErrorPrimitive,
  groupPartByType,
  MessagePrimitive,
  ThreadPrimitive,
  type FileMessagePartComponent,
  type ImageMessagePartComponent,
  type ToolCallMessagePart,
  type ToolCallMessagePartComponent,
  useAuiState,
} from "@assistant-ui/react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  AudioLinesIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  MicIcon,
  MoreHorizontalIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
  Loader2Icon,
  SquareIcon,
  StopCircleIcon,
  PlayIcon,
  ThumbsDownIcon,
  ThumbsUpIcon,
  CircleCheckIcon,
  LoaderCircleIcon,
  MessageCircleDashedIcon,
} from "lucide-react";
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type FC,
  type PropsWithChildren,
} from "react";

export type ThreadGroupPart = MessagePrimitive.GroupedParts.GroupPart;

// Edited: a turn's tool calls are shadcn.io's Trace, one line each (tool.tsx), as ui/tool shows them, rather than
// assistant-ui's collapsible ToolGroup ("N tool calls"). No margin of its own: the Chat demo's Trace has none
// (chat/code/demos/default.tsx:529); its steps are spaced by the chain of thought's gap (WorkedLine).
const DefaultToolGroup: FC<PropsWithChildren<{ group: ThreadGroupPart }>> = ({
  children,
}) => <Trace>{children}</Trace>;

// The activities a call's own line draws (tool.tsx): its ACP record and its display terminal.
const CALL_ACTIVITIES = new Set(["agui-activity/acp:tool", "agui-activity/acp:terminal"]);

const shouldShowComposerResume = (s: AssistantState) =>
  !!s.thread.canResume && s.composer.type === "thread" && s.composer.isEmpty;

const reasoningDuration = (timing: ThreadGroupPart["timing"]) =>
  timing?.completedAt === undefined
    ? undefined
    : Math.round((timing.completedAt - timing.startedAt) / 1000);

/**
 * Optional component overrides for the thread. `AssistantMessage` and
 * `Welcome` replace whole sections; the remaining slots override how the
 * assistant message renders tool calls and part groups. Tool UIs registered
 * by name (toolkit `render`, `useAssistantDataUI`) take precedence over
 * `ToolFallback`. When `TaskGroup` is set, tool calls that carry a nested
 * conversation and have no registered UI render through it instead of the
 * tool group; without it they render like any other tool call.
 * `ComposerExtra` renders in the composer's action row beside the attach
 * button. `ComposerTriggers` renders inside the composer's trigger popover
 * root: `ComposerTriggerPopover`s (slash commands, mentions).
 */
export type ThreadComponents = {
  AssistantMessage?: ComponentType | undefined;
  AssistantByline?: ComponentType | undefined;
  Welcome?: ComponentType | undefined;
  ToolFallback?: ToolCallMessagePartComponent | undefined;
  ToolGroup?:
    | ComponentType<PropsWithChildren<{ group: ThreadGroupPart }>>
    | undefined;
  ReasoningGroup?:
    | ComponentType<PropsWithChildren<{ group: ThreadGroupPart }>>
    | undefined;
  TaskGroup?: ComponentType<{ group: ThreadGroupPart }> | undefined;
  ComposerExtra?: ComponentType | undefined;
  ComposerVoice?: ComponentType<PropsWithChildren> | undefined; // Edited: wraps the composer's trailing actions (dictate, send): a voice chat shows its start button beside them, and its in-call controls in their place, as ChatGPT's composer
  ComposerTriggers?: ComponentType | undefined;
  ComposerAside?: ComponentType | undefined; // Edited: beside the composer's box, on its right, centred on it; the box gives up the width (a voice chat's orb)
  ComposerQueue?: ComponentType | undefined; // Edited: above the composer (messages sent mid-run)
  FileChanges?: ComponentType | undefined; // Edited: under an answer, above its action bar (the files it changed)
  McpApp?: ComponentType<PropsWithChildren<{ part: ToolCallMessagePart }>> | undefined; // Edited: where an MCP app is drawn (in the answer, beside the thread, over it)
  SignIn?: ComponentType | undefined; // Edited: above the composer while the agent wants signing in (useAgent().authRequired); undefined: none
};

const messageGroupBy = groupPartByType({
  reasoning: ["group-chainOfThought", "group-reasoning"],
  "tool-call": ["group-chainOfThought", "group-tool"],
  "standalone-tool-call": [],
});

type ThreadGroupKey =
  | "group-chainOfThought"
  | "group-reasoning"
  | "group-tool"
  | "group-task";

const TASK_GROUP_PATH: readonly ThreadGroupKey[] = [
  "group-chainOfThought",
  "group-task",
];

const taskAwareGroupBy = (
  part: Parameters<typeof messageGroupBy>[0],
  context?: Parameters<typeof messageGroupBy>[1],
): readonly ThreadGroupKey[] => {
  const path = messageGroupBy(part, context);
  return part.type === "tool-call" &&
    part.messages !== undefined &&
    path.length > 0 &&
    !context?.toolUIs?.[part.toolName]?.length
    ? TASK_GROUP_PATH
    : path;
};

export type ThreadProps = {
  components?: ThreadComponents | undefined;
  autoFocus?: boolean | undefined;
};

const EMPTY_COMPONENTS: ThreadComponents = {};

// Edited: the slots, for a slot of ours that places another (AgentThread's SignIn).
export const useThreadComponents = () => useContext(ThreadComponentsContext);

const ThreadComponentsContext =
  createContext<ThreadComponents>(EMPTY_COMPONENTS);

// Startup exposes a loading placeholder thread; treat it as a new chat so
// the composer mounts centered. Loads after startup keep the docked layout.
const isNewChatView = (s: AssistantState) =>
  s.thread.messages.length === 0 &&
  (!s.thread.isLoading || s.threads.isLoading);

// A switched thread that is still fetching its history: skeleton, not welcome.
const isHistoryLoadingView = (s: AssistantState) =>
  s.thread.messages.length === 0 &&
  s.thread.isLoading &&
  !s.thread.isDisabled &&
  !s.threads.isLoading;

const ThreadHistorySkeleton: FC = () => (
  <div
    data-slot="aui_thread-history-skeleton"
    role="status"
    className="animate-in fade-in fill-mode-both flex flex-col gap-y-6 [animation-delay:150ms] [animation-duration:200ms]"
  >
    <span className="sr-only">Loading conversation</span>
    <Skeleton className="ml-auto h-9 w-2/5 rounded-xl motion-reduce:animate-none" />
    <div className="flex flex-col gap-y-2">
      <Skeleton className="h-4 w-11/12 motion-reduce:animate-none" />
      <Skeleton className="h-4 w-4/5 motion-reduce:animate-none" />
      <Skeleton className="h-4 w-3/5 motion-reduce:animate-none" />
    </div>
    <Skeleton className="ml-auto h-9 w-1/3 rounded-xl motion-reduce:animate-none" />
    <div className="flex flex-col gap-y-2">
      <Skeleton className="h-4 w-10/12 motion-reduce:animate-none" />
      <Skeleton className="h-4 w-2/3 motion-reduce:animate-none" />
    </div>
  </div>
);

export const Thread: FC<ThreadProps> = ({
  components = EMPTY_COMPONENTS,
  autoFocus = true,
}) => {
  const isEmpty = useAuiState(isNewChatView);

  return (
    <ThreadComponentsProvider components={components}>
      <ThreadRoot isEmpty={isEmpty} autoFocus={autoFocus} />
    </ThreadComponentsProvider>
  );
};

// Edited: the slots, for a host that lays the thread out itself from its parts (ThreadMessage, ComposerSend).
export const ThreadComponentsProvider: FC<PropsWithChildren<{ components: ThreadComponents }>> = ({ components, children }) => (
  <ThreadComponentsContext.Provider value={components}>{children}</ThreadComponentsContext.Provider>
);

const ThreadRoot: FC<{ isEmpty: boolean; autoFocus: boolean }> = ({
  isEmpty,
  autoFocus,
}) => {
  const { Welcome = ThreadWelcome } = useContext(ThreadComponentsContext);

  return (
    <ThreadPrimitive.Root
      // Edited: the thread's surface is the host's to set (--thread-bg on any ancestor; the theme's background
      // when it sets none), so a host that draws the thread on its own surface (glass, a card) sets it transparent.
      className="aui-root aui-thread-root bg-(--thread-bg,var(--background)) @container flex h-full flex-col"
      style={{
        ["--thread-max-width" as string]: "44rem",
        // Edited: the composer's fill is the host's to set too (--composer-bg on any ancestor), so over a transparent
        // thread a host can make it opaque and the messages scrolling under it don't show through.
        ["--composer-fill" as string]:
          "var(--composer-bg, color-mix(in oklab, var(--color-muted) 30%, transparent))",
        ["--composer-radius" as string]: "1rem",
        ["--composer-padding" as string]: "8px",
      }}
    >
      {/* Edited: quote part of an answer (registry quote: a toolbar on selected text). */}
      <SelectionToolbar />
      {/* Edited: turnAnchor "bottom" (the registry's "top"): the thread follows the newest text, as in a call. */}
      <ThreadPrimitive.Viewport
        turnAnchor="bottom"
        data-slot="aui_thread-viewport"
        className="relative flex flex-1 flex-col overflow-x-auto overflow-y-scroll scroll-smooth"
      >
        <div
          className={cn(
            "mx-auto flex w-full max-w-(--thread-max-width) flex-1 flex-col px-4 pt-4",
            isEmpty && "justify-center",
          )}
        >
          <AuiIf condition={isNewChatView}>
            <Welcome />
          </AuiIf>
          <AuiIf condition={isHistoryLoadingView}>
            <ThreadHistorySkeleton />
          </AuiIf>

          <ThreadLoadEarlier />

          <div
            data-slot="aui_message-group"
            className="mb-14 flex flex-col gap-y-6 empty:hidden"
          >
            <ThreadPrimitive.Messages>
              {() => <ThreadMessage />}
            </ThreadPrimitive.Messages>
          </div>

          <ThreadPrimitive.ViewportFooter
            className={cn(
              "aui-thread-viewport-footer bg-(--thread-bg,var(--background)) flex flex-col gap-4 overflow-visible pb-4 md:pb-6",
              !isEmpty &&
                "sticky bottom-0 mt-auto rounded-t-(--composer-radius)",
            )}
          >
            <ThreadScrollToBottom />
            <ThreadFollowupSuggestions />
            {/* Edited: the welcome's suggestions above the composer, as shadcn.io's Suggestion demo places them */}
            <AuiIf condition={(s) => isNewChatView(s) && s.composer.isEmpty}>
              <ThreadWelcomeSuggestions />
            </AuiIf>
            <Composer autoFocus={autoFocus} />
          </ThreadPrimitive.ViewportFooter>
        </div>
      </ThreadPrimitive.Viewport>
    </ThreadPrimitive.Root>
  );
};

// Edited: exported, a message as the thread draws it, for a host's own ThreadPrimitive.Messages.
export const ThreadMessage: FC = () => {
  const { AssistantMessage: AssistantMessageComponent = AssistantMessage } =
    useContext(ThreadComponentsContext);
  const role = useAuiState((s) => s.message.role);
  const isEditing = useAuiState((s) => s.message.composer.isEditing);

  if (isEditing) return null; // Edited: editing is not offered
  if (role === "user") return <UserMessage />;
  return <AssistantMessageComponent />;
};

const FOCUSABLE_SELECTOR =
  "a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1']):not([disabled])";

const nextFocusable = (start: Element) => {
  for (
    let element = start.nextElementSibling;
    element;
    element = element.nextElementSibling
  ) {
    const target = element.matches(FOCUSABLE_SELECTOR)
      ? element
      : element.querySelector(FOCUSABLE_SELECTOR);
    if (target instanceof HTMLElement) return target;
  }
  return null;
};

export const ThreadLoadEarlier: FC = () => { // Edited: exported, as ThreadMessage
  const visible = useAuiState(
    (s) => s.thread.hasEarlier || s.thread.isLoadingEarlier,
  );
  const loading = useAuiState((s) => s.thread.isLoadingEarlier);
  const slotRef = useRef<HTMLDivElement>(null);
  const focusedRef = useRef<Element | null>(null);

  // The last page removes the button; a keyboard user on it continues from the
  // next control in tab order rather than from the document body.
  useLayoutEffect(() => {
    const focused = focusedRef.current;
    const slot = slotRef.current;
    if (visible || !focused || focused.isConnected || !slot) return;
    focusedRef.current = null;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    nextFocusable(slot)?.focus();
  }, [visible]);

  return (
    <div
      ref={slotRef}
      className="contents"
      onFocus={(event) => {
        focusedRef.current = event.target;
      }}
    >
      <span role="status" className="sr-only">
        {loading ? "Loading earlier messages" : ""}
      </span>
      {visible && (
        <ThreadPrimitive.LoadEarlier render={<Button variant="ghost" size="sm" data-slot="aui_thread-load-earlier" className="aui-thread-load-earlier text-muted-foreground mb-6 self-center rounded-full" />}><span
                            className={cn(loading && "shimmer motion-reduce:animate-none")}
                          >
                            {loading ? "Loading earlier messages" : "Load earlier messages"}
                          </span></ThreadPrimitive.LoadEarlier>
      )}
    </div>
  );
};

const ThreadScrollToBottom: FC = () => {
  return (
    <ThreadPrimitive.ScrollToBottom render={<TooltipIconButton tooltip="Scroll to bottom" variant="outline" className="aui-thread-scroll-to-bottom dark:border-border dark:bg-background dark:hover:bg-accent absolute -top-12 z-10 self-center rounded-full p-4 disabled:invisible" />}><ArrowDownIcon /></ThreadPrimitive.ScrollToBottom>
  );
};

// A span as shadcn.io's Trace Turn demo words it: "12s", "2m 4s".
const span = (seconds: number) =>
  seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;

// Edited: a run of the agent's steps (its reasoning and tool calls between two pieces of text) as shadcn.io's Trace
// Turn demo shows a finished turn: once every step is done, one line saying what they did ("Worked for 2m 4s",
// "Edited 2 files, ran 2 commands, 1 failed"), folded onto the steps, so the answer reads first and the work is a
// click away. The time only when every step has one (react-ag-ui times reasoning, not tool calls). While a step
// runs, or with fewer than two calls (one call's own line, "Read a.txt", says more than "Read 1 file"), the steps
// show as they are.
const WorkedLine: FC<PropsWithChildren<{ group: ThreadGroupPart }>> = ({ group, children }) => {
  const [open, setOpen] = useState<boolean>();
  const parts = useAuiState((s) => s.message.parts);
  // Done once its calls have ended and so has the message: between two calls none is running for a moment.
  const messageRunning = useAuiState((s) => s.message.status?.type === "running");
  const done = !messageRunning && group.counts.running === 0 && group.counts.requiresAction === 0;
  const steps = group.indices.map((i) => parts[i]).filter((p) => p !== undefined && p.type !== "data"); // a call's activities are its line's
  const calls = steps.flatMap((p) => (p.type === "tool-call" ? [p] : []));
  // Edited: not while its turn goes on (the thread runs and this message is in its last turn) or one of its calls waits
  // on an approval: react-ag-ui marks a run's message complete when the run pauses on interrupts, though its calls go
  // on in the next run (an approval asked meanwhile). Once the turn ends, however it ends (Stop, an error), it folds.
  const turnRunning = useAuiState((s) => s.thread.isRunning && !s.thread.messages.slice(s.message.index + 1).some((m) => m.role === "user"));
  const interrupts = useInterrupts(); // open until their answers go back, answered or not
  const waiting = interrupts.some((i) => i.reason === "tool_call" && calls.some((c) => c.toolCallId === i.toolCallId));
  const unresolved = calls.some((c) => c.result === undefined);
  // Its steps as the Chat demo's one Trace of a turn's steps holds them, a gap-2 apart (chat/code/demos/default.tsx:529).
  if (!done || waiting || (turnRunning && unresolved) || calls.length < 2)
    return <div data-slot="aui_chain-of-thought" className="flex flex-col gap-2">{children}</div>;
  const timed = steps.every((p) => "timing" in p && p.timing?.completedAt !== undefined);
  const seconds = timed ? reasoningDuration(group.timing) : undefined;
  const { phrases, failed, failedCommands } = didOf(calls);
  // As shadcn.io's Trace Turn demo words them (ref trace/code/demos/turn.tsx): timed, its top line, "Worked for 2m 4s,
  // 1 command failed" (:29); else what the calls did, as its group line, "Ran 2 commands, 1 failed" (:55).
  const said = (
    seconds !== undefined
      ? [`worked for ${span(seconds)}`, failed ? (failedCommands === failed ? `${failed} ${failed === 1 ? "command" : "commands"} failed` : `${failed} failed`) : undefined]
      : [...phrases, failed ? `${failed} failed` : undefined]
  )
    .filter(Boolean)
    .join(", ");
  return (
    <Trace data-slot="aui_chain-of-thought">
      <TraceCollapsible onOpenChange={setOpen} open={open ?? false}>
        <TraceCollapsibleTrigger>
          <TraceLine status={failed ? "error" : undefined}>
            <TraceTitle>{said.charAt(0).toUpperCase() + said.slice(1)}</TraceTitle>
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent className="flex flex-col gap-2">{children}</TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
};

// Edited: shadcn.io's Empty, as the Chat demo shows a thread with no messages yet: an icon, then the question.
const ThreadWelcome: FC = () => {
  return (
    <Empty className="aui-thread-welcome-root fade-in animate-in fill-mode-both duration-200 motion-reduce:animate-none">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <MessageCircleDashedIcon aria-hidden="true" />
        </EmptyMedia>
        <EmptyTitle className="aui-thread-welcome-message-inner">How can I help you today?</EmptyTitle>
      </EmptyHeader>
    </Empty>
  );
};

const Composer: FC<{ autoFocus: boolean }> = ({ autoFocus }) => {
  const { ComposerTriggers, ComposerQueue, ComposerAside } = useContext(ThreadComponentsContext);
  return (
    <ComposerPrimitive.TriggerPopoverRoot>
    {/* the popovers open above the composer: anchor them to it */}
    {ComposerTriggers ? <div className="relative"><ComposerTriggers /></div> : null}
    {ComposerQueue ? <ComposerQueue /> : null}
    {/* Edited: a row, the box then ComposerAside, centred on it; an aside takes its width from the box */}
    <ComposerPrimitive.Root className="aui-composer-root relative flex w-full items-center gap-3">
      {/* Edited: shadcn.io's Prompt Input (ui/prompt-input's demo): an InputGroup, what is attached or quoted in a
          block-start addon, the message as its control, the actions in a block-end addon. Only a disabled message
          dims the box: InputGroup dims for any disabled part, and Send is disabled while the message is empty */}
      <ComposerPrimitive.AttachmentDropzone render={<InputGroup className="has-disabled:opacity-100 has-disabled:bg-(--composer-fill) has-[[data-slot=input-group-control]:disabled]:opacity-50 min-w-0 flex-1 cursor-text rounded-(--composer-radius) bg-(--composer-fill) data-[dragging=true]:border-dashed data-[dragging=true]:border-ring data-[dragging=true]:bg-[color-mix(in_oklab,var(--color-accent)_50%,var(--color-background))]" />}>
        <InputGroupAddon align="block-start" className="flex-col items-stretch gap-2 has-[>*:not(:empty)]:flex [&:not(:has(>*:not(:empty)))]:hidden">
          <ComposerQuotePreview className="mx-0 mt-0" />
          <ComposerAttachments />
        </InputGroupAddon>
        {/* The prompt input demo's InputGroupTextarea (prompt-input/code/demos/default.tsx:162): p-3, and the Textarea's
            text-base md:text-sm (_base/textarea:15), the size of the pickers beside it on a wide page. */}
        <ComposerPrimitive.Input
          data-slot="input-group-control"
          placeholder="Send a message..."
          className="aui-composer-input placeholder:text-muted-foreground max-h-48 min-h-10 w-full flex-1 resize-none border-0 bg-transparent p-3 text-base shadow-none outline-none md:text-sm"
          rows={1}
          autoFocus={autoFocus}
          enterKeyHint="send"
          aria-label="Message input"
        />
        <ComposerAction />
      </ComposerPrimitive.AttachmentDropzone>
      {ComposerAside ? <ComposerAside /> : null}
    </ComposerPrimitive.Root>
    </ComposerPrimitive.TriggerPopoverRoot>
  );
};

const ComposerAction: FC = () => {
  const { ComposerExtra } = useContext(ThreadComponentsContext);
  return (
    // Edited: the row is a container (`@container/composer`), so the extra slot can choose its arrangement by the
    // composer's width (ComposerStatus); it wraps, and the slot's parts are its own flex items (`contents`), so a line
    // of pickers can sit above the buttons. The actions (voice, dictate, send) stay together at the end.
    <InputGroupAddon align="block-end" className="aui-composer-action-wrapper @container/composer flex-wrap gap-1.5">
      <ComposerAddAttachment />
      {ComposerExtra ? (
        <div className="aui-composer-action-start contents">
          <ComposerExtra />
        </div>
      ) : null}
      <div className="aui-composer-action-end ms-auto flex shrink-0 items-center gap-1.5">
        <ComposerSend />
      </div>
    </InputGroupAddon>
  );
};

// Edited: the composer's trailing actions (dictate, Send or Resume, Stop), exported for a host's own composer.
export const ComposerSend: FC = () => {
  const { ComposerVoice } = useContext(ThreadComponentsContext);
  // The stop control only cancels the send while no run it could stop is going.
  const isSending = useAuiState(
    (s) =>
      s.composer.submission !== undefined &&
      !(s.thread.isRunning && s.thread.capabilities.cancel),
  );

  const actions = (
    <>
        <AuiIf condition={(s) => s.thread.capabilities.dictation}>
          <AuiIf condition={(s) => s.composer.dictation == null}>
            <ComposerPrimitive.Dictate render={<InputGroupButton pill size="icon-sm" className="aui-composer-dictate" aria-label="Start voice input" />}><MicIcon aria-hidden="true" /></ComposerPrimitive.Dictate>
          </AuiIf>
          <AuiIf condition={(s) => s.composer.dictation != null}>
            <ComposerPrimitive.StopDictation render={<InputGroupButton pill size="icon-sm" className="aui-composer-stop-dictation text-destructive" aria-label="Stop voice input" />}><SquareIcon aria-hidden="true" className="size-3 animate-pulse fill-current motion-reduce:animate-none" /></ComposerPrimitive.StopDictation>
          </AuiIf>
        </AuiIf>
        <AuiIf
          condition={(s) =>
            (!s.composer.canCancel ||
              (s.thread.voice !== undefined &&
                s.composer.submission === undefined)) &&
            !shouldShowComposerResume(s)
          }
        >
          <ComposerPrimitive.Send render={<InputGroupButton pill size="icon-sm" variant="default" className="aui-composer-send" aria-label="Send message" />}><ArrowUpIcon aria-hidden="true" /></ComposerPrimitive.Send>
        </AuiIf>
        <AuiIf condition={shouldShowComposerResume}>
          <ComposerPrimitive.Resume render={<InputGroupButton pill size="icon-sm" variant="default" className="aui-composer-resume" aria-label="Resume generating" />}><PlayIcon aria-hidden="true" /></ComposerPrimitive.Resume>
        </AuiIf>
    </>
  );
  // Edited: Stop stays outside ComposerVoice, which takes the other actions' place during a voice call.
  const cancel = (
        <AuiIf
          condition={(s) =>
            s.composer.canCancel &&
            (s.thread.voice === undefined ||
              s.composer.submission !== undefined)
          }
        >
          <ComposerPrimitive.Cancel render={<InputGroupButton pill size="icon-sm" variant="default" className="aui-composer-cancel" aria-label={isSending ? "Cancel sending" : "Stop generating"} />}><SquareIcon aria-hidden="true" className="size-3 fill-current" /></ComposerPrimitive.Cancel>
        </AuiIf>
  );

  return (
    <>
      {ComposerVoice ? <ComposerVoice>{actions}</ComposerVoice> : actions}
      {cancel}
    </>
  );
};

// Edited: the error itself is the thread's callout above the composer (the banner), as Zed shows a failed turn once
// (thread_view.rs:14506@2664a0a); here only a run that can be picked up again shows, with Resume or Refresh.
const MessageError: FC = () => {
  return (
    <MessagePrimitive.Error>
      <ErrorPrimitive.Root className="aui-message-error-root hidden data-[run-state]:flex group/error border-destructive bg-destructive/10 text-destructive dark:bg-destructive/5 data-[run-state=in-progress]:border-border data-[run-state=in-progress]:bg-muted/40 data-[run-state=in-progress]:text-muted-foreground mt-2 flex-wrap items-center gap-x-3 gap-y-2 rounded-md border p-3 text-sm data-[run-state=stale]:border-amber-500/40 data-[run-state=stale]:bg-amber-500/10 data-[run-state=stale]:text-amber-800 dark:text-red-200 dark:data-[run-state=stale]:bg-amber-500/5 dark:data-[run-state=stale]:text-amber-200">
        <TriangleAlertIcon className="hidden size-4 shrink-0 group-data-[run-state=stale]/error:block" />
        <Loader2Icon className="hidden size-4 shrink-0 animate-spin group-data-[run-state=in-progress]/error:block motion-reduce:animate-none" />
        <span className="min-w-0 flex-1" />
        <ActionBarPrimitive.Resume render={<Button variant="outline" size="sm" className="h-7 gap-1.5 border-amber-500/40 bg-transparent hover:bg-amber-500/15 disabled:hidden dark:border-amber-400/30" />}><PlayIcon className="size-3.5" />Resume
                        </ActionBarPrimitive.Resume>
        <ActionBarPrimitive.RefreshRun render={<Button variant="ghost" size="sm" className="h-7 gap-1.5 disabled:hidden" />}><RefreshCwIcon className="size-3.5" />Refresh
                        </ActionBarPrimitive.RefreshRun>
      </ErrorPrimitive.Root>
    </MessagePrimitive.Error>
  );
};

// Edited: exported so elicitation.tsx can wrap it (the form under the last message; AgentThread puts that in this slot).
// Edited: reasoning as shadcn.io's Reasoning (ui/reasoning, the Chat demo's ReasoningRow): one Trace line, open with a
// spinner and "Thinking" while it streams, folded to "Thought" and its duration with a check once the answer starts;
// the reader's open or close wins over that.
const ReasoningLine: FC<PropsWithChildren<{ running: boolean; seconds?: number }>> = ({ running, seconds, children }) => {
  const [open, setOpen] = useState<boolean | undefined>(undefined);
  return (
    <Trace>
      <TraceCollapsible onOpenChange={setOpen} open={open ?? running}>
        <TraceCollapsibleTrigger>
          <TraceLine status={running ? "running" : undefined}>
            <TraceIcon>
              {running ? (
                <LoaderCircleIcon aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
              ) : (
                <CircleCheckIcon aria-hidden="true" />
              )}
            </TraceIcon>
            <TraceTitle>{running ? "Thinking" : "Thought"}</TraceTitle>
            {!running && seconds !== undefined ? <TraceDescription>{seconds}s</TraceDescription> : null}
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent className="whitespace-pre-wrap">{children}</TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  );
};

export const AssistantMessage: FC = () => {
  const {
    AssistantByline,
    ToolFallback: ToolFallbackComponent = ToolFallback,
    ToolGroup,
    ReasoningGroup,
    TaskGroup: TaskGroupComponent,
    FileChanges,
    McpApp,
  } = useContext(ThreadComponentsContext);
  const baseGroupBy = TaskGroupComponent ? taskAwareGroupBy : messageGroupBy;
  // Edited: a subagent's parts (react-ag-ui folds them into this message live) are one group, its card (subagents.tsx).
  const { childOf, home } = useSubagents();
  // Edited: a call's own activities (react-ag-ui's data parts for its acp:tool and acp:terminal, which arrive between
  // the calls live but not on reload) are grouped as their call is: they draw nothing of their own (its line shows
  // them), so they don't split a run of calls into one Trace each.
  const parts = useAuiState((s) => s.message.parts);
  const groupBy = useCallback(
    (part: Parameters<typeof messageGroupBy>[0], context?: Parameters<typeof messageGroupBy>[1]): readonly `group-${string}`[] => {
      const child = childOf(part as Parameters<typeof childOf>[0]);
      if (child) return [`group-subagent-${child}`];
      const callId = part.type === "data" && CALL_ACTIVITIES.has(part.name) ? (part.data as { toolCallId?: unknown })?.toolCallId : undefined;
      const call = callId === undefined ? undefined : parts.find((p) => p.type === "tool-call" && p.toolCallId === callId);
      return baseGroupBy(call ?? part, context);
    },
    [childOf, baseGroupBy, parts],
  );
  // Each task's card is drawn once, in the first message that holds its work (the provider's `home`); a message holding
  // only a child's work (its own messages, on reload) is drawn by that card and not again.
  const messageId = useAuiState((s) => s.message.id);
  const cardsHere = new Set([...home].filter(([, m]) => m === messageId).map(([task]) => task));
  const childOnly = useAuiState((s) => s.message.content.length > 0 && s.message.content.every((p) => childOf(p as Parameters<typeof childOf>[0])));
  if (childOnly && cardsHere.size === 0) return null;

  // Edited: the message roots' contain-intrinsic-size (here, the user's and the spoken ones) is
  // `auto none auto <h>`: the placeholder is a height only (a width is the container's, as the guide's
  // defer-rendering-heavy-content example), not the same length for both axes.
  const ACTION_BAR_PT = "pt-1.5";
  // Keep the action bar inside the contained root's paint box, then cancel its reserved space in flow.
  const ACTION_BAR_HEIGHT = `min-h-7.5 ${ACTION_BAR_PT}`;

  return (
    <MessagePrimitive.Root
      data-slot="aui_assistant-message-root"
      data-role="assistant"
      className="fade-in slide-in-from-bottom-1 animate-in relative -mb-7.5 pb-7.5 duration-150 [contain-intrinsic-size:auto_none_auto_200px] [content-visibility:auto]"
    >
      {AssistantByline && <AssistantByline />}
      {/* Edited: shadcn.io's Message (ui/message, the Chat demo's agent turn: no bubble, its steps then the reply). */}
      <Message>
      <MessageContent
        data-slot="aui_assistant-message-content"
        className="text-foreground gap-3 px-2 text-sm leading-relaxed wrap-break-word"
      >
        <MessagePrimitive.GroupedParts groupBy={groupBy}>
          {({ part, children }) => {
            switch (part.type) {
              case "group-chainOfThought": // Edited: folds once done (WorkedLine)
                return <WorkedLine group={part}>{children}</WorkedLine>;
              case "group-task":
                return TaskGroupComponent ? (
                  <TaskGroupComponent group={part} />
                ) : null;
              case "group-tool":
                if (ToolGroup) {
                  return <ToolGroup group={part}>{children}</ToolGroup>;
                }
                return (
                  <DefaultToolGroup group={part}>{children}</DefaultToolGroup>
                );
              case "group-reasoning": {
                if (ReasoningGroup) {
                  return (
                    <ReasoningGroup group={part}>{children}</ReasoningGroup>
                  );
                }
                return (
                  <ReasoningLine running={part.status.type === "running"} seconds={reasoningDuration(part.timing)}>
                    {children}
                  </ReasoningLine>
                );
              }
              case "text":
                return <MarkdownText />;
              case "reasoning": // Edited: its text, in its group's Reasoning line, without the blank lines a model ends a thought with
                return <>{part.text.trimEnd()}</>;
              case "tool-call":
                // Edited: the McpApp slot places a part's MCP app (a ui:// resource, and no tool UI
                // registered by its name: resolveToolRender's order); the fallback when it doesn't.
                if (McpApp && !part.toolUI && part.mcp?.app?.resourceUri?.startsWith("ui://"))
                  return <McpApp part={part}><ToolFallbackComponent {...part} /></McpApp>;
                return part.toolUI ?? <ToolFallbackComponent {...part} />;
              case "data":
                return part.dataRendererUI;
              case "file":
                return (
                  <div data-slot="aui_assistant-message-file" className="py-1">
                    <MessageFile {...part} />
                  </div>
                );
              case "image":
                return (
                  <div data-slot="aui_assistant-message-image" className="py-1">
                    <Image {...part} />
                  </div>
                );
              case "indicator": // Edited: shadcn.io's status line while nothing is written yet (the Message demo's "Thinking...")
                return (
                  <Trace data-slot="aui_assistant-message-indicator" role="status">
                    <TraceLine status="running">
                      <TraceIcon>
                        <LoaderCircleIcon aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
                      </TraceIcon>
                      <TraceTitle>Thinking</TraceTitle>
                    </TraceLine>
                  </Trace>
                );
              default:
                // Edited: a subagent's parts, as its card (once per child).
                if (part.type.startsWith("group-subagent-")) {
                  const child = part.type.slice("group-subagent-".length);
                  return cardsHere.has(child) ? <SubagentCard id={child} /> : null;
                }
                return null;
            }
          }}
        </MessagePrimitive.GroupedParts>
        <MessageError />
        {/* Edited: the FileChanges slot (the files the answer changed). */}
        {FileChanges ? <FileChanges /> : null}
      </MessageContent>
      </Message>

      {childOnly ? null : <MessageFooter
        data-slot="aui_assistant-message-footer"
        className={cn("px-0 ms-1", ACTION_BAR_HEIGHT)}
      >
        {/* Edited: no BranchPicker, Reload or Edit: ACP sessions can't be rewound, so there are no branches.
            Edited: no action bar on a message with no content (MessagePrimitive.If hasContent), such as the one
            react-ag-ui makes for a run that ends on an interrupt naming no tool call, nor while the turn waits on
            the user (an approval or a question: status requires-action); it shows once the turn ends. */}
        <MessagePrimitive.If hasContent>
          <AuiIf condition={(s) => s.message.status?.type !== "requires-action"}>
            <AssistantActionBar />
          </AuiIf>
        </MessagePrimitive.If>
      </MessageFooter>}
    </MessagePrimitive.Root>
  );
};

const AssistantActionBar: FC = () => {
  return (
    <ActionBarPrimitive.Root
      hideWhenRunning
      autohide="not-last"
      className="aui-assistant-action-bar-root text-muted-foreground animate-in fade-in col-start-3 row-start-2 -ms-1 flex gap-1 duration-200"
    >
      <ActionBarPrimitive.Copy render={<TooltipIconButton tooltip="Copy" />}><AuiIf condition={(s) => s.message.isCopied}>
                      <CheckIcon className="animate-in zoom-in-50 fade-in duration-200 ease-out" />
                    </AuiIf><AuiIf condition={(s) => !s.message.isCopied}>
                      <CopyIcon className="animate-in zoom-in-75 fade-in duration-150" />
                    </AuiIf></ActionBarPrimitive.Copy>
      {/* Edited: read aloud, as assistant-ui's speech guide adds it to an action bar; only with a speech adapter. */}
      <AuiIf condition={(s) => s.thread.capabilities.speech && s.message.speech == null}>
        <ActionBarPrimitive.Speak render={<TooltipIconButton tooltip="Read aloud" />}><AudioLinesIcon /></ActionBarPrimitive.Speak>
      </AuiIf>
      <AuiIf condition={(s) => s.thread.capabilities.speech && s.message.speech != null}>
        <ActionBarPrimitive.StopSpeaking render={<TooltipIconButton tooltip="Stop reading" />}><StopCircleIcon /></ActionBarPrimitive.StopSpeaking>
      </AuiIf>
      <AuiIf condition={(s) => s.thread.capabilities.feedback}>
        <ActionBarPrimitive.FeedbackPositive render={<TooltipIconButton tooltip="Helpful" className="data-[submitted=true]:bg-accent data-[submitted=true]:text-accent-foreground" />}><ThumbsUpIcon /></ActionBarPrimitive.FeedbackPositive>
        <ActionBarPrimitive.FeedbackNegative render={<TooltipIconButton tooltip="Not helpful" className="data-[submitted=true]:bg-accent data-[submitted=true]:text-accent-foreground" />}><ThumbsDownIcon /></ActionBarPrimitive.FeedbackNegative>
      </AuiIf>
      <ActionBarMorePrimitive.Root>
        <ActionBarMorePrimitive.Trigger render={<TooltipIconButton tooltip="More" className="data-[state=open]:bg-accent" />}><MoreHorizontalIcon /></ActionBarMorePrimitive.Trigger>
        <ActionBarMorePrimitive.Content
          side="bottom"
          align="start"
          sideOffset={6}
          className="aui-action-bar-more-content bg-popover text-popover-foreground data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=open]:animate-in data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[state=closed]:animate-out data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 z-50 min-w-[8rem] overflow-hidden rounded-xl border p-1.5"
        >
          <ActionBarPrimitive.ExportMarkdown render={<ActionBarMorePrimitive.Item className="aui-action-bar-more-item hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm outline-none select-none" />}><DownloadIcon className="size-4" />Export as Markdown
                              </ActionBarPrimitive.ExportMarkdown>
        </ActionBarMorePrimitive.Content>
      </ActionBarMorePrimitive.Root>
    </ActionBarPrimitive.Root>
  );
};

const MessageFile: FileMessagePartComponent = (part) => {
  const image =
    typeof part.mimeType === "string" &&
    typeof part.data === "string" &&
    part.mimeType.toLowerCase().startsWith("image/")
      ? getFileHref(part.data, part.mimeType, part.sourceType)
      : null;
  if (!image) return <File {...part} />;
  return (
    <Image
      type="image"
      image={image}
      status={part.status}
      {...(typeof part.filename === "string" && { filename: part.filename })}
    />
  );
};

const UserFilePart: FileMessagePartComponent = (part) => (
  <div data-slot="aui_user-message-file" className="py-1">
    <MessageFile {...part} />
  </div>
);

const UserImagePart: ImageMessagePartComponent = (part) => (
  <div data-slot="aui_user-message-image" className="py-1">
    <Image {...part} />
  </div>
);

const UserMessage: FC = () => {
  return (
    <MessagePrimitive.Root
      data-slot="aui_user-message-root"
      className="fade-in slide-in-from-bottom-1 animate-in grid auto-rows-auto grid-cols-[minmax(72px,1fr)_auto] content-start gap-y-2 px-2 duration-150 [contain-intrinsic-size:auto_none_auto_200px] [content-visibility:auto] [&:where(>*)]:col-start-2"
      data-role="user"
    >
      <UserMessageAttachments />

      {/* Edited: shadcn.io's Message on the sender's side with a muted Bubble (ui/message, ui/bubble, the Chat demo's
          question). */}
      <Message align="end" className="aui-user-message-content-wrapper col-start-2">
        <MessageContent>
          <Bubble align="end" variant="muted">
            <BubbleContent className="aui-user-message-content">
              {/* Edited: the part of an answer it quotes. */}
              <MessagePrimitive.Quote>{(quote) => <QuoteBlock {...quote} />}</MessagePrimitive.Quote>
              <MessagePrimitive.Parts components={{ File: UserFilePart, Image: UserImagePart }} />
            </BubbleContent>
          </Bubble>
        </MessageContent>
      </Message>
    </MessagePrimitive.Root>
  );
};


