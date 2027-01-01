# Chrome Web Store - Test instructions for reviewers

Use this text for the **Test instructions / Additional instructions** field in the Chrome Web Store
submission form. The extension has no account system and bundles no API key, so the instructions
below let a reviewer exercise the full generate -> review -> insert flow without any credential.

## Paste into "Additional instructions"

```text
The extension has no account or login and bundles no API key. For review without a real provider key, run the local mock AI provider provided in the public repository (Node.js 18+):

1. Download https://raw.githubusercontent.com/malikrajat/ai-assistant-reply/main/scripts/reviewer-mock-server.mjs and run: node reviewer-mock-server.mjs (or clone the repo and run: npm run review:mock). It serves http://127.0.0.1:8787/v1 locally and returns a fixed sample reply.
2. Click the extension icon -> Full Settings. Choose AI Provider "Custom (OpenAI-compatible)". Base URL: http://127.0.0.1:8787/v1. API Key: leave empty. Model: mock-model. Click Save Settings, then Test Connection. Expected: "Connection successful!" with a sample reply.
3. Open https://www.linkedin.com/feed/ and sign in with any LinkedIn account (the extension has no login of its own; no test credentials are supplied). Reload the tab after installing the extension.
4. In a post's comment box click "AI Reply" (or press Alt+Shift+G). The review dialog shows the generated reply. Use Regenerate, Copy or Insert. Insert writes into the comment box only; the extension never clicks Post or Send. Click Post only if you want to publish; otherwise clear the box.
5. Other surfaces: Messages -> AI Reply; Catch up -> AI Wish / AI Comment.

A real provider with the reviewer's own API key also works: select it, enter the key and model, Save Settings, Test Connection, then continue from step 3.
```

## Test account credentials

- Extension account: **none required** - there is no login, registration or developer backend.
- API key: **none bundled** - the extension uses the reviewer's own provider key or the local mock
  provider above.
- LinkedIn account: use the reviewer's own LinkedIn account. No shared LinkedIn test account exists
  for this extension.

If the form requires a value in a username/password box, state "Not applicable - the extension has
no login. See Additional instructions for a no-key test setup."

## Detailed walkthrough

### A. Start the mock AI provider (no API key needed)

Requires Node.js 18 or newer. No `npm install` is needed for this script.

1. Download `scripts/reviewer-mock-server.mjs` from the public repository:
   <https://raw.githubusercontent.com/malikrajat/ai-assistant-reply/main/scripts/reviewer-mock-server.mjs>
2. Open a terminal in the folder containing the file and run:

   ```bash
   node reviewer-mock-server.mjs
   ```

   Alternatively, clone the repository and run `npm run review:mock`.

3. Leave the terminal running. It prints:

   ```text
   Mock AI provider running at http://127.0.0.1:8787/v1
   ```

The mock implements `GET /v1/models` (returns `mock-model`) and `POST /v1/chat/completions` (returns a
fixed friendly reply). It listens only on `127.0.0.1`; nothing leaves the machine. Keep the port in
mind if it is already in use.

### B. Configure the extension

1. Click the extension toolbar icon, then **Full Settings**. On first install the options page opens
   automatically.
2. Set **AI Provider** to **Custom (OpenAI-compatible)**.
3. **Base URL**: `http://127.0.0.1:8787/v1`
4. **API Key**: leave empty.
5. **Model**: `mock-model`
6. Click **Save Settings**, then **Test Connection**.
7. Expected result: `Connection successful! ✓ Sample: "Thanks for sharing this update —
   congratulations! Wishing you every success."`

The loopback host is already declared in the manifest, so Chrome should not ask for an extra host
permission for `127.0.0.1`.

### C. Test the core LinkedIn flow

1. Open <https://www.linkedin.com/feed/> and sign in with the reviewer's LinkedIn account.
2. Reload the tab after installing or updating the extension.
3. Find a post with a comment box ("Add a comment..." or similar) and click the **AI Reply** button
   beside it. Alternatively focus the box and press `Alt+Shift+G`.
4. The extension sends the post context to the configured provider and opens the **AI Reply -
   review & edit** dialog with the generated text.
5. Use **Regenerate**, **Copy** or **Insert**. **Insert** writes the approved text into LinkedIn's
   own comment box and stops. The extension never clicks **Post** or **Send**; press Post only if
   you want to publish the test comment, otherwise clear the box.

Other surfaces to try:

| Surface | What appears | What it does |
| --- | --- | --- |
| Post comments / newsletter comments | `AI Reply` | Drafts a comment on the post |
| Messages / InMail | `AI Reply` | Drafts the next message in the conversation |
| Connection request note | `AI Note` | Drafts a note within LinkedIn's 300-character limit |
| Catch up cards | `AI Wish` / `AI Comment` | Drafts a birthday or congratulations greeting / a tagged comment on the person's post |
| Post composer | `AI Draft` | Turns your topic or notes into a post draft |

### D. Using a real AI provider instead

1. In Full Settings choose Google Gemini, OpenAI, Anthropic Claude, DeepSeek, Groq, Mistral,
   OpenRouter, xAI Grok, Perplexity, Ollama or any other listed provider.
2. Enter a reviewer-owned API key (local providers such as Ollama need none) and a valid model.
3. Click **Save Settings**, then **Test Connection**.
4. Continue from step C.3.

### E. Optional offline UI check without a LinkedIn account

The public repository contains a LinkedIn-shaped demo fixture. It loads the real built content
script with a deterministic stubbed provider and stubbed LinkedIn actions, so the buttons, review
dialog and insertion flow can be checked without a LinkedIn login or API key.

```bash
git clone https://github.com/malikrajat/ai-assistant-reply.git
cd ai-assistant-reply
npm install
npm run build
python -m http.server 8123
```

Then open <http://127.0.0.1:8123/demo/mynetwork/catch-up/all/>. Click an **AI Wish**, **AI Comment**
or **AI Reply** button and use the review dialog. The fixture's provider returns fixed example
text; it does not call any AI service.

## Troubleshooting for reviewers

- **Test Connection says connection failed**: confirm the mock terminal is still running and the
  Base URL is exactly `http://127.0.0.1:8787/v1` (not just `http://127.0.0.1:8787`). The Model
  must be `mock-model`. Check that nothing else is using port 8787.
- **No AI button appears on LinkedIn**: reload the LinkedIn tab after installing the extension,
  confirm the page URL is on `linkedin.com`, and check that the popup's **Page Status** says the
  extension is ready. LinkedIn layouts change; feed comment boxes, message composers and Catch up
  cards are the most reliable places to test.
- **The review dialog shows an error**: open the extension's service worker console from
  `chrome://extensions` and confirm the last provider request reached the configured endpoint.
- **Mock reply is always the same**: expected. The mock returns a fixed sample to prove that the
  extension, provider configuration, review dialog and insertion work. Response quality is a
  property of the real AI provider and model the user selects.

## Before submitting

These instructions reference
`https://raw.githubusercontent.com/malikrajat/ai-assistant-reply/main/scripts/reviewer-mock-server.mjs`.
Push the repository (including `scripts/reviewer-mock-server.mjs`) to the public `main` branch before
submitting so reviewers can download it. If you prefer not to publish the mock, replace step 1 with
the provider details of a test key you are willing to share, and remove the mock-server URL.
