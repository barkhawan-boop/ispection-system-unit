# App update registry

## 2026-12-07 — Reduce app file storage quota to 1 GB

- Reduced the shared storage limit from 5 GB to 1 GB, leaving up to 9 GB-month of the account's Standard R2 allowance for other apps, depending on account-wide usage.
- Updated the upload error, storage usage label, and deployment notes.
- Files: `worker.js`, `app.js`, `README.md`, `CHANGELOG.md`.
- Publish status: **Deployed to UTVT** (version `48f68178-36e8-4ed8-b9aa-e9abd16fce54`).

Record each app change here with its date, summary, files, and publish status. Keep the newest entry first.

## 2026-12-01 — Add close button to inspector note modal

- Added an × close button in the top-left corner of the note modal, where marked; it uses the existing close flow so the current draft is autosaved.
- Bumped asset cache keys so the browser requests the updated interface files.
- Files: `app.js`, `index.html`, `styles.css`, `CHANGELOG.md`.
- Publish status: **Pending deployment**.

## 2026-12-01 — Remove inspector note modal header

- Added a note-dialog-only CSS override that hides the header if stale markup is served, and bumped the asset cache keys so browsers request the current files.
- The current note dialog markup already omits the header; this safeguard targets only `#noteDialog`, leaving the file-storage dialog header intact.
- Files: `styles.css`, `index.html`, `CHANGELOG.md`.
- Publish status: **Pending deployment**.

## 2026-12-01 — Inspector notes and note history

- Added a per-inspector **یاداشت** button in the top action bar beside **چاپکردنی هەموو**.
- Notes are stored on each inspector, autosaved while editing, and can be reopened from that inspector's saved-note dropdown.
- Fixed note switching: capture the selected note ID before autosaving, since autosave rebuilds the dropdown and changes its selection.
- Inspector name and phone populate automatically; notes remain editable and persist with app data.
- Files: `app.js`, `index.html`, `styles.css`.
- Publish status: **Not published from Codex**. Wrangler deployment previously failed in this environment with `spawn EPERM`; the user later showed a Cloudflare dashboard deployment, but that screenshot does not establish whether it includes this latest dropdown and button fix.

## Registry notes

- Add an entry after each code change and update its publish status only after confirming the Cloudflare deployment result.
- Preserve previous entries; do not overwrite the history.
## UTVT deployment

- Added the `user_data` D1 migration for cloud sync on a fresh database.
- Excluded the local `.git` repository from public static assets.

