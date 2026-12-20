/**
 * End-to-end smoke test for the built content script.
 *
 * Loads dist/contentScript.js into a fake DOM shaped like a LinkedIn feed post
 * and verifies the whole flow: boot -> inline button -> generate -> modal ->
 * Insert actually writes into the editor.
 *
 * Run with: npm run smoke  (build first with npm run build)
 */

import { readFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import vm from "vm";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bundlePath = resolve(rootDir, "dist/contentScript.js");

const logs = [];
const sandboxConsole = {
  log: (...args) => logs.push(["log", args.join(" ")]),
  warn: (...args) => logs.push(["warn", args.join(" ")]),
  error: (...args) => logs.push(["error", args.join(" ")]),
};

function parseCompound(compound) {
  const tokens = [];
  const re = /(^[a-zA-Z][\w-]*)|(\.[\w-]+)|(\[[^\]]+\])|(:not\([^)]*\))/g;
  let match;
  while ((match = re.exec(compound))) tokens.push(match[0]);
  return tokens;
}

function matchCompound(element, compound) {
  if (!compound) return false;

  for (const token of parseCompound(compound)) {
    if (token.startsWith(".")) {
      if (!element.classList.contains(token.slice(1))) return false;
    } else if (token.startsWith("[")) {
      const body = token.slice(1, -1);
      const parsed = body.match(
        /^([\w-]+)\s*([*^$]?=)\s*['"]?([^'"\]]*)['"]?\s*(i?)$/
      );
      if (!parsed) {
        // Presence selector such as [aria-label].
        return element.getAttribute(body.trim()) !== null;
      }
      const [, attr, op, rawValue, flag] = parsed;
      const actual = element.getAttribute(attr);
      if (actual === null) return false;

      let a = actual;
      let v = rawValue;
      if (flag === "i") {
        a = a.toLowerCase();
        v = v.toLowerCase();
      }

      if (op === "=" && a !== v) return false;
      if (op === "*=" && !a.includes(v)) return false;
      if (op === "^=" && !a.startsWith(v)) return false;
      if (op === "$=" && !a.endsWith(v)) return false;
    } else if (token.startsWith(":not(")) {
      const inner = token.slice(5, -1).trim();
      if (matchesSelector(element, inner)) return false;
    } else if (element.tagName !== token.toUpperCase()) {
      return false;
    }
  }

  return true;
}

/**
 * Splits a selector into compounds without breaking attribute values that
 * contain spaces (e.g. [aria-label*="post by" i]).
 */
function splitCompounds(selector) {
  const compounds = [];
  let current = "";
  let quote = null;
  let depth = 0;

  for (const char of selector) {
    if (quote) {
      current += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === "[") depth++;
    if (char === "]") depth--;
    if (/\s/.test(char) && depth === 0) {
      if (current) compounds.push(current);
      current = "";
      continue;
    }
    current += char;
  }

  if (current) compounds.push(current);
  return compounds;
}

function matchesSelector(element, selector) {
  return selector.split(",").some((part) => {
    const compounds = splitCompounds(part.trim());
    if (compounds.length === 0) return false;
    if (!matchCompound(element, compounds[compounds.length - 1])) return false;

    let node = element.parentElement;
    for (let i = compounds.length - 2; i >= 0; i--) {
      let found = false;
      while (node) {
        if (matchCompound(node, compounds[i])) {
          found = true;
          node = node.parentElement;
          break;
        }
        node = node.parentElement;
      }
      if (!found) return false;
    }

    return true;
  });
}

class FakeClassList {
  constructor(element) {
    this.element = element;
  }
  get set() {
    return new Set(this.element.className.split(/\s+/).filter(Boolean));
  }
  contains(name) {
    return this.set.has(name);
  }
  add(...names) {
    const set = this.set;
    names.forEach((name) => set.add(name));
    this.element.className = [...set].join(" ");
  }
  remove(...names) {
    const set = this.set;
    names.forEach((name) => set.delete(name));
    this.element.className = [...set].join(" ");
  }
  toggle(name, force) {
    const set = this.set;
    const shouldAdd = force === undefined ? !set.has(name) : Boolean(force);
    if (shouldAdd) set.add(name);
    else set.delete(name);
    this.element.className = [...set].join(" ");
    return shouldAdd;
  }
}

class FakeShadowRoot {
  constructor() {
    this.innerHTML = "";
    this.cache = new Map();
  }
  querySelector(selector) {
    return this.get(selector);
  }
  querySelectorAll(selector) {
    if (selector === "[data-action]") {
      return [
        this.get('[data-action="close"]'),
        this.get('[data-action="regenerate"]'),
        this.get('[data-action="copy"]'),
        this.get('[data-action="insert"]'),
      ];
    }
    if (selector === ".btn") {
      return [
        this.get('[data-action="regenerate"]'),
        this.get('[data-action="copy"]'),
        this.get('[data-action="insert"]'),
      ];
    }
    const one = this.get(selector);
    return one ? [one] : [];
  }
  get(selector) {
    if (!this.cache.has(selector)) {
      const element = new FakeElement(
        selector.startsWith("[data-action") ? "button" : "div"
      );
      const action = selector.match(/\[data-action="([^"]+)"\]/);
      if (action) {
        element.setAttribute("data-action", action[1]);
        element.dataset.action = action[1];
      }
      this.cache.set(selector, element);
    }
    return this.cache.get(selector);
  }
}

class FakeElement {
  constructor(tagName = "div") {
    this.tagName = tagName.toUpperCase();
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this.children = [];
    this.parentElement = null;
    this.listeners = {};
    this._text = "";
    this.value = "";
    this.disabled = false;
    this.isConnected = true;
    this.offsetParent = {};
    this._innerHTML = "";
    this._rect = {
      width: 300,
      height: 80,
      top: 0,
      left: 0,
      right: 300,
      bottom: 80,
    };
  }

  get className() {
    return this.attributes.class || "";
  }
  set className(value) {
    this.attributes.class = value;
  }
  get classList() {
    return new FakeClassList(this);
  }
  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(value) {
    this._innerHTML = value;
  }
  get innerText() {
    return this.textContent;
  }
  set innerText(value) {
    this.textContent = value;
  }
  // Matches real DOM semantics: reading aggregates descendants, assigning
  // replaces them.
  get textContent() {
    return this._text + this.children.map((child) => child.textContent).join("");
  }
  set textContent(value) {
    this._text = String(value);
    this.children.forEach((child) => {
      child.parentElement = null;
    });
    this.children = [];
  }

  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  getAttribute(name) {
    return name in this.attributes ? this.attributes[name] : null;
  }
  removeAttribute(name) {
    delete this.attributes[name];
  }
  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  insertBefore(newNode, referenceNode) {
    const index = this.children.indexOf(referenceNode);
    newNode.parentElement = this;
    if (index === -1) this.children.push(newNode);
    else this.children.splice(index, 0, newNode);
    return newNode;
  }
  scrollIntoView() {}
  remove() {
    if (this.parentElement) {
      this.parentElement.children = this.parentElement.children.filter(
        (child) => child !== this
      );
    }
    this.parentElement = null;
    this.isConnected = false;
  }
  contains(node) {
    if (node === this) return true;
    return this.children.some((child) => child.contains(node));
  }
  matches(selector) {
    return matchesSelector(this, selector);
  }
  closest(selector) {
    let node = this;
    while (node) {
      if (node.matches && node.matches(selector)) return node;
      node = node.parentElement;
    }
    return null;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
  querySelectorAll(selector) {
    const found = [];
    const walk = (node) => {
      node.children.forEach((child) => {
        if (matchesSelector(child, selector)) found.push(child);
        walk(child);
      });
    };
    walk(this);
    return found;
  }
  getBoundingClientRect() {
    return this._rect;
  }
  focus() {
    documentStub.activeElement = this;
  }
  select() {
    documentStub.selectionContainer = this;
  }
  blur() {}
  click() {
    this.dispatch("click", makeEvent("click", this));
  }
  addEventListener(type, handler) {
    (this.listeners[type] = this.listeners[type] || []).push(handler);
  }
  removeEventListener(type, handler) {
    this.listeners[type] = (this.listeners[type] || []).filter(
      (existing) => existing !== handler
    );
  }
  dispatch(type, event) {
    (this.listeners[type] || []).forEach((handler) => handler(event));
  }
  dispatchEvent(event) {
    this.dispatch(event.type, event);
    return true;
  }
  attachShadow() {
    this.shadowRoot = new FakeShadowRoot();
    return this.shadowRoot;
  }
}

class FakeTextArea extends FakeElement {}
class FakeInput extends FakeElement {}

function makeEvent(type, target, extra = {}) {
  return {
    type,
    target,
    preventDefault() {},
    stopPropagation() {},
    ...extra,
  };
}

class FakeEvent {
  constructor(type, options = {}) {
    this.type = type;
    Object.assign(this, options);
  }
  preventDefault() {}
  stopPropagation() {}
}

const body = new FakeElement("body");

const documentStub = {
  readyState: "complete",
  body,
  head: new FakeElement("head"),
  documentElement: new FakeElement("html"),
  activeElement: null,
  listeners: {},
  selectionContainer: null,
  addEventListener(type, handler) {
    (this.listeners[type] = this.listeners[type] || []).push(handler);
  },
  removeEventListener(type, handler) {
    this.listeners[type] = (this.listeners[type] || []).filter(
      (existing) => existing !== handler
    );
  },
  dispatch(type, event) {
    (this.listeners[type] || []).forEach((handler) => handler(event));
  },
  createElement(tag) {
    if (tag === "textarea") return new FakeTextArea(tag);
    if (tag === "input") return new FakeInput(tag);
    return new FakeElement(tag);
  },
  querySelector(selector) {
    if (matchesSelector(body, selector)) return body;
    return body.querySelector(selector);
  },
  querySelectorAll(selector) {
    const found = matchesSelector(body, selector) ? [body] : [];
    return found.concat(body.querySelectorAll(selector));
  },
  getSelection() {
    return {
      removeAllRanges() {},
      addRange() {},
      toString: () => documentStub.selectionText || "",
    };
  },
  selectionText: "",
  createRange() {
    const stub = this;
    return {
      selectNodeContents(element) {
        stub.selectionContainer = element;
      },
    };
  },
  execCommand(command, _ui, value) {
    if (command !== "insertText") return false;
    const container = this.selectionContainer;
    if (!container) return false;
    if (value === "") {
      container.textContent = "";
    } else {
      container.textContent = (container.textContent || "") + value;
    }
    return true;
  },
};

const windowStub = {
  innerWidth: 1400,
  innerHeight: 900,
  scrollY: 0,
  listeners: {},
  addEventListener(type, handler) {
    (this.listeners[type] = this.listeners[type] || []).push(handler);
  },
  removeEventListener() {},
  getSelection: () => documentStub.getSelection(),
  setTimeout: (...args) => setTimeout(...args),
  clearTimeout: (...args) => clearTimeout(...args),
};

const sentMessages = [];
const REPLY_TEXT =
  "Thanks for sharing this - the hiring angle really resonates.";
const localStore = {};

const chromeStub = {
  runtime: {
    lastError: undefined,
    getManifest: () => ({ version: "1.4.0" }),
    sendMessage(message, callback) {
      sentMessages.push(message);
      if (message.type === "GET_SETTINGS") {
        callback?.({
          settings: {
            tone: "professional",
            maxLength: 500,
            defaultAction: "insert",
            rateLimit: 50,
            stealthMode: true,
            floatingButton: true,
            autoDraftUnread: true,
          },
        });
      } else if (message.type === "GENERATE_REPLY") {
        callback?.({ success: true, reply: REPLY_TEXT, usageCount: 1 });
      }
    },
    onMessage: { addListener() {} },
  },
  storage: {
    onChanged: { addListener() {} },
    local: {
      async get(key) {
        return { [key]: localStore[key] };
      },
      async set(values) {
        Object.assign(localStore, values);
      },
      async remove(key) {
        delete localStore[key];
      },
    },
  },
};

// ------------------------------------------------------------- fake LinkedIn --

const post = documentStub.createElement("div");
post.className = "feed-shared-update-v2";
body.appendChild(post);

const postDescription = documentStub.createElement("div");
postDescription.className = "feed-shared-update-v2__description";
postDescription.textContent =
  "We are hiring two backend engineers in Boston to work on our payments platform.";
post.appendChild(postDescription);

const commentBox = documentStub.createElement("div");
commentBox.className = "comments-comment-box";
commentBox._rect = {
  width: 600,
  height: 48,
  top: 0,
  left: 0,
  right: 600,
  bottom: 48,
};
post.appendChild(commentBox);

const addCommentTrigger = documentStub.createElement("button");
addCommentTrigger.className = "comments-comment-box__trigger";
addCommentTrigger.setAttribute("aria-label", "Add a comment");
addCommentTrigger.textContent = "Add a comment...";
commentBox.appendChild(addCommentTrigger);

let commentEditor = null;

// Mimic LinkedIn creating the editor once the user starts a comment.
addCommentTrigger.addEventListener("click", () => {
  if (commentEditor) return;

  const editorWrapper = documentStub.createElement("div");
  editorWrapper.className = "comments-comment-texteditor";

  commentEditor = documentStub.createElement("div");
  commentEditor.className = "ql-editor";
  commentEditor.setAttribute("contenteditable", "true");

  editorWrapper.appendChild(commentEditor);
  commentBox.appendChild(editorWrapper);
});

// A newsletter/article style comment area: different class names, same idea.
const newsletter = documentStub.createElement("article");
newsletter.className = "reader-article";
body.appendChild(newsletter);

const newsletterCommentBox = documentStub.createElement("div");
newsletterCommentBox.className = "reader-comments__comment-box";
newsletter.appendChild(newsletterCommentBox);

const newsletterTrigger = documentStub.createElement("button");
newsletterTrigger.className = "comments-comment-box__trigger";
newsletterTrigger.setAttribute("aria-label", "Add a comment");
newsletterCommentBox.appendChild(newsletterTrigger);

let newsletterEditor = null;
newsletterTrigger.addEventListener("click", () => {
  if (newsletterEditor) return;
  newsletterEditor = documentStub.createElement("div");
  newsletterEditor.className = "ql-editor";
  newsletterEditor.setAttribute("contenteditable", "true");
  newsletterCommentBox.appendChild(newsletterEditor);
});

// A "Catch up" greeting modal (birthday / work anniversary / new job).
const greetingModal = documentStub.createElement("div");
greetingModal.className = "artdeco-modal";
greetingModal.textContent =
  "Congratulate Priya on her work anniversary - 3 years at Northwind Labs";
body.appendChild(greetingModal);

const greetingEditor = documentStub.createElement("div");
greetingEditor.className = "artdeco-textarea";
greetingEditor.setAttribute("contenteditable", "true");
greetingModal.appendChild(greetingEditor);

// Messaging: an open conversation plus its composer.
const messageThread = documentStub.createElement("div");
messageThread.className = "msg-thread";
body.appendChild(messageThread);

const incomingMessage = documentStub.createElement("div");
incomingMessage.className = "msg-s-event-listitem__body";
incomingMessage.textContent =
  "Hi! Are you still interested in the platform engineering role we discussed?";
messageThread.appendChild(incomingMessage);

// The conversation header names the person being replied to and links to their
// profile: this is where the @mention target comes from.
const messageHeader = documentStub.createElement("div");
messageHeader.className = "msg-overlay-bubble-header";
messageThread.appendChild(messageHeader);

const messageHeaderLink = documentStub.createElement("a");
messageHeaderLink.className = "msg-thread__link-to-profile";
messageHeaderLink.setAttribute(
  "href",
  "https://www.linkedin.com/in/priya-sharma/"
);
messageHeader.appendChild(messageHeaderLink);

const messageHeaderTitle = documentStub.createElement("h2");
messageHeaderTitle.className = "msg-overlay-bubble-header__title";
messageHeaderTitle.textContent = "Priya Sharma";
messageHeaderLink.appendChild(messageHeaderTitle);

const messageForm = documentStub.createElement("div");
messageForm.className = "msg-form";
messageThread.appendChild(messageForm);

const messageEditor = documentStub.createElement("div");
messageEditor.className = "msg-form__contenteditable";
messageEditor.setAttribute("contenteditable", "true");
messageForm.appendChild(messageEditor);

const messageFooter = documentStub.createElement("div");
messageFooter.className = "msg-form__footer";
messageForm.appendChild(messageFooter);

// Connection request: "Add a note to your invitation" dialog.
const inviteModal = documentStub.createElement("div");
inviteModal.className = "artdeco-modal";
inviteModal.textContent =
  "Add a note to your invitation. Priya Sharma - Engineering Manager at Northwind Labs";
body.appendChild(inviteModal);

const inviteActorLink = documentStub.createElement("a");
inviteActorLink.setAttribute(
  "href",
  "https://www.linkedin.com/in/priya-sharma/"
);
inviteModal.appendChild(inviteActorLink);

const inviteName = documentStub.createElement("span");
inviteName.className = "send-invite__title";
inviteName.textContent = "Priya Sharma";
inviteActorLink.appendChild(inviteName);

const inviteNote = documentStub.createElement("textarea");
inviteNote.className = "connect-button-send-invite__custom-message";
inviteNote.setAttribute("placeholder", "Add a note");
inviteModal.appendChild(inviteNote);

// A plain text input variant (some one-off note fields are inputs, not textareas).
const plainFieldWrapper = documentStub.createElement("div");
plainFieldWrapper.className = "artdeco-modal";
body.appendChild(plainFieldWrapper);

const plainField = documentStub.createElement("input");
plainField.setAttribute("type", "text");
plainFieldWrapper.appendChild(plainField);

// A conversation pane whose only readable text is our own button label plus one
// real sentence - the shape that made the model reply to "Generating...".
const noisyThread = documentStub.createElement("div");
noisyThread.className = "msg-thread";
body.appendChild(noisyThread);

const leakedLabel = documentStub.createElement("span");
leakedLabel.textContent = "Generating...";
noisyThread.appendChild(leakedLabel);

const realMessage = documentStub.createElement("div");
realMessage.textContent = "Quick question about the staff engineer role";
noisyThread.appendChild(realMessage);

const noisyForm = documentStub.createElement("div");
noisyForm.className = "msg-form";
noisyThread.appendChild(noisyForm);

const noisyEditor = documentStub.createElement("div");
noisyEditor.className = "msg-form__contenteditable";
noisyEditor.setAttribute("contenteditable", "true");
noisyForm.appendChild(noisyEditor);

// An unrecognised composer sitting inside a card that does have text - the shape
// that used to fail with "Add a little context to the text box first".
const unknownCard = documentStub.createElement("div");
unknownCard.className = "article-body";
unknownCard.textContent =
  "Remote work is reshaping how distributed teams plan their quarters.";
body.appendChild(unknownCard);

const unknownWrapper = documentStub.createElement("div");
unknownWrapper.className = "unknown-composer-host";
unknownCard.appendChild(unknownWrapper);

const unknownEditor = documentStub.createElement("div");
unknownEditor.className = "unknown-editor";
unknownEditor.setAttribute("contenteditable", "true");
unknownWrapper.appendChild(unknownEditor);

// A composer LinkedIn renamed: classified as generic, but still inside a feed
// post whose author can be resolved for the @mention.
const renamedPost = documentStub.createElement("div");
renamedPost.className = "feed-shared-update-v2";
body.appendChild(renamedPost);

const renamedPostText = documentStub.createElement("p");
renamedPostText.textContent =
  "Our platform team shipped a new billing pipeline this quarter and it cut latency in half.";
renamedPost.appendChild(renamedPostText);

const renamedActor = documentStub.createElement("div");
renamedActor.className = "update-components-actor";
renamedPost.appendChild(renamedActor);

const renamedActorLink = documentStub.createElement("a");
renamedActorLink.setAttribute(
  "href",
  "https://www.linkedin.com/in/arjun-mehta/"
);
renamedActor.appendChild(renamedActorLink);

const renamedActorName = documentStub.createElement("span");
renamedActorName.className = "update-components-actor__name";
renamedActorName.textContent = "Arjun Mehta";
renamedActorLink.appendChild(renamedActorName);

const renamedEditor = documentStub.createElement("div");
renamedEditor.className = "renamed-editor";
renamedEditor.setAttribute("contenteditable", "true");
renamedPost.appendChild(renamedEditor);

// A feed card we cannot classify at all, but which links to its author.
const looseShell = documentStub.createElement("div");
looseShell.className = "unknown-feed-shell";
body.appendChild(looseShell);

const looseText = documentStub.createElement("p");
looseText.textContent =
  "We just published our annual engineering benchmark report.";
looseShell.appendChild(looseText);

const looseActor = documentStub.createElement("a");
looseActor.setAttribute("href", "https://www.linkedin.com/in/meera-iyer/");
looseShell.appendChild(looseActor);

const looseActorName = documentStub.createElement("span");
looseActorName.textContent = "Meera Iyer";
looseActor.appendChild(looseActorName);

const looseEditor = documentStub.createElement("div");
looseEditor.className = "loose-composer";
looseEditor.setAttribute("contenteditable", "true");
looseShell.appendChild(looseEditor);

// A profile page: the owner is the recipient even when no card links to them.
const profileShell = documentStub.createElement("div");
profileShell.className = "profile-shell";
profileShell.textContent = "Kavya Raman - Staff Engineer at Northwind Labs";
body.appendChild(profileShell);

const profileEditor = documentStub.createElement("div");
profileEditor.className = "profile-note-editor";
profileEditor.setAttribute("contenteditable", "true");
profileShell.appendChild(profileEditor);

const profileHeading = documentStub.createElement("h1");
profileHeading.className = "text-heading-xlarge";
profileHeading.textContent = "Kavya Raman";
body.appendChild(profileHeading);

// The redesigned feed: hashed classes, no recognisable post container and no
// profile link inside the card - only the post menu's label names the author.
const labelledShell = documentStub.createElement("div");
labelledShell.className = "i5rayy i5rg2u i5rh9m";
body.appendChild(labelledShell);

const labelledText = documentStub.createElement("p");
labelledText.textContent =
  "Our annual engineering benchmark report is out, and the latency numbers are worth a look.";
labelledShell.appendChild(labelledText);

const labelledMenu = documentStub.createElement("button");
labelledMenu.setAttribute(
  "aria-label",
  "Open control menu for post by Ananya Rao"
);
labelledShell.appendChild(labelledMenu);

const labelledEditor = documentStub.createElement("div");
labelledEditor.className = "tiptap ProseMirror";
labelledEditor.setAttribute("contenteditable", "true");
labelledShell.appendChild(labelledEditor);

// A composer with nothing readable around it, but with page text selected.
const bareWrapper = documentStub.createElement("div");
bareWrapper.className = "bare-composer-host";
body.appendChild(bareWrapper);

const bareEditor = documentStub.createElement("div");
bareEditor.className = "bare-editor";
bareEditor.setAttribute("contenteditable", "true");
bareWrapper.appendChild(bareEditor);

// The reported failure: a comment box in a layout with no recognised post
// container, sitting next to the post text as a plain prose block.
const unknownLayout = documentStub.createElement("div");
unknownLayout.className = "scaffold-layout__new-thing";
body.appendChild(unknownLayout);

const layoutPostText = documentStub.createElement("p");
layoutPostText.className = "some-renamed-body-class";
layoutPostText.textContent =
  "Thrilled to share that our team shipped a new payments platform this quarter.";
unknownLayout.appendChild(layoutPostText);

const layoutCommentBox = documentStub.createElement("div");
layoutCommentBox.className = "comments-comment-box";
unknownLayout.appendChild(layoutCommentBox);

const layoutEditor = documentStub.createElement("div");
layoutEditor.className = "ql-editor";
layoutEditor.setAttribute("contenteditable", "true");
layoutCommentBox.appendChild(layoutEditor);

// A comment box surrounded only by UI labels - must not send junk as context.
const junkBox = documentStub.createElement("div");
junkBox.className = "comments-comment-box";
body.appendChild(junkBox);

const junkEditor = documentStub.createElement("div");
junkEditor.className = "ql-editor";
junkEditor.setAttribute("contenteditable", "true");
junkBox.appendChild(junkEditor);

const junkLabels = documentStub.createElement("span");
junkLabels.textContent = "Like Comment Share Repost Send";
junkBox.appendChild(junkLabels);

// An unread conversation from the messaging list. Opening it should draft one
// reply into its composer; the Send control must never be pressed.
const unreadThread = documentStub.createElement("div");
unreadThread.className = "msg-thread";
body.appendChild(unreadThread);

const unreadMessage = documentStub.createElement("div");
unreadMessage.className = "msg-s-event-listitem__body";
unreadMessage.textContent =
  "Following up on the platform engineering role - are you free for a quick call this week?";
unreadThread.appendChild(unreadMessage);

const unreadHeader = documentStub.createElement("div");
unreadHeader.className = "msg-overlay-bubble-header";
unreadThread.appendChild(unreadHeader);

const unreadHeaderLink = documentStub.createElement("a");
unreadHeaderLink.setAttribute(
  "href",
  "https://www.linkedin.com/in/priya-sharma/"
);
unreadHeader.appendChild(unreadHeaderLink);

const unreadHeaderTitle = documentStub.createElement("h2");
unreadHeaderTitle.className = "msg-overlay-bubble-header__title";
unreadHeaderTitle.textContent = "Priya Sharma";
unreadHeaderLink.appendChild(unreadHeaderTitle);

const unreadForm = documentStub.createElement("div");
unreadForm.className = "msg-form";
unreadThread.appendChild(unreadForm);

const unreadEditor = documentStub.createElement("div");
unreadEditor.className = "msg-form__contenteditable";
unreadEditor.setAttribute("contenteditable", "true");
unreadForm.appendChild(unreadEditor);

let autoDraftClickedSend = false;
const unreadSend = documentStub.createElement("button");
unreadSend.className = "msg-form__send-button";
unreadSend.textContent = "Send";
unreadSend.addEventListener("click", () => {
  autoDraftClickedSend = true;
});
unreadForm.appendChild(unreadSend);

const unreadListItem = documentStub.createElement("li");
unreadListItem.className =
  "msg-conversations-container__convo-item " +
  "msg-conversations-container__convo-item--unread";
const unreadListLink = documentStub.createElement("a");
unreadListLink.setAttribute(
  "href",
  "https://www.linkedin.com/messaging/thread/2-unread-auto-draft/"
);
unreadListLink.textContent =
  "Priya Sharma - Following up on the platform engineering role";
unreadListItem.appendChild(unreadListLink);
body.appendChild(unreadListItem);

// A restyled chat window with no msg-* classes at all. The only way to find
// the editor is to walk up from the Send button, and the thread context must
// still come from the surrounding bubble.
const weirdThread = documentStub.createElement("div");
weirdThread.className = "new-chat-surface";
body.appendChild(weirdThread);

const weirdHeader = documentStub.createElement("div");
weirdHeader.className = "new-chat-header";
weirdThread.appendChild(weirdHeader);

const weirdProfile = documentStub.createElement("a");
weirdProfile.setAttribute("href", "https://www.linkedin.com/in/priya-sharma/");
weirdProfile.textContent = "Priya Sharma";
weirdHeader.appendChild(weirdProfile);

const weirdBubble = documentStub.createElement("div");
weirdBubble.className = "new-chat-bubble";
weirdBubble.textContent =
  "Can we walk through the migration timeline on a short call?";
weirdThread.appendChild(weirdBubble);

const weirdForm = documentStub.createElement("div");
weirdForm.className = "new-chat-form";
weirdThread.appendChild(weirdForm);

const weirdEditor = documentStub.createElement("div");
weirdEditor.className = "new-chat-editor";
weirdEditor.setAttribute("contenteditable", "true");
weirdForm.appendChild(weirdEditor);

const weirdSend = documentStub.createElement("button");
weirdSend.setAttribute("aria-label", "Send");
weirdSend.textContent = "Send";
weirdForm.appendChild(weirdSend);

// ------------------------------------------------------------------- runner --

const observers = [];
class FakeMutationObserver {
  constructor(callback) {
    this.callback = callback;
    observers.push(this);
  }
  observe() {}
  disconnect() {}
}
function triggerMutations() {
  observers.forEach((observer) => {
    try {
      observer.callback([]);
    } catch {
      // Ignore observer callback errors in the stub.
    }
  });
}

const sandbox = {
  console: sandboxConsole,
  document: documentStub,
  window: windowStub,
  chrome: chromeStub,
  navigator: { clipboard: { writeText: async () => {} } },
  MutationObserver: FakeMutationObserver,
  Event: FakeEvent,
  InputEvent: FakeEvent,
  KeyboardEvent: FakeEvent,
  HTMLTextAreaElement: FakeTextArea,
  HTMLInputElement: FakeInput,
  URL,
  setTimeout,
  clearTimeout,
};
sandbox.globalThis = sandbox;

const failures = [];

function check(label, condition, detail = "") {
  if (condition) {
    console.log(`  PASS  ${label}`);
  } else {
    console.log(`  FAIL  ${label} ${detail}`);
    failures.push(label);
  }
}

function normalize(text = "") {
  return text.replace(/\s+/g, " ").trim();
}

async function waitFor(condition, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

async function waitForValue(read, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return null;
}

async function main() {
  console.log("Content script smoke test\n");

  const code = readFileSync(bundlePath, "utf8");
  const manifest = JSON.parse(
    readFileSync(resolve(rootDir, "dist/manifest.json"), "utf8")
  );
  const contentScriptEntry = manifest.content_scripts?.[0];

  check("bundle has no static import statements", !/\bimport\s*[{('"]/.test(code));
  check("bundle has no dynamic import()", !/\bimport\(/.test(code));
  check(
    "content script is injected into LinkedIn frames (messaging iframe)",
    contentScriptEntry?.all_frames === true,
    `(all_frames: ${contentScriptEntry?.all_frames})`
  );

  vm.runInNewContext(code, vm.createContext(sandbox), {
    filename: "dist/contentScript.js",
  });

  check(
    "content script booted",
    logs.some(([, message]) => message.includes("loaded"))
  );

  const inlineButton = body.querySelector(".ai-reply-btn");
  const floatingButton = body.querySelector(".ai-reply-float-btn");

  check("inline AI button injected into the feed comment box", inlineButton !== null);
  check("floating quick button injected", floatingButton !== null);
  check(
    "button injected into the newsletter comment area",
    newsletterCommentBox.querySelector(".ai-reply-btn") !== null
  );
  check(
    "button injected into the Catch-up greeting modal",
    greetingModal.querySelector(".ai-reply-btn") !== null
  );
  check(
    "button injected into the connection-note dialog",
    inviteModal.querySelector(".ai-reply-btn") !== null
  );
  check(
    "button injected into the messaging composer",
    messageForm.querySelector(".ai-reply-btn") !== null
  );
  check(
    "only one inline button in the messaging composer",
    messageForm.querySelectorAll(".ai-reply-btn").length === 1,
    `(found ${messageForm.querySelectorAll(".ai-reply-btn").length})`
  );

  // Focusing a composer that already has an inline button must not add a
  // second floating button on top of it.
  documentStub.activeElement = messageEditor;
  documentStub.dispatch("focusin", makeEvent("focusin", messageEditor));
  check(
    "floating button stays hidden when an inline button exists",
    floatingButton && floatingButton.style.display === "none",
    `(display: ${floatingButton && floatingButton.style.display})`
  );

  // A field that only exists as a plain text input should still be usable via
  // focus + shortcut (the permissive path).
  documentStub.activeElement = plainField;
  documentStub.dispatch("focusin", makeEvent("focusin", plainField));
  check(
    "plain text input is usable on focus",
    floatingButton && floatingButton.style.display === "flex",
    `(display: ${floatingButton && floatingButton.style.display})`
  );

  if (inlineButton) {
    inlineButton.click();

    const requested = await waitFor(() =>
      sentMessages.some((message) => message.type === "GENERATE_REPLY")
    );
    check("button opened the editor and requested a reply", requested);

    const modalShown = await waitFor(
      () => body.querySelector(".ai-reply-modal-container") !== null
    );
    check("reply modal opened", modalShown);

    const modal = body.querySelector(".ai-reply-modal-container");

    if (modal && modal.shadowRoot) {
      const insertButton = modal.shadowRoot.querySelector(
        '[data-action="insert"]'
      );
      insertButton.dispatch("click", makeEvent("click", insertButton));

      const inserted = await waitFor(
        () =>
          commentEditor &&
          normalize(commentEditor.textContent) === normalize(REPLY_TEXT)
      );
      check(
        "Insert wrote the reply into the LinkedIn editor",
        inserted,
        `(editor text: "${commentEditor ? commentEditor.textContent : "n/a"}")`
      );
    } else {
      check("modal shadow root available", false);
    }
  }

  // The greeting modal should be recognised as its own surface.
  const greetingButton = greetingModal.querySelector(".ai-reply-btn");
  if (greetingButton) {
    greetingButton.click();
    const sent = await waitFor(() =>
      sentMessages.some(
        (message) =>
          message.type === "GENERATE_REPLY" &&
          message.payload?.surface === "greeting"
      )
    );
    check("greeting modal generates with the greeting prompt", sent);

    const greetingModals = body.querySelectorAll(".ai-reply-modal-container");
    const greetingReview = greetingModals[greetingModals.length - 1];
    check(
      "review dialog never offers an auto-submit action",
      Boolean(
        greetingReview?.shadowRoot &&
          !/data-action="(?:send|post)"/.test(
            greetingReview.shadowRoot.innerHTML || ""
          )
      )
    );
  }

  // Messaging: the conversation above the box is the context.
  const messageButton = messageForm.querySelector(".ai-reply-btn");
  if (messageButton) {
    messageButton.click();
    const sent = await waitFor(() =>
      sentMessages.some(
        (message) =>
          message.type === "GENERATE_REPLY" &&
          message.payload?.surface === "message" &&
          /platform engineering role/i.test(message.payload?.postText || "")
      )
    );
    check("messaging composer reads the conversation as context", sent);

    const mentionSent = sentMessages.find(
      (message) =>
        message.type === "GENERATE_REPLY" &&
        message.payload?.surface === "message"
    );

    check(
      "messaging composer resolves the recipient @mention",
      mentionSent?.payload?.mention?.username === "priya-sharma" &&
        mentionSent?.payload?.mention?.name === "Priya Sharma",
      `(mention: ${JSON.stringify(mentionSent?.payload?.mention)})`
    );
  }

  // The composer must never send our own button label as context.
  const noisyButton = noisyForm.querySelector(".ai-reply-btn");
  if (noisyButton) {
    noisyButton.click();
    const cleaned = await waitFor(() =>
      sentMessages.some(
        (message) =>
          message.type === "GENERATE_REPLY" &&
          /staff engineer role/i.test(message.payload?.postText || "")
      )
    );
    check("real message text is captured", cleaned);

    const noisySends = sentMessages.filter(
      (message) =>
        message.type === "GENERATE_REPLY" &&
        /generating/i.test(message.payload?.postText || "")
    );
    check(
      "our own button label never reaches the prompt",
      noisySends.length === 0,
      `(${noisySends.length} request(s) contained "Generating...")`
    );
  }

  // Generic composer: nearby card text is used instead of erroring out.
  const unknownButton = unknownWrapper.querySelector(".ai-reply-btn");
  if (unknownButton) {
    unknownButton.click();
    const sent = await waitFor(() =>
      sentMessages.some(
        (message) =>
          message.type === "GENERATE_REPLY" &&
          /distributed teams plan their quarters/i.test(message.payload?.postText || "")
      )
    );
    check("unrecognised composer falls back to nearby card text", sent);
  }

  // A renamed composer inside a post: the surface is generic, but the author is
  // still resolved so the reply can be tagged.
  const renamedButton = renamedPost.querySelector(".ai-reply-btn");
  if (renamedButton) {
    renamedButton.click();
    const sent = await waitFor(() =>
      sentMessages.some(
        (message) =>
          message.type === "GENERATE_REPLY" &&
          message.payload?.surface === "generic" &&
          message.payload?.mention?.username === "arjun-mehta"
      )
    );
    check(
      "renamed composer inside a post still resolves the author @mention",
      sent
    );
  }

  // A feed card with no recognised container: the author link inside the card
  // is still used.
  const looseButton = looseShell.querySelector(".ai-reply-btn");
  if (looseButton) {
    looseButton.click();
    const sent = await waitFor(() =>
      sentMessages.some(
        (message) =>
          message.type === "GENERATE_REPLY" &&
          message.payload?.mention?.username === "meera-iyer"
      )
    );
    check("author link near an unknown feed layout is used for the @mention", sent);
  }

  // Redesigned feed: hashed classes, no post container and no profile link in
  // the card - the post menu's label still names the author.
  const labelledButton = labelledShell.querySelector(".ai-reply-btn");
  if (labelledButton) {
    labelledButton.click();
    const sent = await waitFor(() =>
      sentMessages.some(
        (message) =>
          message.type === "GENERATE_REPLY" &&
          message.payload?.mention?.name === "Ananya Rao"
      )
    );
    check("post menu label supplies the author on the redesigned feed", sent);
  }

  // Profile-page fallback: no post card and no dialog, just /in/<username>.
  windowStub.location = { href: "https://www.linkedin.com/in/kavya-raman/" };
  const profileButton = profileShell.querySelector(".ai-reply-btn");
  if (profileButton) {
    profileButton.click();
    const sent = await waitFor(() =>
      sentMessages.some(
        (message) =>
          message.type === "GENERATE_REPLY" &&
          message.payload?.surface === "generic" &&
          message.payload?.mention?.username === "kavya-raman"
      )
    );
    check("profile page tags its owner when nothing else names them", sent);
  }
  windowStub.location = undefined;

  // Generic composer with no nearby text: use the page selection.
  documentStub.selectionText =
    "Priya shared a thoughtful breakdown of platform migration trade-offs.";
  const bareButton = bareWrapper.querySelector(".ai-reply-btn");
  if (bareButton) {
    bareButton.click();
    const sent = await waitFor(() =>
      sentMessages.some(
        (message) =>
          message.type === "GENERATE_REPLY" &&
          /platform migration trade-offs/i.test(message.payload?.postText || "")
      )
    );
    check("composer with no nearby text falls back to the selection", sent);
  }
  documentStub.selectionText = "";

  // Comment box with no recognised post container: find the post text nearby.
  const layoutButton = layoutCommentBox.querySelector(".ai-reply-btn");
  if (layoutButton) {
    layoutButton.click();
    const sent = await waitFor(() =>
      sentMessages.some(
        (message) =>
          message.type === "GENERATE_REPLY" &&
          /shipped a new payments platform/i.test(message.payload?.postText || "")
      )
    );
    check("comment box without a post container finds the post text", sent);
  }

  // A comment box surrounded only by UI labels must not send junk as context.
  const junkButton = junkBox.querySelector(".ai-reply-btn");
  if (junkButton) {
    const before = sentMessages.length;
    junkButton.click();
    await new Promise((resolve) => setTimeout(resolve, 400));
    const junkSends = sentMessages
      .slice(before)
      .filter(
        (message) =>
          message.type === "GENERATE_REPLY" &&
          /like comment share/i.test(message.payload?.postText || "")
      );
    check(
      "UI-only surroundings are rejected instead of sent as context",
      junkSends.length === 0
    );
  }

  // Connection note: the dialog copy is the fallback context.
  const inviteButton = inviteModal.querySelector(".ai-reply-btn");
  if (inviteButton) {
    inviteButton.click();
    const sent = await waitFor(() =>
      sentMessages.some(
        (message) =>
          message.type === "GENERATE_REPLY" &&
          message.payload?.surface === "invite" &&
          (message.payload?.postText || "").length > 0
      )
    );
    check("connection-note dialog generates with context", sent);

    const inviteSent = sentMessages.find(
      (message) =>
        message.type === "GENERATE_REPLY" && message.payload?.surface === "invite"
    );

    check(
      "connection note resolves the invitee @mention",
      inviteSent?.payload?.mention?.username === "priya-sharma",
      `(mention: ${JSON.stringify(inviteSent?.payload?.mention)})`
    );

    const inviteModalEl = body.querySelector(".ai-reply-modal-container");
    if (inviteModalEl && inviteModalEl.shadowRoot) {
      const insertButton = inviteModalEl.shadowRoot.querySelector(
        '[data-action="insert"]'
      );
      insertButton.dispatch("click", makeEvent("click", insertButton));

      const filled = await waitFor(() => inviteNote.value === REPLY_TEXT);
      check(
        "Insert fills the connection note textarea",
        filled,
        `(value: "${inviteNote.value}")`
      );
    }
  }

  // Unread auto-draft: opening a conversation from the unread list must only
  // prepare a reviewable draft. Nothing reaches the message box until Insert is
  // approved, and Send is never pressed.
  // Run this before the shortcut test, which leaves a review modal open.
  body.querySelectorAll(".ai-reply-modal-container").forEach((modal) => {
    modal.remove();
  });

  windowStub.location = {
    href: "https://www.linkedin.com/messaging/thread/2-unread-auto-draft/",
  };
  documentStub.dispatch("click", makeEvent("click", unreadListLink));

  const autoDraftModalShown = await waitFor(
    () => body.querySelector(".ai-reply-modal-container") !== null,
    8000
  );
  check(
    "opening an unread conversation opens the review dialog",
    autoDraftModalShown
  );
  check(
    "auto-draft does not write into the message box before approval",
    normalize(unreadEditor.textContent) === ""
  );

  const autoDraftModal = body.querySelector(".ai-reply-modal-container");
  if (autoDraftModal && autoDraftModal.shadowRoot) {
    check(
      "auto-draft review dialog has no auto-submit action",
      !/data-action="(?:send|post)"/.test(
        autoDraftModal.shadowRoot.innerHTML || ""
      )
    );

    const insertButton = autoDraftModal.shadowRoot.querySelector(
      '[data-action="insert"]'
    );
    insertButton.dispatch("click", makeEvent("click", insertButton));
  } else {
    check("auto-draft review dialog has an Insert action", false);
  }

  const autoDrafted = await waitFor(
    () => normalize(unreadEditor.textContent) === normalize(REPLY_TEXT),
    8000
  );
  check(
    "approving Insert writes the draft into the message box",
    autoDrafted,
    `(editor: "${unreadEditor.textContent}")`
  );
  check(
    "auto-draft never presses Send",
    autoDraftClickedSend === false
  );

  // Re-opening the same unread conversation must not burn a second request or
  // reopen the review dialog.
  unreadEditor.textContent = "";
  const autoRequestsBefore = sentMessages.filter(
    (message) => message.type === "GENERATE_REPLY"
  ).length;
  documentStub.dispatch("click", makeEvent("click", unreadListLink));
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const autoRequestsAfter = sentMessages.filter(
    (message) => message.type === "GENERATE_REPLY"
  ).length;

  check(
    "re-opening the same unread conversation does not draft twice",
    autoRequestsAfter === autoRequestsBefore,
    `(${autoRequestsAfter - autoRequestsBefore} extra request(s))`
  );

  // Hide the classic composers so the restyled chat window is the only visible
  // one; the trigger must find its editor by walking up from the Send button.
  const hiddenRect = {
    width: 0,
    height: 0,
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
  };
  [messageEditor, noisyEditor, unreadEditor].forEach((editor) => {
    editor._rect = { ...hiddenRect };
  });

  // Dedicated chat-window trigger: a visible AI Reply button on the Messaging
  // page must still work when the generic composer scan misses the editor.
  const fixedTriggerShown = await waitFor(
    () => body.querySelector(".ai-reply-msg-fixed") !== null,
    4000
  );
  check(
    "messaging page exposes a fixed AI Reply trigger",
    fixedTriggerShown
  );

  const fixedTrigger = body.querySelector(".ai-reply-msg-fixed");
  if (fixedTrigger) {
    const before = sentMessages.filter(
      (message) => message.type === "GENERATE_REPLY"
    ).length;
    fixedTrigger.click();

    const requested = await waitFor(
      () =>
        sentMessages.filter((message) => message.type === "GENERATE_REPLY")
          .length > before,
      4000
    );
    check("chat-window trigger generates a reply", requested);

    const chatRequest = sentMessages
      .filter((message) => message.type === "GENERATE_REPLY")
      .slice(-1)[0];

    check(
      "chat-window trigger reads the restyled conversation",
      /migration timeline/i.test(chatRequest?.payload?.postText || ""),
      `(context: ${chatRequest?.payload?.postText || ""})`
    );
    check(
      "chat-window trigger resolves the recipient for @tagging",
      chatRequest?.payload?.mention?.name === "Priya Sharma",
      `(mention: ${JSON.stringify(chatRequest?.payload?.mention)})`
    );
    check(
      "chat-window trigger can use the profile username for @tagging",
      chatRequest?.payload?.mention?.username === "priya-sharma",
      `(mention: ${JSON.stringify(chatRequest?.payload?.mention)})`
    );

    const manualModals = body.querySelectorAll(".ai-reply-modal-container");
    const manualModal = manualModals[manualModals.length - 1];
    if (manualModal && manualModal.shadowRoot) {
      const closeBtn = manualModal.shadowRoot.querySelector(
        '[data-action="close"]'
      );
      closeBtn.dispatch("click", makeEvent("click", closeBtn));
    }
  }

  windowStub.location = undefined;

  if (commentEditor) {
    documentStub.activeElement = commentEditor;
    const before = sentMessages.filter((m) => m.type === "GENERATE_REPLY").length;

    documentStub.dispatch(
      "keydown",
      makeEvent("keydown", documentStub, {
        altKey: true,
        shiftKey: true,
        code: "KeyG",
      })
    );

    await new Promise((resolve) => setTimeout(resolve, 300));

    const after = sentMessages.filter((m) => m.type === "GENERATE_REPLY").length;
    check("Alt+Shift+G triggers generation", after > before);
  }

  // ------------------------------------------------- Catch-up page flows ----
  // Catch-up card + an opened message window with LinkedIn's prefilled wish.
  const catchupWrap = documentStub.createElement("div");
  catchupWrap.className = "catchup-wrap";
  body.appendChild(catchupWrap);

  const catchupCard = documentStub.createElement("div");
  catchupCard.className = "catchup-card";
  catchupWrap.appendChild(catchupCard);

  const catchupProfile = documentStub.createElement("a");
  catchupProfile.setAttribute(
    "href",
    "https://www.linkedin.com/in/anand-dwivedi/"
  );
  catchupCard.appendChild(catchupProfile);

  const catchupName = documentStub.createElement("span");
  catchupName.textContent = "Anand Dwivedi ";
  catchupProfile.appendChild(catchupName);

  const catchupSummary = documentStub.createElement("div");
  catchupSummary.textContent = " Completed 9 years at Amazon ";
  catchupCard.appendChild(catchupSummary);

  const catchupAction = documentStub.createElement("button");
  catchupAction.textContent = "Say congrats";
  catchupAction.setAttribute("aria-label", "Say congrats");
  catchupCard.appendChild(catchupAction);

  let catchupLiked = false;
  const catchupLike = documentStub.createElement("button");
  catchupLike.setAttribute("aria-label", "Like 21");
  catchupLike.textContent = "Like 21";
  catchupLike.addEventListener("click", () => {
    catchupLiked = true;
    catchupLike.setAttribute("aria-pressed", "true");
  });
  catchupCard.appendChild(catchupLike);

  const catchupPostLink = documentStub.createElement("a");
  catchupPostLink.setAttribute(
    "href",
    "https://www.linkedin.com/feed/update/urn:li:activity:1234567890/"
  );
  catchupPostLink.textContent = "View post";
  catchupCard.appendChild(catchupPostLink);

  const catchupOverlay = documentStub.createElement("div");
  catchupOverlay.className = "msg-overlay-conversation-bubble";
  catchupWrap.appendChild(catchupOverlay);

  const catchupOverlayHeader = documentStub.createElement("div");
  catchupOverlayHeader.className = "msg-overlay-bubble-header";
  catchupOverlay.appendChild(catchupOverlayHeader);

  const catchupOverlayLink = documentStub.createElement("a");
  catchupOverlayLink.setAttribute(
    "href",
    "https://www.linkedin.com/in/anand-dwivedi/"
  );
  catchupOverlayHeader.appendChild(catchupOverlayLink);

  const catchupOverlayName = documentStub.createElement("h2");
  catchupOverlayName.className = "msg-overlay-bubble-header__title";
  catchupOverlayName.textContent = "Anand Dwivedi";
  catchupOverlayLink.appendChild(catchupOverlayName);

  const catchupOldMessage = documentStub.createElement("div");
  catchupOldMessage.className = "msg-s-event-listitem__body";
  catchupOldMessage.textContent = "Looking forward to your note.";
  catchupOverlay.appendChild(catchupOldMessage);

  const catchupForm = documentStub.createElement("div");
  catchupForm.className = "msg-form";
  catchupOverlay.appendChild(catchupForm);

  const catchupPrefilledEditor = documentStub.createElement("div");
  catchupPrefilledEditor.className = "msg-form__contenteditable";
  catchupPrefilledEditor.setAttribute("contenteditable", "true");
  catchupPrefilledEditor.textContent =
    "Congrats on starting your new role at TekTrois Inc!";
  catchupForm.appendChild(catchupPrefilledEditor);

  const catchupFooter = documentStub.createElement("div");
  catchupFooter.className = "msg-form__footer";
  catchupForm.appendChild(catchupFooter);

  windowStub.location = {
    href: "https://www.linkedin.com/mynetwork/catch-up/",
    pathname: "/mynetwork/catch-up/",
    origin: "https://www.linkedin.com",
  };

  // Clicking LinkedIn's own card action remembers the card for the opened
  // prefilled message window and arms auto-like for after sending.
  documentStub.dispatch("click", makeEvent("click", catchupAction));
  triggerMutations();
  await new Promise((resolve) => setTimeout(resolve, 450));

  const catchupWishButton = await waitForValue(
    () => catchupCard.querySelector(".ai-reply-catchup-btn"),
    5000
  );
  const catchupCommentButton = await waitForValue(
    () => catchupCard.querySelector(".ai-reply-catchup-comment-btn"),
    5000
  );
  const catchupWindowButton = await waitForValue(
    () => catchupOverlay.querySelector(".ai-reply-msg-window"),
    5000
  );

  check("Catch-up card gets an AI Wish button", Boolean(catchupWishButton));
  check("Catch-up card gets an AI Comment button", Boolean(catchupCommentButton));
  check(
    "Catch-up message window gets an AI button inside it",
    Boolean(catchupWindowButton)
  );

  if (catchupWindowButton) {
    catchupWindowButton.click();
    const reframeSent = await waitFor(() =>
      sentMessages.some(
        (message) =>
          message.type === "GENERATE_REPLY" &&
          message.payload?.surface === "message" &&
          message.payload?.mode === "reframe" &&
          message.payload?.requireMention === true &&
          /TekTrois/i.test(message.payload?.postText || "") &&
          message.payload?.mention?.username === "anand-dwivedi" &&
          message.payload?.mention?.name === "Anand Dwivedi"
      )
    );
    check(
      "Catch-up prefilled message is reframed with the recipient @username",
      reframeSent
    );

    const reframeModals = body.querySelectorAll(".ai-reply-modal-container");
    const reframeModal = reframeModals[reframeModals.length - 1];
    if (reframeModal && reframeModal.shadowRoot) {
      const insertButton = reframeModal.shadowRoot.querySelector(
        '[data-action="insert"]'
      );
      insertButton.dispatch("click", makeEvent("click", insertButton));
      const replaced = await waitFor(
        () =>
          normalize(catchupPrefilledEditor.textContent) === normalize(REPLY_TEXT),
        5000
      );
      check(
        "Insert replaces the prefilled Catch-up message in the open window",
        replaced,
        `(editor: "${catchupPrefilledEditor.textContent}")`
      );
    }
  }

  if (catchupCommentButton) {
    catchupCommentButton.click();
    const saved = await waitFor(
      () =>
        localStore.aiReplyPendingCatchupComment &&
        localStore.aiReplyPendingCatchupComment.name === "Anand Dwivedi" &&
        localStore.aiReplyPendingCatchupComment.username === "anand-dwivedi" &&
        /1234567890/.test(localStore.aiReplyPendingCatchupComment.activityId || ""),
      3000
    );
    check(
      "AI Comment saves the post + @username hand-off",
      saved,
      `(pending: ${JSON.stringify(localStore.aiReplyPendingCatchupComment)})`
    );
  }

  // Restore the Catch-up URL so the pending comment hand-off does not start on
  // this synthetic page during the auto-like check.
  windowStub.location.href = "https://www.linkedin.com/mynetwork/catch-up/";

  // Sending the Catch-up message marks the card answered: the Wish button
  // disappears and the post's Like control is clicked automatically.
  catchupAction.textContent = "Message sent";
  catchupAction.setAttribute("aria-label", "Message sent");
  triggerMutations();
  await new Promise((resolve) => setTimeout(resolve, 700));
  triggerMutations();

  const liked = await waitFor(() => catchupLiked === true, 6000);
  check("Catch-up post is liked automatically after the message is sent", liked);
  check(
    "AI Wish button disappears after the message is sent",
    catchupCard.querySelector(".ai-reply-catchup-btn") === null
  );

  // The saved hand-off now runs on the post page: it reads the post, generates
  // a comment tagged with the card's @username and writes it into the box.
  windowStub.location = {
    href: "https://www.linkedin.com/feed/update/urn:li:activity:1234567890/",
    pathname: "/feed/update/urn:li:activity:1234567890/",
    origin: "https://www.linkedin.com",
  };
  triggerMutations();

  const commentSent = await waitFor(
    () =>
      sentMessages.some(
        (message) =>
          message.type === "GENERATE_REPLY" &&
          message.payload?.surface === "comment" &&
          message.payload?.requireMention === true &&
          message.payload?.mention?.username === "anand-dwivedi" &&
          /hiring two backend engineers/i.test(message.payload?.postText || "")
      ),
    9000
  );
  check("AI Comment hand-off posts a tagged AI comment request on the post", commentSent);
  check(
    "AI Comment hand-off writes the comment into the post comment box",
    await waitFor(
      () =>
        commentEditor &&
        normalize(commentEditor.textContent) === normalize(REPLY_TEXT),
      5000
    )
  );

  windowStub.location = undefined;

  // ------------------------------------- chat-window context freshness -------
  windowStub.location = {
    href: "https://www.linkedin.com/messaging/",
    pathname: "/messaging/",
    origin: "https://www.linkedin.com",
  };

  function buildClassicThread(
    className,
    recipientName,
    profileSlug,
    messages,
    parent = body
  ) {
    const win = documentStub.createElement("div");
    win.className = className;
    parent.appendChild(win);

    const header = documentStub.createElement("div");
    header.className = "msg-overlay-bubble-header";
    win.appendChild(header);

    const link = documentStub.createElement("a");
    link.setAttribute(
      "href",
      `https://www.linkedin.com/in/${profileSlug}/`
    );
    header.appendChild(link);

    const title = documentStub.createElement("h2");
    title.className = "msg-overlay-bubble-header__title";
    title.textContent = recipientName;
    link.appendChild(title);

    const list = documentStub.createElement("ul");
    list.className = "msg-s-message-list";
    win.appendChild(list);

    messages.forEach((message, index) => {
      const item = documentStub.createElement("li");
      item.className = "msg-s-message-list__event";
      list.appendChild(item);

      const row = documentStub.createElement("div");
      row.className =
        "msg-s-event-listitem " +
        (message.outgoing
          ? "msg-s-event-listitem--me"
          : "msg-s-event-listitem--other");
      row._rect = {
        width: 300,
        height: 30,
        top: index * 40,
        left: 0,
        right: 300,
        bottom: index * 40 + 30,
      };
      item.appendChild(row);

      const text = documentStub.createElement("div");
      text.className = "msg-s-event-listitem__body";
      text.textContent = message.text;
      row.appendChild(text);
    });

    const form = documentStub.createElement("div");
    form.className = "msg-form";
    win.appendChild(form);

    const editor = documentStub.createElement("div");
    editor.className = "msg-form__contenteditable";
    editor.setAttribute("contenteditable", "true");
    form.appendChild(editor);

    const footer = documentStub.createElement("div");
    footer.className = "msg-form__footer";
    form.appendChild(footer);

    return { win, editor, footer };
  }

  // A long conversation whose latest message is a simple "Thank you so much".
  const recentHistory = [
    {
      text: "We worked together at Acme Corp on the billing platform.",
      outgoing: false,
    },
  ];
  for (let index = 1; index <= 9; index++) {
    recentHistory.push({
      text: `Earlier message number ${index} about the project.`,
      outgoing: index % 2 === 0,
    });
  }
  recentHistory.push({
    text: "Thanks for the quick call earlier.",
    outgoing: true,
  });
  recentHistory.push({ text: "Thank you so much", outgoing: false });

  const recentThread = buildClassicThread(
    "msg-thread recent-context-thread",
    "Priya Sharma",
    "priya-sharma",
    recentHistory
  );

  // A restyled chat with hashed classes and only a very old unrelated message
  // before the latest one. The fallback must keep the newest text, not the top.
  const restyledThread = documentStub.createElement("div");
  restyledThread.className = "conversation-shell restyled-thread";
  body.appendChild(restyledThread);

  const restyledHeader = documentStub.createElement("div");
  restyledHeader.className = "conversation-header";
  restyledThread.appendChild(restyledHeader);

  const restyledProfile = documentStub.createElement("a");
  restyledProfile.setAttribute(
    "href",
    "https://www.linkedin.com/in/riya-kapoor/"
  );
  restyledProfile.textContent = "Riya Kapoor";
  restyledHeader.appendChild(restyledProfile);

  const restyledMessages = documentStub.createElement("div");
  restyledMessages.className = "hashed-messages";
  restyledThread.appendChild(restyledMessages);

  const restyledOld = documentStub.createElement("div");
  restyledOld.className = "x91ka2";
  restyledOld.textContent =
    "We worked together at Northwind on many projects. " +
    "filler text ".repeat(250);
  restyledMessages.appendChild(restyledOld);

  const restyledLatest = documentStub.createElement("div");
  restyledLatest.className = "x91ka3";
  restyledLatest.textContent = "Thank you so much";
  restyledMessages.appendChild(restyledLatest);

  const restyledForm = documentStub.createElement("div");
  restyledForm.className = "chat-form";
  restyledThread.appendChild(restyledForm);

  const restyledEditor = documentStub.createElement("div");
  restyledEditor.className = "hashed-editor";
  restyledEditor.setAttribute("contenteditable", "true");
  restyledForm.appendChild(restyledEditor);

  const restyledSend = documentStub.createElement("button");
  restyledSend.setAttribute("aria-label", "Send");
  restyledForm.appendChild(restyledSend);

  // Two open chat bubbles plus a sidebar: clicking one bubble's button must
  // read only that conversation's messages.
  const bubbleShell = documentStub.createElement("div");
  bubbleShell.className = "messaging-page-shell";
  body.appendChild(bubbleShell);

  const sidebar = documentStub.createElement("div");
  sidebar.className = "msg-conversations-container";
  sidebar.textContent =
    "We worked together at Secret Corp on confidential things.";
  bubbleShell.appendChild(sidebar);

  const bubbleA = buildClassicThread(
    "msg-overlay-conversation-bubble",
    "Mia Chen",
    "mia-chen",
    [{ text: "Thanks, talk soon", outgoing: false }],
    bubbleShell
  );
  const bubbleB = buildClassicThread(
    "msg-overlay-conversation-bubble",
    "Noah Williams",
    "noah-williams",
    [{ text: "Thank you so much", outgoing: false }],
    bubbleShell
  );

  triggerMutations();
  const recentButton = await waitForValue(
    () => recentThread.win.querySelector(".ai-reply-msg-window"),
    4000
  );
  const restyledButton = await waitForValue(
    () => restyledThread.querySelector(".ai-reply-msg-window"),
    4000
  );
  const bubbleAButton = await waitForValue(
    () => bubbleA.win.querySelector(".ai-reply-msg-window"),
    4000
  );
  const bubbleBButton = await waitForValue(
    () => bubbleB.win.querySelector(".ai-reply-msg-window"),
    4000
  );

  check(
    "long chat windows get their own AI Reply button",
    Boolean(recentButton) && Boolean(bubbleAButton) && Boolean(bubbleBButton)
  );
  check(
    "restyled chat window gets its own AI Reply button",
    Boolean(restyledButton)
  );

  if (recentButton) {
    const before = sentMessages.length;
    recentButton.click();
    const sent = await waitFor(
      () => sentMessages.length > before,
      4000
    );
    const request = sentMessages.slice(-1)[0];
    const context = request?.payload?.postText || "";
    const lines = context.split("\n");

    check("long chat window requested a reply", sent);
    check(
      "chat context ends with the actual latest message",
      lines[lines.length - 1] === "Priya Sharma: Thank you so much",
      `(last line: "${lines[lines.length - 1]}")`
    );
    check(
      "chat context keeps the recent messages before it",
      context.includes("Thanks for the quick call earlier.") &&
        context.includes("You: Thanks for the quick call earlier."),
      `(context: ${context})`
    );
    check(
      "chat context drops older unrelated history",
      !context.includes("worked together") &&
        !context.includes("Earlier message number 1 "),
      `(context: ${context})`
    );
  }

  if (restyledButton) {
    const before = sentMessages.length;
    restyledButton.click();
    const sent = await waitFor(
      () => sentMessages.length > before,
      4000
    );
    const request = sentMessages.slice(-1)[0];
    const context = request?.payload?.postText || "";

    check("restyled chat window requested a reply", sent);
    check(
      "restyled chat fallback keeps the latest message",
      context.includes("Thank you so much"),
      `(context: ${context})`
    );
    check(
      "restyled chat fallback drops old unrelated history",
      !context.includes("worked together"),
      `(context: ${context.slice(0, 120)})`
    );
    check(
      "restyled chat resolves its recipient for @tagging",
      request?.payload?.mention?.username === "riya-kapoor" &&
        request?.payload?.mention?.name === "Riya Kapoor",
      `(mention: ${JSON.stringify(request?.payload?.mention)})`
    );
  }

  if (bubbleBButton) {
    const before = sentMessages.length;
    bubbleBButton.click();
    const sent = await waitFor(
      () => sentMessages.length > before,
      4000
    );
    const request = sentMessages.slice(-1)[0];
    const context = request?.payload?.postText || "";

    check("chat bubble requested a reply", sent);
    check(
      "chat bubble reads only its own conversation",
      context.includes("Noah Williams: Thank you so much") &&
        !context.includes("talk soon") &&
        !context.includes("Secret Corp"),
      `(context: ${context})`
    );
    check(
      "chat bubble resolves the right recipient",
      request?.payload?.mention?.username === "noah-williams",
      `(mention: ${JSON.stringify(request?.payload?.mention)})`
    );
  }

  windowStub.location = undefined;

  // ------------------------------- open shadow DOM messaging overlay --------
  // LinkedIn's newer compose overlay renders inside an open shadow root
  // (#interop-outlet). Normally document.querySelectorAll cannot see it; the
  // shadow-piercing scanner must still find the window and inject AI Reply.
  const shadowHost = documentStub.createElement("div");
  shadowHost.setAttribute("id", "interop-outlet");
  const shadowApp = documentStub.createElement("div");
  shadowApp.className = "interop-shadow-app";

  const shadowBubble = documentStub.createElement("div");
  shadowBubble.className = "msg-overlay-conversation-bubble";
  shadowBubble.setAttribute("role", "dialog");
  shadowBubble.setAttribute("aria-label", "Messaging");
  shadowBubble.setAttribute(
    "data-view-name",
    "message-overlay-conversation-bubble-item"
  );
  shadowBubble.setAttribute(
    "data-msg-overlay-conversation-bubble-is-minimized",
    "false"
  );
  shadowApp.appendChild(shadowBubble);

  const shadowHeader = documentStub.createElement("div");
  shadowHeader.className = "msg-overlay-bubble-header";
  shadowBubble.appendChild(shadowHeader);

  const shadowProfileLink = documentStub.createElement("a");
  shadowProfileLink.setAttribute(
    "href",
    "https://www.linkedin.com/in/nisha-verma/"
  );
  shadowHeader.appendChild(shadowProfileLink);

  const shadowTitle = documentStub.createElement("h2");
  shadowTitle.className = "msg-overlay-bubble-header__title";
  shadowTitle.textContent = "Nisha Verma";
  shadowProfileLink.appendChild(shadowTitle);

  const shadowIncoming = documentStub.createElement("div");
  shadowIncoming.className = "msg-s-event-listitem__body";
  shadowIncoming.textContent = "Could you send over the revised launch timeline?";
  shadowBubble.appendChild(shadowIncoming);

  const shadowForm = documentStub.createElement("div");
  shadowForm.className = "msg-form";
  shadowBubble.appendChild(shadowForm);

  const shadowEditor = documentStub.createElement("div");
  shadowEditor.setAttribute("contenteditable", "true");
  shadowEditor.setAttribute(
    "aria-label",
    "Write a message\u2026"
  );
  shadowForm.appendChild(shadowEditor);

  const shadowFooter = documentStub.createElement("div");
  shadowFooter.className = "msg-form__footer";
  shadowForm.appendChild(shadowFooter);

  const shadowRootFixture = {
    host: shadowHost,
    querySelectorAll(selector) {
      return shadowApp.querySelectorAll(selector);
    },
    querySelector(selector) {
      return shadowApp.querySelector(selector);
    },
  };
  shadowHost.shadowRoot = shadowRootFixture;

  // Simulate LinkedIn mounting the shadow host and its shadow tree.
  body.appendChild(shadowHost);
  observers.forEach((observer) => {
    observer.callback([{ addedNodes: [shadowHost] }]);
  });

  const shadowButton = await waitForValue(
    () => shadowBubble.querySelector(".ai-reply-msg-window"),
    4000
  );
  check(
    "chat window inside an open shadow root gets an AI Reply button",
    Boolean(shadowButton)
  );
  check(
    "only one inline button is added inside the shadow messaging composer",
    shadowBubble.querySelectorAll(".ai-reply-msg-window").length === 1,
    `(found ${shadowBubble.querySelectorAll(".ai-reply-msg-window").length})`
  );

  if (shadowButton) {
    const before = sentMessages.length;
    shadowButton.click();
    const sent = await waitFor(
      () => sentMessages.length > before,
      4000
    );
    const request = sentMessages.slice(-1)[0];

    check("shadow-root chat button requests a reply", sent);
    check(
      "shadow-root chat button reads the conversation in its shadow tree",
      /revised launch timeline/i.test(request?.payload?.postText || ""),
      `(context: ${request?.payload?.postText || ""})`
    );
    check(
      "shadow-root chat button resolves the recipient @mention",
      request?.payload?.mention?.username === "nisha-verma" &&
        request?.payload?.mention?.name === "Nisha Verma",
      `(mention: ${JSON.stringify(request?.payload?.mention)})`
    );
  }

  windowStub.location = undefined;

  console.log("\n--- content script console output ---");
  logs.forEach(([level, message]) => console.log(`  [${level}] ${message}`));

  if (failures.length) {
    console.log(`\n${failures.length} check(s) failed: ${failures.join(", ")}`);
    process.exit(1);
  }

  console.log("\nAll smoke checks passed.");
  process.exit(0);
}

main().catch((error) => {
  console.error("\nSmoke test crashed:", error);
  process.exit(1);
});
