"use client"

import * as React from "react"
import { GripVerticalIcon } from "lucide-react"
import * as ResizablePrimitive from "react-resizable-panels"

import { cn } from "@/lib/utils"

function ResizablePanelGroup({
  className,
  ...props
}: React.ComponentProps<typeof ResizablePrimitive.PanelGroup>) {
  return (
    <ResizablePrimitive.PanelGroup
      data-slot="resizable-panel-group"
      className={cn(
        "flex h-full w-full data-[panel-group-direction=vertical]:flex-col",
        className
      )}
      {...props}
    />
  )
}

function ResizablePanel({
  className,
  ...props
}: React.ComponentProps<typeof ResizablePrimitive.Panel>) {
  return (
    <ResizablePrimitive.Panel
      data-slot="resizable-panel"
      className={cn("min-w-0 contain-layout", className)}
      {...props}
    />
  )
}

function ResizableHandle({
  withHandle,
  className,
  onDragging,
  ...props
}: React.ComponentProps<typeof ResizablePrimitive.PanelResizeHandle> & {
  withHandle?: boolean
}) {
  const handleDragging = React.useCallback(
    (isDragging: boolean) => {
      if (typeof document !== "undefined") {
        if (isDragging) {
          document.body.setAttribute("data-resizing", "true");
        } else {
          document.body.removeAttribute("data-resizing");
        }
      }
      onDragging?.(isDragging);
    },
    [onDragging]
  );

  React.useEffect(() => {
    const handleGlobalEnd = () => {
      if (typeof document !== "undefined" && document.body.hasAttribute("data-resizing")) {
        document.body.removeAttribute("data-resizing");
      }
    };
    window.addEventListener("pointerup", handleGlobalEnd, { passive: true });
    window.addEventListener("pointercancel", handleGlobalEnd, { passive: true });
    window.addEventListener("blur", handleGlobalEnd, { passive: true });
    return () => {
      window.removeEventListener("pointerup", handleGlobalEnd);
      window.removeEventListener("pointercancel", handleGlobalEnd);
      window.removeEventListener("blur", handleGlobalEnd);
      if (typeof document !== "undefined") {
        document.body.removeAttribute("data-resizing");
      }
    };
  }, []);

  return (
    <ResizablePrimitive.PanelResizeHandle
      data-slot="resizable-handle"
      className={cn(
        "bg-border focus-visible:ring-ring relative flex w-px cursor-ew-resize touch-none items-center justify-center transition-colors hover:bg-brand/60 after:absolute after:inset-y-0 after:start-1/2 after:w-6 after:-translate-x-1/2 focus-visible:ring-1 focus-visible:ring-offset-1 focus-visible:outline-hidden data-[panel-group-direction=vertical]:h-px data-[panel-group-direction=vertical]:w-full data-[panel-group-direction=vertical]:cursor-ns-resize data-[panel-group-direction=vertical]:after:start-0 data-[panel-group-direction=vertical]:after:h-6 data-[panel-group-direction=vertical]:after:w-full data-[panel-group-direction=vertical]:after:translate-x-0 data-[panel-group-direction=vertical]:after:-translate-y-1/2 [&[data-panel-group-direction=vertical]>div]:rotate-90",
        "pointer-coarse:w-1.5 pointer-coarse:bg-border/70",
        className
      )}
      onDragging={handleDragging}
      {...props}
    >
      {withHandle && (
        <div className="bg-border z-10 flex h-4 w-3 items-center justify-center rounded-xs border">
          <GripVerticalIcon className="size-2.5" />
        </div>
      )}
    </ResizablePrimitive.PanelResizeHandle>
  )
}

export { ResizablePanelGroup, ResizablePanel, ResizableHandle }
