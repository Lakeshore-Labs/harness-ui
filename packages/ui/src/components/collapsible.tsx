"use client"

import { Collapsible as CollapsiblePrimitive } from "@base-ui/react/collapsible"
import { ChevronDownIcon } from "lucide-react"
import type React from "react"
import { cn } from "@harness-ui/ui/lib/utils"

// Edited: the group class and CollapsibleIndicator from shadcn.io's collapsible (its registry base), which its Web
// Preview uses: the indicator turns while its collapsible is open.
function Collapsible({ className, ...props }: CollapsiblePrimitive.Root.Props) {
  return <CollapsiblePrimitive.Root className={typeof className === "function" ? className : cn("group/collapsible", className)} data-slot="collapsible" {...props} />
}

function CollapsibleTrigger({ ...props }: CollapsiblePrimitive.Trigger.Props) {
  return (
    <CollapsiblePrimitive.Trigger data-slot="collapsible-trigger" {...props} />
  )
}

function CollapsibleContent({ ...props }: CollapsiblePrimitive.Panel.Props) {
  return (
    <CollapsiblePrimitive.Panel data-slot="collapsible-content" {...props} />
  )
}

function CollapsibleIndicator({ className, children, ...props }: React.ComponentProps<"span">) {
  return (
    <span className={cn("group-data-open/collapsible:[&_svg]:rotate-180", className)} data-slot="collapsible-indicator" {...props}>
      {children ?? <ChevronDownIcon aria-hidden="true" className="transition-transform duration-200 motion-reduce:transition-none!" />}
    </span>
  )
}

export { Collapsible, CollapsibleTrigger, CollapsibleContent, CollapsibleIndicator }
