// Generative UI, set up as assistant-ui documents it (docs/tools/generative-ui, spec mode): the
// agent answers with UI built from a component vocabulary (`render_spec`: data checked against
// the catalog, no model-written code), or with a widget in a sandboxed frame for what the
// vocabulary cannot express (`show_widget`: a calculator, a simulation). The tools run in the
// browser, so they reach the agent as app tools. Opt in from the host:
//   <AgentProvider toolkit={generativeUI} instructions={generativeUIInstructions}>...</AgentProvider>
// That is assistant-ui's vocabulary; generative-ui-dev adds developer output to it. A host with
// its own components calls createGenerativeUI with its library; one that wants its own actions
// or frame policy builds its toolkit the same way.
// Its styles: import "@harness-ui/ui/generative-ui.css" after globals.css. Widgets load in assistant-ui's
// Safe Content Frame (scf.auiusercontent.com) unless createGenerativeUI's `widget` options say otherwise. Its shim
// navigates its frame to a blob: URL of the widget's document, and a page's CSP frame-src governs that navigation
// too: a page with a frame-src allows `https://*.scf.auiusercontent.com blob:`, or every widget stays at height 0
// (scripts/widget-check.mjs).
import type { GenerativeUILibrary } from "@assistant-ui/generative-ui/react"
import { toSpecCatalog } from "@assistant-ui/generative-ui/spec"
import { createWidgetToolkit, type WidgetToolkitOptions } from "generative-frame/assistant-ui"
import { buildWidgetInstructions } from "generative-frame/tools"
import { createSpecToolkit } from "generative-frame/spec/assistant-ui"
import { styledGenerativeUILibrary } from "@harness-ui/ui/components/assistant-ui/elements/generative-ui"

/** Generative UI over a vocabulary: its tools, for AgentProvider's `toolkit`, and what tells the
 *  agent when and how to use them, for its `instructions` (a thread's session gets them as its
 *  system prompt). The catalog is part of the instructions, so a vocabulary costs what it holds. */
/** `widget` is generative-frame's own options for every widget frame, passed as given: e.g. `{ unsafeShimDomain }` to load
 *  widgets from a domain the host serves instead of scf.auiusercontent.com (isolated only on a domain of its own,
 *  ideally on the Public Suffix List), or `{ opaqueOrigin: true }`. */
export function createGenerativeUI(library: GenerativeUILibrary, { widget }: Pick<WidgetToolkitOptions, "widget"> = {}) {
  const { catalog, components } = toSpecCatalog(library)
  const widgets = createWidgetToolkit({
    widget,
    spec: createSpecToolkit(catalog, {
      components,
      // The vocabulary's controls take `label` as an accessible name only: nothing shows it.
      specPrompt: {
        // generative-frame's example (spec/prompt.ts EXAMPLE) is built of types this vocabulary doesn't have (Stack,
        // Heading), and Gemini 3 Flash copied its Stack into 4 of 5 threads, which render_spec then refused.
        omitExample: true,
        customRules: [
          "An Input, Select, DatePicker or Slider does not show its `label`: put a Text with the field's name directly above each one.",
        ],
      },
    }),
  })
  return {
    toolkit: widgets.toolkit,
    // The spec guidance is not preloaded into the system prompt: the model loads it with `read_me` before its first
    // `render_spec` call (generative-frame's own option, tools.ts buildWidgetInstructions), as it does for widgets.
    // In the system prompt, its "Output only patch lines" reads as a rule for the answer, and Gemini 3 Flash wrote
    // the patches as text (20 of 24 runs).
    instructions: buildWidgetInstructions(widgets.tools, { preload: { modules: [] } }),
  }
}

export const { toolkit: generativeUI, instructions: generativeUIInstructions } = createGenerativeUI(styledGenerativeUILibrary)
