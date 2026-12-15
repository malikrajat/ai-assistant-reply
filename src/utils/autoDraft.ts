/**
 * Auto-draft for unread conversations.
 *
 * Opening a LinkedIn thread that still has unread messages is the moment the
 * user is about to read and answer it. This watcher spots that moment and hands
 * the active message composer to the content script, which writes one reply
 * into the composer. It never clicks Send - the user reviews the draft and
 * sends it themselves.
 *
 * Detection is deliberately multi-signal, because LinkedIn rewrites its
 * messaging DOM often:
 *
 *  - the conversation item that was clicked carried an unread marker before
 *    LinkedIn cleared it (captured on the capture phase of the click),
 *  - the open thread still shows its "new messages" divider or unread marker,
 *  - the active conversation item is still classed as unread.
 */

import type { ComposerContext, ComposerInfo } from "../types/index.js";
import {
  findMessageComposer,
  getComposerContext,
  getEditableText,
} from "./composers.js";

export interface UnreadThreadOpen {
  composer: ComposerInfo;
  /** Stable identity used to draft at most once per opened conversation. */
  threadKey: string;
  /** The `/messaging/thread/...` id, when the conversation has one. */
  threadUrlKey: string | null;
  context: ComposerContext;
}

export interface AutoDraftOptions {
  /** The setting and the loaded-settings gate, re-read for every scan. */
  isEnabled: () => boolean;
  /**
   * Called once per unread conversation, with the composer to fill. Return
   * false to decline the draft (for example because another modal is open), so
   * the same conversation can be offered again on a later scan.
   */
  onUnreadThread: (open: UnreadThreadOpen) => boolean;
}

/** Conversation list items, across the messaging layouts LinkedIn has used. */
const CONVERSATION_ITEM_SELECTOR = [
  "li[class*='convo-item']",
  "[class*='convo-item']",
  "[class*='conversation-card']",
  "[class*='conversation-listitem']",
  "[class*='conversation-item']",
  "[class*='conversation-row']",
  "[class*='msg-conversation-listitem']",
  "[data-testid*='conversation']",
].join(", ");

const ACTIVE_CONVERSATION_ITEM_SELECTOR = [
  "[class*='convo-item-link--active']",
  "[class*='convo-item'][class*='active']",
  "[class*='conversation-card'][class*='active']",
  "[class*='conversation-listitem'][class*='active']",
  "[class*='conversation-item'][class*='active']",
  "[aria-current='true']",
  "[aria-selected='true']",
].join(", ");

/** The pane that contains the messages of the open thread. */
const THREAD_PANE_SELECTOR = [
  ".msg-thread",
  "[class*='msg-thread']",
  "[class*='message-thread']",
  "[class*='msg-s-message-list']",
  "[class*='message-list']",
  "[class*='msg-overlay-conversation-bubble']",
].join(", ");

const UNREAD_CLASS = /(?:^|[\s_-])(?:unread|new-messages?)(?:$|[\s_-])/i;

const UNREAD_MARKER_SELECTOR = [
  "[class*='unread']",
  "[class*='new-message']",
  "[class*='new_message']",
  "[data-unread='true']",
  "[data-is-unread='true']",
  "[aria-label*='unread' i]",
  "[aria-label*='new message' i]",
].join(", ");

const UNREAD_TEXT = /^(?:new|new messages?|unread|unread messages?)$/i;

/** How long a captured "unread item was clicked" signal stays valid. */
const PENDING_TTL = 20_000;

/** Time allowed for LinkedIn to swap the old thread pane for the new one. */
const COMPOSER_SWAP_GRACE = 2_500;

interface PendingUnreadOpen {
  at: number;
  /** Set when the conversation link exposes the thread id. */
  threadKey: string | null;
  /** The composer that belonged to the conversation before the click. */
  previousComposer: HTMLElement | null;
  /** The URL at click time, so an already-open thread is not mistaken for one. */
  urlAtClick: string | null;
}

let pending: PendingUnreadOpen | null = null;
let seenThreads = new Set<string>();
let scanTimer: number | null = null;
let scanning = false;

/**
 * Reads the thread id out of a messaging URL. This is the most stable identity
 * LinkedIn exposes, so it is used to draft once per conversation.
 */
export function threadKeyFromUrl(
  url: string | undefined | null
): string | null {
  if (!url) return null;
  const match = /\/messaging\/thread\/([^/?#]+)/i.exec(url);
  return match ? `thread:${match[1]}` : null;
}

/** The thread id of the conversation open in the tab, if there is one. */
export function currentThreadKey(): string | null {
  try {
    return threadKeyFromUrl(window.location?.href);
  } catch {
    return null;
  }
}

function classLooksUnread(element: Element): boolean {
  return UNREAD_CLASS.test(element.getAttribute("class") || "");
}

function attributeLooksUnread(element: Element): boolean {
  const label = element.getAttribute("aria-label") || "";
  if (/\bmark as (?:un)?read\b/i.test(label)) return false;

  return (
    element.getAttribute("data-unread") === "true" ||
    element.getAttribute("data-is-unread") === "true" ||
    /unread|new messages?/i.test(label)
  );
}

/** True for a control that changes the read state, not an unread badge. */
function isMarkAsReadAction(element: Element): boolean {
  const label = (
    element.getAttribute("aria-label") ||
    element.textContent ||
    ""
  )
    .replace(/\s+/g, " ")
    .trim();

  return /\bmark as (?:un)?read\b/i.test(label);
}

function isUnreadBadge(marker: Element): boolean {
  if (marker.closest(".ai-reply-modal-container")) return false;

  // A "Mark as unread" menu item is an action, not a state marker.
  if (isMarkAsReadAction(marker)) return false;

  // Badges live in the row itself; a marker inside a control is an action or
  // an icon on one, which is not reliable evidence that the row is unread.
  if (marker.closest("button, [role='button']")) return false;

  return true;
}

/**
 * True when a conversation list item is marked unread: a class modifier, a
 * data attribute, an accessible label, or a small unread badge inside it.
 */
export function isUnreadConversationItem(item: Element): boolean {
  if (classLooksUnread(item) || attributeLooksUnread(item)) return true;

  // The row can be the <li> while the click target is the inner link, and the
  // unread class may live on either one.
  const row = item.closest("li") || item;
  if (row !== item && (classLooksUnread(row) || attributeLooksUnread(row))) {
    return true;
  }

  const markers = row.querySelectorAll(UNREAD_MARKER_SELECTOR);
  return Array.from(markers).some((marker) => isUnreadBadge(marker));
}

/** Walks up from a click target to the conversation list item it belongs to. */
export function conversationItemFor(
  target: Element | null
): HTMLElement | null {
  if (!target) return null;

  const item = target.closest<HTMLElement>(CONVERSATION_ITEM_SELECTOR);
  if (!item || item.closest(".ai-reply-modal-container")) return null;
  return item;
}

/** The thread id carried by the list item's own link, when it has one. */
function threadKeyFromConversationItem(item: HTMLElement): string | null {
  const link = item.matches("a[href]")
    ? (item as HTMLAnchorElement)
    : item.querySelector<HTMLAnchorElement>("a[href*='/messaging/thread/']") ||
      item.closest<HTMLAnchorElement>("a[href*='/messaging/thread/']");

  return threadKeyFromUrl(link?.getAttribute("href"));
}

/** True when a tab-like control is the selected one. */
function isActiveControl(element: Element): boolean {
  return (
    element.getAttribute("aria-selected") === "true" ||
    element.getAttribute("aria-pressed") === "true" ||
    element.getAttribute("aria-current") === "true" ||
    element.getAttribute("aria-current") === "page" ||
    /(?:^|[\s_-])(?:active|selected|current)(?:$|[\s_-])/i.test(
      element.getAttribute("class") || ""
    )
  );
}

/**
 * True when the messaging list is filtered to "Unread". The filter can survive
 * a redesign that renames the unread class on the conversation items, so an
 * item clicked while this tab is selected is treated as unread.
 */
export function isUnreadFilterActive(): boolean {
  const candidates = document.querySelectorAll(
    "[role='tab'], button, [role='button'], a"
  );

  for (const candidate of Array.from(candidates)) {
    const label = (
      candidate.getAttribute("aria-label") ||
      candidate.textContent ||
      ""
    )
      .replace(/\s+/g, " ")
      .trim();

    if (!/^unread\b/i.test(label)) continue;
    if (!candidate.closest("[class*='msg-'], [class*='messaging']")) continue;
    if (isActiveControl(candidate)) return true;
  }

  return false;
}

/**
 * True when the open thread pane still shows an unread/new-messages marker.
 * LinkedIn's thread divider is text ("New messages") inside a divider element,
 * so classes and text are both checked.
 */
export function hasUnreadMarker(
  root: ParentNode,
  scanText = false
): boolean {
  const markers = root.querySelectorAll(UNREAD_MARKER_SELECTOR);
  for (const marker of Array.from(markers)) {
    if (isUnreadBadge(marker)) return true;
  }

  if (!scanText) return false;

  const separators = root.querySelectorAll<HTMLElement>(
    "[class*='divider'], [class*='separator'], [role='separator']"
  );

  for (const node of Array.from(separators)) {
    const text = (node.textContent || "").replace(/\s+/g, " ").trim();
    if (UNREAD_TEXT.test(text)) return true;
  }

  return false;
}

/**
 * The message composer of the open conversation. The broad finder is used so a
 * renamed or restyled messaging surface still becomes draggable.
 */
function messageComposer(): ComposerInfo | null {
  return findMessageComposer();
}

function openThreadRoot(composer: ComposerInfo): HTMLElement | null {
  return (
    composer.element.closest<HTMLElement>(THREAD_PANE_SELECTOR) ||
    composer.container.closest<HTMLElement>(THREAD_PANE_SELECTOR) ||
    composer.container
  );
}

function activeConversationItem(): HTMLElement | null {
  const item = document.querySelector<HTMLElement>(
    ACTIVE_CONVERSATION_ITEM_SELECTOR
  );
  if (!item || item.closest(".ai-reply-modal-container")) return null;
  return item;
}

function pendingMatches(threadKey: string): boolean {
  if (!pending) return false;

  if (Date.now() - pending.at > PENDING_TTL) {
    pending = null;
    return false;
  }

  // The clicked item exposed a thread id: only draft that thread. Without an
  // id (an overlay whose link has no href), the next thread opened wins.
  if (pending.threadKey && threadKey.startsWith("thread:")) {
    return pending.threadKey === threadKey;
  }

  return true;
}

function isUnreadOpen(composer: ComposerInfo, threadKey: string): boolean {
  if (pendingMatches(threadKey)) return true;

  const root = openThreadRoot(composer);
  if (root && hasUnreadMarker(root, true)) return true;

  const item = activeConversationItem();
  if (item && isUnreadConversationItem(item)) return true;

  // The Unread filter only lists unread conversations, even if a redesign
  // stops marking each item individually.
  return isUnreadFilterActive();
}

/**
 * The dedupe key for one opened conversation. The tail of the context is
 * included so a later unread message in the same thread can be drafted again,
 * while re-opening the same unread thread is not drafted twice.
 */
function openSignature(identity: string, contextText: string): string {
  const tail = contextText.replace(/\s+/g, " ").trim().slice(-160);
  return `${identity}|${tail}`;
}

/** A stable key for a chat-overlay conversation, which has no thread URL. */
function overlayKey(context: ComposerContext): string {
  const recipient = context.recipientName || "unknown";
  const opening = context.contextText.replace(/\s+/g, " ").trim().slice(0, 80);
  return `overlay:${recipient}:${opening}`;
}

function scan(onOpen: (open: UnreadThreadOpen) => boolean): void {
  if (scanning) return;
  scanning = true;

  try {
    // Keep the memory bounded during a long messaging session.
    if (seenThreads.size > 200) seenThreads = new Set<string>();

    const currentKey = currentThreadKey();
    const activeItem = activeConversationItem();
    const anyUnreadInList = Boolean(
      activeItem && isUnreadConversationItem(activeItem)
    );
    const anyUnreadThread = Array.from(
      document.querySelectorAll<HTMLElement>(THREAD_PANE_SELECTOR)
    ).some((pane) => hasUnreadMarker(pane, true));

    // Cheap exit for the common case: nothing on the page is unread.
    if (
      !pending &&
      !anyUnreadInList &&
      !anyUnreadThread &&
      !isUnreadFilterActive()
    ) {
      return;
    }

    const composer = messageComposer();
    if (!composer) return;

    // LinkedIn can change the URL before it swaps the thread pane. Do not run
    // against the previous conversation's composer while that is happening.
    if (
      pending &&
      pending.previousComposer === composer.element &&
      currentKey !== pending.urlAtClick &&
      Date.now() - pending.at < COMPOSER_SWAP_GRACE
    ) {
      return;
    }

    const keyHint = currentKey || "overlay:pending";

    // Pending is only useful for the thread the user just opened. If that
    // thread already has a draft, consume the signal instead of leaking it to
    // the next conversation.
    if (getEditableText(composer.element).trim().length > 0) {
      if (pendingMatches(keyHint)) pending = null;
      return;
    }

    if (!isUnreadOpen(composer, keyHint)) return;

    const context = getComposerContext(composer);
    if (context.error || !context.contextText) {
      if (pendingMatches(keyHint)) pending = null;
      return;
    }

    const identity = currentKey || overlayKey(context);
    const threadKey = openSignature(identity, context.contextText);
    if (seenThreads.has(threadKey)) return;

    seenThreads.add(threadKey);

    console.log(
      `[AutoDraft] Unread conversation opened (${identity}, ${context.contextText.length} chars)`
    );
    const accepted = onOpen({
      composer,
      threadKey,
      threadUrlKey: currentKey,
      context,
    });

    if (accepted === false) {
      // The content script was busy or another dialog was open. Leave the
      // pending click signal in place so a later scan can pick it up.
      seenThreads.delete(threadKey);
      return;
    }

    pending = null;
  } catch (error) {
    console.warn("[AutoDraft] Could not inspect the open conversation:", error);
  } finally {
    scanning = false;
  }
}

function schedule(run: () => void, delay: number): void {
  if (scanTimer) clearTimeout(scanTimer);
  scanTimer = setTimeout(() => {
    scanTimer = null;
    run();
  }, delay) as unknown as number;
}

/**
 * Watches for unread conversations being opened.
 *
 * Returns a `scanNow` function so the caller can re-run detection when the
 * setting is enabled or settings finish loading.
 */
export function setupAutoDraftWatcher(options: AutoDraftOptions): () => void {
  const { isEnabled, onUnreadThread } = options;

  const run = () => {
    if (!isEnabled()) return;
    scan(onUnreadThread);
  };

  let lastClickedItem: HTMLElement | null = null;
  let lastClickedAt = 0;

  const rememberUnreadClick = (event: Event): void => {
    if (!isEnabled()) return;

    const mouse = event as MouseEvent;
    if (typeof mouse.button === "number" && mouse.button !== 0) return;

    const target = event.target as Element | null;
    const item = conversationItemFor(target);
    if (!item) return;

    // Either the item itself is marked unread, or the Unread filter is active
    // (in which case every conversation in the list is unread).
    const itemUnread = isUnreadConversationItem(item);
    if (!itemUnread && !isUnreadFilterActive()) return;

    // The three-dot menu and other item actions must not count as opening a
    // conversation.
    const action = target?.closest(
      "button, [role='button'], [aria-haspopup='true']"
    );
    if (
      action &&
      !action.matches("a[href*='/messaging/thread/']") &&
      !action.closest("a[href*='/messaging/thread/']")
    ) {
      return;
    }

    // pointerdown and click both fire for one press; remember it once.
    if (item === lastClickedItem && Date.now() - lastClickedAt < 800) return;
    lastClickedItem = item;
    lastClickedAt = Date.now();

    pending = {
      at: Date.now(),
      threadKey: threadKeyFromConversationItem(item),
      previousComposer: messageComposer()?.element ?? null,
      urlAtClick: currentThreadKey(),
    };

    console.log(
      `[AutoDraft] Unread conversation clicked${
        pending.threadKey ? ` (${pending.threadKey})` : ""
      }`
    );

    // The thread renders after LinkedIn handles the click, so scan a few
    // times instead of relying on a single mutation callback.
    for (const delay of [400, 1200, 2600]) {
      setTimeout(run, delay);
    }
  };

  // pointerdown runs before LinkedIn updates the row's read state; click is
  // the fallback for browsers without Pointer Events.
  document.addEventListener("pointerdown", rememberUnreadClick, true);
  document.addEventListener("click", rememberUnreadClick, true);

  const rescan = () => schedule(run, 450);
  window.addEventListener("popstate", rescan);
  window.addEventListener("hashchange", rescan);

  if (typeof MutationObserver !== "undefined" && document.body) {
    const observer = new MutationObserver(rescan);
    observer.observe(document.body, { childList: true, subtree: true });
  }

  setTimeout(run, 1200);
  return run;
}
