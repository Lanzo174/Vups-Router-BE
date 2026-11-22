/**
 * The live chat turns of this process, and the Stop intent that ends them.
 *
 * A chat turn belongs to the account that submitted it, not to the socket it was
 * submitted on: closing the tab, the app or the network must leave the generation
 * running. Stop therefore arrives as its own request, and it needs somewhere to
 * land that is keyed by the turn rather than by the connection.
 *
 * The registry is in-process because the turn it names is in-process. A Stop that
 * arrives before its turn has registered is kept as a short-lived intent, so the
 * button cannot lose the race against the submission it is cancelling.
 */

const STOP_INTENT_TTL_MS = 60_000;
const MAX_STOP_INTENTS = 500;

const turns = new Map();
const stopIntents = new Map();

function keyOf(userId, messageId) {
  return `${userId}:${messageId}`;
}

function endTurn(turn) {
  if (turn.stopped) return;
  turn.stopped = true;
  turn.onStop?.();
  turn.controller.abort();
}

function pruneStopIntents(now) {
  for (const [key, expiresAt] of stopIntents) {
    if (expiresAt <= now) stopIntents.delete(key);
  }
  while (stopIntents.size > MAX_STOP_INTENTS) {
    stopIntents.delete(stopIntents.keys().next().value);
  }
}

export function registerChatTurn({ userId, messageId, conversationId, controller, onStop }) {
  const key = keyOf(userId, messageId);
  const turn = { userId, conversationId, messageId, controller, onStop, startedAt: Date.now(), stopped: false };
  turns.set(key, turn);
  if (stopIntents.delete(key)) endTurn(turn);
  return {
    release() {
      // A retry may have registered the same id again; only the owner removes it.
      if (turns.get(key) === turn) turns.delete(key);
    }
  };
}

/**
 * The turns this account is still generating, by conversation.
 *
 * A chat turn has no durable task record — the worker must never claim one — so
 * this is where its live state comes from. It is exactly as truthful as the turn
 * itself: both live in this process, and neither survives a restart.
 */
export function activeChatTurns(userId) {
  const byConversation = new Map();
  for (const turn of turns.values()) {
    if (turn.userId !== userId || !turn.conversationId) continue;
    const existing = byConversation.get(turn.conversationId);
    if (!existing || turn.startedAt > existing.startedAt) byConversation.set(turn.conversationId, turn);
  }
  return byConversation;
}

/**
 * The state a client shows for a turn that has no durable task record.
 *
 * The message id travels with it so a screen that reopened the chat can still
 * Stop the turn: the socket that started it is long gone.
 */
export function liveChatTurnState(turn) {
  if (!turn) return null;
  return {
    taskId: null,
    messageId: turn.messageId,
    state: "running",
    stage: "",
    lastActivityAt: turn.startedAt,
    done: false
  };
}

export function requestChatTurnStop({ userId, messageId }) {
  const key = keyOf(userId, messageId);
  const turn = turns.get(key);
  if (turn) {
    endTurn(turn);
    return { stopped: turn.stopped };
  }
  const now = Date.now();
  pruneStopIntents(now);
  stopIntents.set(key, now + STOP_INTENT_TTL_MS);
  return { stopped: false };
}