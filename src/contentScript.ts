import {
  createButton,
  createFloatingButton,
  setButtonLoading,
  setButtonError,
  setButtonSuccess,
} from "./components/Button.js";
import { ReplyModal } from "./components/ReplyModal.js";
import {
  describeEditables,
  commentContainerFor,
  findCommentContainers,
  findCommentTriggers,
  findComposerInContainer,
  findComposers,
  findComposerToolbar,
  findMessageComposer,
  getComposerContext,
  getEditableText,
  getFocusedComposer,
  getSurfaceLimit,
  hasButtonInjected,
  insertTextIntoComposer,
  openCommentEditor,
} from "./utils/composers.js";
import {
  ComposerContext,
  ComposerInfo,
  DEFAULT_SETTINGS,
  GenerateReplyRequest,
  GenerateReplyResponse,
  UserSettings,
} from "./types/index.js";
import { firstNameOf, formatMention, surfaceSupportsMention } from "./utils/mentions.js";
import {
  buildGreetingContext,
  findCatchupCardByName,
  findCatchupCards,
  isCatchupPage,
  isNativeAction,
  openWishComposer,
  templateGreeting,
  typeWishDraft,
  type CatchupCard,
} from "./utils/catchup.js";
import { cleanupText } from "./utils/text.js";
import {
  currentThreadKey,
  setupAutoDraftWatcher,
  type UnreadThreadOpen,
} from "./utils/autoDraft.js";

console.log("[Content Script] LinkedIn AI Reply Assistant loaded");

// Global modal instance
let currentModal: ReplyModal | null = null;

// Debounce timer for mutation observer
let debounceTimer: number | null = null;

// Cached settings so generating/inserting never waits on a round-trip
let settings: UserSettings = { ...DEFAULT_SETTINGS };

// Request that produced the modal currently on screen (used by "Regenerate")
let activeRequest: {
  payload: GenerateReplyRequest["payload"];
  composer: ComposerInfo;
  context: ComposerContext;
  catchupCard?: CatchupCard;
} | null = null;

// Throttle for the extra Catch-up card buttons
let lastCatchupScanAt = 0;

// Only one approved insertion may run at a time. Two overlapping human-paced
// typing actions on the same page would type into whichever composer got focus
// last.
let approvedActionInProgress = false;

// Unread auto-draft state. One reviewable draft per opened conversation; the
// text is only written when the user presses Insert, and never sent by us.
let settingsLoaded = false;
let autoDraftBusy = false;
let autoDraftErrorNotified = false;
let scanAutoDraft: () => void = () => {};

// Floating quick button state
let floatingButton: HTMLButtonElement | null = null;
let floatingComposer: ComposerInfo | null = null;
let hideFloatingTimer: number | null = null;

// Most recent composer the user interacted with (for the keyboard shortcut)
let lastFocusedComposer: ComposerInfo | null = null;
let lastTriggerAt = 0;

// Dedicated messaging trigger. Messaging class names change often, so the
// chat window gets its own button instead of relying on the generic scan.
let messagingFixedButton: HTMLButtonElement | null = null;
let messagingScanTimer: number | null = null;
let lastMessagingLog = "";

/**
 * Initialize the content script
 */
function init(): void {
  console.log("[Content Script] Initializing...");

  loadSettings();
  injectButtons();
  setupMutationObserver();
  setupFloatingButton();
  setupShortcutListener();
  setupMessagingTrigger();
  setupAutoDraft();
  watchSettings();

  console.log("[Content Script] Initialization complete");
}

/**
 * Injects AI buttons into every composer currently on the page
 */
function injectButtons(): void {
  const composers = findComposers();
  let injectedCount = 0;

  composers.forEach((composer) => {
    if (alreadyHasButton(composer.container)) {
      return;
    }

    try {
      const button = createButton(composer.label);
      const insertionPoint = findInsertionPoint(composer);

      insertionPoint.appendChild(button);
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        lastFocusedComposer = composer;
        void handleGenerate(composer, button);
      });
      injectedCount++;
    } catch (error) {
      console.error("[Content Script] Error injecting button:", error);
    }
  });

  // Comment boxes on the feed exist before their editor does, so they get their
  // own button - clicking it opens the editor first.
  const commentContainers = findCommentContainers();

  commentContainers.forEach((container) => {
    if (alreadyHasButton(container)) return;

    try {
      const button = createButton("AI Reply");
      findCommentInsertionPoint(container).appendChild(button);
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        void handleGenerateForCommentBox(container, button);
      });
      injectedCount++;
    } catch (error) {
      console.error("[Content Script] Error injecting comment button:", error);
    }
  });

  // Article/newsletter pages render comment areas with different class names,
  // so also anchor to any "Add a comment" control we can find.
  let triggerCount = 0;

  findCommentTriggers().forEach((trigger) => {
    const container = commentContainerFor(trigger);
    triggerCount++;

    if (alreadyHasButton(container)) return;

    try {
      const button = createButton("AI Reply");
      const target = trigger.parentElement || container;
      target.appendChild(button);
      button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        void handleGenerateForCommentBox(container, button);
      });
      injectedCount++;
    } catch (error) {
      console.error("[Content Script] Error injecting trigger button:", error);
    }
  });

  console.log(
    `[Content Script] Composers: ${composers.length}, comment boxes: ${commentContainers.length}, comment triggers: ${triggerCount}, buttons added: ${injectedCount}`
  );
  console.log(`[Content Script] Scan: ${describeEditables()}`);

  injectCatchupButtons();
}

/**
 * Adds an "AI Wish" button to every Catch-up card.
 *
 * Clicking it generates a greeting from the card, then the review modal asks
 * for approval before any text is typed into LinkedIn's composer.
 */
function injectCatchupButtons(): void {
  if (!isCatchupPage()) return;

  const now = Date.now();
  if (now - lastCatchupScanAt < 500) return;
  lastCatchupScanAt = now;

  // Remove buttons left behind after LinkedIn swapped the card's action for a
  // "Message sent" state. The card may no longer match the native-action scan,
  // so this runs before it and looks at the card copy directly.
  document
    .querySelectorAll<HTMLElement>(".ai-reply-catchup-btn")
    .forEach((button) => {
      const scope =
        button.closest<HTMLElement>(
          ".catchup-card, [class*='catchup-card'], li, article, .artdeco-card"
        ) || button.parentElement;

      if (!scope) {
        button.remove();
        return;
      }

      const scopeText = cleanupText(
        scope.innerText || scope.textContent || ""
      );
      const stillHasAction = Array.from(
        scope.querySelectorAll<HTMLElement>("button, a, [role='button']")
      ).some(isNativeAction);

      if (!stillHasAction || /\bmessages?\s+sent\b/i.test(scopeText)) {
        button.remove();
      }
    });

  const cards = findCatchupCards();
  let added = 0;

  for (const card of cards) {
    const existingButton = card.element.querySelector<HTMLButtonElement>(
      ".ai-reply-catchup-btn"
    );

    // Once LinkedIn marks the card as answered there is no composer left to
    // open, so remove our wish button instead of leaving a dead control behind.
    if (card.messageSent || card.element.dataset.aiCatchupSent === "1") {
      existingButton?.remove();
    }

    const parent = card.actionButton.parentElement;
    if (!parent) continue;

    if (!card.messageSent && card.element.dataset.aiCatchupSent !== "1" && !existingButton) {
      try {
        const button = createButton("AI Wish");
        button.classList.add("ai-reply-catchup-btn");
        button.dataset.aiCatchupName = card.name;
        button.title = `Draft a personal wish for ${card.name} (review before inserting)`;
        button.setAttribute(
          "aria-label",
          `Draft an AI wish for ${card.name} (review before inserting)`
        );

        button.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          // The card may have been rebuilt since the button was injected.
          const liveCard = findCatchupCardByName(card.name) || card;
          void handleCatchupWish(liveCard, button);
        });

        parent.insertBefore(button, card.actionButton.nextSibling);
        added++;
      } catch (error) {
        console.error("[Content Script] Could not add an AI Wish button:", error);
      }
    }

    // A second, plain link for the "then comment on their post" half of the
    // workflow. It stays available after the wish is sent.
    if (card.postUrl && !card.element.querySelector(".ai-reply-catchup-link")) {
      try {
        const link = document.createElement("a");
        link.className = "ai-reply-catchup-link";
        link.href = card.postUrl;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = "Comment on post";
        link.title =
          "Open the post, then use AI Reply and Insert to comment yourself";
        const anchor =
          parent.querySelector(".ai-reply-catchup-btn") || card.actionButton;
        parent.insertBefore(link, anchor.nextSibling);
        added++;
      } catch (error) {
        console.error("[Content Script] Could not add a post comment link:", error);
      }
    }
  }

  if (added > 0) {
    console.log(`[Content Script] Catch-up controls added: ${added}/${cards.length}`);
  }
}

/**
 * True when this area (or a nearby ancestor/descendant) already has a button,
 * so the same comment box never gets two.
 */
function alreadyHasButton(container: HTMLElement): boolean {
  if (hasButtonInjected(container)) return true;

  let node = container.parentElement;
  for (let depth = 0; depth < 3 && node && node !== document.body; depth++) {
    if (hasButtonInjected(node)) return true;
    node = node.parentElement;
  }

  return false;
}

/**
 * Placement for the comment-box button (outside the editor region).
 */
function findCommentInsertionPoint(container: HTMLElement): HTMLElement {
  const toolbar = findComposerToolbar(container);

  if (
    !toolbar.closest("[contenteditable='true']") &&
    !toolbar.matches("button, [role='button'], a")
  ) {
    return toolbar;
  }

  const form = container.querySelector<HTMLElement>("form");
  if (
    form &&
    !form.closest("[contenteditable='true']") &&
    !form.matches("button, [role='button'], a")
  ) {
    return form;
  }

  return container.matches("button, [role='button'], a")
    ? container.parentElement || container
    : container;
}

/**
 * Generates a reply for a comment box, opening the editor first if needed.
 */
async function handleGenerateForCommentBox(
  container: HTMLElement,
  button: HTMLButtonElement
): Promise<void> {
  try {
    let composer = findComposerInContainer(container);

    if (!composer) {
      setButtonLoading(button, true);
      composer = await openCommentEditor(container);
      setButtonLoading(button, false);
    }

    if (!composer) {
      showNotification(
        "Click the comment box once to open it, then press AI Reply.",
        "error"
      );
      return;
    }

    lastFocusedComposer = composer;
    await handleGenerate(composer, button);
  } catch (error) {
    setButtonLoading(button, false);
    console.error("[Content Script] Error opening comment box:", error);
    showNotification("Could not open the comment box.", "error");
  }
}

/**
 * Where to place the inline button so it shows up next to the field's actions.
 */
function findInsertionPoint(composer: ComposerInfo): HTMLElement {
  const toolbar = findComposerToolbar(composer.container);

  // Safety net: the button must never land inside an editable region, or it
  // would be typed into the message.
  if (composer.element.contains(toolbar)) {
    const editableAncestor = toolbar.closest<HTMLElement>(
      "[contenteditable='true']"
    );
    const escapeFrom = editableAncestor || composer.element;
    return escapeFrom.parentElement || composer.container;
  }

  if (
    toolbar === composer.container &&
    (composer.surface === "invite" || composer.surface === "greeting") &&
    composer.element.parentElement
  ) {
    // Note/greeting boxes have no toolbar - sit right under the box instead.
    return composer.element.parentElement;
  }

  return toolbar;
}

/**
 * Sets up mutation observer to watch for dynamically loaded content
 */
function setupMutationObserver(): void {
  const observer = new MutationObserver(() => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
    }

    debounceTimer = window.setTimeout(() => {
      injectButtons();
      ensureMessagingTrigger();
    }, 300);
  });

  observer.observe(document.body, {
    childList: true,
    subtree: true,
  });

  console.log("[Content Script] Mutation observer set up");
}

/**
 * Adds the floating quick button that follows the focused text box.
 */
function setupFloatingButton(): void {
  floatingButton = createFloatingButton();
  floatingButton.style.display = "none";
  floatingButton.addEventListener("mousedown", (event) => {
    // Keep the text box focused so insertion still targets the right field.
    event.preventDefault();
  });
  floatingButton.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    const composer = floatingComposer ?? lastFocusedComposer;
    if (composer && floatingButton) {
      lastFocusedComposer = composer;
      void handleGenerate(composer, floatingButton);
    }
  });
  document.body.appendChild(floatingButton);

  document.addEventListener("focusin", handleFocusIn, true);
  document.addEventListener("focusout", handleFocusOut, true);
  window.addEventListener("scroll", repositionFloatingButton, true);
  window.addEventListener("resize", repositionFloatingButton);
}

function handleFocusIn(event: FocusEvent): void {
  const target = event.target as HTMLElement | null;
  if (!target) return;
  if (floatingButton && target === floatingButton) return;

  const composer = getFocusedComposer();
  if (!composer) {
    hideFloatingButton();
    return;
  }

  lastFocusedComposer = composer;

  if (hideFloatingTimer) {
    clearTimeout(hideFloatingTimer);
    hideFloatingTimer = null;
  }

  // Messaging has its own always-visible trigger; do not stack the floating
  // button on top of the composer as well.
  if (isMessagingSurface()) {
    hideFloatingButton();
    return;
  }

  if (!settings.floatingButton || !floatingButton) {
    return;
  }

  // Don't stack a second button on a composer that already has an inline one.
  if (hasButtonInjected(composer.container)) {
    hideFloatingButton();
    return;
  }

  floatingComposer = composer;
  floatingButton.dataset.aiLabel = composer.label;
  floatingButton.setAttribute("title", `${composer.label} (Alt+Shift+G)`);
  floatingButton.style.display = "flex";
  repositionFloatingButton();
}

function handleFocusOut(event: FocusEvent): void {
  const next = event.relatedTarget as HTMLElement | null;
  if (floatingButton && next === floatingButton) return;

  if (hideFloatingTimer) clearTimeout(hideFloatingTimer);
  hideFloatingTimer = window.setTimeout(() => {
    const focused = document.activeElement as HTMLElement | null;
    if (focused && floatingButton && focused === floatingButton) return;
    hideFloatingButton();
  }, 200);
}

function repositionFloatingButton(): void {
  if (!floatingButton || !floatingComposer) return;
  if (floatingButton.style.display === "none") return;

  const rect = floatingComposer.element.getBoundingClientRect();

  // Hide while the composer is scrolled out of view.
  if (rect.bottom < 0 || rect.top > window.innerHeight) {
    floatingButton.style.visibility = "hidden";
    return;
  }

  const size = 32;
  const top = Math.min(
    Math.max(rect.bottom - size - 6, 4),
    window.innerHeight - size - 4
  );
  const left = Math.min(
    Math.max(rect.right - size - 8, 4),
    window.innerWidth - size - 4
  );

  floatingButton.style.position = "fixed";
  floatingButton.style.top = `${top}px`;
  floatingButton.style.left = `${left}px`;
  floatingButton.style.visibility = "visible";
}

function hideFloatingButton(): void {
  if (!floatingButton) return;
  floatingButton.style.display = "none";
  floatingButton.style.visibility = "visible";
  floatingComposer = null;
}

/**
 * True on the Messaging page or while a chat overlay is open.
 */
function isMessagingSurface(): boolean {
  try {
    const path = window.location?.pathname || "";
    const href = window.location?.href || "";
    if (/\/messaging(?:\/|$)/i.test(path) || /\/messaging(?:\/|$)/i.test(href)) {
      return true;
    }

    return Boolean(
      document.querySelector(
        "[class*='msg-overlay-conversation-bubble'], .msg-overlay-conversation-bubble, [class*='msg-overlay-conversation']"
      )
    );
  } catch {
    return false;
  }
}

function logMessagingOnce(message: string): void {
  if (message === lastMessagingLog) return;
  lastMessagingLog = message;
  console.log(`[Messaging] ${message}`);
}

/**
 * Dedicated trigger for the open chat window.
 *
 * Messaging class names have changed repeatedly and the generic composer
 * scanner can miss the editor entirely. This injects a visible button into the
 * conversation itself and keeps a fixed fallback on the Messaging page, so
 * there is always a way to request a reply for the open thread.
 */
function setupMessagingTrigger(): void {
  ensureMessagingTrigger();

  if (messagingScanTimer !== null) return;

  const tick = (): void => {
    ensureMessagingTrigger();
    messagingScanTimer = setTimeout(tick, 1500) as unknown as number;
  };

  messagingScanTimer = setTimeout(tick, 1500) as unknown as number;
}

function ensureMessagingTrigger(): void {
  if (!isMessagingSurface()) {
    messagingFixedButton?.remove();
    messagingFixedButton = null;
    lastMessagingLog = "";
    return;
  }

  ensureMessagingFixedButton();

  const composer = findMessageComposer();
  if (!composer) {
    logMessagingOnce(
      "Messaging page detected, but no chat composer is visible yet. Open a conversation (or click into it) and the AI Reply trigger will attach."
    );
    return;
  }

  const pane =
    composer.element.closest<HTMLElement>(
      ".msg-thread, [class*='msg-thread'], [class*='msg-overlay-conversation-bubble'], [class*='msg-s-message-list'], [class*='message-thread']"
    ) || composer.container;

  ensureMessagingInlineButton(composer, pane);

  logMessagingOnce(
    `Chat composer detected (${
      composer.element.getAttribute("class") || composer.element.tagName
    }). AI Reply trigger is ready.`
  );
}

function ensureMessagingInlineButton(
  composer: ComposerInfo,
  pane: HTMLElement
): void {
  if (!pane) return;

  const existing = Array.from(
    pane.querySelectorAll<HTMLElement>(".ai-reply-btn")
  ).find(
    (button) =>
      !button.classList.contains("ai-reply-msg-fixed") &&
      button.getBoundingClientRect().width > 0
  );
  if (existing) return;

  const footer =
    composer.container.querySelector<HTMLElement>(
      ".msg-form__footer, [class*='msg-form__footer']"
    ) ||
    composer.container.querySelector<HTMLElement>("form") ||
    composer.container;

  // Never place the button inside the editor itself.
  const target = footer.closest("[contenteditable]") ? pane : footer;

  const button = createButton("AI Reply");
  button.classList.add("ai-reply-msg-inline");
  button.style.position = "relative";
  button.style.zIndex = "30";
  button.style.flexShrink = "0";
  button.setAttribute(
    "title",
    "Read the recent messages in this chat and draft a tagged reply"
  );

  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    void triggerMessagingReply(button);
  });

  target.appendChild(button);
  console.log("[Messaging] AI Reply button added inside the open chat window");
}

function ensureMessagingFixedButton(): void {
  if (messagingFixedButton?.isConnected) return;

  const existing = document.querySelector<HTMLButtonElement>(
    ".ai-reply-msg-fixed"
  );
  if (existing) {
    messagingFixedButton = existing;
    return;
  }

  const button = createButton("AI Reply");
  button.classList.add("ai-reply-msg-fixed");
  button.setAttribute(
    "title",
    "Read the recent messages in this chat and draft a tagged reply"
  );
  button.style.position = "fixed";
  button.style.right = "24px";
  button.style.bottom = "120px";
  button.style.zIndex = "999999";
  button.style.display = "inline-flex";
  button.style.boxShadow = "0 6px 20px rgba(0, 0, 0, 0.28)";

  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    void triggerMessagingReply(button);
  });

  document.body.appendChild(button);
  messagingFixedButton = button;
  console.log("[Messaging] Floating AI Reply trigger added");
}

/**
 * Generates a reply for the currently open conversation and shows it in the
 * review dialog. The user approves Insert and presses Send themselves.
 */
async function triggerMessagingReply(button: HTMLButtonElement): Promise<void> {
  const composer = findMessageComposer();

  if (!composer) {
    const editables = Array.from(
      document.querySelectorAll<HTMLElement>("[contenteditable], textarea")
    )
      .slice(0, 25)
      .map((element) => ({
        tag: element.tagName.toLowerCase(),
        class: (element.getAttribute("class") || "").slice(0, 120),
        aria: element.getAttribute("aria-label"),
        placeholder:
          element.getAttribute("placeholder") ||
          element.getAttribute("data-placeholder"),
        editable: element.getAttribute("contenteditable"),
        width: Math.round(element.getBoundingClientRect().width),
        height: Math.round(element.getBoundingClientRect().height),
      }));

    console.warn("[Messaging] AI Reply clicked but no chat composer was found", {
      page: window.location?.href || "",
      iframes: document.querySelectorAll("iframe").length,
      editables,
    });

    showNotification(
      "Could not find the message box. Click inside the conversation's message box, then click AI Reply again.",
      "error"
    );
    return;
  }

  console.log(
    `[Messaging] Generating for chat composer (${composer.element.getAttribute(
      "class"
    ) || composer.element.tagName})`
  );

  lastFocusedComposer = composer;
  await handleGenerate(composer, button);
}

/**
 * Listens for the keyboard shortcut forwarded by the service worker.
 */
function setupShortcutListener(): void {
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "TRIGGER_REPLY") {
      void triggerForActiveComposer();
    }

    if (message?.type === "PING") {
      try {
        sendResponse({
          ok: true,
          messaging: isMessagingSurface(),
          url: window.location?.href || "",
          composers: findComposers().length,
        });
      } catch (error) {
        sendResponse({ ok: false, error: String(error) });
      }
      return false;
    }

    return false;
  });

  // Fallback: if the browser did not register the command, catch the key combo here.
  document.addEventListener(
    "keydown",
    (event) => {
      const isPrimary = event.altKey && event.shiftKey && event.code === "KeyG";
      // Alt+Shift is the Windows keyboard-layout switch, which can swallow the
      // combo, so Alt+G works as a quieter alternative.
      const isAlternative =
        event.altKey && !event.shiftKey && !event.ctrlKey && event.code === "KeyG";

      if (isPrimary || isAlternative) {
        event.preventDefault();
        void triggerForActiveComposer();
      }
    },
    true
  );
}

async function triggerForActiveComposer(): Promise<void> {
  // Guard against the command and the keydown fallback both firing.
  const now = Date.now();
  if (now - lastTriggerAt < 800) return;
  lastTriggerAt = now;

  const composer = getFocusedComposer() ?? lastFocusedComposer;
  if (!composer) {
    showNotification("Click into a LinkedIn text box first, then press Alt+Shift+G.", "error");
    return;
  }

  lastFocusedComposer = composer;
  await handleGenerate(composer);
}

/**
 * Generates a reply/draft for a composer and shows it in the modal.
 */
async function handleGenerate(
  composer: ComposerInfo,
  button?: HTMLButtonElement
): Promise<void> {
  try {
    // Read the context BEFORE switching the button to "Generating..." - the
    // button lives inside the composer we scrape, so its label used to leak into
    // the prompt (the model then replied to the placeholder instead of the post).
    const context = getComposerContext(composer);

    if (context.error && !context.contextText) {
      throw new Error(context.error);
    }

    if (button) setButtonLoading(button, true);

    const payload: GenerateReplyRequest["payload"] = {
      postText: context.contextText,
      authorName: context.authorName,
      surface: context.surface,
      mode: context.mode,
      recipientName: context.recipientName,
      mention: context.mention,
      draft: context.draft,
    };

    console.log(
      `[Content Script] Generating for surface=${context.surface} mode=${context.mode} (${context.contextText.length} chars)${
        context.mention
          ? `, mention=${context.mention.username || context.mention.name || "unknown"}`
          : ""
      }`
    );

    const response = await sendGenerateReplyMessage(payload);

    if (button) setButtonLoading(button, false);

    if (response.success && response.reply) {
      activeRequest = { payload, composer, context };
      displayReply(response.reply, response.usageCount || 0, composer, context);
      if (button) setButtonSuccess(button);
    } else {
      const errorMessage = response.error || "Failed to generate reply";
      console.error("[Content Script] Error:", errorMessage);
      if (button) setButtonError(button, true);
      showNotification(errorMessage, "error");
    }
  } catch (error) {
    if (button) {
      setButtonLoading(button, false);
      setButtonError(button, true);
    }
    const errorMessage =
      error instanceof Error ? error.message : "An unexpected error occurred";
    console.error("[Content Script] Error in handleGenerate:", error);
    showNotification(errorMessage, "error");
  }
}

/**
 * Watches for unread conversations being opened and prepares a reviewable
 * draft for them.
 *
 * The watcher only generates text: the review modal is the approval gate, and
 * the user presses Insert and then Send themselves.
 */
function setupAutoDraft(): void {
  scanAutoDraft = setupAutoDraftWatcher({
    isEnabled: () => settingsLoaded && settings.autoDraftUnread === true,
    onUnreadThread: (open) => handleAutoDraftUnread(open),
  });
}

/**
 * Accepts or declines an auto-draft for an unread conversation. Declining lets
 * the watcher offer the same conversation again after the interfering action
 * or modal is gone.
 */
function handleAutoDraftUnread(open: UnreadThreadOpen): boolean {
  if (
    !settingsLoaded ||
    !settings.autoDraftUnread ||
    autoDraftBusy ||
    approvedActionInProgress ||
    currentModal
  ) {
    return false;
  }

  autoDraftBusy = true;
  void runAutoDraft(open);
  return true;
}

/**
 * Generates one reply for a newly opened unread conversation and opens it for
 * review. Nothing reaches LinkedIn until the user presses Insert, and Send is
 * always the user's own click.
 */
async function runAutoDraft(open: UnreadThreadOpen): Promise<void> {
  const { composer, context, threadUrlKey } = open;

  try {
    const payload: GenerateReplyRequest["payload"] = {
      postText: context.contextText,
      authorName: context.authorName,
      surface: context.surface,
      mode: context.mode,
      recipientName: context.recipientName,
      mention: context.mention,
      draft: context.draft,
    };

    console.log(
      `[Content Script] Auto-drafting unread conversation (${context.contextText.length} chars)`
    );

    const response = await sendGenerateReplyMessage(payload);

    // The user may have switched conversations, opened the review modal or
    // turned the feature off while the provider was answering.
    if (!settings.autoDraftUnread) return;
    if (approvedActionInProgress || currentModal) {
      console.log("[Content Script] Auto-draft discarded: another action is active");
      return;
    }
    if (threadUrlKey && currentThreadKey() !== threadUrlKey) {
      console.log("[Content Script] Auto-draft discarded: conversation changed");
      return;
    }

    if (!response.success || !response.reply) {
      const message = response.error || "could not reach the AI provider";
      console.warn("[Content Script] Auto-draft failed:", message);

      if (!autoDraftErrorNotified) {
        autoDraftErrorNotified = true;
        showNotification(
          response.rateLimitReached
            ? "Auto-draft skipped: the daily AI limit is reached."
            : `Auto-draft skipped: ${message}`,
          "error"
        );
      }
      return;
    }

    const target = composer;

    if (getEditableText(target.element).trim().length > 0) {
      console.log(
        "[Content Script] Auto-draft skipped: the message box already has text"
      );
      return;
    }

    // Approval gate: only prepare the reply. The text does not reach LinkedIn
    // until the user presses Insert in the review dialog, and Send is always
    // the user's own click.
    activeRequest = { payload, composer: target, context };
    displayReply(
      response.reply,
      response.usageCount || 0,
      target,
      context,
      undefined,
      "Auto-draft from unread messages. Nothing is written until you press Insert, and nothing is sent until you press Send yourself."
    );
  } catch (error) {
    console.error("[Content Script] Auto-draft error:", error);

    if (!autoDraftErrorNotified) {
      autoDraftErrorNotified = true;
      showNotification(
        "Auto-draft skipped: could not reach the AI provider.",
        "error"
      );
    }
  } finally {
    autoDraftBusy = false;
  }
}

/**
 * Generates a reviewable greeting for a Catch-up card, with a local template
 * as the fallback when the provider is not configured or the request fails.
 */
async function handleCatchupWish(
  card: CatchupCard,
  button?: HTMLButtonElement
): Promise<void> {
  if (!card.actionButton.isConnected) {
    card = findCatchupCardByName(card.name) || card;
  }

  if (card.messageSent) {
    showNotification(
      `A message was already sent to ${card.firstName}. Open the conversation to send another.`,
      "error"
    );
    return;
  }

  const contextText = buildGreetingContext(card);
  const payload: GenerateReplyRequest["payload"] = {
    postText: contextText,
    authorName: card.name,
    surface: "greeting",
    mode: "compose",
    recipientName: card.name,
  };

  // A greeting composer is only used for targeting and display here. The
  // actual message box is opened after the user approves the text.
  const composer: ComposerInfo = {
    element: card.actionButton,
    container: card.element,
    surface: "greeting",
    label: "AI Greeting",
  };

  const context: ComposerContext = {
    contextText,
    surface: "greeting",
    mode: "compose",
    authorName: card.name,
    recipientName: card.name,
    mention: undefined,
  };

  if (button) setButtonLoading(button, true);

  try {
    const response = await sendGenerateReplyMessage(payload);

    if (response.success && response.reply) {
      activeRequest = { payload, composer, context, catchupCard: card };
      displayReply(
        response.reply,
        response.usageCount || 0,
        composer,
        context,
        card
      );
      if (button) setButtonSuccess(button);
      return;
    }

    // A missing key or a rate limit should not make the feature dead. The
    // template still contains the name and the occasion, and the user reviews
    // it before anything is typed or sent.
    const fallback = templateGreeting(card);
    activeRequest = { payload, composer, context, catchupCard: card };
    displayReply(
      fallback,
      0,
      composer,
      context,
      card,
      `AI draft unavailable (${response.error || "unknown error"}). This simple template is ready for you to edit.`
    );
    if (button) setButtonError(button, true);
    showNotification(
      "AI draft unavailable. A simple template is ready to review.",
      "error"
    );
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Could not generate a greeting";
    const fallback = templateGreeting(card);
    activeRequest = { payload, composer, context, catchupCard: card };
    displayReply(
      fallback,
      0,
      composer,
      context,
      card,
      `AI draft unavailable (${message}). This simple template is ready for you to edit.`
    );
    if (button) setButtonError(button, true);
    showNotification(
      "Could not reach the AI provider. A simple template is ready to review.",
      "error"
    );
  } finally {
    if (button) {
      setButtonLoading(button, false);
    }
  }
}

/**
 * "Insert only" for a Catch-up greeting: opens the same verified conversation,
 * types the approved text slowly, and leaves it unsent for the user to review
 * and Send themselves.
 */
async function handleCatchupInsert(
  text: string,
  context: ComposerContext,
  card: CatchupCard | undefined
): Promise<void> {
  const name = context.recipientName || context.authorName || card?.name;

  if (!name) {
    showNotification(
      "Could not read the recipient's name, so nothing was typed.",
      "error"
    );
    return;
  }

  if (approvedActionInProgress) {
    showNotification(
      "Another approved message or comment is still being handled. Wait for it to finish.",
      "error"
    );
    return;
  }

  approvedActionInProgress = true;

  try {
    const liveCard = findCatchupCardByName(name) || card;
    const openComposer = await openWishComposer(liveCard, name);
    await typeWishDraft(openComposer, text);

    showNotification(
      `Message typed for ${
        liveCard?.firstName || firstNameOf(name) || name
      }. Review it and press Send yourself.`,
      "success"
    );
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Could not type the message";
    console.error("[Content Script] Catch-up draft failed:", error);
    showNotification(message, "error");
  } finally {
    approvedActionInProgress = false;
  }
}

/**
 * Sends a message to the service worker to generate a reply
 * Includes retry logic for when service worker is inactive
 */
function sendGenerateReplyMessage(
  payload: GenerateReplyRequest["payload"],
  retryCount = 0
): Promise<GenerateReplyResponse> {
  return new Promise((resolve, reject) => {
    const message: GenerateReplyRequest = {
      type: "GENERATE_REPLY",
      payload,
    };

    chrome.runtime.sendMessage(message, (response: GenerateReplyResponse) => {
      if (chrome.runtime.lastError) {
        const error = chrome.runtime.lastError.message || "Unknown error";

        // If service worker is inactive and we haven't retried too many times
        if (error.includes("Could not establish connection") && retryCount < 2) {
          console.log(
            `[Content Script] Service worker inactive, retrying... (${retryCount + 1}/2)`
          );

          setTimeout(() => {
            sendGenerateReplyMessage(payload, retryCount + 1)
              .then(resolve)
              .catch(reject);
          }, 500);
          return;
        }

        reject(new Error(error));
        return;
      }

      resolve(response);
    });
  });
}

/**
 * One-line explanation of what Insert will do, so the approval gate is clear.
 */
function approvalNote(surface: ComposerContext["surface"]): string {
  switch (surface) {
    case "greeting":
      return "Insert opens LinkedIn's verified composer and types this greeting there. Nothing is sent - press Send yourself.";
    case "comment":
      return "Insert writes this comment into the post's comment box. Nothing is posted - press Post yourself.";
    case "message":
      return "Insert writes this message into the conversation. Nothing is sent - press Send yourself.";
    case "invite":
      return "Insert fills the connection note. Nothing is sent - send the invitation yourself.";
    case "post":
      return "Insert writes the draft into the post composer. Nothing is published - press Post yourself.";
    default:
      return "Insert writes this text into the box. Nothing is submitted until you press the platform's button yourself.";
  }
}

/**
 * Displays the generated reply in a modal
 */
function displayReply(
  reply: string,
  usageCount: number,
  composer: ComposerInfo,
  context: ComposerContext,
  catchupCard?: CatchupCard,
  notice?: string
): void {
  if (currentModal) {
    currentModal.hide();
    currentModal = null;
  }

  const charLimit = getSurfaceLimit(context.surface, settings.maxLength);

  // A greeting generated from an inline composer can still find its card for
  // the "Open their post" link.
  const greetingCard =
    context.surface === "greeting"
      ? catchupCard ||
        findCatchupCardByName(context.recipientName || context.authorName)
      : undefined;

  // Tell the user up front whether the text they are about to insert tags the
  // person, instead of leaving an untagged reply to be discovered after posting.
  const taggingEnabled =
    settings.mentionRecipient !== false && surfaceSupportsMention(context.surface);
  const expectedMention = taggingEnabled
    ? formatMention(context.mention, settings.mentionStyle)
    : undefined;
  const taggedMention =
    expectedMention &&
    reply.trim().toLowerCase().startsWith(expectedMention.toLowerCase())
      ? expectedMention
      : undefined;

  const modal = new ReplyModal();
  currentModal = modal;

  modal.show(reply, usageCount, settings.rateLimit, {
    label: composer.label,
    charLimit,
    mention: taggedMention,
    mentionMissing: Boolean(taggingEnabled && !taggedMention),
    postUrl: greetingCard?.postUrl,
    note: notice || approvalNote(context.surface),
  });

  modal.onAction((action, text) => {
    console.log(`[Content Script] Modal action: ${action}`);

    if (action === "copy") {
      void handleCopyAction(text);
      closeModal();
    } else if (action === "insert") {
      if (context.surface === "greeting") {
        void handleCatchupInsert(text, context, greetingCard);
      } else {
        void handleInsertAction(text, composer);
      }
      closeModal();
    } else if (action === "regenerate") {
      void handleRegenerate(modal);
    }
  });

  // "Manual copy" users get the text on the clipboard straight away.
  if (settings.defaultAction === "copy") {
    void navigator.clipboard
      .writeText(reply)
      .then(() => showNotification("Reply copied to clipboard!", "success"))
      .catch(() => {
        /* The Copy button is still there if the clipboard is blocked. */
      });
  }
}

function closeModal(): void {
  if (currentModal) {
    currentModal.hide();
    currentModal = null;
  }
}

async function handleRegenerate(modal: ReplyModal): Promise<void> {
  if (!activeRequest) return;

  modal.setLoading(true);
  try {
    const response = await sendGenerateReplyMessage(activeRequest.payload);

    if (response.success && response.reply) {
      modal.setText(response.reply);
      modal.hideError();
      modal.setLoading(false);
    } else {
      modal.setLoading(false);
      modal.showError(response.error || "Failed to generate a new reply");
    }
  } catch (error) {
    modal.setLoading(false);
    modal.showError(
      error instanceof Error ? error.message : "Failed to generate a new reply"
    );
  }
}

/**
 * Handles the copy action - copies reply text to clipboard
 */
async function handleCopyAction(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    showNotification("Reply copied to clipboard!", "success");
  } catch (error) {
    console.error("[Content Script] Error copying to clipboard:", error);

    try {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand("copy");
      document.body.removeChild(textarea);

      showNotification("Reply copied to clipboard!", "success");
    } catch (fallbackError) {
      console.error("[Content Script] Fallback copy failed:", fallbackError);
      showNotification("Failed to copy to clipboard", "error");
    }
  }
}

/**
 * Handles the insert action - writes the reply into the composer it came from
 */
async function handleInsertAction(
  text: string,
  composer: ComposerInfo
): Promise<void> {
  try {
    // LinkedIn often re-renders a composer after the modal opens, which detaches
    // the element we captured when the button was clicked.
    const target = resolveLiveComposer(composer);

    if (!target) {
      showNotification(
        "Could not find the text box any more. Click into it and press Alt+Shift+G.",
        "error"
      );
      return;
    }

    const success = await insertTextIntoComposer(
      target.element,
      text,
      settings.stealthMode
    );

    if (success) {
      showNotification("Reply inserted! You can edit before sending.", "success");
    } else {
      showNotification(
        "LinkedIn did not accept the text. Copy it and paste with Ctrl+V instead.",
        "error"
      );
    }
  } catch (error) {
    console.error("[Content Script] Error inserting text:", error);
    showNotification("Failed to insert reply. Please copy instead.", "error");
  }
}

/**
 * Re-resolves a composer if LinkedIn swapped the DOM node out from under us.
 */
function resolveLiveComposer(composer: ComposerInfo): ComposerInfo | null {
  if (composer.element.isConnected) return composer;

  console.log("[Content Script] Composer was re-rendered, looking for a live one");

  const focused = getFocusedComposer();
  if (focused) return focused;

  return (
    findComposers().find((candidate) => candidate.surface === composer.surface) ??
    null
  );
}

/**
 * Loads settings once and keeps them in sync with the options page.
 */
function loadSettings(): void {
  chrome.runtime.sendMessage({ type: "GET_SETTINGS" }, (response) => {
    if (chrome.runtime.lastError) {
      console.warn(
        "[Content Script] Could not load settings:",
        chrome.runtime.lastError.message
      );
      return;
    }
    if (response?.settings) {
      settings = { ...DEFAULT_SETTINGS, ...response.settings };
      settingsLoaded = true;
      // An unread conversation may already be open when the tab loads.
      scanAutoDraft();
    }
  });
}

function watchSettings(): void {
  chrome.storage?.onChanged?.addListener((changes, areaName) => {
    if (areaName !== "sync" || !changes.settings) return;

    settings = { ...DEFAULT_SETTINGS, ...changes.settings.newValue };
    settingsLoaded = true;

    if (!settings.floatingButton) {
      hideFloatingButton();
    }

    // Picking the setting back up should immediately draft an open unread
    // conversation instead of waiting for the next click.
    if (settings.autoDraftUnread) {
      scanAutoDraft();
    }
  });
}

/**
 * Shows a toast notification to the user
 */
function showNotification(
  message: string,
  type: "success" | "error"
): void {
  const isError = type === "error";

  const toast = document.createElement("div");
  toast.className = isError
    ? "ai-reply-error-toast"
    : "ai-reply-success-toast";
  toast.textContent = message;
  toast.style.cssText = `
    position: fixed;
    bottom: 20px;
    right: 20px;
    background: ${
      isError
        ? "linear-gradient(135deg, #f56565 0%, #c53030 100%)"
        : "linear-gradient(135deg, #48bb78 0%, #38a169 100%)"
    };
    color: white;
    padding: 16px 24px;
    border-radius: 8px;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
    z-index: 999999;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    font-size: 14px;
    max-width: 400px;
    animation: slideInRight 0.3s ease;
  `;

  document.body.appendChild(toast);

  setTimeout(() => {
    toast.style.animation = "slideOutRight 0.3s ease";
    setTimeout(() => {
      toast.remove();
    }, 300);
  }, isError ? 5000 : 3000);
}

// Initialize when DOM is ready
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}
