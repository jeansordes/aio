// Names shared with workflow helpers; the event contract itself lives in ../events.mts.
import { PENDING_STEP_PREFIX } from "../events.mts";

export { NOTIFY_FUNCTION_ID, PENDING_EVENT, type PendingEventData } from "../events.mts";

/**
 * Step sending PENDING_EVENT. The prefix hides it from run views (they ignore an output without a
 * request), and "/" cannot appear in a step ID, so it never collides with a recorded request.
 */
export const pendingNotifyStep = (stepId: string) => `${PENDING_STEP_PREFIX}notify/${stepId}`;

