// Tabs for a side panel: shadcn's Tabs (base-nova, on Base UI) holding what the host passes, in its order, with its
// labels, in the side panel's header look (shadcn.io's Artifact header, as McpAppPane's). Which tabs exist, which is
// shown, what closing does and where the panel sits are the host's. Hidden tabs stay mounted (Base UI's keepMounted),
// so a tab's frames don't reload when the user switches back.
import { XIcon } from "lucide-react"
import type { ReactNode } from "react"
import { Button } from "@harness-ui/ui/components/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@harness-ui/ui/components/tabs"

export type PanelTab = { id: string; label: ReactNode; content: ReactNode }
export type PanelTabsProps = {
  items: PanelTab[]
  /** The shown tab's id. */
  value: string
  onValueChange: (id: string) => void
  /** With it, each tab has a close button that calls it with the tab's id. */
  onClose?: (id: string) => void
}

/** The host's items as tabs; nothing when there are none. */
export function PanelTabs({ items, value, onValueChange, onClose }: PanelTabsProps) {
  if (!items.length) return null
  return (
    <Tabs
      value={value}
      onValueChange={(id) => onValueChange(String(id))}
      className="flex min-w-0 flex-1 flex-col gap-0 bg-background"
    >
      <TabsList variant="line" className="h-auto w-full justify-start gap-0 overflow-x-auto rounded-none border-b bg-muted/50 px-2 py-1.5">
        {items.map((tab) => (
          <div key={tab.id} className="flex shrink-0 items-center">
            <TabsTrigger value={tab.id} className="flex-none px-2.5">
              {tab.label}
            </TabsTrigger>
            {onClose && (
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={typeof tab.label === "string" ? `Close ${tab.label}` : "Close"}
                className="text-muted-foreground hover:text-foreground"
                onClick={() => onClose(tab.id)}
              >
                <XIcon aria-hidden="true" />
              </Button>
            )}
          </div>
        ))}
      </TabsList>
      {items.map((tab) => (
        <TabsContent key={tab.id} value={tab.id} keepMounted className="flex min-h-0 flex-col">
          {tab.content}
        </TabsContent>
      ))}
    </Tabs>
  )
}
