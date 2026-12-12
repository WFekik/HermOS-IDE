import type { ChatStreamEvent } from "@/lib/types";

type CoalescableEvent = Extract<
  ChatStreamEvent,
  { type: "delta" | "thinking" | "command_output" }
>;

/**
 * Merge consecutive token/command output chunks into one SSE frame per
 * window. Local models emit hundreds of tiny chunks per second; forwarding
 * each one as its own frame costs JSON serialization, SSE framing and a
 * client store update per token without improving perceived smoothness.
 */
export class StreamCoalescer {
  private queue: CoalescableEvent[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly write: (event: ChatStreamEvent) => void,
    private readonly windowMs = 40,
  ) {}

  /** Returns true when the event was buffered instead of written. */
  push(event: ChatStreamEvent): boolean {
    if (event.type === "delta" || event.type === "thinking") {
      const last = this.queue[this.queue.length - 1];
      if (last && last.type === event.type && "content" in last) {
        last.content += event.content;
      } else {
        this.queue.push({ type: event.type, content: event.content });
      }
    } else if (event.type === "command_output") {
      const last = this.queue[this.queue.length - 1];
      if (last && last.type === "command_output" && last.toolCallId === event.toolCallId) {
        last.text += event.text;
        last.running = event.running;
      } else {
        this.queue.push({
          type: "command_output",
          toolCallId: event.toolCallId,
          text: event.text,
          running: event.running,
        });
      }
    } else {
      return false;
    }
    this.schedule();
    return true;
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const queue = this.queue;
    this.queue = [];
    for (const item of queue) {
      this.write(item);
    }
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, this.windowMs);
    if (typeof this.timer === "object" && this.timer !== null) {
      (this.timer as { unref?: () => void }).unref?.();
    }
  }
}
