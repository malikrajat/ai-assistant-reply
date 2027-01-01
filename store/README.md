# Chrome Web Store submission kit

Everything needed to publish **LinkedIn AI Reply Assistant** lives here. The `npm run zip` command
builds and verifies the extension, then wraps this folder and the extension icons into a release
archive.

## What `npm run zip` produces

| Archive in `release/` | Purpose |
| --- | --- |
| `ai-assistant-reply-<version>.zip` | Upload this file to the Chrome Web Store. It contains only the runtime extension: `manifest.json` at the zip root, bundles, HTML/CSS, and icons (16, 32, 48, 128 px + source SVG). No source maps, tests, source code or store graphics. |
| `ai-assistant-reply-<version>-store-assets.zip` | The listing kit: this README, `listing.md`, `privacy-policy.md`, all extension icons, the five screenshots and both promo tiles. |

The packer refuses to build if the package and manifest versions differ, the manifest short
description exceeds the 132-character Chrome Web Store limit, any manifest-referenced file is
missing, or an icon, screenshot or promo image has the wrong dimensions.

## Kit contents

| Path | Use in the dashboard |
| --- | --- |
| `listing.md` | Copy-paste store name, short description, detailed description, category, URLs, permission justifications and suggested privacy-practice answers. |
| `privacy-practices.md` | Copy-paste answers for the Privacy practices tab: single purpose, every permission justification, remote code, data usage checkboxes and the privacy policy URL. |
| `test-instructions.md` | Copy-paste reviewer instructions for the submission form, including a no-API-key test path using the local mock provider. |
| `privacy-policy.md` | Host at a public URL and paste that URL into the Privacy policy URL field. |
| `icons/icon128.png` | Store icon (128x128). |
| `screenshots/01-review-and-edit.png` | Screenshot 1. |
| `screenshots/02-catch-up-actions.png` | Screenshot 2. |
| `screenshots/03-ai-greeting-review.png` | Screenshot 3. |
| `screenshots/04-popup-quick-settings.png` | Screenshot 4. |
| `screenshots/05-provider-settings.png` | Screenshot 5. |
| `promo/small-promo-tile-440x280.png` | Optional small promo tile. |
| `promo/marquee-promo-tile-1400x560.png` | Optional marquee promo tile. |
| `icons/icon16.png`, `icon32.png`, `icon48.png`, `icon.svg` | Toolbar/extension icons and source art (also inside the extension zip). |

## Publish checklist

1. Bump the version in **both** `package.json` and `public/manifest.json`; the packer fails if they
   differ.
2. Run `npm install` (only needed the first time) and then `npm run zip`.
3. Load `dist/` in Chrome with **Load unpacked** and smoke-test the build you are about to upload.
4. Push this repository so `store/privacy-policy.md` is publicly reachable, or host the policy on
   your own site and update the privacy policy URL in `listing.md`.
5. In the Chrome Web Store developer dashboard choose **Add new item** and upload
   `release/ai-assistant-reply-<version>.zip`.
6. Fill the **Store listing** tab from `store/listing.md`, upload the 128 px store icon, the five
   screenshots in order, and the promo tiles if you want them featured.
7. Complete the **Privacy practices** tab from `store/privacy-practices.md`: paste the single purpose
   and permission justifications, select "No" for remote code, tick the four data types and all three
   certifications, and add the privacy policy URL. The answers match this codebase: data goes only
   to the AI provider the user configures, the developer runs no server, and no telemetry exists.
   Confirm the wording in the live dashboard before submitting.
8. Check the **Distribution** tab (visibility, regions, pricing), accept the developer agreement
   and submit for review.

When the submission form asks for test instructions, paste the block from
`store/test-instructions.md`. It explains how reviewers can run the local mock AI provider
(`npm run review:mock`) and test generation without an API key or extension account. Push
`scripts/reviewer-mock-server.mjs` to the public repository before submitting so the download URL in
those instructions works.

Also confirm that your use of the LinkedIn name, the extension name and any LinkedIn-style visuals
follows LinkedIn's brand guidelines and Chrome Web Store policies before you publish.

## Commands

```bash
# Build, verify and create both release archives
npm run zip

# Package the existing dist/ without rebuilding
npm run pack

# Regenerate the 16/32/48/128 px PNG icons from the same geometry as public/icons/icon.svg
npm run icons
```

## What the packer validates

- `dist/manifest.json` exists, is Manifest V3 and matches `package.json`'s version.
- `manifest.description` is present and no longer than 132 characters.
- Icons 16, 32, 48 and 128 are declared, exist and have the right pixel dimensions.
- Every file referenced by the manifest (service worker, popup, options, content scripts, web
  accessible resources, action icons) exists in `dist/`.
- Screenshots are PNGs at exactly 1280x800, one to five of them.
- Promo tiles, when present, are exactly 440x280 and 1400x560.
- The extension archive contains only runtime files; it excludes `src/` intermediates, source
  maps, `.gitkeep`, `Thumbs.db` and the old `GENERATE_ICONS.txt` note.

Both archives are written with a small dependency-free ZIP writer in `scripts/pack.mjs`.

## Screenshot provenance

The five screenshots were captured from the built extension, not mocked up in an image editor:

- `04` and `05` are the real toolbar popup and options page loaded as extension pages.
- `01`, `02` and `03` are the real content script, buttons and review modal running on
  `demo/mynetwork/catch-up/all/index.html`, with the extension stylesheet applied and the fixture's
  deterministic stubbed provider returning sample text.
- No real LinkedIn account, API key or personal data appears in any image. The fixture's broken
  avatar placeholders were replaced with neutral initials and its sample reply is clearly example
  text.
- The promo tiles are compositions of the real 128 px app icon and product wording.

If the UI changes, retake the screenshots so the listing matches the shipped extension.
