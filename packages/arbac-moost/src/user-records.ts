import { key } from "@wooksjs/event-core";

/**
 * The user records of the event, per provider instance (several
 * providers may serve one event). Here, so that a check asked again can drop them.
 */
export const userRecordsKey = key<WeakMap<object, Map<string, Promise<unknown>>> | undefined>(
  "aooth.arbacFetchCache",
);
