// Elicitation (ACP elicitation/create → AG-UI interrupt). react-ag-ui leaves non-approval
// interrupts to the app. Form mode renders with shadcn's Questionnaire; URL mode (the agent asks
// the user to open a link: metadata.acp.url) with shadcn.io's Confirmation, as an approval is.
// Schema: flat object; each property is a question, `oneOf`/`enum` give choices (MCP elicitation).
// A sibling `<key>_custom` string is the free-text "Other" answer: Claude Code's convention for its
// questions, not ACP's or MCP's; for any other agent it only applies to a field named that way.
import type * as React from "react";
import { useAuiState } from "@assistant-ui/react";
import { ExternalLinkIcon } from "lucide-react";
import { useInterruptAnswers, useUnanswered } from "@harness-ui/ui/components/interrupt-answers";
import { AgentPlan } from "@harness-ui/ui/components/agent-status";
import { WaitingSubagents } from "@harness-ui/ui/components/subagents";
import { Confirmation, StandaloneApproval } from "@harness-ui/ui/components/approval";
import { AssistantMessage } from "@harness-ui/ui/components/assistant-ui/elements/thread.aui";
import { Marker, MarkerContent } from "@harness-ui/ui/components/shadcnio/marker";
import { Button } from "@harness-ui/ui/components/button";
import {
  Questionnaire,
  QuestionnaireActions,
  QuestionnaireChoice,
  QuestionnaireChoices,
  QuestionnaireDescription,
  QuestionnaireError,
  QuestionnaireInput,
  QuestionnaireItem,
  QuestionnaireNext,
  QuestionnairePrevious,
  QuestionnaireSkip,
  QuestionnaireSubmit,
  QuestionnaireTitle,
} from "@harness-ui/ui/components/questionnaire";

type Prop = {
  title?: string; description?: string; type?: string; format?: string; default?: unknown;
  minimum?: number; maximum?: number;
  oneOf?: { const: string; title?: string }[]; enum?: string[]; enumNames?: string[];
  items?: { enum?: string[]; anyOf?: { const: string; title?: string }[] };
};
type Schema = { properties?: Record<string, Prop>; required?: string[] };

const choicesOf = (p: Prop) =>
  p.oneOf?.map((c) => ({ value: c.const, label: c.title ?? c.const })) ??
  p.enum?.map((v, i) => ({ value: v, label: p.enumNames?.[i] ?? v })) ??
  p.items?.anyOf?.map((c) => ({ value: c.const, label: c.title ?? c.const })) ??
  p.items?.enum?.map((v) => ({ value: v, label: v })) ??
  (p.type === "boolean" ? [{ value: "true", label: "Yes" }, { value: "false", label: "No" }] : []);

// Elicitation schemas allow number/integer and string formats email, uri, date, date-time.
const inputTypeOf = (p: Prop) =>
  p.type === "number" || p.type === "integer" ? "number"
    : p.format === "email" ? "email"
    : p.format === "uri" ? "url"
    : p.format === "date" ? "date"
    : p.format === "date-time" ? "datetime-local"
    : "text";

// Is this choice the schema's default? (default may be a string, a boolean, or an array for multi-select.)
const isDefault = (p: Prop, value: string) =>
  Array.isArray(p.default) ? p.default.map(String).includes(value) : p.default !== undefined && String(p.default) === value;

// Form values are strings; convert back to the schema's type.
const typed = (p: Prop, v: string): unknown =>
  p.type === "boolean" ? v === "true" : p.type === "number" || p.type === "integer" ? Number(v) : v;

export function ElicitationPrompt() {
  // One question at a time, the first open one: its answer is held with the others open until all go back together
  // (InterruptAnswers), and the next one shows.
  const interrupt = useUnanswered().find((i) => i.reason === "input_required");
  const hold = useInterruptAnswers();
  if (!interrupt) return null;
  const url = (interrupt.metadata?.acp as { url?: string } | undefined)?.url;
  if (url !== undefined) {
    // ACP: accepting is consent to open the link; what happens there is between the user and the
    // site. Shown in full so the user sees where it goes; only web links open.
    const web = /^https?:\/\//i.test(url);
    return (
      <Confirmation
        key={interrupt.id} // one question's state never carries into the next
        approve="Open"
        className="mt-3"
        deny="Decline"
        description={
          <>
            <span className="font-mono break-all">{url}</span>
            {web ? null : <span className="block">Only web links can be opened here.</span>}
          </>
        }
        icon={<ExternalLinkIcon aria-hidden="true" />}
        onApprove={
          web
            ? () => {
                window.open(url, "_blank", "noopener,noreferrer");
                hold(interrupt.id, { status: "resolved", payload: {} });
              }
            : undefined
        }
        onDeny={() => hold(interrupt.id, { status: "cancelled" })}
        title={interrupt.message ?? "Open a link?"}
      />
    );
  }

  // AG-UI resume: the payload is what responseSchema describes (the form's values);
  // declining is a cancelled entry.
  return (
    <ElicitationForm
      key={interrupt.id} // one question's inputs and step never carry into the next
      message={interrupt.message}
      onAnswer={(values) => hold(interrupt.id, { status: "resolved", payload: values })}
      onDecline={() => hold(interrupt.id, { status: "cancelled" })}
      schema={interrupt.responseSchema}
    />
  );
}

// An ACP form elicitation's form (message and requestedSchema): onAnswer gets the values (ACP
// accept's content), onDecline the user's refusal. A thread's (ElicitationPrompt) and a sign-in's.
export function ElicitationForm({ message, schema: requested, onAnswer, onDecline }: {
  message?: string;
  schema?: unknown;
  onAnswer: (values: Record<string, unknown>) => void;
  onDecline: () => void;
}) {
  const schema = (requested ?? {}) as Schema;
  const props = schema.properties ?? {};
  const keys = Object.keys(props).filter((k) => !(k.endsWith("_custom") && k.slice(0, -7) in props));
  const questions = keys.map((key) => ({
    key,
    prop: props[key],
    choices: choicesOf(props[key]),
    multiple: props[key].type === "array",
    hasCustom: `${key}_custom` in props,
    required: schema.required?.includes(key) ?? false,
  }));

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const values: Record<string, unknown> = {};
    for (const q of questions) {
      const picked = form.getAll(q.key).map(String).filter(Boolean);
      const chosen = picked.filter((v) => q.choices.some((c) => c.value === v));
      const free = picked.filter((v) => !q.choices.some((c) => c.value === v));
      if (chosen.length) values[q.key] = q.multiple ? chosen : typed(q.prop, chosen[0]);
      if (free.length) values[q.hasCustom ? `${q.key}_custom` : q.key] = typed(q.prop, free[0]);
    }
    onAnswer(values);
  }

  return (
    <Questionnaire
      className="mt-3 max-w-md"
      items={questions.map((q) => ({ name: q.key, required: q.required, choices: q.choices.map(({ value }) => ({ value })) }))}
      noValidate={false} // let each step check native constraints (min/max, email, url)
      onSubmit={onSubmit}
      shortcuts="letters"
    >
      {questions.map((q) => (
        <QuestionnaireItem key={q.key} multiple={q.multiple} name={q.key} required={q.required}>
          {/* One question: the request message is the question. Several: each property's own text. */}
          <QuestionnaireTitle>
            {questions.length === 1 ? (message ?? q.prop.title ?? q.key) : (q.prop.description ?? q.prop.title ?? q.key)}
          </QuestionnaireTitle>
          {questions.length === 1 && (q.prop.description ?? q.prop.title) ? (
            <QuestionnaireDescription>{q.prop.description ?? q.prop.title}</QuestionnaireDescription>
          ) : questions.length > 1 && q.prop.description && q.prop.title ? (
            <QuestionnaireDescription>{q.prop.title}</QuestionnaireDescription>
          ) : null}
          <QuestionnaireChoices>
            {q.choices.map((c) => (
              <QuestionnaireChoice defaultChecked={isDefault(q.prop, c.value)} key={c.value} value={c.value}>
                {c.label}
              </QuestionnaireChoice>
            ))}
            {q.hasCustom || q.choices.length === 0 ? (
              <QuestionnaireInput
                aria-label="Your answer"
                placeholder={q.choices.length ? "Something else…" : "Your answer"}
                type={q.hasCustom ? "text" : inputTypeOf(q.prop)}
                defaultValue={q.choices.length || q.prop.default === undefined ? undefined : String(q.prop.default)}
                min={q.prop.minimum}
                max={q.prop.maximum}
                step={q.prop.type === "number" ? "any" : undefined}
              />
            ) : null}
          </QuestionnaireChoices>
          <QuestionnaireError />
        </QuestionnaireItem>
      ))}
      <QuestionnaireActions>
        {/* Actions is a 3-column grid (Previous | Skip | Next/Submit); Skip shows only on optional
            questions. Decline (refuse the whole request) gets its own row. */}
        <QuestionnairePrevious />
        <QuestionnaireSkip />
        <QuestionnaireNext />
        <QuestionnaireSubmit>Send</QuestionnaireSubmit>
        <Button
          className="col-span-3 row-start-2 justify-self-start"
          onClick={onDecline}
          size="sm"
          variant="ghost"
        >
          Decline
        </Button>
      </QuestionnaireActions>
    </Questionnaire>
  );
}

// Thread's `components.AssistantMessage` slot: the kit's message, plus, under the latest
// message, the agent's plan, any pending elicitation form (where react-ag-ui attaches it) and an
// approval that names no tool call.
export function AssistantMessageWithElicitation() {
  const isLast = useAuiState((s) => s.message.isLast);
  // A run the user stopped (AG-UI's cancelled outcome): its partial answer stays, marked.
  const stopped = useAuiState((s) => s.message.status?.type === "incomplete" && s.message.status.reason === "cancelled");
  return (
    <>
      <AssistantMessage />
      {stopped ? (
        <div className="mx-auto mb-2 w-full max-w-(--thread-max-width) px-2">
          <Marker>
            <MarkerContent>Stopped</MarkerContent>
          </Marker>
        </div>
      ) : null}
      {isLast ? (
        <>
          <AgentPlan />
          <WaitingSubagents />
          <ElicitationPrompt />
          <StandaloneApproval />
        </>
      ) : null}
    </>
  );
}
