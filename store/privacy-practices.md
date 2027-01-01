# Chrome Web Store - Privacy practices (copy-paste answers)

These are the exact answers for the Chrome Web Store **Privacy practices** tab for version 1.4.0.
They match `public/manifest.json` and `store/privacy-policy.md`.

## 1. Single purpose description

Paste into the **Single purpose description** field:

```text
LinkedIn AI Reply Assistant helps the user write AI-generated text for LinkedIn comments, messages, connection notes, Catch-up greetings and posts, using an AI provider that the user configures with their own API key. It only drafts text for the user to review; it never sends messages or posts.
```

## 2. Permission justifications

The Privacy practices tab lists every permission and host permission from the manifest. Paste the
matching block into each field. The same block can be reused for every permission listed under an
"Applies to" line.

### `storage`

```text
Stores the user's settings (AI provider, tone, character budget, feature toggles, and each provider's API key, model and base URL) in chrome.storage.sync, and the daily usage counter in chrome.storage.local, so preferences and limits persist between sessions. No browsing data is stored.
```

### `activeTab`

```text
After the user clicks the extension toolbar icon, the popup reads the active tab's URL to confirm it is a LinkedIn page and sends a ping to that page's content script so the popup can show whether the extension is ready. Used only after a user gesture; no browsing history is stored or sent.
```

### LinkedIn host permissions

Applies to:

- `https://www.linkedin.com/*`
- `https://linkedin.com/*`
- `https://*.linkedin.com/*`

```text
Injects the content script and stylesheet on LinkedIn to add the AI Reply, AI Draft, AI Note, AI Wish and AI Comment buttons next to LinkedIn's text boxes, read the post, comment, message or profile text needed for the draft the user requested, and insert user-approved text into LinkedIn's composer. The extension never clicks Send or Post.
```

### Local model server host permissions

Applies to:

- `http://localhost/*`
- `http://127.0.0.1/*`

```text
Lets the user connect to a local OpenAI-compatible AI server running on their own machine, such as Ollama, LM Studio or vLLM, so local models can be used without extra permission prompts.
```

### Built-in AI provider host permissions

Applies to all sixteen provider endpoints declared in `host_permissions`:

- `https://generativelanguage.googleapis.com/*` - Google Gemini
- `https://api.openai.com/*` - OpenAI
- `https://api.anthropic.com/*` - Anthropic Claude
- `https://api.deepseek.com/*` - DeepSeek
- `https://api.groq.com/*` - Groq
- `https://api.mistral.ai/*` - Mistral AI
- `https://openrouter.ai/*` - OpenRouter
- `https://opencode.ai/*` - OpenCode Console
- `https://api.x.ai/*` - xAI Grok
- `https://api.perplexity.ai/*` - Perplexity
- `https://api.moonshot.ai/*` - Moonshot AI
- `https://api.together.xyz/*` - Together AI
- `https://api.fireworks.ai/*` - Fireworks AI
- `https://router.huggingface.co/*` - Hugging Face Inference
- `https://models.github.ai/*` - GitHub Models
- `https://api.cerebras.ai/*` - Cerebras

```text
Direct API endpoint for an AI provider the user can choose. It is contacted only when the user selects that provider, to generate the LinkedIn text the user requested, test the connection, or fetch the provider's model list with the user's own API key. No developer server is involved.
```

### Optional host permissions

Applies to:

- `https://*/*`
- `http://*/*`

```text
Requested at runtime, one origin at a time, only when the user saves, tests or fetches models from a custom OpenAI-compatible endpoint that is not in the built-in provider list. The extension never requests this permission on install and does not access other sites.
```

## 3. Remote code

Select **"No, I am not using remote code."**

If a justification box is shown, paste:

```text
All executable code is bundled in the extension package. The extension does not load or execute remote scripts, modules, styles or WebAssembly, and it does not use eval. Requests to AI providers only exchange JSON data.
```

## 4. Data usage

The Data usage section uses checkboxes, not a text box.

### First group: user data the extension collects

Tick these four boxes:

- [x] **Personally identifiable information** - the name or handle of the post or message author can be
  part of the text sent to the user's chosen provider to write the requested draft.
- [x] **Authentication information** - the provider API key the user enters is stored in Chrome
  storage and sent only to that provider to authenticate requests. It is never sent to the developer.
- [x] **Personal communications** - comments, messages, connection notes and greetings can be
  included in the prompt sent to the user's chosen provider.
- [x] **Website content** - the LinkedIn post, article or conversation text the user acts on is sent
  to the user's chosen provider to generate the requested text.

Leave these boxes unticked:

- [ ] Health information
- [ ] Financial and payment information
- [ ] Location
- [ ] Web history
- [ ] User activity
- [ ] Any other category not listed above

### Second group: certifications

Tick all three boxes:

- [x] I do not sell or transfer user data to third parties, outside of the approved use cases
- [x] I do not use or transfer user data for purposes that are unrelated to my item's single purpose
- [x] I do not use or transfer user data to determine creditworthiness or for lending purposes

### Optional explanation, if the dashboard shows a free-text box

```text
Data is used only to generate the LinkedIn draft the user requests, using the AI provider the user configures. Prompts go directly from the user's browser to that provider, or to the user's own local model server. The developer operates no server, receives no user data, and does not sell, share, advertise with or profile this data.
```

## 5. Privacy policy URL

Paste into the **Privacy policy URL** field:

```text
https://github.com/malikrajat/ai-assistant-reply/blob/main/store/privacy-policy.md
```

This URL works once the repository is public and this file has been pushed to the `main` branch.
