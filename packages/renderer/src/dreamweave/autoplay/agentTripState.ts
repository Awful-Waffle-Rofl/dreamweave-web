/**
 * Whether the agent route follower (agentTravel.ts) has a trip running, as a tiny shared reader. Quest Directions (quests/questDirections.ts)
 * reads it so it never adopts or stops a route the follower owns. Nothing publishes in a player bundle (the follower is test-build only), so
 * the reader stays false there.
 */
let reader: () => boolean = () => false;

/** The follower hands over its running state; a later call replaces it. */
export function publishRunning(running: () => boolean): void { reader = running; }

/** True while a trip runs; false when no follower published one. */
export function tripRunning(): boolean { return reader(); }
