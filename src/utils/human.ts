/**
 * Human-paced interaction helpers.
 *
 * Sending a message on the user's behalf is the one place where the assistant
 * clicks LinkedIn's own controls. Everything here exists to make that action
 * look and feel like the user doing it: the page is scrolled, the control is
 * hovered, the text arrives one character at a time with natural pauses, and
 * the Send button is pressed only after a short "read it once more" beat.
 *
 * This is deliberately conservative. There are no retries around a Send click
 * and no attempt to hide what is happening: the user approves every message in
 * the review modal first.
 */

export interface HumanTypeOptions {
  /** Opening pause before the first character. */
  initialDelay?: number;
  /** Per-character delay range, in milliseconds. */
  minDelay?: number;
  maxDelay?: number;
  /** A longer pause every 10-20 characters, like a person thinking. */
  pauseEvery?: number;
  pauseMin?: number;
  pauseMax?: number;
}

const DEFAULT_TYPE_OPTIONS: Required<HumanTypeOptions> = {
  initialDelay: 900,
  minDelay: 38,
  maxDelay: 96,
  pauseEvery: 15,
  pauseMin: 220,
  pauseMax: 620,
};

export function randomInt(min: number, max: number): number {
  const low = Math.ceil(Math.min(min, max));
  const high = Math.floor(Math.max(min, max));
  return Math.floor(Math.random() * (high - low + 1)) + low;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A short, random pause that keeps a sequence from feeling metronomic. */
export function humanPause(min = 350, max = 900): Promise<void> {
  return sleep(randomInt(min, max));
}

export function isEditableVisible(element: HTMLElement): boolean {
  if (!element.isConnected) return false;
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 && rect.height <= 0) return false;
  const style = window.getComputedStyle?.(element);
  if (style) {
    if (style.display === "none" || style.visibility === "hidden") return false;
    if (style.opacity === "0") return false;
  }
  return true;
}

/**
 * Scrolls a control into the middle of the viewport when it is out of view.
 */
export async function bringIntoView(element: HTMLElement): Promise<void> {
  if (!element.isConnected) return;
  const rect = element.getBoundingClientRect();
  const margin = 80;

  if (rect.top < margin || rect.bottom > window.innerHeight - margin) {
    element.scrollIntoView({ behavior: "smooth", block: "center" });
    await sleep(randomInt(700, 1400));
  }
}

/**
 * Clicks a control the way a person would: scroll to it, hover it, wait a beat,
 * then click. We deliberately do not synthesize mousedown/mouseup here. React
 * handlers on LinkedIn sometimes act on both mousedown and click, which would
 * turn one human click into two sends.
 */
export async function humanClick(element: HTMLElement): Promise<void> {
  if (!element.isConnected) {
    throw new Error("That LinkedIn control is no longer on the page.");
  }

  await bringIntoView(element);
  await humanPause(250, 650);

  const rect = element.getBoundingClientRect();
  const clientX = rect.left + rect.width * (0.35 + Math.random() * 0.3);
  const clientY = rect.top + rect.height * (0.4 + Math.random() * 0.3);

  for (const type of ["pointerover", "mouseover", "pointermove", "mousemove"]) {
    try {
      element.dispatchEvent(
        new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          view: window,
          clientX,
          clientY,
        })
      );
    } catch {
      // Hover events are cosmetic; a failure must not block the click.
    }
  }

  await humanPause(80, 220);
  element.click();
  await humanPause(250, 550);
}

export function readEditableText(element: HTMLElement): string {
  if (
    element instanceof HTMLTextAreaElement ||
    element instanceof HTMLInputElement
  ) {
    return element.value || "";
  }
  return element.innerText || element.textContent || "";
}

function normalize(text: string): string {
  return text.replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * True when the text we intended to type is actually in the editor.
 */
export function verifyEditableText(element: HTMLElement, text: string): boolean {
  const expected = normalize(text).slice(0, 40).toLowerCase();
  if (!expected) return true;
  return normalize(readEditableText(element)).toLowerCase().includes(expected);
}

function isFormField(
  element: HTMLElement
): element is HTMLTextAreaElement | HTMLInputElement {
  return (
    element instanceof HTMLTextAreaElement ||
    element instanceof HTMLInputElement
  );
}

function fireInput(element: HTMLElement, data: string): void {
  try {
    element.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        cancelable: true,
        inputType: "insertText",
        data,
      })
    );
  } catch {
    element.dispatchEvent(new Event("input", { bubbles: true, cancelable: true }));
  }
}

function insertIntoField(
  field: HTMLTextAreaElement | HTMLInputElement,
  character: string
): boolean {
  field.focus();
  const before = field.value;

  try {
    if (document.execCommand("insertText", false, character)) {
      if (field.value !== before) return true;
    }
  } catch {
    // Fall through to the explicit value edit.
  }

  const start = field.selectionStart ?? before.length;
  const end = field.selectionEnd ?? start;

  try {
    field.setRangeText(character, start, end, "end");
  } catch {
    field.value = `${before.slice(0, start)}${character}${before.slice(end)}`;
  }

  fireInput(field, character);
  return field.value !== before;
}

function insertIntoContentEditable(
  element: HTMLElement,
  character: string
): boolean {
  element.focus();
  const before = readEditableText(element);

  try {
    if (document.execCommand("insertText", false, character)) {
      if (readEditableText(element) !== before) return true;
    }
  } catch {
    // Fall through.
  }

  const selection = window.getSelection();
  let inserted = false;

  if (selection && selection.rangeCount > 0) {
    const range = selection.getRangeAt(0);
    if (element.contains(range.startContainer)) {
      range.deleteContents();
      const node = document.createTextNode(character);
      range.insertNode(node);
      range.setStartAfter(node);
      range.collapse(true);
      selection.removeAllRanges();
      selection.addRange(range);
      inserted = true;
    }
  }

  if (!inserted) {
    element.textContent = `${element.textContent || ""}${character}`;
  }

  fireInput(element, character);
  return readEditableText(element) !== before;
}

function insertCharacter(element: HTMLElement, character: string): boolean {
  return isFormField(element)
    ? insertIntoField(element, character)
    : insertIntoContentEditable(element, character);
}

/**
 * Clears whatever LinkedIn prefilled into the message box.
 *
 * The catch-up card opens with its own suggestion ("Happy birthday!"), so the
 * approved text has to replace it rather than be appended to it.
 */
export async function clearEditable(element: HTMLElement): Promise<void> {
  element.focus();

  if (isFormField(element)) {
    const prototype =
      element instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;

    try {
      element.setSelectionRange(0, element.value.length);
      document.execCommand("delete");
    } catch {
      // The explicit setter below is the reliable path.
    }

    if (element.value) {
      if (setter) setter.call(element, "");
      else element.value = "";
      fireInput(element, "");
    }

    element.dispatchEvent(new Event("change", { bubbles: true }));
    await humanPause(120, 300);
    return;
  }

  try {
    const selection = window.getSelection();
    if (selection) {
      const range = document.createRange();
      range.selectNodeContents(element);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    document.execCommand("delete");
  } catch {
    // Fall through to the DOM write.
  }

  if (normalize(readEditableText(element)).length > 0) {
    element.textContent = "";
    fireInput(element, "");
  }

  element.dispatchEvent(new Event("change", { bubbles: true }));
  await humanPause(120, 300);
}

/**
 * Types text into a LinkedIn editor one character at a time.
 *
 * The character-by-character path is intentional: a real person's text arrives
 * as a stream of edits, not as one `value =` assignment. Pauses land after
 * punctuation and roughly every 10-20 characters, with a little jitter so two
 * sends never have the same rhythm.
 */
export async function typeLikeHuman(
  element: HTMLElement,
  text: string,
  options: HumanTypeOptions = {}
): Promise<boolean> {
  const config = { ...DEFAULT_TYPE_OPTIONS, ...options };
  const characters = Array.from(text);
  if (characters.length === 0) return true;

  element.focus();
  await sleep(randomInt(500, 1000));
  await sleep(randomInt(config.initialDelay - 500, config.initialDelay));

  let sincePause = 0;
  let nextPause = randomInt(
    Math.max(6, Math.floor(config.pauseEvery * 0.7)),
    Math.max(8, Math.ceil(config.pauseEvery * 1.3))
  );

  for (const character of characters) {
    if (!element.isConnected) {
      console.warn("[Human] Editor left the page while typing");
      return false;
    }

    const inserted = insertCharacter(element, character);
    if (!inserted) {
      console.warn("[Human] LinkedIn did not accept a character", {
        character,
        editor: element.className,
      });
      return false;
    }

    sincePause++;
    let delay = randomInt(config.minDelay, config.maxDelay);

    if (/[.,!?;:]/.test(character)) {
      delay += randomInt(80, 240);
    } else if (character === " ") {
      delay += randomInt(10, 55);
    }

    if (sincePause >= nextPause) {
      delay += randomInt(config.pauseMin, config.pauseMax);
      sincePause = 0;
      nextPause = randomInt(
        Math.max(6, Math.floor(config.pauseEvery * 0.7)),
        Math.max(8, Math.ceil(config.pauseEvery * 1.3))
      );
    }

    await sleep(delay);
  }

  await humanPause(350, 800);
  return verifyEditableText(element, text);
}

/**
 * Polls a reader until it returns a truthy value or the timeout expires.
 */
export async function waitForCondition<T>(
  read: () => T | null | undefined | false,
  timeout = 8000,
  interval = 250
): Promise<T | null> {
  const deadline = Date.now() + timeout;

  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await sleep(interval);
  }

  return null;
}
