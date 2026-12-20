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
  findMessageComposerInScope,
  findMessageWindows,
  getComposerContext,
  getEditableText,
  getFocusedComposer,
  getMessageWindowContext,
  getSurfaceLimit,
  hasButtonInjected,
  insertTextIntoComposer,
  isEditableComposerElement,
  openCommentEditor,
  resolveMessageWindowRoot,
} from "./utils/composers.js";
import {
  ComposerContext,
  ComposerInfo,
  DEFAULT_SETTINGS,
  GenerateReplyRequest,
  GenerateReplyResponse,
  UserSettings,
} from "./types/index.js";
import {
  firstNameOf,
  formatMention,
  surfaceSupportsMention,
  usernameFromProfileUrl,
} from "./utils/mentions.js";
import {
  autoLikeCatchupCard,
  buildGreetingContext,
  findCatchupCardByName,
  findCatchupCards,
  isCatchupGreetingDraft,
  isCatchupPage,
  isNativeAction,
  openWishComposer,
  templateGreeting,
  typeWishDraft,
  watchWishComposerSend,
  type CatchupCard,
} from "./utils/catchup.js";
import { cleanupText } from "./utils/text.js";
import {
  currentThreadKey,
  setupAutoDraftWatcher,
  type UnreadThreadOpen,
} from "./utils/autoDraft.js";
import {
  clearPendingCatchupComment,
  peekPendingCatchupComment,
  PENDING_COMMENT_TTL,
  savePendingCatchupComment,
  type PendingCatchupComment,
} from "./utils/pendingComment.js";
import {
  SELECTORS,
  getOpenShadowRoots,
  onOpenShadowRootDiscovered,
  queryDeep,
  queryDeepAll,
  registerShadowRootsIn,
} from "./utils/dom.js";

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

// Catch-up actions: remember which card's native/reframe composer was opened,
// and which cards need auto-liking once their message is actually sent.
interface PendingCatchupAction {
  name?: string;
  profileUrl?: string;
  event?: CatchupCard["event"];
  at: number;
}
let pendingCatchupAction: PendingCatchupAction | null = null;
const armedCatchupCards = new Map<string, CatchupCard>();
const autoLikedCatchupCards = new Set<string>();

// Hand-off from a Catch-up card's "AI Comment" button to the post page.
let pendingCommentBusy = false;
let lastPendingCommentCheckAt = 0;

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
  setupCatchupTracking();
  setupPendingCommentHandoff();
  watchSettings();

  console.log("[Content Script] Initialization complete");
}

/**
 * Injects AI buttons into every composer currently on the page
 */
function injectButtons(): void {
  const composers = findComposers();
  const messageWindows = findMessageWindows();
  let injectedCount = 0;

  composers.forEach((composer) => {
    const coveredByWindow = messageWindows.some(
      (win) =>
        win.root === composer.element ||
        win.root.contains(composer.element) ||
        win.root === composer.container ||
        win.root.contains(composer.container)
    );

    // Messaging composers normally get the window-level trigger (see
    // ensureMessageWindowButtons). If the chat window was not recognised - for
    // example LinkedIn rendered a new layout - fall back to the classic inline
    // button on the composer itself so Messaging never ends up with no trigger.
    if (composer.surface === "message") {
      if (coveredByWindow || alreadyHasButton(composer.container)) {
        return;
      }

      try {
        const windowRoot =
          resolveMessageWindowRoot(composer.element) || composer.container;
        const button = createMessageWindowButton(windowRoot);
        findInsertionPoint(composer).appendChild(button);
        injectedCount++;
      } catch (error) {
        console.error("[Content Script] Error injecting message button:", error);
      }
      return;
    }

    // Other composers inside an identified chat window are covered by that
    // window's trigger; skipping them avoids duplicates.
    if (coveredByWindow) {
      return;
    }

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
  ensureMessageWindowButtons(messageWindows);
  void maybeRunPendingCatchupComment();
}

/**
 * Adds an "AI Wish" button to every Catch-up card.
 *
 * Clicking it generates a greeting from the card, then the review modal asks
 * for approval before any text is typed into LinkedIn's composer.
 */
function injectCatchupButtons(): void {
  if (!isCatchupPage()) return;

  // Check sent cards before the scan throttle so a message that was just sent
  // is finalised (Wish button removed, post liked) even if a recent scan ran.
  processArmedCatchupCards();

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
      if (armedCatchupCards.has(card.name)) {
        void finalizeCatchupSent(card);
      }
    }

    const rawParent = card.actionButton.parentElement;
    const parent =
      rawParent && rawParent.matches("button, a, [role='button']")
        ? rawParent.parentElement || rawParent
        : rawParent;
    if (!parent) continue;

    if (
      !card.messageSent &&
      card.element.dataset.aiCatchupSent !== "1" &&
      !existingButton
    ) {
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
          armCatchupCard(liveCard);
          pendingCatchupAction = {
            name: liveCard.name,
            profileUrl: liveCard.profileUrl,
            event: liveCard.event,
            at: Date.now(),
          };
          void handleCatchupWish(liveCard, button);
        });

        parent.insertBefore(button, card.actionButton.nextSibling);
        added++;
      } catch (error) {
        console.error("[Content Script] Could not add an AI Wish button:", error);
      }
    }

    // "AI Comment" goes to the actual post and generates a tagged comment
    // straight into LinkedIn's comment box - no copy/paste step. It stays
    // available after the wish is sent.
    if (
      card.postUrl &&
      !card.element.querySelector(".ai-reply-catchup-comment-btn")
    ) {
      try {
        const commentButton = createButton("AI Comment");
        commentButton.classList.add("ai-reply-catchup-comment-btn");
        commentButton.dataset.aiCatchupName = card.name;
        commentButton.title = `Open ${card.name}'s post and write an AI comment in the comment box`;
        commentButton.setAttribute(
          "aria-label",
          `Open the post by ${card.name} and draft an AI comment`
        );

        commentButton.addEventListener("click", (event) => {
          event.preventDefault();
          event.stopPropagation();
          const liveCard = findCatchupCardByName(card.name) || card;
          void startCatchupComment(liveCard);
        });

        const anchor =
          parent.querySelector(".ai-reply-catchup-btn") || card.actionButton;
        const anchorParent =
          anchor.parentElement && anchor.parentElement !== card.element
            ? anchor.parentElement
            : parent;
        anchorParent.insertBefore(commentButton, anchor.nextSibling);
        added++;
      } catch (error) {
        console.error("[Content Script] Could not add an AI Comment button:", error);
      }
    }
  }

  if (added > 0) {
    console.log(`[Content Script] Catch-up controls added: ${added}/${cards.length}`);
  }
}

/**
 * Remembers a Catch-up card whose message composer was just opened/sent from,
 * so the Wish button can disappear and the post can be liked after sending.
 */
function armCatchupCard(card: CatchupCard): void {
  if (!card.name) return;
  armedCatchupCards.set(card.name, card);
}

function processArmedCatchupCards(): void {
  if (!isCatchupPage() || armedCatchupCards.size === 0) return;

  for (const [name, card] of Array.from(armedCatchupCards.entries())) {
    const live = findCatchupCardByName(name) || card;
    const element = live.element?.isConnected ? live.element : card.element;
    if (!element || !element.isConnected) {
      armedCatchupCards.delete(name);
      continue;
    }

    const text = cleanupText(element.innerText || element.textContent || "");
    const actionText = (
      live.actionButton?.getAttribute("aria-label") ||
      live.actionButton?.textContent ||
      ""
    )
      .replace(/\s+/g, " ")
      .trim();

    const sent =
      live.messageSent ||
      element.dataset.aiCatchupSent === "1" ||
      /\bmessages?\s+sent\b/i.test(text) ||
      /^(?:message\s+)?sent$/i.test(actionText);

    if (sent) {
      void finalizeCatchupSent(live);
    }
  }
}

/**
 * Called once a Catch-up message has been submitted: removes the Wish button
 * and likes the post/update if it is not already liked.
 */
async function finalizeCatchupSent(card: CatchupCard): Promise<void> {
  armedCatchupCards.delete(card.name);

  const fresh = findCatchupCardByName(card.name);
  const liveCard =
    fresh && fresh.element?.isConnected
      ? fresh
      : card;
  const element = liveCard.element;
  if (element) {
    element.dataset.aiCatchupSent = "1";
    element
      .querySelectorAll<HTMLElement>(".ai-reply-catchup-btn")
      .forEach((button) => button.remove());
  }

  // Remove any copy of the Wish button left on a re-rendered card.
  document
    .querySelectorAll<HTMLElement>(".ai-reply-catchup-btn")
    .forEach((button) => {
      if (button.dataset.aiCatchupName === card.name) button.remove();
    });

  if (autoLikedCatchupCards.has(card.name)) return;
  autoLikedCatchupCards.add(card.name);

  console.log(`[Catchup] Message sent to ${liveCard.name}; removing wish button`);
  const liked = await autoLikeCatchupCard(liveCard);
  if (liked) {
    console.log(`[Catchup] Liked ${liveCard.name}'s post automatically`);
  }
}

/**
 * Watches native Catch-up card actions: remembers which person's composer was
 * opened (for the prefilled-message reframe) and arms auto-like for when the
 * message is sent.
 */
function setupCatchupTracking(): void {
  document.addEventListener(
    "click",
    (event) => {
      if (!isCatchupPage()) return;
      const target = event.target as Element | null;
      const actionElement = target?.closest?.(
        "button, a, [role='button']"
      ) as HTMLElement | null;
      if (!actionElement || !isNativeAction(actionElement)) return;

      const cards = findCatchupCards();
      const card = cards.find(
        (candidate) =>
          candidate.actionButton === actionElement ||
          candidate.element.contains(actionElement) ||
          actionElement.contains(candidate.actionButton)
      );
      if (!card) return;

      pendingCatchupAction = {
        name: card.name,
        profileUrl: card.profileUrl,
        event: card.event,
        at: Date.now(),
      };
      armCatchupCard(card);
      console.log(
        `[Catchup] Native action clicked for ${card.name}; composer context remembered`
      );
    },
    true
  );

  window.addEventListener("popstate", () => {
    void maybeRunPendingCatchupComment();
  });
  window.addEventListener("hashchange", () => {
    void maybeRunPendingCatchupComment();
  });
}

function getFreshPendingCatchupAction(): PendingCatchupAction | null {
  if (!pendingCatchupAction) return null;
  if (Date.now() - pendingCatchupAction.at > 2 * 60 * 1000) {
    pendingCatchupAction = null;
    return null;
  }
  return pendingCatchupAction;
}

/**
 * Builds the "reframe the prefilled Catch-up message" context when LinkedIn's
 * opened composer contains a prefilled greeting. The result is a normal
 * message draft with a mandatory @mention of the recipient.
 */
function buildCatchupReframeContext(
  composer: ComposerInfo,
  baseContext: ComposerContext | null,
  windowRoot?: HTMLElement
): ComposerContext | null {
  // Only chat/greeting composers carry Catch-up suggestions; never repurpose
  // comment boxes, invites or post drafts.
  if (
    composer.surface === "comment" ||
    composer.surface === "invite" ||
    composer.surface === "post"
  ) {
    return null;
  }

  const draft = cleanupText(getEditableText(composer.element)).slice(0, 1500);
  if (!draft || !isCatchupGreetingDraft(draft)) return null;

  const pending = getFreshPendingCatchupAction();
  const baseName =
    baseContext?.recipientName || baseContext?.mention?.name || undefined;
  if (!pending && !isCatchupPage() && !baseName) return null;

  const cardFromName =
    findCatchupCardByName(baseName || pending?.name) ||
    (pending?.name ? findCatchupCardByName(pending.name) : undefined);

  if (!pending && !isCatchupPage() && !cardFromName) return null;

  const name =
    baseName ||
    pending?.name ||
    cardFromName?.name ||
    (windowRoot
      ? cleanupText(windowRoot.getAttribute("aria-label") || "")
      : "") ||
    undefined;

  let username =
    baseContext?.mention?.username ||
    usernameFromProfileUrl(cardFromName?.profileUrl) ||
    usernameFromProfileUrl(pending?.profileUrl);

  if (!username && windowRoot) {
    const anchor = windowRoot.querySelector<HTMLAnchorElement>(
      "a[href*='/in/']"
    );
    username = usernameFromProfileUrl(anchor?.getAttribute("href"));
  }

  if (!name && !username) return null;

  return {
    contextText: draft,
    surface: "message",
    mode: "reframe",
    authorName: name,
    recipientName: name,
    mention: { name, username },
    draft: undefined,
  };
}

/**
 * Saves the comment intent for the post page, then navigates to the actual
 * post so the generated comment lands in its comment box.
 */
async function startCatchupComment(card: CatchupCard): Promise<void> {
  if (!card.postUrl) {
    showNotification(
      "Could not find the post link for this Catch-up card.",
      "error"
    );
    return;
  }

  const username = usernameFromProfileUrl(card.profileUrl);

  await savePendingCatchupComment({
    url: card.postUrl,
    name: card.name,
    username,
    activityId: card.postActivityId,
    createdAt: Date.now(),
  });

  console.log(`[Catchup] Opening post to draft a comment for ${card.name}: ${card.postUrl}`);

  try {
    window.location.href = card.postUrl;
  } catch (error) {
    console.error("[Catchup] Could not navigate to the post:", error);
    showNotification("Could not open the post. Use the link on the card.", "error");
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
let contentObserver: MutationObserver | null = null;
const observedShadowRoots = new WeakSet<object>();

function scheduleInjectionScan(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
  }

  debounceTimer = window.setTimeout(() => {
    injectButtons();
    ensureMessagingTrigger();
  }, 300);
}

function observeShadowRoot(root: ShadowRoot): void {
  if (!contentObserver || !root) return;
  if (observedShadowRoots.has(root as unknown as object)) return;
  observedShadowRoots.add(root as unknown as object);

  try {
    contentObserver.observe(root as unknown as Node, {
      childList: true,
      subtree: true,
    });
  } catch (error) {
    console.warn("[Content Script] Could not observe shadow root:", error);
  }
}

function setupMutationObserver(): void {
  const observer = new MutationObserver((records) => {
    // Newly added nodes may themselves be shadow hosts (e.g. LinkedIn's
    // #interop-outlet messaging surface). Register them immediately so the
    // next scan can also search inside their shadow tree.
    for (const record of records || []) {
      const addedNodes = (record as MutationRecord).addedNodes;
      if (!addedNodes) continue;
      addedNodes.forEach((node) => registerShadowRootsIn(node));
    }
    scheduleInjectionScan();
  });

  contentObserver = observer;
  observer.observe(document.body, {
    childList: true,
    subtree: true,
  });

  registerShadowRootsIn(document.body);
  onOpenShadowRootDiscovered((root) => observeShadowRoot(root));
  getOpenShadowRoots(true);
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

function hasMessagingInteropFrame(): boolean {
  try {
    return Boolean(
      document.querySelector(
        'iframe[data-testid="interop-iframe"], iframe[src*="/preload/"], iframe[src*="interop"]'
      )
    );
  } catch {
    return false;
  }
}

/**
 * True when the page itself shows the Messaging UI. The UI may live inside an
 * open shadow root (profile-page compose overlay) or inside the same-origin
 * /preload/ messaging frame on LinkedIn's newer messaging shell.
 */
function isMessagingSurface(): boolean {
  try {
    const overlayUi = queryDeep(
      document,
      [
        ".msg-overlay-conversation-bubble",
        "[class*='msg-overlay-conversation-bubble']",
        "[class*='msg-overlay-conversation']",
        "[data-view-name='message-overlay-conversation-bubble-item']",
        "[data-msg-overlay-conversation-bubble-is-minimized]",
        "[role='dialog'][aria-label='Messaging']",
        "[data-view-name='message-overlay-header']",
      ].join(", ")
    );
    if (overlayUi) return true;

    const path = window.location?.pathname || "";
    const href = window.location?.href || "";
    const onMessagingUrl =
      /\/messaging(?:\/|$)/i.test(path) || /\/messaging(?:\/|$)/i.test(href);
    if (onMessagingUrl) {
      // LinkedIn's newer /messaging/thread/... shell keeps the real Messaging
      // app in a full-screen same-origin iframe. This frame is only the shell;
      // the content script inside the iframe owns the messaging triggers.
      return !hasMessagingInteropFrame();
    }

    // Inside the same-origin messaging iframe the URL is /preload/, not
    // /messaging/, so recognise the messaging DOM itself in a subframe.
    const inSubFrame =
      typeof window.top !== "undefined" &&
      window.top !== null &&
      window.top !== window;
    if (inSubFrame) {
      return Boolean(
        queryDeep(
          document,
          [
            ".msg-thread",
            "[class*='msg-thread']",
            ".msg-s-message-list",
            "[class*='msg-s-message-list']",
            ".msg-form__contenteditable",
            "[class*='msg-form']",
          ].join(", ")
        )
      );
    }

    return false;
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
    // Also discover and observe shadow hosts (e.g. LinkedIn's #interop-outlet)
    // that may have mounted without a light-DOM mutation.
    getOpenShadowRoots(true);
    ensureMessagingTrigger();
    if (isCatchupPage()) {
      injectCatchupButtons();
    }
    messagingScanTimer = setTimeout(tick, 1500) as unknown as number;
  };

  messagingScanTimer = setTimeout(tick, 1500) as unknown as number;
}

function ensureMessagingTrigger(): void {
  // Chat windows can exist on any LinkedIn page (profile-page compose overlay,
  // messaging iframe, etc.), so keep their triggers up to date before checking
  // whether the fixed Messaging fallback button belongs on this surface.
  const windows = findMessageWindows();
  ensureMessageWindowButtons(windows);

  if (!isMessagingSurface()) {
    messagingFixedButton?.remove();
    messagingFixedButton = null;
    lastMessagingLog = "";
    return;
  }

  ensureMessagingFixedButton();

  if (windows.length === 0) {
    logMessagingOnce(
      "Messaging page detected, but no conversation window is visible yet. Open a conversation and the AI Reply button will appear inside it."
    );
    return;
  }

  logMessagingOnce(
    `Conversation windows detected: ${windows.length}. AI Reply buttons are ready inside each chat window.`
  );
}

/**
 * Picks the place inside a chat window for its AI Reply button: the message
 * form/footer when present, otherwise the window header or the window itself.
 * The button never lands inside the editable region.
 */
function findMessageWindowInsertionPoint(
  root: HTMLElement,
  composer: ComposerInfo | null
): HTMLElement {
  const form = queryDeep<HTMLElement>(
    root,
    ".msg-form, [class*='msg-form'], [id^='msg-form'], [class*='chat-form'], [class*='message-form'], [class*='compose-form'], form"
  );

  const candidates: Array<HTMLElement | null> = [];
  if (form) {
    candidates.push(
      queryDeep<HTMLElement>(
        form,
        ".msg-form__footer, [class*='msg-form__footer'], [class*='form__footer']"
      )
    );
  }
  if (composer?.container) candidates.push(composer.container);
  if (form) candidates.push(form);
  candidates.push(
    queryDeep<HTMLElement>(
      root,
      ".msg-overlay-bubble-header, [class*='msg-overlay-bubble-header'], [data-view-name='message-overlay-header'], [data-view-name='conversation-header'], [class*='thread-header'], [class*='conversation-header'], header"
    )
  );
  candidates.push(root);

  const validCandidates: HTMLElement[] = [];
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (candidate.closest(".ai-reply-modal-container")) continue;
    if (
      candidate.matches(
        "textarea, input, [contenteditable='true'], [contenteditable=''], [contenteditable='plaintext-only'], [role='textbox']"
      ) ||
      candidate.closest(
        "[contenteditable='true'], [contenteditable=''], [contenteditable='plaintext-only']"
      )
    ) {
      continue;
    }
    validCandidates.push(candidate);
  }

  // Prefer a rendered target (LinkedIn can leave a hidden footer in the DOM).
  return (
    validCandidates.find((candidate) => isElementVisible(candidate)) ||
    validCandidates[0] ||
    root
  );
}

/**
 * Builds the chat-window trigger button. Clicking it resolves the exact window
 * from the button itself first, so it survives LinkedIn re-rendering the root
 * and works for windows inside a shadow root or the messaging iframe.
 */
function createMessageWindowButton(root: HTMLElement): HTMLButtonElement {
  const button = createButton("AI Reply");
  button.classList.add("ai-reply-msg-window", "ai-reply-msg-inline");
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
    const liveRoot =
      resolveMessageWindowRoot(button) ||
      (root.isConnected ? root : null) ||
      findActiveMessageWindow();

    if (!liveRoot) {
      showNotification(
        "Could not find an open conversation window. Open a chat and try again.",
        "error"
      );
      return;
    }
    void handleMessageWindowReply(liveRoot, button);
  });

  return button;
}

/**
 * Puts one AI Reply button inside every open chat window, independent of focus
 * and of whether the message box itself can be detected. The button reads the
 * conversation history from its own window.
 */
function ensureMessageWindowButtons(
  windows: Array<{ root: HTMLElement; composer: ComposerInfo | null }> = findMessageWindows()
): void {
  for (const { root, composer } of windows) {
    if (queryDeep(root, ".ai-reply-msg-window")) continue;

    try {
      const button = createMessageWindowButton(root);
      const target = findMessageWindowInsertionPoint(root, composer);
      target.appendChild(button);
      console.log("[Messaging] AI Reply button added inside the open chat window");
    } catch (error) {
      console.error("[Messaging] Could not add the window trigger:", error);
    }
  }
}

/**
 * Chooses the conversation window the fixed fallback trigger should act on:
 * the focused overlay first, then a window with a live composer, then the
 * top-most (last rendered) chat window.
 */
function findActiveMessageWindow(): HTMLElement | null {
  const windows = findMessageWindows();
  if (windows.length === 0) return null;

  const active = document.activeElement as HTMLElement | null;
  const ranked = windows
    .map((win, index) => {
      let score = 0;
      // Windows with a visible/live composer are the most reliable target,
      // regardless of where focus happened to be left earlier.
      if (win.composer) score += 5;
      if (/(?:overlay|conversation-bubble)/i.test(win.root.className || "")) {
        score += 1;
      }
      if (
        active &&
        (win.root === active || win.root.contains(active)) &&
        (win.composer || isEditableComposerElement(active))
      ) {
        score += 2;
      }
      return { root: win.root, score, index };
    })
    .sort((a, b) => b.score - a.score || b.index - a.index);

  return ranked[0]?.root ?? null;
}

/**
 * Generates a reply (or reframes a prefilled Catch-up message) from the
 * conversation window itself. No focused message box is required.
 */
async function handleMessageWindowReply(
  root: HTMLElement,
  button: HTMLButtonElement
): Promise<void> {
  // Always work on the exact conversation window that was clicked.
  const scope = resolveMessageWindowRoot(root) || root;
  const composer = findMessageComposerInScope(scope);
  const baseContext = getMessageWindowContext(scope);

  // A prefilled Catch-up wish may arrive in a chat overlay/thread. Find its
  // editor even if the generic message-composer finder missed it.
  let draftEditor = composer?.element || null;
  if (!draftEditor) {
    const editables = Array.from(
      scope.querySelectorAll<HTMLElement>("[contenteditable], textarea")
    );
    draftEditor =
      editables.find(
        (element) =>
          isEditableComposerElement(element) &&
          !element.closest(".ai-reply-modal-container")
      ) || null;
  }

  const draftComposer: ComposerInfo | null = composer
    ? composer
    : draftEditor
    ? {
        element: draftEditor,
        container: scope,
        surface: "message",
        label: "AI Reply",
        windowRoot: scope,
      }
    : null;

  const reframe =
    draftComposer &&
    buildCatchupReframeContext(draftComposer, baseContext, scope);

  let context: ComposerContext = baseContext;
  let label = composer?.label || "AI Reply";

  if (reframe) {
    context = reframe;
    label = "AI Wish";
  } else if (baseContext.error && !baseContext.contextText) {
    showNotification(baseContext.error, "error");
    return;
  }

  // A recipient name is mandatory for a conversation reply; keep the mention
  // target ready even when the header only exposes the display name.
  if (!context.mention && context.recipientName) {
    context = { ...context, mention: { name: context.recipientName } };
  }

  const targetComposer: ComposerInfo = draftComposer
    ? { ...draftComposer, label, windowRoot: scope }
    : {
        element: scope,
        container: scope,
        surface: "message",
        label,
        windowRoot: scope,
      };

  console.log(
    `[Messaging] Generating ${reframe ? "reframe" : "reply"} from window (${
      context.contextText.length
    } chars, mention=${
      context.mention?.username || context.mention?.name || "none"
    })`
  );

  lastFocusedComposer = targetComposer;
  await handleGenerate(targetComposer, button, context);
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
  const root = findActiveMessageWindow();

  if (!root) {
    const editables = queryDeepAll<HTMLElement>(
      document,
      "[contenteditable], textarea"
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

    console.warn("[Messaging] AI Reply clicked but no conversation window was found", {
      page: window.location?.href || "",
      iframes: document.querySelectorAll("iframe").length,
      editables,
    });

    showNotification(
      "Could not find an open conversation window. Open a chat and click AI Reply again.",
      "error"
    );
    return;
  }

  await handleMessageWindowReply(root, button);
}

/**
 * Listens for the keyboard shortcut forwarded by the service worker.
 */
function setupShortcutListener(): void {
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "TRIGGER_REPLY") {
      // On LinkedIn's newer messaging shell the real Messaging app lives in a
      // child frame; let that frame handle the shortcut instead of showing a
      // "no text box" toast in the shell.
      if (!isMessagingSurface() && hasMessagingInteropFrame()) {
        return false;
      }
      void triggerForActiveComposer();
    }

    if (message?.type === "PING") {
      try {
        sendResponse({
          ok: true,
          messaging: isMessagingSurface() || hasMessagingInteropFrame(),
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
  button?: HTMLButtonElement,
  contextOverride?: ComposerContext
): Promise<void> {
  try {
    // Read the context BEFORE switching the button to "Generating..." - the
    // button lives inside the composer we scrape, so its label used to leak into
    // the prompt (the model then replied to the placeholder instead of the post).
    const baseContext = contextOverride ?? getComposerContext(composer);
    let context = baseContext;
    let uiComposer = composer;

    // Catch-up prefilled composer: reframe the existing suggestion and tag the
    // recipient, rather than writing a fresh greeting from scratch.
    if (!contextOverride) {
      const reframe = buildCatchupReframeContext(composer, baseContext);
      if (reframe) {
        context = reframe;
        uiComposer = { ...composer, label: "AI Wish" };
      }
    }

    if (context.surface === "message" && !context.mention && context.recipientName) {
      context = { ...context, mention: { name: context.recipientName } };
    }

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
      requireMention: context.surface === "message" ? true : undefined,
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
      activeRequest = { payload, composer: uiComposer, context };
      displayReply(
        response.reply,
        response.usageCount || 0,
        uiComposer,
        context
      );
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
      requireMention: context.surface === "message" ? true : undefined,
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

    if (liveCard) {
      armCatchupCard(liveCard);
      const onSend = () => {
        void finalizeCatchupSent(liveCard);
      };

      // Send may only render/enable after text is present; re-check shortly
      // after typing as well as immediately.
      if (!watchWishComposerSend(openComposer, onSend)) {
        setTimeout(() => {
          watchWishComposerSend(openComposer, onSend);
        }, 900);
      }
    }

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
    surfaceSupportsMention(context.surface) &&
    (context.surface === "message" || settings.mentionRecipient !== false);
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
    const target = await resolveLiveComposer(composer);

    if (!target) {
      showNotification(
        composer.surface === "message"
          ? "Could not find the message box in this conversation. Open the chat and press Insert again."
          : "Could not find the text box any more. Click into it and press Alt+Shift+G.",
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Re-resolves a composer if LinkedIn swapped the DOM node out from under us.
 *
 * A conversation-window trigger may have been clicked before the message box
 * existed or while it was unfocused. At Insert time we look inside that same
 * window for the live editor, clicking LinkedIn's placeholder if it has to be
 * activated first.
 */
async function resolveLiveComposer(
  composer: ComposerInfo
): Promise<ComposerInfo | null> {
  if (
    composer.element.isConnected &&
    isEditableComposerElement(composer.element)
  ) {
    return composer;
  }

  console.log("[Content Script] Composer was re-rendered, looking for a live one");

  const root = composer.windowRoot || (composer.surface === "message" ? composer.container : null);
  if (root) {
    const inRoot = findMessageComposerInScope(root);
    if (inRoot) return inRoot;

    // Some LinkedIn layouts render the message box as a non-editable
    // placeholder until it is clicked once.
    const placeholder = queryDeep<HTMLElement>(
      root,
      "button[aria-label*='Write a message' i], [class*='msg-form__placeholder'], [class*='msg-form'] [contenteditable='false'], [class*='msg-form'] [role='textbox'], [class*='chat-form'] [contenteditable='false'], textarea[aria-label*='message' i]"
    );
    if (placeholder) {
      try {
        placeholder.click();
        placeholder.focus?.();
      } catch {
        // Clicking is best-effort; the poll below still checks.
      }
    }

    for (let attempt = 0; attempt < 12; attempt++) {
      await delay(120);
      const live = findMessageComposerInScope(root);
      if (live) return live;
    }
  }

  const focused = getFocusedComposer();
  if (focused) return focused;

  if (composer.surface === "message") {
    return findMessageComposer();
  }

  return (
    findComposers().find((candidate) => candidate.surface === composer.surface) ??
    null
  );
}

function activityIdFromText(value: string | undefined | null): string | undefined {
  if (!value) return undefined;
  const match =
    /urn:li:activity:(\d+)/i.exec(value) ||
    /activity[:%\-](\d+)/i.exec(value) ||
    /[?&]activityId=(\d+)/i.exec(value);
  return match ? match[1] : undefined;
}

function matchesPendingPostUrl(pending: PendingCatchupComment): boolean {
  try {
    const href = window.location?.href || "";
    if (!href) return false;

    if (pending.activityId) {
      if (href.includes(pending.activityId)) return true;
      if (
        document.querySelector(
          `[data-urn*='${pending.activityId}'], [data-id*='${pending.activityId}'], [data-activity-urn*='${pending.activityId}']`
        )
      ) {
        return true;
      }
    }

    const current = new URL(href, window.location.origin);
    const target = new URL(pending.url, window.location.origin);
    const normalizePath = (path: string) => path.replace(/\/+$/, "");
    if (normalizePath(current.pathname) === normalizePath(target.pathname)) {
      return true;
    }

    const idA = pending.activityId || activityIdFromText(pending.url);
    const idB = activityIdFromText(href);
    return Boolean(idA && idB && idA === idB);
  } catch {
    return false;
  }
}

function isElementVisible(element: HTMLElement): boolean {
  if (!element.isConnected) return false;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 || rect.height > 0;
}

async function waitForCommentComposer(
  timeout = 15000
): Promise<ComposerInfo | null> {
  const deadline = Date.now() + timeout;
  let lastAttempt = 0;

  while (Date.now() < deadline) {
    const existing = findComposers().find(
      (candidate) =>
        candidate.surface === "comment" &&
        !candidate.element.closest(".ai-reply-modal-container") &&
        isElementVisible(candidate.element)
    );
    if (existing) return existing;

    const containers = findCommentContainers().filter(
      (container) =>
        !container.closest(".ai-reply-modal-container") &&
        isElementVisible(container)
    );

    for (const container of containers) {
      const found = findComposerInContainer(container);
      if (found) return found;
    }

    if (Date.now() - lastAttempt > 900) {
      lastAttempt = Date.now();
      const triggers = findCommentTriggers();
      const container =
        containers[0] ||
        (triggers[0] ? commentContainerFor(triggers[0]) : null);

      if (container) {
        const opened = await openCommentEditor(container, 800);
        if (opened) return opened;
      } else if (triggers[0]) {
        triggers[0].click();
      }
    }

    await delay(200);
  }

  return (
    findComposers().find((candidate) => candidate.surface === "comment") || null
  );
}

/**
 * Runs the post-comment hand-off from a Catch-up card: reads the post, writes
 * a tagged comment and inserts it into LinkedIn's comment box for review. It
 * never clicks Post/Comment.
 */
async function runCatchupCommentFlow(
  pending: PendingCatchupComment
): Promise<void> {
  const composer = await waitForCommentComposer(15000);
  if (!composer) {
    throw new Error(
      "Could not find the comment box on this post. Open the post and click AI Reply."
    );
  }

  const base = getComposerContext(composer);
  let contextText = base.contextText;
  if (!contextText || contextText.trim().length < 5) {
    const postContainer =
      composer.element.closest<HTMLElement>(SELECTORS.postContainer) ||
      document.querySelector<HTMLElement>(SELECTORS.postContainer);
    contextText = cleanupText(
      postContainer?.innerText || postContainer?.textContent || ""
    ).slice(0, 4000);
  }

  if (!contextText || contextText.trim().length < 5) {
    throw new Error("Could not read the post text to write a comment.");
  }

  const mention =
    pending.name || pending.username
      ? { name: pending.name, username: pending.username }
      : base.mention;

  const payload: GenerateReplyRequest["payload"] = {
    postText: contextText,
    authorName: pending.name || base.authorName,
    surface: "comment",
    mode: "reply",
    recipientName: pending.name || base.recipientName,
    mention,
    requireMention: true,
    draft: undefined,
  };

  console.log(
    `[Catchup] Generating comment for ${pending.name || "post"} (${
      contextText.length
    } chars, mention=${mention?.username || mention?.name || "none"})`
  );

  const response = await sendGenerateReplyMessage(payload);
  if (!response.success || !response.reply) {
    throw new Error(response.error || "Could not generate the comment.");
  }

  let live = composer;
  if (!live.element.isConnected) {
    const refreshed = await waitForCommentComposer(3000);
    if (!refreshed) {
      throw new Error(
        "The comment box disappeared before the comment could be inserted."
      );
    }
    live = refreshed;
  }

  try {
    live.element.scrollIntoView?.({ behavior: "smooth", block: "center" });
  } catch {
    // Scrolling is cosmetic.
  }

  const inserted = await insertTextIntoComposer(
    live.element,
    response.reply,
    settings.stealthMode
  );

  if (!inserted) {
    throw new Error(
      "LinkedIn did not accept the comment in the comment box. Open AI Reply to copy it instead."
    );
  }

  showNotification(
    `AI comment added for ${pending.name || "this post"}. Review it and press Comment yourself.`,
    "success"
  );
}

async function maybeRunPendingCatchupComment(): Promise<void> {
  if (pendingCommentBusy) return;

  const now = Date.now();
  if (now - lastPendingCommentCheckAt < 1000) return;
  lastPendingCommentCheckAt = now;

  let pending: PendingCatchupComment | null = null;
  try {
    pending = await peekPendingCatchupComment();
  } catch {
    return;
  }
  if (!pending) return;

  if (now - pending.createdAt > PENDING_COMMENT_TTL) {
    await clearPendingCatchupComment();
    return;
  }

  if (!matchesPendingPostUrl(pending)) return;

  pendingCommentBusy = true;
  await clearPendingCatchupComment();

  try {
    await runCatchupCommentFlow(pending);
  } catch (error) {
    console.error("[Catchup] AI comment hand-off failed:", error);
    showNotification(
      error instanceof Error
        ? error.message
        : "Could not add the AI comment to the comment box.",
      "error"
    );
  } finally {
    pendingCommentBusy = false;
  }
}

/**
 * Listens for navigation changes (LinkedIn is a SPA) so a Catch-up comment
 * hand-off runs as soon as the post page is ready.
 */
function setupPendingCommentHandoff(): void {
  void maybeRunPendingCatchupComment();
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
      void maybeRunPendingCatchupComment();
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
