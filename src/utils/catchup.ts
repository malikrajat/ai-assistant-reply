/**
 * "Catch up" card support.
 *
 * LinkedIn's My Network → Catch up page renders one card per birthday, work
 * anniversary, job change or education update. Each card has its own action
 * button ("Say happy birthday", "Say congrats") which opens either the
 * messaging overlay or a small server-driven dialog with a prefilled message.
 *
 * This module finds those cards, reads the person and occasion, and performs
 * the slow, human-paced hand-off into LinkedIn's own composer. It never sends
 * anything: the content script calls `typeWishDraft` after the user approves
 * Insert, and the user presses Send themselves.
 */

import { cleanMentionName, firstNameOf } from "./mentions.js";
import { cleanupText } from "./text.js";
import {
  clearEditable,
  humanClick,
  humanPause,
  isEditableVisible,
  readEditableText,
  sleep,
  typeLikeHuman,
  waitForCondition,
} from "./human.js";

export type CatchupEventType =
  | "birthday"
  | "work-anniversary"
  | "job-change"
  | "education"
  | "unknown";

export interface CatchupCard {
  /** The whole card, used for scrolling and the "Message sent" state. */
  element: HTMLElement;
  /** LinkedIn's own primary button, which opens the composer. */
  actionButton: HTMLElement;
  name: string;
  firstName: string;
  profileUrl?: string;
  event: CatchupEventType;
  /** A human-readable line such as "Completed 4 years at Wipro". */
  summary: string;
  years?: number;
  company?: string;
  likeButton?: HTMLElement;
  postUrl?: string;
  messageSent: boolean;
}

export interface OpenWishComposer {
  editor: HTMLElement;
  /**
   * Discovered when the composer opens, but allowed to be null: some LinkedIn
   * dialogs only render/enable Send after text has been entered. It is looked
   * up again after typing.
   */
  sendButton: HTMLElement | null;
  container: HTMLElement;
  name: string;
}

const ACTION_LABEL =
  /^(?:say\s+)?(?:happy\s+birthday|congrats|congratulate|wish(?:\s+(?:him|her|them))?)\b/i;

const EVENT_HINT =
  /birthday|work anniversary|anniversary|years?\s+(?:at|with)|new position|new role|new job|promotion|promoted|graduat|education|school|university|college/i;

const GREETING_IGNORE =
  /^(?:message sent|sent|say happy birthday|say congrats|congratulate|like|comment|reply|send|view|open|more|follow|connect)\b/i;

const COMPOSER_SELECTOR = [
  ".msg-form__contenteditable[contenteditable='true']",
  "div[role='textbox'][contenteditable='true'][aria-label*='message' i]",
  ".msg-overlay-conversation-bubble [contenteditable='true']",
  "dialog[open] textarea",
  "[data-sdui-screen] textarea",
  ".artdeco-modal textarea",
  "textarea[aria-label*='message' i]",
  "textarea[placeholder*='message' i]",
  "textarea",
].join(", ");

const COMPOSER_SCOPE = [
  ".msg-overlay-conversation-bubble",
  "[class*='msg-overlay-conversation']",
  "[class*='msg-thread']",
  "dialog[open]",
  "[data-sdui-screen]",
  ".artdeco-modal",
].join(", ");

/** Only the My Network → Catch up page gets the extra card buttons. */
export function isCatchupPage(): boolean {
  try {
    return /\/mynetwork\/catch-up(?:\/|$)/i.test(window.location.pathname);
  } catch {
    return false;
  }
}

function normalizeLabel(value: string | null | undefined): string {
  return (value || "").replace(/\s+/g, " ").trim();
}

function eventLabel(event: CatchupEventType): string {
  switch (event) {
    case "birthday":
      return "birthday";
    case "work-anniversary":
      return "work anniversary";
    case "job-change":
      return "job change";
    case "education":
      return "education milestone";
    default:
      return "milestone";
  }
}

function containsName(text: string, name: string): boolean {
  const normalizedText = normalizeLabel(text).toLowerCase();
  const normalizedName = normalizeLabel(name).toLowerCase();
  if (!normalizedText || !normalizedName) return false;

  const tokens = normalizedName.split(/\s+/).filter((token) => token.length >= 2);
  if (tokens.length === 0) return normalizedText.includes(normalizedName);

  // LinkedIn sometimes shortens the header to a first name, sometimes keeps
  // the full name. Requiring every token avoids accepting a conversation with
  // a different person who happens to share one name.
  return tokens.every((token) => normalizedText.includes(token));
}

function actionLabel(element: HTMLElement): string {
  return normalizeLabel(
    element.getAttribute("aria-label") || element.textContent || ""
  );
}

export function isNativeAction(element: HTMLElement): boolean {
  if (!element.matches("button, a, [role='button']")) return false;
  if (element.closest(".ai-reply-btn, .ai-reply-modal-container")) return false;
  if (!isEditableVisible(element)) return false;
  return ACTION_LABEL.test(actionLabel(element));
}

function countNativeActions(root: HTMLElement): number {
  return Array.from(
    root.querySelectorAll<HTMLElement>("button, a, [role='button']")
  ).filter(isNativeAction).length;
}

/**
 * Climbs from a card action to the smallest ancestor that has the person's
 * profile link and the event copy. LinkedIn hashes class names, so this is
 * intentionally structural rather than selector-specific.
 */
function findCardRoot(button: HTMLElement): HTMLElement | null {
  let node = button.parentElement;
  let withProfile: HTMLElement | null = null;

  for (let depth = 0; depth < 9 && node && node !== document.body; depth++) {
    const text = cleanupText(node.innerText || node.textContent || "");
    const hasProfile = Boolean(node.querySelector("a[href*='/in/']"));
    const actions = countNativeActions(node);

    if (hasProfile && text.length >= 10 && text.length <= 900 && actions <= 1) {
      if (!withProfile) withProfile = node;
      if (EVENT_HINT.test(text)) return node;
    }

    node = node.parentElement;
  }

  return withProfile || button.parentElement;
}

function cleanNameCandidate(value: string | null | undefined): string | undefined {
  if (!value) return undefined;

  const cleaned = value
    .replace(/\s*(?:'s|’s)?\s*(?:profile (?:picture|photo)|avatar).*$/i, "")
    .replace(/^(?:view|open|see)\s+/i, "")
    .replace(/['’]s\s+profile.*$/i, "")
    .replace(/\s*(?:'s|’s)\s+(?:profile|birthday|work anniversary).*$/i, "")
    .trim();

  return cleanMentionName(cleaned);
}

function findName(root: HTMLElement, text: string): string | undefined {
  const anchors = Array.from(
    root.querySelectorAll<HTMLAnchorElement>("a[href*='/in/']")
  ).filter(
    (anchor) =>
      !anchor.closest(".ai-reply-btn, .ai-reply-modal-container") &&
      !anchor.closest("[class*='comment'], [class*='reply']")
  );

  for (const anchor of anchors) {
    const candidates = [
      anchor.querySelector<HTMLImageElement>("img[alt]")?.getAttribute("alt"),
      anchor.querySelector<HTMLElement>("[aria-hidden='true']")?.textContent,
      anchor.textContent,
      anchor.getAttribute("aria-label"),
      anchor.getAttribute("title"),
    ];

    for (const candidate of candidates) {
      const name = cleanNameCandidate(candidate);
      if (name) return name;
    }
  }

  // Some redesigned cards put the name only in the event sentence.
  const possessive =
    /(?:celebrate|celebrating|celebrated|wish(?:ing)?)\s+([A-Z][\p{L}'’.-]+(?:\s+[A-Z][\p{L}'’.-]+){0,4})['’]s\s+(?:birthday|work anniversary)/iu.exec(
      text
    );
  if (possessive) {
    const name = cleanNameCandidate(possessive[1]);
    if (name) return name;
  }

  const leading =
    /^([A-Z][\p{L}'’.-]+(?:\s+[A-Z][\p{L}'’.-]+){0,4})\s+(?:completed|celebrated|is celebrating|celebrates|started|joined)\b/imu.exec(
      text
    );
  if (leading) {
    const name = cleanNameCandidate(leading[1]);
    if (name) return name;
  }

  // Server-driven cards sometimes render the name in a heading with no link.
  const headings = Array.from(
    root.querySelectorAll<HTMLElement>(
      "h2, h3, h4, strong, [class*='name'], [class*='title']"
    )
  ).filter(
    (node) =>
      !node.closest(".ai-reply-btn, .ai-reply-modal-container") &&
      !node.closest("button, [role='button']")
  );

  for (const heading of headings) {
    const name = cleanNameCandidate(
      heading.innerText || heading.textContent || ""
    );
    if (name) return name;
  }

  return undefined;
}

function classifyEvent(text: string): CatchupEventType {
  if (/birthday/i.test(text)) return "birthday";
  if (
    /work anniversary|anniversary|\b\d+\s*(?:\+)?\s*years?\s+(?:at|with)\b|completed\s+\d+\s*years?/i.test(
      text
    )
  ) {
    return "work-anniversary";
  }
  if (
    /new position|new role|new job|started a new|joined\s+.{0,60}\s+as\b|promotion|promoted|new company/i.test(
      text
    )
  ) {
    return "job-change";
  }
  if (
    /education|school|university|college|graduat|degree|student|studying/i.test(text)
  ) {
    return "education";
  }
  return "unknown";
}

function findSummary(text: string, name: string): string {
  const rawLines = text
    .split(/\n+/)
    .map((line) => cleanupText(line))
    .filter(Boolean);

  const eventLine = rawLines.find(
    (line) =>
      EVENT_HINT.test(line) &&
      !GREETING_IGNORE.test(line) &&
      !new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i").test(
        line
      )
  );

  if (eventLine) return eventLine.slice(0, 240);

  const cleaned = cleanupText(text);
  const patterns = [
    /(?:completed|celebrating|celebrates?|marking)\s+\d+\s*(?:\+)?\s*years?\s+(?:at|with)\s+[^.!?]{2,100}/i,
    /(?:celebrate|celebrating|celebrated)\b[^.!?]{0,60}(?:birthday|anniversary)[^.!?]{0,80}/i,
    /(?:started|began|joined|promoted)\b[^.!?]{0,180}/i,
    /(?:graduat|education|school|university|college)\b[^.!?]{0,160}/i,
  ];

  for (const pattern of patterns) {
    const match = pattern.exec(cleaned);
    if (match) return match[0].trim().slice(0, 240);
  }

  return cleaned.slice(0, 240);
}

function cleanCompany(value: string | undefined): string | undefined {
  if (!value) return undefined;

  const cleaned = cleanupText(value)
    // Stop at the card's controls and reaction/comment counts.
    .replace(
      /\s*(?:say\s+(?:happy\s+birthday|congrats)|congratulate|like|comment|send|view|open|message sent|AI Wish)\b.*$/i,
      ""
    )
    .replace(/\s*[👍🎉🎂🎊].*$/u, "")
    .replace(/[.,!;:]+$/, "")
    .trim();

  return cleaned.slice(0, 80) || undefined;
}

function findYearsAndCompany(
  text: string
): { years?: number; company?: string } {
  const anniversary =
    /(?:completed|celebrating|celebrates?|marking)?\s*(\d+)\s*(?:\+)?\s*years?\s+(?:at|with)\s+([^.!?\n]{2,100})/i.exec(
      text
    );

  if (anniversary) {
    return {
      years: Number(anniversary[1]),
      company: cleanCompany(anniversary[2]),
    };
  }

  const job =
    /(?:new position|new role|new job|joined)\b[^.!?\n]{0,140}?\s+(?:at|with)\s+([^.!?\n]{2,80})/i.exec(
      text
    );

  if (job) {
    return { company: cleanCompany(job[1]) };
  }

  return {};
}

function findLikeButton(root: HTMLElement): HTMLElement | undefined {
  const buttons = Array.from(
    root.querySelectorAll<HTMLElement>("button, [role='button']")
  );

  return buttons.find((button) => {
    if (button.closest(".ai-reply-btn, .ai-reply-modal-container")) return false;
    if (button.closest("[class*='comment'], [class*='reply']")) return false;

    const label = actionLabel(button);
    return /^(?:react\s+)?like(?:\s+\d+)?$/i.test(label);
  });
}

function findPostUrl(root: HTMLElement): string | undefined {
  const anchor = root.querySelector<HTMLAnchorElement>(
    "a[href*='/feed/update/'], a[href*='/posts/'], a[href*='urn:li:activity']"
  );

  if (!anchor) return undefined;

  try {
    return new URL(anchor.getAttribute("href") || "", window.location.origin).href;
  } catch {
    return undefined;
  }
}

function isAlreadyLiked(button: HTMLElement): boolean {
  if (button.getAttribute("aria-pressed") === "true") return true;
  return /\b(?:active|selected|liked)\b/i.test(button.className);
}

/**
 * Finds every catch-up card on the page. Cards that already say "Message sent"
 * are returned too, so the UI can explain why there is no action.
 */
export function findCatchupCards(): CatchupCard[] {
  if (!isCatchupPage()) return [];

  const buttons = Array.from(
    document.querySelectorAll<HTMLElement>("button, a, [role='button']")
  ).filter((button) => {
    if (!isNativeAction(button)) return false;
    // Only the cards on this page, not controls inside an opened post/messaging
    // overlay.
    return !button.closest("dialog[open], .artdeco-modal, .msg-overlay-conversation-bubble");
  });

  const cards: CatchupCard[] = [];
  const seen = new Set<HTMLElement>();

  for (const button of buttons) {
    const root = findCardRoot(button);
    if (!root || seen.has(root)) continue;
    seen.add(root);

    const rawText = root.innerText || root.textContent || "";
    const text = cleanupText(rawText);
    const name = findName(root, text);
    if (!name) {
      console.warn("[Catchup] Could not read a name from this card", {
        text: text.slice(0, 160),
      });
      continue;
    }

    const summary = findSummary(rawText, name);
    const event = classifyEvent(`${summary} ${text}`);
    const details = findYearsAndCompany(summary);
    const { years, company } = details.company
      ? details
      : findYearsAndCompany(text);
    const profileAnchor = root.querySelector<HTMLAnchorElement>("a[href*='/in/']");
    const parent = root.parentElement;
    const parentIsSingleCard = Boolean(
      parent && parent.querySelectorAll("a[href*='/in/']").length <= 2
    );

    const likeButton =
      findLikeButton(root) ||
      (parent && parentIsSingleCard ? findLikeButton(parent) : undefined);

    // The status can sit just outside the block that holds the name and the
    // action (some card wrappers put "Message sent" in the parent). Only look
    // at the parent when it is a single card: a shared section would otherwise
    // make every card look answered.
    const statusScope = parent && parentIsSingleCard ? parent : root;
    const statusText = cleanupText(
      statusScope.innerText || statusScope.textContent || ""
    );
    const messageSent = /\bmessages?\s+sent\b/i.test(`${text} ${statusText}`);

    cards.push({
      element: root,
      actionButton: button,
      name,
      firstName: firstNameOf(name) || name,
      profileUrl: profileAnchor?.getAttribute("href") || undefined,
      event,
      summary: summary || `${name} - ${eventLabel(event)}`,
      years,
      company,
      likeButton,
      postUrl:
        findPostUrl(root) ||
        (parent && parentIsSingleCard ? findPostUrl(parent) : undefined),
      messageSent,
    });
  }

  return cards;
}

export function findCatchupCardByName(
  name: string | undefined
): CatchupCard | undefined {
  if (!name) return undefined;
  return findCatchupCards().find(
    (card) =>
      containsName(card.name, name) || containsName(name, card.name)
  );
}

/**
 * Context string for the greeting prompt. The model gets the person's name,
 * the event line and the occasion label, and is not asked to invent anything
 * beyond that.
 */
export function buildGreetingContext(card: CatchupCard): string {
  return `${card.name} - ${card.summary} (${eventLabel(card.event)})`;
}

/**
 * A local fallback used when the provider is not configured or the request
 * fails. It is intentionally simple: the user can still review and edit it.
 */
export function templateGreeting(card: CatchupCard): string {
  const first = card.firstName;
  const company = card.company;

  switch (card.event) {
    case "birthday":
      return `${first}, wishing you a very happy birthday! Hope your day is as wonderful as you are.`;
    case "work-anniversary":
      return company
        ? `${first}, congratulations on ${card.years ? `${card.years} years` : "your work anniversary"} at ${company}! Here's to many more.`
        : `${first}, congratulations on your work anniversary! Here's to many more.`;
    case "job-change":
      return company
        ? `${first}, congratulations on the new role at ${company}! Wishing you every success in this next chapter.`
        : `${first}, congratulations on the new role! Wishing you every success in this next chapter.`;
    case "education":
      return `${first}, congratulations on this new chapter! Wishing you all the best in your studies.`;
    default:
      return `${first}, congratulations on this milestone! Wishing you all the best.`;
  }
}

function findComposerScope(editor: HTMLElement): HTMLElement {
  const direct = editor.closest<HTMLElement>(COMPOSER_SCOPE);
  if (direct) return direct;

  // Some overlays use generic class names. Walk up to a wrapper that contains
  // both the editor and a recognizable conversation header; that is the
  // smallest block we can use to prove who the conversation is with.
  let node = editor.parentElement;
  for (let level = 0; level < 5 && node && node !== document.body; level++) {
    if (
      node.querySelector(
        ".msg-overlay-bubble-header, [class*='msg-overlay-bubble-header'], [class*='msg-thread__link-to-profile'], h2, h3"
      )
    ) {
      return node;
    }
    node = node.parentElement;
  }

  return editor.closest<HTMLElement>("form") || editor.parentElement || editor;
}

function findSendButton(scope: HTMLElement): HTMLElement | undefined {
  const buttons = Array.from(
    scope.querySelectorAll<HTMLButtonElement>("button, [role='button']")
  );

  return buttons.find((button) => {
    if (!isEditableVisible(button)) return false;

    const label = actionLabel(button);
    return (
      /^send(?:\s+message)?$/i.test(label) ||
      button.classList.contains("msg-form__send-button") ||
      (button.getAttribute("type") === "submit" && /send/i.test(label))
    );
  });
}

function scopeNamesRecipient(scope: HTMLElement, name: string): boolean {
  if (containsName(scope.innerText || scope.textContent || "", name)) return true;

  const header = scope.querySelector<HTMLElement>(
    [
      ".msg-overlay-bubble-header",
      "[class*='msg-overlay-bubble-header']",
      "[class*='msg-thread__link-to-profile']",
      "[class*='msg-entity-lockup']",
      "h2",
      "h3",
    ].join(", ")
  );

  if (header && containsName(header.innerText || header.textContent || "", name)) {
    return true;
  }

  // The server-driven catch-up dialog often has the name in the document title.
  // Deliberately do not climb further up the DOM: a wider ancestor would
  // include the catch-up card itself and every other name on the page, which
  // would defeat the recipient check.
  if (containsName(document.title || "", name)) return true;

  return false;
}

function findOpenWishComposer(
  name: string,
  knownEditors?: Set<HTMLElement>
): OpenWishComposer | null {
  const editors = Array.from(
    document.querySelectorAll<HTMLElement>(COMPOSER_SELECTOR)
  ).filter(
    (editor) =>
      !editor.closest(".ai-reply-modal-container") && isEditableVisible(editor)
  );

  // Prefer an editor LinkedIn just created for this card. If the page reused an
  // existing node, the name check below still has to pass.
  editors.sort((a, b) => {
    const aNew = knownEditors && !knownEditors.has(a) ? 1 : 0;
    const bNew = knownEditors && !knownEditors.has(b) ? 1 : 0;
    return bNew - aNew;
  });

  for (const editor of editors) {
    const container = findComposerScope(editor);
    if (!scopeNamesRecipient(container, name)) continue;

    const sendButton = findSendButton(container);
    if (!sendButton) {
      console.warn("[Catchup] Composer found but no Send button yet", {
        container: container.className,
      });
    }

    return { editor, sendButton: sendButton || null, container, name };
  }

  return null;
}

/**
 * Clicks the card's native action and waits for LinkedIn to open the composer.
 *
 * The recipient name is verified before returning. If the UI cannot prove the
 * conversation belongs to the card we stop, because typing an approved message
 * into the wrong chat is worse than doing nothing.
 */
export async function openWishComposer(
  card: CatchupCard | undefined,
  expectedName: string
): Promise<OpenWishComposer> {
  const before = findOpenWishComposer(expectedName);
  if (before) return before;

  if (!card) {
    throw new Error(
      "Open the Catch-up card for this person first, then approve the message."
    );
  }

  const knownEditors = new Set(
    Array.from(document.querySelectorAll<HTMLElement>(COMPOSER_SELECTOR))
  );
  const hrefBefore = window.location.href;

  await humanClick(card.actionButton);

  let composer = await waitForCondition(
    () => {
      if (window.location.href !== hrefBefore) return false;
      return findOpenWishComposer(expectedName, knownEditors);
    },
    14000,
    300
  );

  // Some layouts open a small menu instead of the composer directly.
  if (!composer && window.location.href === hrefBefore) {
    const menuItem = await waitForCondition(
      () =>
        Array.from(
          document.querySelectorAll<HTMLElement>("[role='menuitem']")
        ).find((item) => {
          if (!isEditableVisible(item)) return false;
          return ACTION_LABEL.test(actionLabel(item));
        }) || null,
      2200,
      250
    );

    if (menuItem) {
      await humanClick(menuItem);
      composer = await waitForCondition(
        () =>
          window.location.href === hrefBefore
            ? findOpenWishComposer(expectedName, knownEditors)
            : null,
        14000,
        300
      );
    }
  }

  if (window.location.href !== hrefBefore) {
    throw new Error(
      "LinkedIn navigated away from Catch up. The message was not sent; open the conversation and try again."
    );
  }

  if (!composer) {
    const anyComposer = findOpenWishComposer(expectedName);
    if (anyComposer) return anyComposer;

    throw new Error(
      `Could not open a message box for ${expectedName}. The conversation could not be verified, so nothing was typed.`
    );
  }

  return composer;
}

/**
 * Clears LinkedIn's prefilled suggestion and types the approved text.
 */
async function fillWishComposer(
  composer: OpenWishComposer,
  text: string
): Promise<string> {
  const approved = text.trim();
  if (!approved) throw new Error("The approved message is empty.");

  if (composer.editor.isConnected === false) {
    throw new Error("LinkedIn removed the message box before typing started.");
  }

  await clearEditable(composer.editor);
  const leftover = readEditableText(composer.editor)
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (leftover.length > 0) {
    throw new Error(
      "LinkedIn's prefilled message could not be cleared, so nothing was typed."
    );
  }

  const typed = await typeLikeHuman(composer.editor, approved);
  if (!typed) {
    throw new Error(
      "LinkedIn did not accept the typed message. You can paste the text manually."
    );
  }

  return approved;
}

/**
 * Types an approved greeting into LinkedIn's box but leaves it unsent. The user
 * reviews it in place and presses Send themselves.
 */
export async function typeWishDraft(
  composer: OpenWishComposer,
  text: string
): Promise<void> {
  await fillWishComposer(composer, text);
  await humanPause(400, 900);
}

/**
 * Scrolls the card into view so the user can see which action is running.
 */
export async function revealCatchupCard(card: CatchupCard): Promise<void> {
  if (!card.element.isConnected) return;
  card.element.scrollIntoView({ behavior: "smooth", block: "center" });
  await sleep(700);
}

export function describeCatchupCard(card: CatchupCard): string {
  return `${card.name} - ${card.summary} (${eventLabel(card.event)})`;
}
