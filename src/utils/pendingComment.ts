/**
 * Hand-off state for "AI Comment" on a Catch-up card.
 *
 * Clicking the button stores the target post and the person to tag, then
 * navigates to the post. The content script on the post page picks the intent
 * up, generates the comment and writes it into the comment box. The hand-off
 * expires quickly so an old click can never surprise the user later.
 */

export interface PendingCatchupComment {
  url: string;
  name?: string;
  username?: string;
  activityId?: string;
  createdAt: number;
}

const STORAGE_KEY = "aiReplyPendingCatchupComment";
export const PENDING_COMMENT_TTL = 5 * 60 * 1000;

// Used when chrome.storage is unavailable (tests, restricted contexts).
let memoryPending: PendingCatchupComment | null = null;

function storageAvailable(): boolean {
  try {
    return Boolean(
      typeof chrome !== "undefined" &&
        chrome.storage &&
        chrome.storage.local &&
        typeof chrome.storage.local.get === "function" &&
        typeof chrome.storage.local.set === "function"
    );
  } catch {
    return false;
  }
}

export function isPendingCatchupComment(
  value: unknown
): value is PendingCatchupComment {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<PendingCatchupComment>;
  return (
    typeof candidate.url === "string" &&
    candidate.url.length > 0 &&
    typeof candidate.createdAt === "number"
  );
}

export async function savePendingCatchupComment(
  pending: PendingCatchupComment
): Promise<void> {
  memoryPending = pending;

  if (storageAvailable()) {
    try {
      await chrome.storage.local.set({ [STORAGE_KEY]: pending });
      return;
    } catch (error) {
      console.warn("[Catchup] Could not persist the comment hand-off:", error);
    }
  }

  try {
    window.sessionStorage?.setItem(STORAGE_KEY, JSON.stringify(pending));
  } catch {
    // Memory copy above is still enough when storage is blocked.
  }
}

export async function peekPendingCatchupComment(): Promise<PendingCatchupComment | null> {
  if (storageAvailable()) {
    try {
      const data = await chrome.storage.local.get(STORAGE_KEY);
      const stored = data?.[STORAGE_KEY];
      if (isPendingCatchupComment(stored)) {
        memoryPending = stored;
        return stored;
      }
    } catch (error) {
      console.warn("[Catchup] Could not read the comment hand-off:", error);
    }
  }

  try {
    const raw = window.sessionStorage?.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (isPendingCatchupComment(parsed)) {
        memoryPending = parsed;
        return parsed;
      }
    }
  } catch {
    // Ignore malformed/unavailable session storage.
  }

  return memoryPending;
}

export async function clearPendingCatchupComment(): Promise<void> {
  memoryPending = null;

  if (storageAvailable()) {
    try {
      if (typeof chrome.storage.local.remove === "function") {
        await chrome.storage.local.remove(STORAGE_KEY);
      } else {
        await chrome.storage.local.set({ [STORAGE_KEY]: null });
      }
    } catch (error) {
      console.warn("[Catchup] Could not clear the comment hand-off:", error);
    }
  }

  try {
    window.sessionStorage?.removeItem(STORAGE_KEY);
  } catch {
    // Ignore unavailable session storage.
  }
}
