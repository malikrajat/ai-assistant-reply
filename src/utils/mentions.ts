/**
 * Recipient @mentions.
 *
 * The assistant used to return a ready-to-post body with no name in it, so a
 * reply generated for a specific person never tagged that person. Asking the
 * model to write the @handle made it worse: it invents handles, drops them, or
 * repeats them. The mention is therefore added deterministically *after* the
 * model answers - see `applyMention` - and the prompt is told not to write one.
 *
 * Kept free of DOM access so the rules can be tested without a browser; the
 * page scraping lives in `findMentionTarget` in composers.ts.
 */

import { ComposerSurface, MentionStyle, MentionTarget } from "../types/index.js";

/**
 * Surfaces where a leading @mention is useful. Post drafts are excluded: they
 * are not addressed to one person. Greetings are excluded too: a birthday or
 * anniversary message is written *to* the person, so their name belongs in the
 * sentence ("Priya, happy birthday!") rather than in a public @tag.
 */
const MENTION_SURFACES: ComposerSurface[] = [
  "comment",
  "message",
  "generic",
  "invite",
];

export function surfaceSupportsMention(surface: ComposerSurface): boolean {
  return MENTION_SURFACES.includes(surface);
}

const USERNAME_PATTERN = /^[\w.%-]{2,100}$/;

/**
 * Reads the public profile username ("slug") out of a LinkedIn profile URL,
 * e.g. `https://www.linkedin.com/in/priya-sharma/?trk=...` -> `priya-sharma`.
 */
export function usernameFromProfileUrl(
  href: string | null | undefined
): string | undefined {
  if (!href) return undefined;

  const match = /\/in\/([^/?#]+)/i.exec(href);
  if (!match) return undefined;

  try {
    const slug = decodeURIComponent(match[1]).trim();
    if (!slug || slug.toLowerCase() === "me") return undefined;
    return USERNAME_PATTERN.test(slug) ? slug : undefined;
  } catch {
    return undefined;
  }
}

/** Sentence starts that get scraped instead of a name. */
const UI_SENTENCE =
  /^(?:add a note|congratulat\w*|send\b|invite\b|connect\b|write\b|messages?\b|new message|share\b|create\b|start\b|join\b|view\b|open\b|happy birthday|work anniversary)\b/i;

/** Collapses "Priya Sharma Priya Sharma" (aria-hidden + visually-hidden pairs). */
function dedupeRepeatedName(name: string): string {
  const words = name.split(" ");
  if (words.length < 4 || words.length % 2 !== 0) return name;

  const half = words.length / 2;
  const first = words.slice(0, half).join(" ");
  const second = words.slice(half).join(" ");

  return first.toLowerCase() === second.toLowerCase() ? first : name;
}

/**
 * Trims a scraped display name down to the person's name.
 * LinkedIn often renders "Priya Sharma • 3rd", prefixes the @ itself, or hides
 * a duplicate copy of the name for screen readers.
 */
export function cleanMentionName(
  raw: string | null | undefined
): string | undefined {
  if (!raw) return undefined;

  const name = dedupeRepeatedName(
    raw
      .replace(/\s+/g, " ")
      .replace(/^@+/, "")
      // Degree badges and follow buttons that get scraped with the name.
      .replace(
        /\s*[·•]\s*(?:1st|2nd|3rd\+?|following|follow|connect|verified)\b.*$/i,
        ""
      )
      .trim()
  );

  if (name.length < 2 || name.length > 80) return undefined;

  // A display name is not a sentence: reject URLs, handles and headings.
  if (/https?:|www\.|@\w|[!?;:]/.test(name)) return undefined;
  if (UI_SENTENCE.test(name)) return undefined;
  // "Priya Sharma - Engineering Manager", "Priya Sharma at Northwind".
  if (/\s[-–—]\s/.test(name) || /\s(?:at|from|with)\s+[A-Z]/.test(name)) {
    return undefined;
  }

  const words = name.split(" ").filter(Boolean);
  if (words.length > 6) return undefined;

  // Names are capitalised on LinkedIn; a lowercase sentence is a headline or a
  // UI label. Scripts without letter case are left alone.
  if (/[A-Za-z]/.test(name) && !words.some((word) => /^[A-Z]/.test(word))) {
    return undefined;
  }

  return name;
}

function cleanMentionUsername(
  raw: string | null | undefined
): string | undefined {
  if (!raw) return undefined;
  const username = raw.trim().replace(/^@+/, "");
  return USERNAME_PATTERN.test(username) ? username : undefined;
}

/**
 * Builds the text that is prepended to the generated body.
 * Falls back from the profile username to the display name and back, so a
 * mention is produced whenever either form is known.
 */
export function formatMention(
  target: MentionTarget | undefined,
  style: MentionStyle = "name"
): string | undefined {
  if (!target) return undefined;

  const username = cleanMentionUsername(target.username);
  const name = cleanMentionName(target.name);

  if (style === "username") {
    if (username) return `@${username}`;
    if (name) return `@${name}`;
    return undefined;
  }

  if (name) return `@${name}`;
  if (username) return `@${username}`;
  return undefined;
}

const SEPARATOR = /[\s,.:;!?–—-]/;
const NAME_TOKEN = /^([\p{L}][\p{L}'’.-]*)(?=[\s,.:;!?–—-]|$)/u;

/** Drops one leading name token when it belongs to the mention. */
function dropLeadingToken(text: string, tokens: string[]): string {
  const match = NAME_TOKEN.exec(text);
  if (!match || !tokens.includes(match[1].toLowerCase())) return text;
  return text.slice(match[0].length).replace(/^[\s,.:;–—-]+/, "");
}

/**
 * Removes a mention the model wrote itself, so adding ours cannot double-tag.
 *
 * Only the exact mention, or the first-name-only form of it, is removed - and
 * only when it is followed by a separator. A sentence that merely starts with
 * "@" is never truncated, which is what makes this safe to run on any answer.
 */
function stripLeadingMention(text: string, mention: string): string {
  if (!text.startsWith("@")) return text;

  const lower = text.toLowerCase();
  const target = mention.toLowerCase();
  const tokens = target
    .replace(/^@/, "")
    .split(/[\s._-]+/)
    .filter(Boolean);

  const isSeparated = (index: number): boolean => {
    const next = lower.charAt(index);
    return next === "" || SEPARATOR.test(next);
  };

  // The model wrote the same mention.
  if (lower.startsWith(target) && isSeparated(target.length)) {
    let rest = text.slice(mention.length).replace(/^[\s,.:;–—-]+/, "");
    // "@Priya Sharma" when the configured mention is the username "@priya-sharma".
    rest = dropLeadingToken(dropLeadingToken(rest, tokens), tokens);
    return rest;
  }

  // The model wrote just the first name.
  const firstToken = tokens[0];
  const firstNameMention = `@${firstToken}`;
  if (
    firstToken &&
    lower.startsWith(firstNameMention) &&
    isSeparated(firstNameMention.length)
  ) {
    let rest = text
      .slice(firstNameMention.length)
      .replace(/^[\s,.:;–—-]+/, "");
    return dropLeadingToken(rest, tokens);
  }

  return text;
}

/**
 * Removes a bare leading name the model wrote before the body, e.g.
 * "Priya, thanks for the update" -> "thanks for the update". This is only done
 * at the very start of the answer and only when the next character is a
 * separator, so a sentence that happens to start with the person's name as a
 * subject is left alone.
 */
function stripLeadingBareName(text: string, mention: string): string {
  const tokens = mention
    .replace(/^@/, "")
    .split(/[\s._-]+/)
    .filter(Boolean);
  if (tokens.length === 0) return text;

  const fullName = tokens.join(" ");
  const firstName = tokens[0];
  const lower = text.toLowerCase();

  for (const candidate of [fullName, firstName]) {
    if (!candidate || !lower.startsWith(candidate.toLowerCase())) continue;

    const next = text.charAt(candidate.length);
    if (next !== "" && !SEPARATOR.test(next)) continue;

    const rest = text.slice(candidate.length).replace(/^[\s,.:;–—-]+/, "");
    if (rest) return rest;
  }

  return text;
}

/**
 * Puts the mention at the start of the generated text exactly once.
 * Safe to call repeatedly: a text that already opens with the mention keeps its
 * single copy.
 */
export function applyMention(text: string, mention: string | undefined): string {
  const body = (text || "").trim();
  if (!mention) return body;

  let rest = stripLeadingMention(body, mention);
  rest = stripLeadingBareName(rest, mention);

  if (!rest) return mention;
  return `${mention} ${rest}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** "OM" -> "Om", "MARY-JANE" -> "Mary-Jane"; mixed case is left alone. */
function normalizeFirstName(name: string): string {
  if (name.length < 2 || name !== name.toUpperCase()) return name;

  return name
    .toLowerCase()
    .replace(
      /(^|[-'’])(\p{L})/gu,
      (_match, prefix: string, letter: string) =>
        prefix + letter.toUpperCase()
    );
}

/** The first token of a display name, used to address someone personally. */
export function firstNameOf(name: string | undefined): string | undefined {
  const cleaned = cleanMentionName(name);
  if (!cleaned) return undefined;
  const first = cleaned.split(/\s+/).filter(Boolean)[0];
  return first ? normalizeFirstName(first) : undefined;
}

/**
 * Makes sure a greeting actually addresses the recipient by name.
 *
 * The prompt asks the model to start with "Priya, ...", but models still
 * occasionally return "Happy birthday!" on their own. Since the user
 * explicitly wants the person's name in every wish, the missing prefix is added
 * here rather than trusted to chance. A body that already contains the first
 * name (anywhere) is left untouched.
 */
export function ensureRecipientName(
  text: string,
  recipientName: string | undefined
): string {
  const first = firstNameOf(recipientName);
  const body = (text || "").trim();

  if (!first) return body;
  if (!body) return `${first}, congratulations!`;

  const namePattern = new RegExp(`\\b${escapeRegExp(first)}\\b`, "iu");
  if (namePattern.test(body)) return body;

  // Replace a generic salutation rather than stacking the name in front of it:
  // "Hi there, ..." -> "Hi Rajat, ...". If the model wrote "Hi Rajat, ...", the
  // name check above already returned.
  const salutation = /^(hi|hey|hello)\b[^,]*,\s*/i.exec(body);
  if (salutation) {
    return `Hi ${first}, ${body.slice(salutation[0].length)}`;
  }

  if (/^dear\b/i.test(body)) {
    const withoutSalutation = body.replace(/^dear\b[^,]*,\s*/i, "");
    return `${first}, ${withoutSalutation}`;
  }

  return `${first}, ${body}`;
}
