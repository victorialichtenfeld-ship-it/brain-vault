# Chrome Web Store listing

Upload `dist/brain-vault-sensor-<version>.zip` (made by `make extension-zip`).

## Steps (you do these: they need your Google account and a one-time $5 fee)

1. Go to https://chrome.google.com/webstore/devconsole and register as a developer.
2. Click **New item** and upload the zip.
3. Paste the text below into the listing, privacy and permission fields.
4. Add the screenshot `dist/store-screenshot-1280x800.png` and the icon `extension/icons/icon128.png`.
5. Submit for review (usually a few days).

## Name
Brain Data Vault Sensor

## Short description (132 chars max)
Turns your typing rhythm into focus, fatigue and stress scores. Key timing only, never the letters. Encrypted, and you own it.

## Category
Productivity

## Description
Your typing rhythm gives away how focused, tired or stressed you are. Brain Data Vault Sensor measures that rhythm while you use the web and hands it to your Brain Data Vault, where it is encrypted on your device and scored against your own normal.

What it records:
- When keys go down and up (not which key, except Backspace)
- How much the mouse moves and changes direction

What it never records:
- The letters you type, page text or page addresses
- Anything typed in password fields

Recordings wait in the extension until you open and unlock your vault at https://victorialichtenfeld-ship-it.github.io/brain-vault/, which encrypts them with AES-256 and writes only a fingerprint to a public test blockchain. You choose which apps may read your data, and can set a price per read. Pause or delete waiting recordings at any time from the popup.

This is a demo on the Sepolia test network. Scores are heuristics, not a medical reading.

## Single purpose
Measure typing rhythm (key timing and mouse movement, never content) and deliver it to the user's own Brain Data Vault page.

## Permission justifications
- **storage:** keeps recordings until the user's vault page collects them, and remembers the pause setting.
- **Host access (content script on all sites):** typing rhythm has to be measured on the pages where the user types. The script reads only event timing, never page content, and does nothing on password fields.

## Data usage disclosures
- Collects: "User activity" (keystroke timing and mouse movement). Not personally identifiable, not sold, not used for anything but the stated purpose.
- Not collected: personal info, health info, financial info, authentication info, communications, location, web history, website content.
- Certify: not sold to third parties; not used for unrelated purposes; not used for creditworthiness or lending.

## Privacy policy URL
https://victorialichtenfeld-ship-it.github.io/brain-vault/privacy.html

## Homepage URL
https://victorialichtenfeld-ship-it.github.io/brain-vault/
