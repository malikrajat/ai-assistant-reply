# Privacy Policy - LinkedIn AI Reply Assistant

**Last updated:** 1 January 2027

LinkedIn AI Reply Assistant ("the extension") is an open-source Chrome extension that helps you
draft text for LinkedIn comments, messages, connection notes, Catch-up greetings and posts. This
policy explains what data the extension handles and where it goes.

## Summary

- The developer operates no backend, no account system and no analytics service.
- There is no telemetry, advertising, tracking or profiling.
- The extension sends text to the AI provider **you** choose, using **your** API key, only to
  generate the draft you requested.
- The extension does not keep a history of post text, prompts or generated replies.

## Data you provide

### AI provider API key and settings

You enter an API key for the provider you select, along with settings such as the model, base URL,
tone, character budget, feature toggles and daily usage limit. These are stored in Chrome's
`chrome.storage.sync`, which may synchronise through your own Chrome account if Chrome sync is
enabled. The daily usage counter is stored in `chrome.storage.local`.

Your provider API key is sent only to that provider when the extension makes a request to it. It is
never sent to the developer. It is not placed in LinkedIn pages; provider calls run in the
extension's service worker.

If you use a local model server (Ollama, LM Studio, vLLM or another OpenAI-compatible server), the
key is optional and requests go to the address you configure.

### Text you ask the extension to draft

When you press an AI button, insert a shortcut, press Test Connection or allow an unread
conversation to be auto-drafted, the extension reads the text needed for that request: for example
the post, the selected text, the latest messages in a conversation, the draft already in a
composer, the author or recipient name, the surface type, your tone and your character budget.

That text is sent directly from your browser to the AI provider you configured (or to your local
server) so it can return a draft. It is not sent to the developer. The extension itself does not
persist prompts, context, replies or a post history; they exist in memory for the request.

For debugging, the extension writes the prompt and raw reply to the browser's local developer
console for its service worker. Those messages stay on your computer and are not uploaded. Clear
the service worker console before sharing browser diagnostics or a screen.

Generated text is shown in a review dialog. Nothing is written to a LinkedIn composer until you
press **Insert** (or approve the equivalent action). The extension never clicks LinkedIn's Send
or Post button; you send or post the text yourself. If you enable **Auto-draft unread messages**,
opening an unread conversation may make one provider request to prepare a draft for your review.

## How data is used

Data is used only to provide the extension's single purpose: drafting LinkedIn text that you
request, using the AI provider you configure. It is not sold, not used for advertising, not used
for profiling, and not used for creditworthiness or lending decisions.

## Who receives data

- **Your AI provider.** The provider you select receives the text included in your prompt and your
  API key (or no key, for a local server). Its use of that data is governed by its own privacy
  policy and terms. Requests go directly from your browser to the provider; the developer is not an
  intermediary.
- **Your local model server**, if you choose one. In that case data stays on machines you control.
- **Chrome storage**, for settings, keys and the local usage counter, as described above.

The developer does not receive, sell, rent or share your data. No analytics, crash reports,
advertising identifiers or tracking pixels are used.

## Permissions and why they exist

- **`storage`** - persist your settings in Chrome sync storage and the usage counter in local
  storage.
- **`activeTab`** - after you click the extension toolbar button, let the popup check the active
  tab and contact the LinkedIn content script. No browsing history is read or stored.
- **LinkedIn host access** - inject the buttons and stylesheet on LinkedIn, read the text needed to
  write the draft you request, and insert text you approve into the composer.
- **Loopback host access** (`localhost`, `127.0.0.1`) - let you use local model servers.
- **Built-in provider host access** - call the AI provider you select to generate text, test the
  connection and, when requested, list models. Requests go directly to that provider with your key.
- **Optional host access** (`https://*/*`, `http://*/*`) - requested one origin at a time, only when
  you save, test or list models on a custom OpenAI-compatible endpoint. It is not requested on
  install.

The extension has no `tabs`, `scripting`, `<all_urls>` or externally connectable surface.

## Data retention and deletion

The extension stores no post, prompt or reply history. Settings, provider keys and the usage
counter remain in Chrome storage until you clear them in the extension or uninstall it. You can
revoke a provider API key at any time from that provider's dashboard.

Data held by your AI provider is retained according to that provider's own policy. The developer
has no access to it and cannot delete it on your behalf.

## Security

Provider calls are made from the extension's service worker with your key. The key is not injected
into LinkedIn pages, and content scripts run in an isolated world. The extension ships its own
JavaScript and CSS and does not load or execute remote code. No method of storage or transmission
is completely secure; treat your API key like any other credential and use a key with appropriate
limits.

## International transfers

If you choose a cloud provider, your browser sends the prompt directly to that provider, which may
process it in countries other than yours according to its own terms. If you use a local model
server, the data stays on the machine or network you configured.

## Children

The extension is not directed to children. It is a writing tool for LinkedIn users and is not
intended for anyone under 13 years of age (or under 16 in the EEA and UK).

## Changes to this policy

Changes are published in this file in the project's public repository, with the "Last updated" date
above. Continued use after a change means the updated policy applies.

## Contact

Questions or requests about this policy can be raised at
<https://github.com/malikrajat/ai-assistant-reply/issues>.

---

LinkedIn is a trademark of LinkedIn Corporation. This extension is an independent project and is
not affiliated with, endorsed by, or sponsored by LinkedIn.
