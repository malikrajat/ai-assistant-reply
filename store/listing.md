# Chrome Web Store listing

Copy each block into the matching field in the Chrome Web Store developer dashboard.
The short description is the same string that lives in `public/manifest.json`; keep the two in
sync when the wording changes.

## Quick fill: dashboard fields

| Dashboard field | Value to enter |
| --- | --- |
| Description (detailed) | Use the **Detailed description** block below |
| Summary / short description | Use the **Short description** block below (128 of 132 characters) |
| Official URL | `https://rajatmalik.dev/` — select it from the dropdown; verify this domain in Google Search Console with the publishing account first if it is not listed |
| Homepage URL | `https://github.com/malikrajat/ai-assistant-reply` |
| Support URL | `https://github.com/malikrajat/ai-assistant-reply/issues` |
| Privacy policy URL | `https://github.com/malikrajat/ai-assistant-reply/blob/main/store/privacy-policy.md` |

## Store name

```text
LinkedIn AI Reply Assistant
```

## Short description (132 character limit)

```text
AI replies and drafts for LinkedIn comments, DMs, notes and posts. Works with Gemini, OpenAI, Claude, DeepSeek, Ollama and more.
```

The string above is 128 characters including spaces.

## Category

```text
Productivity
```

## Language

```text
English
```

## Official URL (verified publisher)

The **Official URL** field is a dropdown, not a free-text box. It lists only websites that Google
Search Console has verified as belonging to the publishing account, and the selected link is shown
under the listing title as the verified publisher URL.

Choose from the dropdown:

```text
https://rajatmalik.dev/
```

This is the project author's official portfolio domain (also listed in the README). If
`rajatmalik.dev` is not in the dropdown, add and verify it in Google Search Console using the same
Google account that owns the Chrome Web Store developer account, then return to the listing. The
field is optional: if you do not want verified publisher status, leave it empty. Do not paste the
GitHub repository URL here; GitHub is not the verified publisher site, so it will not appear in the
picker.

## Store support contact (optional)

If the dashboard asks for a support contact email, use:

```text
support@rajatmalik.dev
```

## Homepage URL

```text
https://github.com/malikrajat/ai-assistant-reply
```

This is the project's official repository: documentation, source, releases and build instructions.

## Support URL

```text
https://github.com/malikrajat/ai-assistant-reply/issues
```

Use this public issue tracker for bug reports and feature requests.

## Privacy policy URL

```text
https://github.com/malikrajat/ai-assistant-reply/blob/main/store/privacy-policy.md
```

The URL above works only after `store/privacy-policy.md` is pushed to the public repository. If the
repository is private or you prefer a dedicated page, host the same policy on GitHub Pages or your
own site and use that URL instead.

## Detailed description (16,000 character limit)

```text
Write better LinkedIn replies in seconds — without sounding like a bot.

LinkedIn AI Reply Assistant adds an AI writer beside the LinkedIn text boxes you already use. It drafts comments, messages, connection notes, Catch-up greetings and post drafts with the AI provider you choose, so you can stop starting from a blank box and join the conversation with something worth reading.

WHY YOU SHOULD INSTALL IT

• Reply faster without sounding generic. Each prompt fits the place: a public comment, a private message, a connection note and a post are written differently.
• You stay in control. Generated text is prepared for your review in a review dialog or in LinkedIn's own composer. Edit it, regenerate it, copy it or insert it yourself. The extension never clicks Send or Post.
• It sounds like you, not a template. Choose Professional, Polite, Friendly or Concise, set the length, and add the recipient's @mention when it helps.
• Use the AI you already trust. Bring your own API key for Google Gemini, OpenAI, Anthropic Claude, DeepSeek, Groq, Mistral, OpenRouter, xAI Grok, Perplexity, Moonshot and more, or run a local model with Ollama, LM Studio or vLLM. You are not tied to one provider or one subscription.
• It fits real LinkedIn work. Congratulate someone on a new role, answer a comment that deserves a thoughtful reply, welcome a new connection, draft a message that does not sound copied, or turn notes into a post.
• Private by design. No account, no developer backend, no telemetry and no ads. Settings and API keys stay in Chrome storage, and prompts go directly from your browser to the provider you selected.

WHAT IT WRITES

• AI Reply — a comment on a post or newsletter, or the next message in a conversation.
• AI Note — a personalised connection-request note within LinkedIn's 300-character limit.
• AI Wish — a birthday, work-anniversary or new-role greeting on a Catch-up card.
• AI Comment — prepares a tagged comment on the person's post from a Catch-up card.
• AI Draft — a structured post draft based on the topic or notes you type.

GETTING STARTED

1. Install the extension and open its settings.
2. Pick your AI provider, paste your own API key and choose a model. Test the connection to make sure it works.
3. Open LinkedIn. Click AI Reply beside the text box where you want to write, or press Alt+Shift+G.
4. Review the draft. Edit it, regenerate it, copy it or insert it into LinkedIn's composer, then press LinkedIn's Send or Post button yourself.

The extension is free and open source under the MIT licence. You need a LinkedIn account in desktop Chrome and an API key from your chosen provider, or a local OpenAI-compatible model server.
```

## Graphics in this kit

| Field | File | Size |
| --- | --- | --- |
| Store icon | `icons/icon128.png` | 128x128 PNG |
| Screenshot 1 | `screenshots/01-review-and-edit.png` | 1280x800 PNG |
| Screenshot 2 | `screenshots/02-catch-up-actions.png` | 1280x800 PNG |
| Screenshot 3 | `screenshots/03-ai-greeting-review.png` | 1280x800 PNG |
| Screenshot 4 | `screenshots/04-popup-quick-settings.png` | 1280x800 PNG |
| Screenshot 5 | `screenshots/05-provider-settings.png` | 1280x800 PNG |
| Small promo tile (optional) | `promo/small-promo-tile-440x280.png` | 440x280 PNG |
| Marquee promo tile (optional) | `promo/marquee-promo-tile-1400x560.png` | 1400x560 PNG |

Suggested screenshot captions:

1. Review, edit and regenerate every reply before it reaches LinkedIn.
2. AI Wish, AI Comment and AI Reply buttons appear where you write.
3. Catch-up greetings are drafted for your review, then typed into LinkedIn's composer.
4. Tone, usage and page status are one click away in the toolbar popup.
5. Pick your provider, paste your own key and fetch its models.

## Single purpose

```text
LinkedIn AI Reply Assistant helps the user write AI-generated text for LinkedIn comments, messages, connection notes, Catch-up greetings and posts, using an AI provider that the user configures with their own API key. It only drafts text for the user to review; it never sends messages or posts.
```

## Permission justifications

### `storage`

```text
Stores the user's settings (provider choice, tone, character budget, feature toggles, and the per-provider API key, model and base URL) in chrome.storage.sync so preferences persist across browser sessions. Stores the daily usage counter in chrome.storage.local. No browsing data is stored.
```

### `activeTab`

```text
When the user clicks the extension toolbar button, the popup checks whether the active tab is a LinkedIn page and sends a message to that page's content script. The permission is used only after a user gesture and no browsing history is read or stored.
```

### LinkedIn host permissions (`https://www.linkedin.com/*`, `https://linkedin.com/*`, `https://*.linkedin.com/*`)

```text
Injects the extension's content script and stylesheet on LinkedIn so it can add the AI Reply / AI Draft / AI Note / AI Wish buttons next to LinkedIn's own text boxes, read the post, comment or conversation text needed for the draft the user requested, and insert the user-approved text into the composer. The extension never sends or posts content by itself.
```

### Loopback host permissions (`http://localhost/*`, `http://127.0.0.1/*`)

```text
Lets the user connect to OpenAI-compatible model servers running on their own machine, such as Ollama, LM Studio or vLLM, without an additional permission prompt.
```

### Built-in AI provider host permissions

```text
The extension calls the AI provider the user selects to generate text, test the connection, and, when requested, fetch that provider's model list. Requests go directly from the browser to the provider using the user's own key. The declared hosts cover the built-in provider endpoints (Google Gemini, OpenAI, Anthropic Claude, DeepSeek, Groq, Mistral, OpenRouter, OpenCode, xAI, Perplexity, Moonshot, Together AI, Fireworks AI, Hugging Face Inference, GitHub Models and Cerebras). No other hosts are contacted.
```

### Optional host permissions (`https://*/*`, `http://*/*`)

```text
Requested at runtime, for one origin at a time, only when the user saves, tests or fetches models from a custom OpenAI-compatible endpoint outside the built-in hosts. The extension does not request this permission on install.
```

### Command (`Alt+Shift+G`)

```text
Registers an optional keyboard shortcut that triggers AI generation for the LinkedIn text box the user is focused on. The shortcut can be changed at chrome://extensions/shortcuts.
```

### Web-accessible resource (`styles.css`)

```text
The content script's stylesheet must be reachable from LinkedIn pages so the injected buttons and modal are styled. It contains only CSS and no user data.
```

### Remote code

```text
No. All extension JavaScript is bundled in the package. The extension does not load or execute remote scripts, modules, styles or WebAssembly, and it does not use eval. Network requests to AI providers exchange JSON only.
```

## Privacy practices: suggested answers

Confirm these against the current dashboard wording and against your deployed build before you
submit. They follow what the code in this repository actually does. For paste-ready answers for every
field in the Privacy practices tab, see `privacy-practices.md`.

### Data the extension handles

| Dashboard data type | Select? | Why |
| --- | --- | --- |
| Website content | Yes | The text of the LinkedIn post, article or conversation the user acts on is sent to the user's chosen provider to generate the requested text. |
| Personal communications | Yes | Comments, messages, connection notes and greetings may be included in the prompt sent to the chosen provider. |
| Authentication information | Yes | The provider API key the user enters is stored in Chrome storage and sent to that provider to authenticate requests. It is never sent to the developer. |
| Personally identifiable information | Yes, if names are included | The post or message author's name and handle can be part of the context sent to the provider. The extension has no developer server and stores no profile database. |
| Health, financial, payment, location, web history, user activity | No | The extension does not collect these categories. It does not read browsing history or activity outside the LinkedIn page the user is using. |

If you prefer the narrowest truthful answer, describe the handled data as: website content, personal
communications, authentication information (provider key) and any names visible in the text the user
chooses to send to their provider.

### Limited Use wording

```text
Data is used only to provide the extension's single purpose: generating the LinkedIn text the user requests with the AI provider the user configures. Data is not sold, not used for advertising, not used for profiling, and not used for creditworthiness or lending decisions. The only recipient is the AI provider selected by the user (or the user's own local model server). The developer operates no server and receives no user data.
```

### Data retention and deletion

```text
The extension does not persist prompts, post text or generated replies; they exist in memory for the request. Settings and provider keys remain in Chrome storage until the user clears them in the extension or uninstalls the extension. Daily usage counts remain in chrome.storage.local until removed. The AI provider's own retention is governed by that provider's privacy policy.
```

### Account and data deletion

```text
No developer account exists. The user can remove all extension data at any time by deleting the extension from Chrome (or by clearing extension storage). Provider keys can be revoked from the provider's dashboard.
```

### Children

```text
Not directed to children. The extension is a writing tool for LinkedIn users and is not intended for anyone under 13 (or under 16 in the EEA and UK).
```
