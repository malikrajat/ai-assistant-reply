import {
  ComposerContext,
  ComposerInfo,
  ComposerSurface,
  MentionTarget,
} from "../types/index.js";
import {
  SELECTORS,
  extractPostData,
  findPostText,
  queryDeep,
  queryDeepAll,
} from "./dom.js";
import {
  insertIntoContentEditable,
  insertTextIntoFormControl,
} from "./typing.js";
import {
  cleanupMultilineText,
  cleanupText,
  looksLikeContent,
  truncate,
} from "./text.js";
import {
  cleanMentionName,
  surfaceSupportsMention,
  usernameFromProfileUrl,
} from "./mentions.js";

/**
 * LinkedIn text boxes we can attach to.
 *
 * Instead of hard-coding one surface (comment boxes), we scan every editable
 * element on the page and classify it. That makes the assistant work in the
 * feed, in messaging, in connection-request notes, and in any other composer
 * LinkedIn happens to render.
 */
const EDITABLE_SELECTOR = [
  "div[contenteditable='true']",
  "div[contenteditable='']",
  "div[contenteditable='plaintext-only']",
  "[role='textbox'][contenteditable='true']",
  "[role='textbox'][contenteditable='']",
  "[role='textbox'][contenteditable='plaintext-only']",
  "textarea",
].join(",");

/** Contenteditable values browsers use for a real editor. */
export function isEditableAttribute(element: HTMLElement): boolean {
  const value = element.getAttribute("contenteditable");
  return value === "" || value === "true" || value === "plaintext-only";
}

/**
 * True when the element itself can receive text (a contenteditable, textarea
 * or input), as opposed to a conversation wrapper used as a virtual target.
 */
export function isEditableComposerElement(element: HTMLElement | null): boolean {
  if (!element) return false;
  if (
    element instanceof HTMLTextAreaElement ||
    element instanceof HTMLInputElement
  ) {
    return true;
  }
  return isEditableAttribute(element);
}

/** Selectors that identify a surface, most specific first. */
export const SURFACE_SELECTORS: Record<
  Exclude<ComposerSurface, "generic" | "greeting">,
  string[]
> = {
  message: [
    ".msg-form__contenteditable",
    ".msg-form__msg-content-container",
    ".msg-overlay-conversation-bubble",
    "[data-view-name='message-overlay-conversation-bubble-item']",
    "[id^='msg-form']",
    "[class*='msg-form'] [contenteditable='true']",
    "[class*='msg-form__']",
  ],
  invite: [
    "textarea#custom-message",
    ".connect-button-send-invite__custom-message",
    ".send-invite__custom-message",
    "textarea[name='message']",
    "[class*='send-invite'] textarea",
  ],
  comment: [
    ".comments-comment-box",
    ".comments-comment-texteditor",
    ".comments-comment-box__form",
    "[class*='comments-comment'] [contenteditable='true']",
    "[class*='comment'] [contenteditable='true']",
    "[class*='comment-box']",
    "[class*='reader-comment']",
    "[class*='comment-texteditor']",
  ],
  post: [
    ".share-creation-state__text-editor",
    ".share-box-feed-entry__closed-share-box",
    "[class*='share-creation-state'] [contenteditable='true']",
    "[class*='article-editor'] [contenteditable='true']",
  ],
};

/** Containers we never want to touch (navigation, search, profile edit forms). */
const EXCLUDED_ANCESTORS = [
  "[class*='global-nav']",
  "[class*='search']",
  "[class*='typeahead']",
  "[class*='onboarding']",
  "[class*='profile-edit']",
  "[class*='edit-form']",
  "[class*='people-search']",
  ".ai-reply-modal-container",
];

const SURFACE_LABELS: Record<ComposerSurface, string> = {
  comment: "AI Reply",
  message: "AI Reply",
  invite: "AI Note",
  greeting: "AI Greeting",
  post: "AI Draft",
  generic: "AI Reply",
};

/**
 * "Catch up" opens a modal for birthdays, work anniversaries, new jobs and
 * education updates. The composer there looks like a generic text box, so we
 * recognise the occasion from the surrounding text instead.
 */
const GREETING_HINTS =
  /happy birthday|birthday|work anniversary|anniversary|congratulat|say congrats|new job|new position|new role|started a new|new company|promotion|promoted|celebrat|new school|education|graduat|joined .{0,40} as /i;

/** LinkedIn's own character cap for connection-request notes. */
export const INVITE_CHAR_LIMIT = 300;

/**
 * Returns the character budget for a surface.
 */
export function getSurfaceLimit(
  surface: ComposerSurface,
  configuredMaxLength: number
): number {
  if (surface === "invite") {
    return Math.min(configuredMaxLength, INVITE_CHAR_LIMIT);
  }
  return configuredMaxLength;
}

/**
 * Reads the current text of an editable element.
 */
export function getEditableText(element: HTMLElement): string {
  if (
    element instanceof HTMLTextAreaElement ||
    element instanceof HTMLInputElement
  ) {
    return element.value || "";
  }
  return element.innerText || element.textContent || "";
}

function cleanText(text: string | undefined | null, maxLength = 4000): string {
  if (!text) return "";
  // Shares the noise filter with the prompt builder, so our own button labels
  // ("AI Reply", "Generating...") never become the model's context.
  return truncate(text, maxLength);
}

/**
 * Text the user has selected on the page. Last-resort context for composers we
 * cannot read reliably: select the post text, press the shortcut, done.
 */
export function getSelectionText(maxLength = 2000): string {
  try {
    const selection = window.getSelection();
    return cleanText(selection ? selection.toString() : "", maxLength);
  } catch {
    return "";
  }
}

/**
 * Walks up from an element until it finds a block with real text.
 *
 * Composer wrappers often contain nothing but the (empty) editor and our own
 * button, so reading just the immediate container used to come back empty and
 * block generation entirely.
 */
export function collectNearbyText(
  element: HTMLElement,
  minChars = 40,
  maxLevels = 6,
  includePageFallback = false
): string {
  let node = element.parentElement;
  let fallback = "";

  for (let level = 0; level < maxLevels && node && node !== document.body; level++) {
    const text = cleanText(getEditableText(node), 2500);
    if (text.length >= minChars) return text;
    if (text.length > fallback.length) fallback = text;
    node = node.parentElement;
  }

  if (fallback.length > 0) return fallback;

  // Page-wide text is only used when the caller explicitly asks for it: the
  // whole feed is not a useful thing to reply to.
  if (!includePageFallback) return "";

  const main = document.querySelector<HTMLElement>("main") || document.body;
  return cleanText(getEditableText(main), 1200);
}

/**
 * Decides which surface an editable element belongs to.
 */
export function classifySurface(element: HTMLElement): ComposerSurface {
  // Order matters: post editors also render a Quill `.ql-editor`, so the
  // share/post selectors have to win before the comment fallbacks.
  for (const surface of ["message", "invite", "post", "comment"] as const) {
    const selectors = SURFACE_SELECTORS[surface];
    const matches = selectors.some((selector) => {
      try {
        return element.matches(selector) || element.closest(selector) !== null;
      } catch {
        return false;
      }
    });
    if (matches) return surface;
  }

  // Class names change often; the aria-label / placeholder rarely does.
  const byAttribute = classifyByAttributes(element);
  if (byAttribute) return byAttribute;

  if (looksLikeGreeting(element)) return "greeting";

  return "generic";
}

/**
 * Reads the intent out of labels LinkedIn puts on the field or its dialog.
 */
function classifyByAttributes(element: HTMLElement): ComposerSurface | null {
  const dialog = element.closest<HTMLElement>(".artdeco-modal, [role='dialog']");
  const heading = dialog?.querySelector<HTMLElement>("h1, h2, h3, h4");

  const hint = [
    element.getAttribute("aria-label"),
    element.getAttribute("placeholder"),
    element.getAttribute("data-placeholder"),
    dialog?.getAttribute("aria-label"),
    heading ? getEditableText(heading) : "",
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  if (!hint.trim()) return null;

  if (/add a note|invitation|invite|connect with/.test(hint)) return "invite";
  if (/say congrats|congratulat|birthday|anniversary/.test(hint)) return "greeting";
  if (/comment|reply to/.test(hint)) return "comment";
  if (/message|inmail|chat|write a message/.test(hint)) return "message";
  if (/start a post|create a post|what do you want to talk about|share your/.test(hint)) {
    return "post";
  }

  return null;
}

/**
 * "Catch up" cards (birthdays, work anniversaries, new jobs, education) open a
 * modal whose composer looks like any other text box. The occasion is only
 * visible in the surrounding copy, so we sniff the nearest dialog/card text.
 */
function looksLikeGreeting(element: HTMLElement): boolean {
  const scope =
    element.closest<HTMLElement>(
      ".artdeco-modal, [role='dialog'], [class*='catch-up'], [class*='congrat']"
    ) ||
    element.closest<HTMLElement>("form") ||
    element.parentElement;

  if (!scope) return false;

  const text = cleanText(getEditableText(scope), 600);
  return text.length > 0 && GREETING_HINTS.test(text);
}

/**
 * How permissive the check should be.
 *
 * "auto"  - used when we inject buttons into everything on the page, so we skip
 *           navigation, search and form fields to avoid littering the UI.
 * "focus" - used when the user explicitly focused a text box or pressed the
 *           shortcut, so anything editable is fair game.
 */
type EligibilityMode = "auto" | "focus";

/**
 * True when the element is a text box the user could reasonably want help with.
 */
function isEligibleEditable(
  element: HTMLElement,
  mode: EligibilityMode = "auto"
): boolean {
  // Our own UI lives in the DOM too - skip it.
  if (element.closest(".ai-reply-modal-container")) return false;

  if (element instanceof HTMLInputElement) {
    if (element.disabled || element.readOnly) return false;

    // Never auto-inject into inputs (search, filters, form fields), but allow
    // them when the user explicitly asked for help in one.
    if (mode === "auto") return false;

    const type = (element.getAttribute("type") || "text").toLowerCase();
    if (type && type !== "text" && type !== "search") return false;
  }
  if (element instanceof HTMLTextAreaElement) {
    if (element.disabled || element.readOnly) return false;
  } else if (
    !(element instanceof HTMLInputElement) &&
    !isEditableAttribute(element)
  ) {
    return false;
  }

  // Ignore boxes that are not rendered or far too small to be a composer.
  const rect = element.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return false;

  if (mode === "focus") return true;

  const ariaLabel = (element.getAttribute("aria-label") || "").toLowerCase();
  const placeholder = (
    element.getAttribute("placeholder") ||
    element.getAttribute("data-placeholder") ||
    ""
  ).toLowerCase();
  if (/search|filter|type to|find /.test(`${ariaLabel} ${placeholder}`)) {
    return false;
  }

  for (const selector of EXCLUDED_ANCESTORS) {
    try {
      if (element.closest(selector)) return false;
    } catch {
      // Ignore invalid selector for this browser.
    }
  }

  return true;
}

/**
 * Finds the wrapper we inject into and de-duplicate against.
 */
function findContainer(
  element: HTMLElement,
  surface: ComposerSurface
): HTMLElement {
  const containerSelectors: Record<ComposerSurface, string[]> = {
    comment: [
      ".comments-comment-box__form",
      ".comments-comment-box",
      ".comments-comment-texteditor",
    ],
    message: [
      "[class*='msg-form']",
      "[id^='msg-form']",
      ".msg-overlay-conversation-bubble",
      "[data-view-name='message-overlay-conversation-bubble-item']",
      "[role='dialog'][aria-label='Messaging']",
    ],
    invite: [
      ".connect-button-send-invite",
      "[class*='send-invite']",
      ".artdeco-modal",
    ],
    greeting: [
      ".artdeco-modal",
      "[role='dialog']",
      "[class*='catch-up']",
      "[class*='congrat']",
    ],
    post: ["[class*='share-creation-state']", ".share-box-feed-entry__closed-share-box"],
    generic: ["form", ".artdeco-modal", "[class*='editor']"],
  };

  for (const selector of containerSelectors[surface]) {
    const match = element.closest<HTMLElement>(selector);
    // Never treat the editable itself as its own container - the button would
    // be injected into the text the user is typing.
    if (match && match !== element) return match;
  }

  return element.parentElement || element;
}

/**
 * Finds every composer worth attaching to on the page.
 */
export function findComposers(): ComposerInfo[] {
  const editables = queryDeepAll<HTMLElement>(document, EDITABLE_SELECTOR);

  const composers: ComposerInfo[] = [];
  const seen = new Set<HTMLElement>();

  for (const element of editables) {
    if (seen.has(element) || !isEligibleEditable(element)) continue;

    // LinkedIn nests contenteditable wrappers; keep the innermost one.
    if (element.querySelector(EDITABLE_SELECTOR)) continue;

    seen.add(element);

    const surface = classifySurface(element);
    composers.push({
      element,
      container: findContainer(element, surface),
      surface,
      label: SURFACE_LABELS[surface],
    });
  }

  return composers;
}

/**
 * Compact summary of what the scanner saw, logged so a missing button can be
 * diagnosed from the page console.
 */
export function describeEditables(): string {
  const editables = queryDeepAll<HTMLElement>(document, EDITABLE_SELECTOR);

  let accepted = 0;
  const skipped: Record<string, number> = {};

  const note = (reason: string) => {
    skipped[reason] = (skipped[reason] || 0) + 1;
  };

  for (const element of editables) {
    if (element.closest(".ai-reply-modal-container")) {
      note("our-ui");
    } else if (element instanceof HTMLInputElement) {
      note("input");
    } else if (isEligibleEditable(element)) {
      if (element.querySelector(EDITABLE_SELECTOR)) {
        note("wrapper");
      } else {
        accepted++;
      }
    } else {
      note("filtered");
    }
  }

  const skippedText = Object.entries(skipped)
    .map(([reason, count]) => `${reason}:${count}`)
    .join(", ");

  return `editables seen: ${editables.length}, accepted: ${accepted}${
    skippedText ? `, skipped (${skippedText})` : ""
  }`;
}

/**
 * Where the inline button goes inside a container.
 */
export function findComposerToolbar(container: HTMLElement): HTMLElement {
  const toolbarSelectors = [
    ".comments-comment-box__toolbar",
    ".comments-comment-box-comment__text-editor-actions",
    ".msg-form__footer",
    "[class*='share-creation-state__footer']",
    ".artdeco-modal__actionbar",
  ];

  for (const selector of toolbarSelectors) {
    const toolbar = container.querySelector<HTMLElement>(selector);
    if (toolbar) return toolbar;
  }

  return container;
}

/**
 * The text box that currently has focus, if it is one we support.
 */
export function getFocusedComposer(): ComposerInfo | null {
  let active = document.activeElement as HTMLElement | null;
  // document.activeElement stops at a shadow host; descend into its open
  // shadow tree so the message composer inside #interop-outlet is found.
  for (let depth = 0; depth < 10 && active; depth++) {
    const nestedActive = (active as unknown as { shadowRoot?: ShadowRoot | null })
      .shadowRoot?.activeElement as HTMLElement | null;
    if (!nestedActive) break;
    active = nestedActive;
  }
  if (!active) return null;

  if (active.closest(".ai-reply-modal-container")) return null;

  if (!isEligibleEditable(active, "focus")) {
    // Sometimes focus sits on a wrapper around the real editable.
    const nested = queryDeep<HTMLElement>(active, EDITABLE_SELECTOR);
    if (!nested || !isEligibleEditable(nested, "focus")) return null;
    return composerFromElement(nested);
  }

  return composerFromElement(active);
}

/**
 * Builds composer metadata for an editable element we already know about.
 */
export function composerFromElement(element: HTMLElement): ComposerInfo {
  const surface = classifySurface(element);
  return {
    element,
    container: findContainer(element, surface),
    surface,
    label: SURFACE_LABELS[surface],
  };
}

/**
 * Comment areas exist on the feed before the editor does - LinkedIn only
 * creates the contenteditable once the user starts a comment. These containers
 * are therefore a separate injection target from `findComposers()`.
 */
export function findCommentContainers(): HTMLElement[] {
  const nodes = queryDeepAll<HTMLElement>(
    document,
    [
      ".comments-comment-box",
      ".comments-comment-box__form",
      ".comments-comment-texteditor",
      "[class*='comment-box']",
      "[class*='comment-texteditor']",
      "[class*='reader-comment']",
      "[class*='comment-section']",
    ].join(",")
  );

  const containers: HTMLElement[] = [];

  for (const node of nodes) {
    // The "Add a comment" control also has "comment-box" in its class name, but
    // it is a button, not a container - never inject inside it.
    if (node.matches("button, [role='button'], a")) continue;
    if (node.closest(".ai-reply-modal-container")) continue;

    // Prefer the outermost comment box so we inject once per post.
    const outer = node.closest<HTMLElement>(".comments-comment-box") || node;
    if (!containers.includes(outer)) containers.push(outer);
  }

  return containers;
}

/**
 * Any "Add a comment" control on the page. Newsletters and article pages render
 * comment areas with different class names than the feed, so we locate the
 * control by what it says rather than by where it lives.
 */
export function findCommentTriggers(): HTMLElement[] {
  const nodes = queryDeepAll<HTMLElement>(
    document,
    "button, [role='button'], [class*='comment-box__trigger']"
  );

  return nodes.filter((node) => {
    if (node.closest(".ai-reply-modal-container")) return false;

    const label = `${node.getAttribute("aria-label") || ""} ${
      node.textContent || ""
    }`.trim();

    if (!/add a comment|write a comment|comment on this|join the conversation/i.test(label)) {
      return false;
    }

    const rect = node.getBoundingClientRect();
    return rect.width > 0 || rect.height > 0;
  });
}

/**
 * The block a comment trigger belongs to, used as an injection target.
 */
export function commentContainerFor(trigger: HTMLElement): HTMLElement {
  let node = trigger.parentElement;

  while (node && node !== document.body) {
    const isCommentArea =
      node.matches(
        "[class*='comment-box'], [class*='comment'], [class*='social-details'], form, section, .artdeco-card"
      );

    if (isCommentArea) return node;
    node = node.parentElement;
  }

  return trigger.parentElement || trigger;
}

/**
 * A deliberately broad finder for the open message composer.
 *
 * Messaging has changed class names more than once, and the generic scanner
 * depends on LinkedIn exposing a recognisable surface. This finder looks for
 * the editor by role, placeholder and the message containers themselves, so
 * the chat-window button and unread auto-draft keep working when the surface
 * classifier does not recognise the new layout.
 */
const MESSAGE_COMPOSER_SELECTOR = [
  ".msg-form__contenteditable",
  "[class*='msg-form'] [contenteditable]",
  "[class*='msg-form'] textarea",
  ".msg-thread [contenteditable]",
  ".msg-thread textarea",
  "[class*='msg-s-message-list'] [contenteditable]",
  "[class*='msg-overlay-conversation-bubble'] [contenteditable]",
  "[class*='msg-overlay-conversation-bubble'] textarea",
  "[aria-label*='message' i]",
  "[data-placeholder*='message' i]",
  "[placeholder*='message' i]",
  "textarea[aria-label*='message' i]",
  "textarea[placeholder*='message' i]",
].join(", ");

function isRenderedElement(element: HTMLElement): boolean {
  if (!element.isConnected) return false;
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 && rect.height <= 0) return false;

  try {
    const style = window.getComputedStyle?.(element);
    if (
      style &&
      (style.display === "none" ||
        style.visibility === "hidden" ||
        style.opacity === "0")
    ) {
      return false;
    }
  } catch {
    // getComputedStyle is optional in some embedded/test contexts.
  }

  return true;
}

function isVisibleEditable(element: HTMLElement): boolean {
  if (element.closest(".ai-reply-modal-container")) return false;
  if (element instanceof HTMLInputElement) return false;
  if (element instanceof HTMLTextAreaElement) {
    if (element.disabled || element.readOnly) return false;
  } else if (!isEditableAttribute(element)) {
    return false;
  }

  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 && rect.height <= 0) return false;

  try {
    const style = window.getComputedStyle?.(element);
    if (
      style &&
      (style.display === "none" ||
        style.visibility === "hidden" ||
        style.opacity === "0")
    ) {
      return false;
    }
  } catch {
    // getComputedStyle is optional in some embedded/test contexts.
  }

  const hint = `${element.getAttribute("aria-label") || ""} ${
    element.getAttribute("placeholder") || element.getAttribute("data-placeholder") || ""
  }`.toLowerCase();

  return !/search|filter|type to|find /.test(hint);
}

function isElementScope(scope: ParentNode): scope is HTMLElement {
  return (
    typeof (scope as HTMLElement).tagName === "string" &&
    typeof (scope as HTMLElement).querySelectorAll === "function"
  );
}

function isFakeInputElement(element: HTMLElement): boolean {
  return element instanceof HTMLInputElement;
}

/**
 * Last-resort composer finder for a restyled chat window: locate a visible
 * Send button and walk up to the form that contains the editor.
 */
function findComposerNearSendButton(root: ParentNode): HTMLElement | null {
  const buttons = queryDeepAll<HTMLElement>(
    root,
    "button, [role='button']"
  ).filter((button) => {
    if (button.closest(".ai-reply-modal-container")) return false;
    if (!isRenderedElement(button)) return false;
    const label = (
      button.getAttribute("aria-label") ||
      button.textContent ||
      ""
    )
      .replace(/\s+/g, " ")
      .trim();
    return /^send(?:\s+message)?$/i.test(label);
  });

  for (const send of [...buttons].reverse()) {
    let scope = send.parentElement;
    for (let level = 0; level < 6 && scope && scope !== document.body; level++) {
      const editable = queryDeepAll<HTMLElement>(
        scope,
        "[contenteditable], textarea"
      ).find(
        (candidate) =>
          !candidate.contains(send) &&
          !isFakeInputElement(candidate) &&
          isVisibleEditable(candidate)
      );
      if (editable) return editable;
      scope = scope.parentElement;
    }
  }

  return null;
}

/**
 * Finds the message composer inside a scope (the whole page or one chat
 * window). Works without the editor having focus: it checks the known message
 * selectors, the form around the editor, and finally walks up from Send.
 */
export function findMessageComposerInScope(
  scope: ParentNode = document
): ComposerInfo | null {
  const root: ParentNode = isElementScope(scope) ? scope : document.body || document;
  const candidates: HTMLElement[] = [];

  const add = (element: HTMLElement | null | undefined): void => {
    if (element && !candidates.includes(element) && isVisibleEditable(element)) {
      candidates.push(element);
    }
  };

  for (const node of queryDeepAll<HTMLElement>(
    root,
    MESSAGE_COMPOSER_SELECTOR
  )) {
    add(node);
  }

  // Modern/restyled chat forms: any editable inside the message form. A plain
  // <form> is only trusted inside an already-identified conversation scope.
  const scopedToWindow =
    isElementScope(scope) &&
    scope !== document.body &&
    scope !== document.documentElement;
  const formSelector = scopedToWindow
    ? "[class*='msg-form'], [id^='msg-form'], form, [class*='chat-form'], [class*='message-form'], [class*='compose-form']"
    : "[class*='msg-form'], [id^='msg-form'], [class*='chat-form'], [class*='message-form'], [class*='compose-form']";

  for (const form of queryDeepAll<HTMLElement>(root, formSelector)) {
    if (form.closest(".ai-reply-modal-container")) continue;
    for (const node of queryDeepAll<HTMLElement>(
      form,
      "[contenteditable], textarea, [role='textbox']"
    )) {
      if (!isFakeInputElement(node) && isEditableComposerElement(node)) add(node);
    }
  }

  // Walk up from a visible Send control to the editor it submits.
  const nearSend = findComposerNearSendButton(root);
  if (nearSend) add(nearSend);

  // Any visible textbox inside a message container that names itself as a chat.
  for (const node of queryDeepAll<HTMLElement>(
    root,
    "[role='textbox'], [contenteditable], textarea"
  )) {
    if (isFakeInputElement(node) || !isEditableComposerElement(node)) continue;
    const hint = `${node.getAttribute("aria-label") || ""} ${
      node.getAttribute("placeholder") ||
      node.getAttribute("data-placeholder") ||
      ""
    }`.toLowerCase();
    const inChatContainer = Boolean(
      node.closest(
        "[class*='msg-form'], [id^='msg-form'], [class*='chat'], [class*='message-form'], [class*='compose']"
      )
    );
    if (/message|chat|reply|inmail/.test(hint) || inChatContainer) add(node);
  }

  // Scoped to an already-identified conversation window: as a last resort use
  // any visible editable in it, so a completely renamed editor still works.
  if (candidates.length === 0 && isElementScope(scope) && scope !== document.body) {
    for (const node of queryDeepAll<HTMLElement>(
      scope,
      "[contenteditable], textarea, [role='textbox']"
    )) {
      if (!isFakeInputElement(node) && isEditableComposerElement(node)) add(node);
    }
  }

  if (candidates.length === 0) return null;

  // Prefer an editor inside an open thread/overlay, then the innermost editor.
  const ranked = candidates
    .map((element) => {
      const pane = element.closest<HTMLElement>(
        ".msg-thread, [class*='msg-thread'], [class*='msg-overlay-conversation-bubble'], [class*='msg-s-message-list'], [class*='message-thread'], [class*='chat-window']"
      );
      const nested = element.querySelector("[contenteditable], textarea");
      const score = (pane ? 2 : 0) + (nested ? 0 : 1);
      return { element, score };
    })
    .sort((a, b) => a.score - b.score);

  const element = ranked[ranked.length - 1].element;
  const container =
    element.closest<HTMLElement>(
      "[class*='msg-form'], [id^='msg-form'], .msg-overlay-conversation-bubble, [class*='chat-form'], [class*='message-form'], [class*='compose-form']"
    ) ||
    element.parentElement ||
    element;

  return {
    element,
    container,
    surface: "message",
    label: "AI Reply",
  };
}

export function findMessageComposer(): ComposerInfo | null {
  return findMessageComposerInScope(document);
}

/**
 * True for a wrapper that represents one whole conversation (a floating
 * bubble, the /messaging thread pane, or a restyled chat window). Inner
 * elements like `msg-overlay-conversation-bubble__content` are deliberately
 * excluded - they do not contain the header or the composer.
 */
function hasConversationRootToken(element: HTMLElement): boolean {
  try {
    if (
      element.matches(
        "[data-view-name='message-overlay-conversation-bubble-item'], [data-msg-overlay-conversation-bubble-is-minimized], [role='dialog'][aria-label='Messaging']"
      )
    ) {
      return true;
    }
  } catch {
    // Attribute selectors are best-effort in embedded contexts.
  }

  const tokens = (element.getAttribute("class") || "")
    .split(/\s+/)
    .filter(Boolean);

  return tokens.some(
    (token) =>
      /^msg-overlay-conversation-bubble(?:$|--|__)/.test(token) ||
      /^msg-thread(?:$|--)/.test(token) ||
      /^message-thread(?:$|--)/.test(token) ||
      /^chat-window(?:$|--)/.test(token) ||
      /^conversation-window(?:$|--)/.test(token)
  );
}

/** Could this element be the top-level wrapper of one chat window or its list? */
function hasMessageWindowToken(element: HTMLElement): boolean {
  if (hasConversationRootToken(element)) return true;

  const tokens = (element.getAttribute("class") || "")
    .split(/\s+/)
    .filter(Boolean);

  return tokens.some((token) =>
    /^msg-s-message-list(?:$|--)/.test(token)
  );
}

/**
 * Resolves the single conversation window an element belongs to.
 *
 * The chat-window AI button is injected into a window, so clicking it should
 * read that exact conversation - never a broader messaging page or a sibling
 * chat. Prefer the outermost conversation wrapper in the element's ancestry,
 * then fall back to the nearest ancestor that holds both an editor and
 * conversation content (for LinkedIn's restyled layouts).
 */
export function resolveMessageWindowRoot(
  element: HTMLElement
): HTMLElement | null {
  let outerWindow: HTMLElement | null = null;
  let node: HTMLElement | null = element;

  for (
    let level = 0;
    level < 14 &&
    node &&
    node !== document.body &&
    node !== document.documentElement;
    level++
  ) {
    if (hasConversationRootToken(node)) outerWindow = node;
    node = node.parentElement;
  }

  if (outerWindow) return outerWindow;

  // If handed an outer page container, narrow it to the only conversation
  // window inside, when there is exactly one.
  try {
    const innerWindows = Array.from(
      element.querySelectorAll<HTMLElement>(
        ".msg-overlay-conversation-bubble, .msg-thread, [class*='msg-overlay-conversation-bubble'], [class*='msg-thread'], [class*='message-thread'], [class*='chat-window'], [data-view-name='message-overlay-conversation-bubble-item'], [data-msg-overlay-conversation-bubble-is-minimized'], [role='dialog'][aria-label='Messaging']"
      )
    ).filter(
      (candidate) =>
        candidate !== element &&
        hasConversationRootToken(candidate) &&
        isRenderedElement(candidate)
    );

    const outermostInner = innerWindows.filter(
      (candidate) =>
        !innerWindows.some(
          (other) => other !== candidate && other.contains(candidate)
        )
    );

    if (outermostInner.length === 1) return outermostInner[0];
  } catch {
    // The structural fallback below still works if querySelectorAll is limited.
  }

  node = element;
  for (
    let level = 0;
    level < 10 &&
    node &&
    node !== document.body &&
    node !== document.documentElement;
    level++
  ) {
    const hasEditor = Boolean(
      node.querySelector("[contenteditable], textarea")
    );
    const looksLikeConversation = Boolean(
      node.querySelector(
        "a[href*='/in/'], [class*='header'], [class*='bubble'], [class*='message'], [class*='thread']"
      )
    );

    if (hasEditor && looksLikeConversation) return node;
    node = node.parentElement;
  }

  return null;
}

function climbToMessageWindow(node: HTMLElement): HTMLElement {
  let current: HTMLElement | null = node;

  for (
    let level = 0;
    level < 7 && current && current !== document.body && current !== document.documentElement;
    level++
  ) {
    if (hasMessageWindowToken(current)) return current;
    const parent: HTMLElement | null = current.parentElement;
    if (!parent || parent === document.body) break;

    const parentHasHeader = Boolean(
      parent.querySelector(
        "a[href*='/in/'], [class*='header'], [class*='msg-entity-lockup'], [class*='profile'], img[alt], [role='heading']"
      )
    );
    const parentHasEditor = Boolean(
      parent.querySelector("[contenteditable], textarea")
    );
    if (parentHasHeader && parentHasEditor) return parent;

    current = parent;
  }

  return node.parentElement && node.parentElement !== document.body
    ? node.parentElement
    : node;
}

export interface MessageWindowInfo {
  root: HTMLElement;
  composer: ComposerInfo | null;
}

/**
 * Finds every open chat window, independent of whether its message box can be
 * detected or focused. LinkedIn renders a "Messaging" page thread, floating
 * chat overlays, and restyled variants; all of them get their own trigger.
 */
export function findMessageWindows(): MessageWindowInfo[] {
  const raw: HTMLElement[] = [];

  const add = (element: HTMLElement | null | undefined): void => {
    if (!element || raw.includes(element)) return;
    if (element.closest(".ai-reply-modal-container")) return;
    if (element === document.body || element === document.documentElement) return;
    if (
      element.getAttribute("data-msg-overlay-conversation-bubble-is-minimized") ===
        "true" ||
      /(?:^|\s|-)minimized(?:\s|$)/i.test(element.getAttribute("class") || "")
    ) {
      return;
    }
    if (!isRenderedElement(element)) return;
    raw.push(element);
  };

  const windowSelector = [
    ".msg-overlay-conversation-bubble",
    "[class*='msg-overlay-conversation-bubble']",
    "[data-view-name='message-overlay-conversation-bubble-item']",
    "[data-msg-overlay-conversation-bubble-is-minimized]",
    "[role='dialog'][aria-label='Messaging']",
    ".msg-thread",
    "[class*='msg-thread']",
    "[class*='message-thread']",
    "[class*='msg-s-message-list']",
  ].join(", ");

  // Known wrappers for the main thread and the floating chat overlays.
  for (const node of queryDeepAll<HTMLElement>(document, windowSelector)) {
    if (!hasMessageWindowToken(node)) continue;
    add(climbToMessageWindow(node));
  }

  // Restyled chat surfaces: message forms that contain an editor.
  const formSelector =
    "[class*='msg-form'], [id^='msg-form'], [class*='chat-form'], [class*='message-form'], [class*='compose-form']";
  for (const form of queryDeepAll<HTMLElement>(document, formSelector)) {
    if (form.closest(".ai-reply-modal-container")) continue;
    if (!isRenderedElement(form)) continue;
    const hasEditor = Boolean(
      queryDeep(form, "[contenteditable], textarea")
    );
    if (!hasEditor) continue;
    add(climbToMessageWindow(form));
  }

  // Restyled Send buttons identify a chat window even when no class names do.
  for (const button of queryDeepAll<HTMLElement>(
    document,
    "button, [role='button']"
  )) {
    if (button.closest(".ai-reply-modal-container")) continue;
    if (!isRenderedElement(button)) continue;
    const label = (
      button.getAttribute("aria-label") ||
      button.textContent ||
      ""
    )
      .replace(/\s+/g, " ")
      .trim();
    if (!/^send(?:\s+message)?$/i.test(label)) continue;
    const scope = climbToMessageWindow(button);
    if (scope && queryDeep(scope, "[contenteditable], textarea")) add(scope);
  }

  // Standalone message editors that expose a message placeholder.
  for (const editor of queryDeepAll<HTMLElement>(
    document,
    ".msg-form__contenteditable, [aria-label*='message' i], [placeholder*='message' i], [data-placeholder*='message' i]"
  )) {
    if (editor.closest(".ai-reply-modal-container")) continue;
    if (!isEditableComposerElement(editor)) continue;
    if (!isVisibleEditable(editor)) continue;
    add(climbToMessageWindow(editor));
  }

  // Keep the outermost wrapper for nested matches (thread inside overlay).
  const roots = raw.filter(
    (element) =>
      !raw.some((other) => other !== element && other.contains(element))
  );

  const windows: MessageWindowInfo[] = [];
  for (const root of roots) {
    const composer = findMessageComposerInScope(root);
    const hasContent =
      Boolean(composer) ||
      Boolean(queryDeep(root, "a[href*='/in/']")) ||
      (root.textContent || "").trim().length > 0;
    if (!hasContent) continue;
    windows.push({ root, composer });
  }

  return windows;
}

/**
 * Finds the editor inside a comment container, if it is already open.
 */
export function findComposerInContainer(
  container: HTMLElement
): ComposerInfo | null {
  const editable = container.querySelector<HTMLElement>(EDITABLE_SELECTOR);
  if (editable && isEligibleEditable(editable, "focus")) {
    return composerFromElement(editable);
  }
  return null;
}

/**
 * Opens a collapsed comment editor (by clicking "Add a comment") and returns it
 * once LinkedIn has rendered the editable. LinkedIn usually swaps the collapsed
 * box for a new node, so we re-query by post container instead of reusing the
 * old element.
 */
export async function openCommentEditor(
  container: HTMLElement,
  timeout = 2500
): Promise<ComposerInfo | null> {
  const existing = findComposerInContainer(container);
  if (existing) return existing;

  const postContainer =
    container.closest<HTMLElement>(SELECTORS.postContainer) ||
    container.parentElement;

  findCommentTrigger(container)?.click();

  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    await sleep(100);

    for (const scope of [container, postContainer]) {
      if (!scope) continue;
      const composer = findComposerInContainer(scope);
      if (composer) return composer;
    }
  }

  console.warn("[Composers] Comment editor did not open in time");
  return null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Finds the "Add a comment" control without accidentally clicking an editor
 * toolbar button (emoji picker, image upload, ...).
 */
function findCommentTrigger(container: HTMLElement): HTMLElement | null {
  const direct = container.querySelector<HTMLElement>(
    [
      "button.comments-comment-box__trigger",
      ".comments-comment-box__trigger",
      ".comments-comment-box__comment-box-placeholder",
      "button[aria-label*='Add a comment' i]",
      "button[aria-label*='Comment' i]",
    ].join(",")
  );

  if (direct) return direct;

  const candidates = Array.from(
    container.querySelectorAll<HTMLElement>("button, [role='button']")
  );

  return (
    candidates.find((candidate) =>
      /add a comment|comment/i.test(
        `${candidate.getAttribute("aria-label") || ""} ${
          candidate.textContent || ""
        }`
      )
    ) || null
  );
}

interface MessageThreadContext {
  contextText: string;
  recipientName?: string;
  mention?: MentionTarget;
}

interface MessageSnippet {
  element: HTMLElement;
  text: string;
  outgoing?: boolean;
}

/** Containers LinkedIn has used for individual message bodies over time. */
const MESSAGE_BODY_SELECTOR = [
  ".msg-s-event-listitem__body",
  "[class*='msg-s-event-listitem__body']",
  "[class*='event-listitem__body']",
  "[class*='message-bubble']",
  "[class*='message-body']",
  "[class*='chat-bubble']",
  "[class*='chat-message']",
  "[class*='message-content']",
  "[class*='message-text']",
  "[class*='conversation-message']",
  "[class*='msg-s-message-group__message']",
  "[data-testid*='message-body']",
  "[data-testid*='message-text']",
  "[data-testid*='message-content']",
].join(", ");

const MESSAGE_PARAGRAPH_SELECTOR = [
  "[class*='event-listitem'] p",
  "[class*='message-list'] p",
  "[data-testid*='message'] p",
].join(", ");

const MESSAGE_LIST_SELECTOR = [
  ".msg-s-message-list",
  "[class*='msg-s-message-list']",
  "[class*='message-list']",
  "[class*='messages-list']",
  "[class*='thread-messages']",
  "[class*='chat-messages']",
  "[class*='conversation-messages']",
  "[role='log']",
].join(", ");

const MESSAGE_TIME_LINE =
  /\d{1,2}:\d{2}(?:\s*[ap]m)?|(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\s+\d{1,2}:\d{2}.*|\d{1,4}[/-]\d{1,2}[/-]\d{1,4}/i;

/** Metadata that can sit inside a message body (receipts, timestamps). */
const MESSAGE_BODY_UI_LINE = new RegExp(
  `^(?:seen|delivered|edited|new messages?|today|yesterday|just now|typing\\W*|write a message.*|type a message.*|ai reply|generating\\W*|regenerate|${MESSAGE_TIME_LINE.source})$`,
  "i"
);

/** UI chrome that may trail the last message in a raw pane fallback. */
const MESSAGE_FALLBACK_UI_LINE = new RegExp(
  `^(?:seen|delivered|sent|sending|failed to send|edited|new messages?|today|yesterday|just now|typing\\W*|write a message.*|type a message.*|ai reply|generating\\W*|regenerate|send|like|reply|repost|share|view|open|more|less|load more.*|${MESSAGE_TIME_LINE.source})$`,
  "i"
);

function isExcludedMessageNode(
  node: HTMLElement,
  excludeElement?: HTMLElement | null
): boolean {
  if (node.closest(".ai-reply-modal-container, .ai-reply-btn")) return true;
  if (
    node.closest(
      "[class*='msg-form'], [class*='chat-form'], [class*='message-form'], [class*='compose-form'], form"
    )
  ) {
    return true;
  }
  if (
    excludeElement &&
    (node === excludeElement ||
      node.contains(excludeElement) ||
      excludeElement.contains(node))
  ) {
    return true;
  }
  return node.matches("button, [role='button'], a");
}

function cleanMessageBodyText(raw: string): string {
  const text = cleanupMultilineText(raw)
    .split("\n")
    .map((line) => cleanupText(line))
    .filter((line) => line.length > 0 && !MESSAGE_BODY_UI_LINE.test(line))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();

  if (!text) return "";
  return text.length > 800 ? text.slice(0, 800).trim() : text;
}

/** True for the row wrapper of one message (not its body/text child). */
function isMessageRow(node: HTMLElement): boolean {
  if (node.tagName === "LI") return true;

  const testId = (node.getAttribute("data-testid") || "").toLowerCase();
  if (testId.includes("message") && !/(?:body|text|content)/.test(testId)) {
    return true;
  }

  const tokens = (node.getAttribute("class") || "")
    .split(/\s+/)
    .filter(Boolean);

  return tokens.some((token) => {
    if (/__(?:body|text|content)$/.test(token)) return false;
    return /(?:^|[-_])(?:message-list__event|msg-s-message-list__event|event-listitem|message-row|message-item|chat-message|message-bubble|chat-bubble)(?:$|--|__)/.test(
      token
    );
  });
}

function messageRowFor(element: HTMLElement, scope: HTMLElement): HTMLElement {
  let node: HTMLElement | null = element;
  while (node && node !== scope.parentElement) {
    if (node !== scope && isMessageRow(node)) return node;
    node = node.parentElement;
  }
  return element;
}

/** Best-effort detection of whether a message was sent by the user. */
function detectOutgoingMessage(
  row: HTMLElement,
  body: HTMLElement,
  scope: HTMLElement
): boolean | undefined {
  const classText = [
    row.getAttribute("class") || "",
    row.parentElement?.getAttribute("class") || "",
    body.getAttribute("class") || "",
  ].join(" ");
  const tokens = classText.split(/\s+/).filter(Boolean);

  if (
    tokens.some((token) =>
      /(?:^|[-_])(?:other|incoming|received)(?:$|[-_])/i.test(token)
    )
  ) {
    return false;
  }
  if (
    tokens.some((token) =>
      /(?:^|[-_])(?:me|self|own|outgoing|sent)(?:$|[-_])/i.test(token)
    )
  ) {
    return true;
  }

  // Incoming messages usually show the other person's avatar/profile link.
  try {
    if (
      row.querySelector(
        "a[href*='/in/'] img[alt], img[class*='avatar'], img[class*='profile'], [class*='profile-picture'], [class*='presence-entity']"
      )
    ) {
      return false;
    }
  } catch {
    // Fall through to geometry when selectors are unavailable.
  }

  // Restyled layouts may only leave left/right alignment as a clue.
  try {
    const scopeRect = scope.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    const scopeWidth = scopeRect.width || scopeRect.right - scopeRect.left;
    const rowWidth = rowRect.width || rowRect.right - rowRect.left;
    if (scopeWidth > 0 && rowWidth > 0) {
      const rowCenter = rowRect.left + rowWidth / 2;
      const scopeCenter = scopeRect.left + scopeWidth / 2;
      const threshold = scopeWidth * 0.1;
      if (rowCenter > scopeCenter + threshold) return true;
      if (rowCenter < scopeCenter - threshold) return false;
    }
  } catch {
    // Geometry is only a best-effort signal.
  }

  return undefined;
}

/** The message-list container inside a conversation window, if present. */
function findMessageListScope(
  root: HTMLElement,
  excludeElement?: HTMLElement | null
): HTMLElement | null {
  const candidates = Array.from(
    root.querySelectorAll<HTMLElement>(MESSAGE_LIST_SELECTOR)
  ).filter((node) => {
    if (isExcludedMessageNode(node, excludeElement)) return false;
    const tokens = (node.getAttribute("class") || "")
      .split(/\s+/)
      .filter(Boolean);
    return !tokens.some((token) =>
      /__(?:event|item)|(?:^|[-_])(?:event-listitem|message-row|message-item)$/.test(
        token
      )
    );
  });

  if (candidates.length === 0) return null;

  const scored = candidates.map((node) => ({
    node,
    bodyCount: node.querySelectorAll(MESSAGE_BODY_SELECTOR).length,
    textLength: (node.textContent || "").length,
    containsCount: candidates.filter(
      (other) => other !== node && node.contains(other)
    ).length,
  }));

  scored.sort(
    (a, b) =>
      b.bodyCount - a.bodyCount ||
      b.textLength - a.textLength ||
      b.containsCount - a.containsCount
  );

  return scored[0]?.node ?? null;
}

function collectMessageSnippets(
  scope: HTMLElement,
  excludeElement?: HTMLElement | null
): MessageSnippet[] {
  const gather = (selector: string): HTMLElement[] => {
    const rawNodes = Array.from(
      scope.querySelectorAll<HTMLElement>(selector)
    ).filter((node) => !isExcludedMessageNode(node, excludeElement));
    const nodeSet = new Set(rawNodes);
    // Prefer the innermost body so a wrapper and its child are not counted twice.
    return rawNodes.filter(
      (node) =>
        !Array.from(nodeSet).some(
          (other) => other !== node && node.contains(other)
        )
    );
  };

  let nodes = gather(MESSAGE_BODY_SELECTOR);
  if (nodes.length === 0) nodes = gather(MESSAGE_PARAGRAPH_SELECTOR);
  if (nodes.length === 0) nodes = gather("[data-testid*='message']");

  const grouped = new Map<
    HTMLElement,
    { body: HTMLElement; texts: string[] }
  >();

  for (const node of nodes) {
    const text = cleanMessageBodyText(getEditableText(node));
    if (!text) continue;
    const row = messageRowFor(node, scope);
    const existing = grouped.get(row);
    if (existing) existing.texts.push(text);
    else grouped.set(row, { body: node, texts: [text] });
  }

  const snippets: MessageSnippet[] = [];
  for (const [row, group] of grouped) {
    const text = group.texts.join(" ").replace(/\s+/g, " ").trim();
    if (!text) continue;
    snippets.push({
      element: row,
      text,
      outgoing: detectOutgoingMessage(row, group.body, scope),
    });
  }

  return snippets;
}

/** Sorts by visual top (oldest first) when positions are available. */
function orderMessageSnippets(snippets: MessageSnippet[]): MessageSnippet[] {
  if (snippets.length < 2) return snippets;

  const measured = snippets.map((snippet) => {
    let top = 0;
    try {
      top = snippet.element.getBoundingClientRect().top;
    } catch {
      top = 0;
    }
    return { snippet, top };
  });

  const distinctTops = new Set(measured.map((entry) => Math.round(entry.top)));
  if (distinctTops.size < 2) return snippets;

  return [...measured]
    .sort((a, b) => a.top - b.top)
    .map((entry) => entry.snippet);
}

/** Builds a newest-focused transcript of the last messages. */
function buildMessageTranscript(
  snippets: MessageSnippet[],
  recipientName?: string
): string {
  const maxMessages = 8;
  const maxChars = 2000;
  const lines: string[] = [];
  let total = 0;

  for (
    let index = snippets.length - 1;
    index >= 0 && lines.length < maxMessages;
    index--
  ) {
    const snippet = snippets[index];
    const speaker =
      snippet.outgoing === true
        ? "You"
        : snippet.outgoing === false
        ? recipientName || "Them"
        : "";
    const line = speaker ? `${speaker}: ${snippet.text}` : snippet.text;

    if (lines.length > 0 && total + line.length + 1 > maxChars) break;
    lines.unshift(line);
    total += line.length + 1;
  }

  return lines.join("\n");
}

/** Last-resort readable text from a conversation pane, keeping the newest end. */
function fallbackThreadText(
  scope: HTMLElement,
  excludeElement: HTMLElement | null | undefined,
  recipientName?: string
): string {
  const excludedText = excludeElement
    ? cleanupText(getEditableText(excludeElement))
    : "";
  const nameLower = recipientName?.toLowerCase();
  const rawLines = cleanupMultilineText(getEditableText(scope)).split("\n");
  const lines: string[] = [];

  for (const rawLine of rawLines) {
    const line = cleanupText(rawLine);
    if (!line) continue;
    if (MESSAGE_FALLBACK_UI_LINE.test(line)) continue;
    if (excludedText && line === excludedText) continue;
    if (nameLower && line.toLowerCase() === nameLower) continue;
    lines.push(line);
  }

  let text = lines.join("\n");
  const maxChars = 1500;
  if (text.length > maxChars) {
    const tail = text.slice(-maxChars);
    const firstLineBreak = tail.indexOf("\n");
    text = firstLineBreak >= 0 ? tail.slice(firstLineBreak + 1) : tail;
  }

  return text.trim();
}

/**
 * Reads the messages, the recipient's name and their profile link from one
 * conversation window/root. Kept separate from the composer so the trigger
 * works even when LinkedIn has not rendered or focused the message box.
 */
function readMessageThreadContext(
  root: HTMLElement,
  excludeElement?: HTMLElement | null
): MessageThreadContext {
  const nameSelectors = [
    ".msg-overlay-bubble-header__title",
    ".msg-thread__link-to-profile .artdeco-entity-lockup__title",
    ".msg-entity-lockup__entity-title",
    ".artdeco-entity-lockup__title",
    "[class*='msg-overlay-bubble-header'] h2",
    "[class*='msg-conversations-container__title']",
    "[class*='msg-thread__link-to-profile']",
    "[class*='participant-names']",
    "[class*='participant'] [class*='name']",
    "[class*='msg-conversation-listitem'] h2",
    "[class*='msg-conversation-listitem'] h3",
    "[class*='convo-item'] h2",
    "[class*='convo-item'] h3",
    "[class*='entity-lockup__title']",
  ];
  let recipientName: string | undefined;
  let recipientAnchor: HTMLAnchorElement | null = null;

  for (const selector of nameSelectors) {
    const node = root.querySelector<HTMLElement>(selector);
    const name = cleanMentionName(
      cleanText(node ? getEditableText(node) : "", 120)
    );
    if (name) {
      recipientName = name;
      recipientAnchor =
        node?.closest<HTMLAnchorElement>("a[href*='/in/']") ||
        node?.querySelector<HTMLAnchorElement>("a[href*='/in/']") ||
        null;
      break;
    }
  }

  // The header may carry the profile link separately from the title node.
  const header = root.querySelector<HTMLElement>(
    "[class*='msg-overlay-bubble-header'], [class*='msg-thread__link-to-profile'], [class*='msg-entity-lockup'], [class*='thread-header'], [class*='conversation-header'], [class*='chat-header'], header"
  );
  if (!recipientAnchor) {
    recipientAnchor =
      header?.querySelector<HTMLAnchorElement>("a[href*='/in/']") || null;
  }

  // Restyled headers may not use any of the class names above. Read the first
  // heading / name label in the header block.
  if (!recipientName && header) {
    const headingNodes = Array.from(
      header.querySelectorAll<HTMLElement>(
        "h1, h2, h3, h4, strong, [class*='title'], [class*='name']"
      )
    ).slice(0, 8);
    for (const headingNode of headingNodes) {
      const raw = headingNode.textContent || headingNode.getAttribute("aria-label") || "";
      const headingName = cleanMentionName(cleanText(raw, 120));
      if (headingName) {
        recipientName = headingName;
        if (!recipientAnchor) {
          recipientAnchor =
            headingNode.closest<HTMLAnchorElement>("a[href*='/in/']") ||
            headingNode.querySelector<HTMLAnchorElement>("a[href*='/in/']") ||
            null;
        }
        break;
      }
    }

    if (!recipientName) {
      const imageAlt = header
        .querySelector<HTMLImageElement>("img[alt]")
        ?.getAttribute("alt");
      const altName = cleanMentionName(cleanText(imageAlt || "", 120));
      if (altName) {
        recipientName = altName;
        if (!recipientAnchor) {
          recipientAnchor =
            header.querySelector<HTMLAnchorElement>("a[href*='/in/']") || null;
        }
      }
    }
  }

  // The header may be rendered outside the thread block. The first profile
  // link in the thread is still the person being answered.
  if (!recipientName) {
    const anchor =
      recipientAnchor || root.querySelector<HTMLAnchorElement>("a[href*='/in/']");
    recipientAnchor = anchor;
    recipientName = cleanMentionName(
      cleanText(
        anchor?.textContent ||
          anchor?.querySelector("img")?.getAttribute("alt") ||
          "",
        120
      )
    );
  }

  // If the name came from the header copy but not from a link, find the profile
  // link on the same person so the @username form is available too.
  if (recipientName && !recipientAnchor) {
    const lowerName = recipientName.toLowerCase();
    for (const anchor of Array.from(
      root.querySelectorAll<HTMLAnchorElement>("a[href*='/in/']")
    )) {
      const anchorName = cleanMentionName(
        cleanText(
          anchor.textContent || anchor.querySelector("img")?.getAttribute("alt") || "",
          120
        )
      );
      if (!anchorName) continue;
      const lowerAnchor = anchorName.toLowerCase();
      if (
        lowerAnchor === lowerName ||
        lowerAnchor.includes(lowerName) ||
        lowerName.includes(lowerAnchor)
      ) {
        recipientAnchor = anchor;
        break;
      }
    }
  }

  // A restyled layout may expose the name only in the active conversation row.
  if (!recipientName) {
    const activeItem = document.querySelector<HTMLElement>(
      "[class*='convo-item-link--active'], [class*='convo-item'][class*='active'], [class*='conversation-card'][class*='active'], [aria-current='true']"
    );

    if (
      activeItem &&
      activeItem.closest("[class*='msg-'], [class*='conversation']")
    ) {
      const nameNode = activeItem.querySelector<HTMLElement>(
        "[class*='participant-names'], [class*='title'], [class*='name'], h2, h3"
      );
      const raw = cleanMentionName(
        cleanText(getEditableText(nameNode || activeItem), 140)
      );
      recipientName = raw ? raw.split(/\s+\d{1,2}:\d{2}/)[0].trim() : undefined;
    }
  }

  // Last resort: some layouts put the conversation partner in the tab title.
  if (!recipientName) {
    const title = (document.title || "")
      .split("|")[0]
      .replace(/^\(\d+\)\s*/, "")
      .trim();

    if (
      title &&
      title.length <= 80 &&
      !/messaging|linkedin|feed|notifications|jobs|network/i.test(title)
    ) {
      recipientName = cleanMentionName(title);
    }
  }

  const listScope = findMessageListScope(root, excludeElement);
  let snippets = listScope
    ? collectMessageSnippets(listScope, excludeElement)
    : [];
  if (snippets.length === 0) {
    snippets = collectMessageSnippets(root, excludeElement);
  }

  let contextText = "";
  if (snippets.length > 0) {
    contextText = buildMessageTranscript(
      orderMessageSnippets(snippets),
      recipientName
    );
  }

  // Last resort: read the conversation pane itself, but keep its newest end
  // (the latest message) instead of the first 1500 characters of old history.
  if (!contextText) {
    contextText = fallbackThreadText(
      listScope || root,
      excludeElement,
      recipientName
    );
  }

  console.log(
    `[Composers] Conversation context: ${snippets.length} message(s), ${
      contextText.length
    } chars${snippets.length > 0 ? "" : " (fallback)"}`
  );

  const username = usernameFromProfileUrl(
    recipientAnchor?.getAttribute("href")
  );
  const mention: MentionTarget | undefined =
    recipientName || username
      ? { name: recipientName, username }
      : undefined;

  return { contextText, recipientName, mention };
}

/**
 * Pulls the conversation text out of a messaging thread.
 */
function extractMessageThread(
  element: HTMLElement,
  rootOverride?: HTMLElement
): MessageThreadContext {
  let root =
    rootOverride ||
    element.closest<HTMLElement>(
      "[class*='msg-overlay-conversation-bubble'], .msg-thread, [class*='msg-thread'], [class*='msg-conversations-container__convo-item'], [class*='msg-conversation'], [class*='msg-s-message-list'], [class*='message-thread']"
    ) ||
    element.closest<HTMLElement>("[class*='msg-form']")?.parentElement ||
    element.parentElement;

  if (!root) return { contextText: "" };

  // A completely restyled chat form may sit in a wrapper with no message
  // classes. Climb a few levels until a block with message-like children is
  // found, so the reply is still grounded in the conversation.
  if (!rootOverride && (root.textContent || "").trim().length < 40) {
    let node = root.parentElement;
    for (let level = 0; level < 5 && node && node !== document.body; level++) {
      const messageLike = node.querySelectorAll(
        "[class*='message'], [class*='event-listitem'], [class*='bubble'], [class*='thread']"
      ).length;

      if (messageLike > 0) {
        root = node;
        break;
      }

      node = node.parentElement;
    }
  }

  return readMessageThreadContext(root, rootOverride ? null : element);
}

/**
 * Context for a whole conversation window: reads the message history and the
 * recipient without needing the message composer to be found or focused.
 */
export function getMessageWindowContext(root: HTMLElement): ComposerContext {
  // Narrow a broad page container down to the actual conversation window.
  const scope = resolveMessageWindowRoot(root) || root;
  const composer = findMessageComposerInScope(scope);
  const { contextText, recipientName, mention: threadMention } =
    readMessageThreadContext(scope, composer?.element ?? null);
  const draft = composer
    ? cleanText(getEditableText(composer.element), 1500)
    : "";
  const selection = contextText ? "" : getSelectionText(1500);

  if (!contextText && !recipientName && !selection && !draft) {
    return {
      contextText: "",
      surface: "message",
      mode: "compose",
      error:
        "Could not read any messages in this conversation window. Open a conversation and try again.",
    };
  }

  const mention =
    threadMention || (recipientName ? { name: recipientName } : undefined);

  return {
    contextText: contextText || selection || draft,
    surface: "message",
    mode: contextText || draft ? "reply" : "compose",
    authorName: recipientName,
    recipientName,
    mention,
    draft: draft || undefined,
  };
}

/**
 * Pulls the profile details shown while writing a connection note.
 */
function extractInviteContext(element: HTMLElement): {
  contextText: string;
  recipientName?: string;
} {
  const scope: HTMLElement =
    element.closest<HTMLElement>(".artdeco-modal") ||
    element.closest<HTMLElement>("form") ||
    document.body;

  const nameSelectors = [
    ".send-invite__title",
    ".artdeco-modal__header h2",
    "h1.text-heading-xlarge",
    ".pv-text-details__left-panel h1",
  ];
  const headlineSelectors = [
    ".send-invite__subtitle",
    ".artdeco-modal__header h3",
    ".text-body-medium.break-words",
    ".pv-text-details__left-panel .text-body-medium",
  ];

  const firstMatch = (selectors: string[]): string => {
    for (const selector of selectors) {
      const node = scope.querySelector<HTMLElement>(selector);
      const text = cleanText(node ? getEditableText(node) : "", 200);
      if (text) return text;
    }
    return "";
  };

  const recipientName = firstMatch(nameSelectors);
  const headline = firstMatch(headlineSelectors);

  let contextText = cleanText(
    [recipientName, headline].filter(Boolean).join(" - "),
    400
  );

  // The specific selectors change between profile, search and "My Network"
  // surfaces, so fall back to the dialog copy: it always carries the name and
  // the "Add a note to your invitation" wording.
  if (!contextText) {
    contextText = cleanText(getEditableText(scope), 400);
  }

  return { contextText, recipientName: recipientName || undefined };
}

/**
 * Scraping the person a comment or message is addressed to.
 *
 * A mention needs a display name, a username, or both. LinkedIn exposes the
 * username inside `/in/<username>/` profile links, so the job is to pick the
 * *right* link: the post author for a comment, the thread header for a message.
 * The first `/in/` link on the page is usually a tagged person or a suggestion,
 * not the recipient, which is why the scope is narrowed before reading it.
 *
 * LinkedIn renames these classes often, and a composer it renamed is classified
 * as `generic` instead of `comment`. The resolver therefore does not trust the
 * surface alone: it looks for a post actor block and, if the class names have
 * changed, falls back to the profile link at the top of the post. That way a
 * renamed feed still gets a tagged reply.
 */

const PROFILE_LINK = "a[href*='/in/']";

/** Regions that never describe the person being replied to. */
const MENTION_EXCLUDED = [
  "[class*='global-nav']",
  "[class*='search']",
  "[class*='typeahead']",
  "[class*='onboarding']",
  ".ai-reply-modal-container",
];

/** Blocks that wrap the post author's name and photo. */
const ACTOR_SELECTORS = [
  ".update-components-actor",
  ".feed-shared-actor",
  "[class*='update-components-actor']",
  "[class*='feed-shared-actor']",
  ".artdeco-entity-lockup",
  "[class*='actor__container']",
  "[class*='actor']",
].join(", ");

/** Nodes that hold just the author's name, across LinkedIn generations. */
const AUTHOR_NAME_SELECTORS = [
  ...SELECTORS.authorName.split(",").map((selector) => selector.trim()),
  ".update-components-actor__name",
  ".update-components-actor__title span[aria-hidden='true']",
  ".feed-shared-actor__name",
  "[class*='actor__name']",
  "[class*='actor__title']",
  "[class*='entity-lockup__title']",
  ".artdeco-entity-lockup__title",
]
  .filter(Boolean)
  .join(", ");

function readNodeText(node: HTMLElement | null): string {
  return node ? node.innerText || node.textContent || "" : "";
}

function isExcludedRegion(node: Element): boolean {
  return MENTION_EXCLUDED.some((selector) => {
    try {
      return node.closest(selector) !== null;
    } catch {
      return false;
    }
  });
}

function profileAnchorIn(root: ParentNode | null): HTMLAnchorElement | null {
  if (!root) return null;

  const anchors = Array.from(
    root.querySelectorAll<HTMLAnchorElement>(PROFILE_LINK)
  );

  return anchors.find((anchor) => !isExcludedRegion(anchor)) || null;
}

/**
 * The profile the tab is showing, when it is a `/in/<username>` page. This is a
 * last resort for connection notes and restyled composers: on a profile page the
 * owner is the person being written to even if the dialog exposes no link.
 */
function pageProfileTarget(): MentionTarget | undefined {
  let href = "";
  try {
    href = window.location?.href || "";
  } catch {
    return undefined;
  }

  const username = usernameFromProfileUrl(href);
  if (!username) return undefined;

  const heading = document.querySelector<HTMLElement>(
    ".pv-text-details__left-panel h1, h1.text-heading-xlarge, .text-heading-xlarge, main h1"
  );

  const name =
    cleanMentionName(readNodeText(heading)) ||
    cleanMentionName((document.title || "").split("|")[0]);

  return { name, username };
}

/**
 * LinkedIn labels a post's control menu with its author ("Open control menu for
 * post by Priya Sharma") and profile links with "View Priya Sharma's profile".
 * Those labels survive CSS-module redesigns, which hashed class names do not, so
 * they are the most reliable author signal on the current feed.
 */
const AUTHOR_LABEL_SELECTOR =
  '[aria-label*="post by" i], [aria-label*="profile" i]';

const AUTHOR_LABEL_PATTERNS = [
  /\bpost by ([^,·|]+?)(?:\s*[·|]|$)/i,
  /\b(?:view|open|see) ([^']+)'s profile/i,
  /\bprofile of ([^,·|]+?)(?:\s*[·|]|$)/i,
  /\bprofile photo of ([^,·|]+?)(?:\s*[·|]|$)/i,
  /^([^']+)'s profile$/i,
];

function authorFromLabels(element: HTMLElement): MentionTarget | undefined {
  let node = element.parentElement;

  for (let level = 0; level < 14 && node && node !== document.body; level++) {
    const labelled = Array.from(
      node.querySelectorAll<HTMLElement>(AUTHOR_LABEL_SELECTOR)
    ).slice(0, 60);

    for (const candidate of labelled) {
      const label = candidate.getAttribute("aria-label") || "";

      for (const pattern of AUTHOR_LABEL_PATTERNS) {
        const name = cleanMentionName(pattern.exec(label)?.[1]);
        if (name) return { name };
      }
    }

    node = node.parentElement;
  }

  return undefined;
}

/**
 * The nearest ancestor that links to a profile, for feed layouts whose class
 * names we cannot recognise at all. Comment and reply sections are skipped so a
 * commenter's link is never mistaken for the author.
 */
function nearestProfileTarget(element: HTMLElement): MentionTarget | undefined {
  let node = element.parentElement;

  for (let level = 0; level < 14 && node && node !== document.body; level++) {
    const anchors = Array.from(
      node.querySelectorAll<HTMLAnchorElement>(PROFILE_LINK)
    ).filter(
      (anchor) =>
        !isExcludedRegion(anchor) &&
        !anchor.closest("[class*='comment'], [class*='reply']") &&
        isBeforeComposer(anchor, element)
    );

    for (const anchor of anchors) {
      const target = targetFrom(nameFromAnchor(anchor), anchor);
      if (target) return target;
    }

    node = node.parentElement;
  }

  return undefined;
}

/**
 * True when the link sits above the composer in the document, the way a post's
 * author header does. Commenter links below the box are not the person you are
 * replying to.
 */
function isBeforeComposer(
  anchor: HTMLElement,
  composer: HTMLElement
): boolean {
  try {
    if (typeof Node === "undefined") return true;
    return Boolean(
      composer.compareDocumentPosition(anchor) & Node.DOCUMENT_POSITION_PRECEDING
    );
  } catch {
    return true;
  }
}

/**
 * The name shown by a profile link. LinkedIn sometimes puts the name in the
 * link text, sometimes only in the photo's alt attribute.
 */
function nameFromAnchor(anchor: HTMLAnchorElement | null): string | undefined {
  if (!anchor) return undefined;

  const imageAlt = anchor
    .querySelector<HTMLImageElement>("img[alt]")
    ?.getAttribute("alt");

  return (
    cleanMentionName(readNodeText(anchor)) ||
    cleanMentionName(imageAlt) ||
    cleanMentionName(anchor.getAttribute("aria-label")) ||
    cleanMentionName(anchor.getAttribute("title"))
  );
}

/** First plausible display name found inside a block. */
function nameIn(scope: ParentNode | null): string | undefined {
  if (!scope) return undefined;

  const nodes = Array.from(
    scope.querySelectorAll<HTMLElement>(AUTHOR_NAME_SELECTORS)
  );

  for (const node of nodes) {
    const name = cleanMentionName(readNodeText(node));
    if (name) return name;
  }

  return undefined;
}

function targetFrom(
  name: string | undefined,
  anchor: HTMLAnchorElement | null
): MentionTarget | undefined {
  const username = usernameFromProfileUrl(anchor?.getAttribute("href"));
  if (!name && !username) return undefined;
  return { name: name || nameFromAnchor(anchor), username };
}

/** The author of the post a comment is being written on. */
function postMentionTarget(element: HTMLElement): MentionTarget | undefined {
  const post = element.closest<HTMLElement>(SELECTORS.postContainer);
  if (!post) return undefined;

  const actor = post.querySelector<HTMLElement>(ACTOR_SELECTORS);
  if (actor) {
    const nameNode = actor.querySelector<HTMLElement>(AUTHOR_NAME_SELECTORS);
    const anchor =
      nameNode?.closest<HTMLAnchorElement>(PROFILE_LINK) ||
      profileAnchorIn(actor);

    const target = targetFrom(
      cleanMentionName(readNodeText(nameNode)) || nameIn(actor),
      anchor
    );
    if (target) return target;
  }

  // Class names changed beyond recognition: the first profile link inside the
  // post (outside comments) is the author far more often than not.
  const anchors = Array.from(
    post.querySelectorAll<HTMLAnchorElement>(PROFILE_LINK)
  ).filter(
    (anchor) =>
      !isExcludedRegion(anchor) &&
      !anchor.closest("[class*='comment'], [class*='reply']")
  );

  for (const anchor of anchors) {
    const target = targetFrom(nameFromAnchor(anchor), anchor);
    if (target) return target;
  }

  return undefined;
}

/** The person at the other end of the open conversation. */
function messageMentionTarget(element: HTMLElement): MentionTarget | undefined {
  let thread =
    element.closest<HTMLElement>(
      "[class*='msg-overlay-conversation-bubble'], .msg-thread, [class*='msg-thread'], [class*='msg-conversation'], [class*='msg-s-message-list'], [class*='message-thread']"
    ) || element.closest<HTMLElement>("[class*='msg-form']")?.parentElement;

  // A restyled chat may have no msg-* classes at all. Walk up to the nearest
  // block that links to a profile so the sender can still be tagged.
  if (!thread) {
    let node = element.parentElement;
    for (let level = 0; level < 6 && node && node !== document.body; level++) {
      if (node.querySelector("a[href*='/in/']")) {
        thread = node;
        break;
      }
      node = node.parentElement;
    }
  }

  if (!thread) return undefined;

  // The header names the recipient; the message list is full of senders.
  const header =
    thread.querySelector<HTMLElement>(
      "[class*='msg-overlay-bubble-header'], [class*='msg-thread__link-to-profile'], [class*='msg-entity-lockup'], [class*='msg-conversations-container__title']"
    ) || thread;

  const nameNode = header.querySelector<HTMLElement>(
    "[class*='msg-overlay-bubble-header__title'], .msg-entity-lockup__entity-title, .artdeco-entity-lockup__title, [class*='msg-thread__link-to-profile'] h2, h2, h3"
  );

  const anchor =
    nameNode?.closest<HTMLAnchorElement>(PROFILE_LINK) ||
    profileAnchorIn(header);

  return targetFrom(
    cleanMentionName(readNodeText(nameNode)) || nameIn(header),
    anchor
  );
}

/** The person named in a connection-note or greeting dialog. */
function dialogMentionTarget(element: HTMLElement): MentionTarget | undefined {
  const dialog =
    element.closest<HTMLElement>(".artdeco-modal, [role='dialog']") ||
    element.closest<HTMLElement>("form");
  if (!dialog) return undefined;

  const nameNode = dialog.querySelector<HTMLElement>(
    ".send-invite__title, [class*='send-invite__title'], .pv-text-details__left-panel h1, .artdeco-modal__header h2, .artdeco-modal__header h3"
  );

  const anchor =
    nameNode?.closest<HTMLAnchorElement>(PROFILE_LINK) ||
    profileAnchorIn(dialog);

  return targetFrom(
    cleanMentionName(readNodeText(nameNode)) || nameIn(dialog),
    anchor
  );
}

/**
 * What the scraper saw. Logged when no recipient could be resolved, so a
 * missing tag can be reported without opening DevTools on the element.
 */
function mentionDiagnostics(element: HTMLElement): Record<string, unknown> {
  try {
    const profileLinks = Array.from(
      document.querySelectorAll<HTMLAnchorElement>(PROFILE_LINK)
    );

    // The composer's own ancestry: the fastest way to see which container
    // LinkedIn actually rendered when none of our selectors match.
    const ancestors: string[] = [];
    let node: HTMLElement | null = element;
    for (let level = 0; level < 8 && node; level++) {
      const classes = (node.getAttribute("class") || "")
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 3)
        .join(".");
      const testId = node.getAttribute("data-testid");
      const role = node.getAttribute("role");
      const attributes = [
        testId ? `data-testid=${testId}` : "",
        role ? `role=${role}` : "",
      ]
        .filter(Boolean)
        .join(",");

      ancestors.push(
        `${node.tagName.toLowerCase()}${classes ? `.${classes}` : ""}${
          attributes ? `[${attributes}]` : ""
        }`
      );
      node = node.parentElement;
    }

    // Accessible labels near the composer, so a failed lookup shows whether the
    // author was named at all (e.g. "Open control menu for post by …").
    const nearbyLabels: string[] = [];
    let labelledNode: HTMLElement | null = element.parentElement;
    for (let level = 0; level < 8 && labelledNode; level++) {
      for (const labelled of Array.from(
        labelledNode.querySelectorAll<HTMLElement>("[aria-label]")
      ).slice(0, 80)) {
        const label = labelled.getAttribute("aria-label") || "";
        if (label && !nearbyLabels.includes(label)) nearbyLabels.push(label);
        if (nearbyLabels.length >= 12) break;
      }
      if (nearbyLabels.length >= 12) break;
      labelledNode = labelledNode.parentElement;
    }

    return {
      page: window.location?.href || "",
      title: document.title,
      composerClasses: element.getAttribute("class") || "",
      inPost: Boolean(element.closest(SELECTORS.postContainer)),
      inMessageThread: Boolean(element.closest("[class*='msg-']")),
      inDialog: Boolean(element.closest(".artdeco-modal, [role='dialog']")),
      profileLinks: profileLinks.length,
      ancestors,
      nearbyLabels,
      // The links we could have used, in page order - enough to see whether the
      // page exposes the person at all, or the name was rejected as a headline.
      firstProfileLinks: profileLinks.slice(0, 5).map(
        (anchor) =>
          `${(anchor.textContent || "").replace(/\s+/g, " ").trim().slice(0, 40)} -> ${
            anchor.getAttribute("href") || ""
          }`
      ),
    };
  } catch {
    return {};
  }
}

/** Logs what the scraper saw, so a missing tag is diagnosable from the console. */
function reportMention(
  target: MentionTarget | undefined,
  surface: ComposerSurface,
  element: HTMLElement
): MentionTarget | undefined {
  if (target) {
    console.log(
      `[Composers] Mention target for ${surface}: ${target.name || "(no name)"}${
        target.username ? ` (/${target.username})` : ""
      }`
    );
  } else {
    console.log(
      `[Composers] No mention target found for this ${surface} composer: ${JSON.stringify(
        mentionDiagnostics(element)
      )}`
    );
  }

  return target;
}

/**
 * Resolves the person to tag for a composer, or undefined when the surface does
 * not support mentions or the page does not name the recipient clearly enough.
 */
export function findMentionTarget(
  element: HTMLElement,
  surface: ComposerSurface
): MentionTarget | undefined {
  if (!surfaceSupportsMention(surface)) return undefined;

  try {
    if (surface === "invite" || surface === "greeting") {
      const fromDialog = dialogMentionTarget(element);
      if (fromDialog) return reportMention(fromDialog, surface, element);

      const fromPage = pageProfileTarget();
      if (fromPage) return reportMention(fromPage, surface, element);

      return reportMention(undefined, surface, element);
    }

    // Works for a message today and still works if LinkedIn renames the
    // composer and it is classified as a comment or generic box.
    const fromThread = messageMentionTarget(element);
    if (fromThread) return reportMention(fromThread, surface, element);

    const fromPost = postMentionTarget(element);
    if (fromPost) return reportMention(fromPost, surface, element);

    // A connection-note or greeting dialog that LinkedIn restyled enough to be
    // classified as generic still names the person in its header.
    if (surface === "generic") {
      const fromDialog = dialogMentionTarget(element);
      if (fromDialog) return reportMention(fromDialog, surface, element);
    }

    // Accessible labels ("post by …", "View …'s profile") survive redesigns and
    // are the strongest author signal on the hashed-class feed.
    const fromLabels = authorFromLabels(element);
    if (fromLabels) return reportMention(fromLabels, surface, element);

    // Feed layouts whose class names we cannot recognise: the nearest ancestor
    // that links to a profile is usually the author. Message threads are
    // excluded here - their link list is full of senders.
    if (surface !== "message") {
      const fromNearest = nearestProfileTarget(element);
      if (fromNearest) return reportMention(fromNearest, surface, element);
    }

    if (surface !== "message") {
      const fromPage = pageProfileTarget();
      if (fromPage) return reportMention(fromPage, surface, element);
    }

    return reportMention(undefined, surface, element);
  } catch (error) {
    console.warn("[Composers] Could not resolve the mention target:", error);
    return undefined;
  }
}

/**
 * Gathers the context needed to generate a good reply for a composer.
 */
export function getComposerContext(composer: ComposerInfo): ComposerContext {
  const { element, container, surface } = composer;
  const draft = cleanText(getEditableText(element), 1500);

  if (surface === "invite") {
    const { contextText, recipientName } = extractInviteContext(element);
    const fallback = contextText || draft || getSelectionText(600);
    if (!fallback) {
      return {
        contextText: "",
        surface,
        mode: "compose",
        error:
          "Could not read this profile or dialog. Select the person's name and headline, then generate again.",
      };
    }
    return {
      contextText: fallback,
      surface,
      mode: "compose",
      recipientName,
      mention:
        findMentionTarget(element, surface) ||
        (recipientName ? { name: recipientName } : undefined),
      draft: draft || undefined,
    };
  }

  if (surface === "message") {
    const {
      contextText,
      recipientName,
      mention: threadMention,
    } = extractMessageThread(element);
    const selection = contextText ? "" : getSelectionText(1500);

    if (!contextText && !recipientName && !selection && !draft) {
      return {
        contextText: "",
        surface,
        mode: "compose",
        error:
          "Could not read this conversation. Open the thread (or select the message you are replying to) and try again.",
      };
    }

    const resolvedMention =
      findMentionTarget(element, surface) || threadMention;
    return {
      contextText: contextText || selection || draft,
      surface,
      mode: contextText || draft ? "reply" : "compose",
      authorName: recipientName,
      recipientName,
      // The header name still gives us a usable mention when the profile link
      // that carries the username is missing.
      mention:
        resolvedMention || (recipientName ? { name: recipientName } : undefined),
      draft: draft || undefined,
    };
  }

  if (surface === "post") {
    if (!draft) {
      return {
        contextText: "",
        surface,
        mode: "compose",
        error:
          "Type a topic or a few notes in the post box, then generate a draft.",
      };
    }
    return { contextText: draft, surface, mode: "compose", draft };
  }

  if (surface === "greeting") {
    // Birthdays, work anniversaries, new jobs, education updates: the occasion
    // and the person's name live in the surrounding card/dialog copy.
    const scope =
      element.closest<HTMLElement>(
        ".artdeco-modal, [role='dialog'], [class*='catch-up'], [class*='congrat']"
      ) || container;
    const contextText = cleanText(getEditableText(scope), 600) || draft;
    const fallback = contextText || getSelectionText(600);
    const mention =
      findMentionTarget(element, surface) ||
      (element.closest("[class*='msg-']")
        ? findMentionTarget(element, "message")
        : undefined);
    const recipientName =
      mention?.name || extractMessageThread(element).recipientName;

    return {
      contextText: fallback,
      surface,
      mode: "compose",
      // Greetings address the person by name in the sentence, not with an
      // @mention, so the name is carried separately to the service worker.
      authorName: recipientName,
      recipientName,
      mention,
      draft: draft || undefined,
      error: fallback
        ? undefined
        : "Could not read the card. Select the card text, then generate again.",
    };
  }

  if (surface === "comment") {
    const postData = extractPostData(element);
    const selection = getSelectionText();

    // Order: the post itself, then whatever the user selected, then a prose
    // block found by walking up from the comment box. UI chrome is rejected
    // rather than sent to the model.
    const discovered = postData.postText
      ? { text: postData.postText, source: "post container" }
      : findPostText(element);

    const nearby = discovered.text
      ? discovered.text
      : collectNearbyText(element, 40);

    const contextText =
      (looksLikeContent(nearby) ? nearby : "") ||
      (looksLikeContent(selection) ? selection : "");

    console.log(
      `[Composers] Comment context: ${contextText.length} chars (source: ${
        discovered.text
          ? discovered.source
          : nearby === contextText
          ? "nearby block"
          : contextText
          ? "page selection"
          : "none"
      })`
    );

    return {
      contextText,
      surface,
      mode: "reply",
      authorName: postData.authorName ? cleanText(postData.authorName, 120) : undefined,
      // The author is the person a comment is addressed to; fall back to the
      // scraped display name when the profile URL is not in the actor block.
      mention:
        findMentionTarget(element, surface) ||
        (postData.authorName ? { name: postData.authorName } : undefined),
      draft: draft || undefined,
      error: contextText
        ? undefined
        : "Could not read the post text. Select the text of the post (or the comment you are replying to), then press Alt+G.",
    };
  }

  // Generic surface: prefer whatever the user already typed, then the nearest
  // block with real text, then whatever they selected on the page.
  const selection = getSelectionText();
  const surrounding = collectNearbyText(element);
  const contextText =
    draft || (selection.length >= 20 ? selection : "") || surrounding;

  console.log(
    `[Composers] Generic composer context - draft: ${draft.length}, selection: ${selection.length}, nearby: ${surrounding.length}`
  );

  return {
    contextText,
    surface: "generic",
    mode: draft ? "compose" : "reply",
    // A generic box is often a comment composer LinkedIn renamed. If the post
    // author can be read, tag them.
    mention: findMentionTarget(element, "generic"),
    draft: draft || undefined,
    error: contextText
      ? undefined
      : "Could not read any text near this box. Select the text you want answered, or type a few words, then generate again.",
  };
}

/**
 * Inserts generated text into any supported composer.
 */
export async function insertTextIntoComposer(
  element: HTMLElement,
  text: string,
  useTypingSimulation: boolean
): Promise<boolean> {
  try {
    if (
      element instanceof HTMLTextAreaElement ||
      element instanceof HTMLInputElement
    ) {
      return insertTextIntoFormControl(element, text);
    }

    return await insertIntoContentEditable(element, text, {
      minDelay: 8,
      maxDelay: 22,
      initialDelay: 120,
      maxDuration: 4000,
      simulate: useTypingSimulation,
    });
  } catch (error) {
    console.error("[Composers] Error inserting text:", error);
    return false;
  }
}

/**
 * Checks whether the assistant already injected a button for this composer.
 */
export function hasButtonInjected(container: HTMLElement): boolean {
  // The floating quick button lives on <body>, so it must not count as an
  // already-injected button for whatever page section we are inspecting.
  return container.querySelector(".ai-reply-btn:not(.ai-reply-float-btn)") !== null;
}
