import { EventEmitter } from "node:events";
import type { SSEEvent } from "@agy-taskboard/shared";
export class Events extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(0);
  }
  publish(type: SSEEvent["type"], data: unknown) {
    this.emit("event", {
      type,
      data,
      timestamp: new Date().toISOString(),
    } satisfies SSEEvent);
  }
}
