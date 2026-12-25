import type { EventContext } from "@wooksjs/event-core";
import { current, eventTypeKey, key } from "@wooksjs/event-core";
import { useRequest } from "@wooksjs/event-http";

/** What was read about users in this event, per `owner`: several providers may serve one event. */
const userRecordsKey = key<WeakMap<object, Map<string, Promise<unknown>>> | undefined>(
  "aooth.arbacFetchCache",
);

export function isHttpEvent(ctx: EventContext): boolean {
  return ctx.has(eventTypeKey) && ctx.get(eventTypeKey) === "http";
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
    if (isHttpEvent(ctx)) useRequest(ctx).onLateBody(() => forgetUserRecords(ctx));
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
