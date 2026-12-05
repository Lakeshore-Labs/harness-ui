import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@harness-ui/ui/components/resizable";
import type { FC, PropsWithChildren } from "react";

// Edited: the agent's thread (ACP slots; starts the first thread when shown) instead of the kit Thread.
import { AgentThread as Thread } from "@harness-ui/ui/components/agent-thread";
import type { ThreadComponents } from "@harness-ui/ui/components/assistant-ui/elements/thread.aui";

// `components`: the thread's slots, as AgentThread's (a voice chat in the composer: ComposerVoice).
export const AssistantSidebar: FC<PropsWithChildren<{ components?: ThreadComponents }>> = ({ children, components }) => {
  return (
    <ResizablePanelGroup orientation="horizontal">
      <ResizablePanel>{children}</ResizablePanel>
      {/* Edited: the handle and the thread's panel are the chat's own UI, which the page tools leave out. */}
      <ResizableHandle data-harness-ui-private />
      <ResizablePanel data-harness-ui-private>
        <Thread components={components} />
      </ResizablePanel>
    </ResizablePanelGroup>
  );
};
