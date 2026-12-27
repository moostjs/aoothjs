import type { EventContext, Key } from "@wooksjs/event-core";
import { current, eventTypeKey, key } from "@wooksjs/event-core";
import { httpKind, useRequest } from "@wooksjs/event-http";

/** What was read about users in this event, per `owner`: several providers may serve one event. */
const userRecordsKey = key<WeakMap<object, Map<string, Promise<unknown>>> | undefined>(
  "aooth.arbacFetchCache",
);

export function isHttpEvent(ctx: EventContext): boolean {
  return ctx.has(eventTypeKey) && ctx.get(eventTypeKey) === "http";
}

/**
 * Whether `ctx` is the call of a tool of an AI assistant (an event of
 * `@moostjs/event-mcp`). Its parent is the HTTP request. A tool may have a guard
 * and a user of its own: what is found out in a call belongs to it alone.
 */
export function isToolCall(ctx: EventContext): boolean {
  return ctx.has(eventTypeKey) && ctx.get(eventTypeKey) === "mcp";
}

/** Whether a slot is set in this event; for a tool call, not only in its request. */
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
 * `useRequest().onLateBody(check)`. Most requests are complete here, and wooks then
 * does nothing with `check`: they are spared the bindings of `useRequest()`.
 */
export function onLateBody(ctx: EventContext, check: () => unknown): void {
  if (!ctx.get(httpKind.keys.req).complete) useRequest(ctx).onLateBody(check);
}

/** So that rights that are asked again are read again. */
export function forgetUserRecords(ctx: EventContext): void {
  if (ctx.has(userRecordsKey)) ctx.set(userRecordsKey, undefined);
}

/** Runs `load` once per event for this `owner` and `id`, and again once a late body is in. */
export function oncePerEvent<T>(owner: object, id: string, load: () => Promise<T>): Promise<T> {
  const ctx = current();
  let byOwner = ctx.has(userRecordsKey) ? ctx.get(userRecordsKey) : undefined;
  if (!byOwner) {
    ctx.set(userRecordsKey, (byOwner = new WeakMap()));
    // Before the checks of whoever asked: a guard that looks again must not get the old record.
    if (isHttpEvent(ctx)) onLateBody(ctx, () => forgetUserRecords(ctx));
  }
  let records = byOwner.get(owner);
  if (!records) byOwner.set(owner, (records = new Map()));
  const known = records.get(id);
  if (known) return known as Promise<T>;
  const own = records;
  const record = load().catch((error: unknown) => {
    own.delete(id);
    throw error;
  });
  records.set(id, record);
  return record;
}
