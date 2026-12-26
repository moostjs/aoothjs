import type { EventContext, Key } from "@wooksjs/event-core";
import { eventTypeKey } from "@wooksjs/event-core";

/**
 * Internal: whether `ctx` is the call of a tool of an AI assistant (an event of
 * `@moostjs/event-mcp`). Its parent is the HTTP request that brings the call.
 */
export function isToolCall(ctx: EventContext): boolean {
  return ctx.has(eventTypeKey) && ctx.get(eventTypeKey) === "mcp";
}

/** Internal: whether a slot is set in this event; for a tool call, not only in its request. */
export function hasInEvent(ctx: EventContext, slot: Key<unknown>): boolean {
  if (!isToolCall(ctx)) return ctx.has(slot);
  // A fork of the call (`withControllerContext()`) is of the same kind.
  let event: EventContext | undefined = ctx;
  while (event && isToolCall(event)) {
    if (event.hasOwn(slot)) return true;
    event = event.parent;
  }
  return false;
}

/**
 * Internal: sets a slot of this event. What a tool call finds out (its user, its
 * limits) belongs to it alone: `ctx.set()` would write it into the request.
 */
export function setInEvent<T>(ctx: EventContext, slot: Key<T>, value: T): void {
  if (isToolCall(ctx)) ctx.setOwn(slot, value);
  else ctx.set(slot, value);
}
