# SF Service Record

A desktop application for fleet mechanics to fill out, save, and share
vehicle service records as PDFs, built for **St. Francis Electric** to
replace a paper-and-folder workflow with a touch-friendly form that
auto-files into a shared OneDrive folder.

Built with Electron, vanilla JavaScript, and zero external dependencies
in the renderer. No backend, no auth, no API. Just a local app pointed
at a folder.

> **Status:** in production with multiple field technicians.
> **Platform:** Windows 10 / 11.

---

## Why this exists

The original workflow was a Microsoft Word template that techs would
fill out, save with whatever filename they felt like, and dump into a
shared drive. The result was inconsistent naming, no way to search
past records, and PDFs that often never got saved at all.

This app replaces it with a single-screen, scrollable form that:

- **Auto-names** the PDF as `<date>_<unit#>.pdf`
- **Auto-files** it into a `YYYY-MM` subfolder of the tech's
  OneDrive-synced SharePoint folder
- **Auto-syncs** through OneDrive, no Graph API, no OAuth, no IT involvement
- **Tracks history** every record saved is searchable later
- **Tracks mileage** per equipment unit over time
- **Tracks BIT inspections** — digital CHP 108 year-logs per unit for
  California's 90-day terminal inspections
- **Lets older techs** snap a phone photo of a paper sheet and upload
  it directly to SharePoint with one button

---

## Features

### Service record form
- Year/Make/Model/VIN auto-fill from the equipment database
- 21-item inspection checklist (oil, filters, brakes, tires, etc.)
  with status dropdowns per item
- Safety devices section (fire extinguisher, warning triangles, etc.)
- CARB Smoke Test status + method
- Brake pad thickness + tire tread/PSI per wheel position
- Free-form mechanic comments + recommended follow-up
- Mouse/touchscreen signature pad
- Status flags: Ready / Lockout-Tagout / Awaiting Parts

### BIT Inspection tab (CHP 108)
- Digital replica of the official **CHP 108 (Rev. 6-05)** — Truck/Tractor
  (40-item) and Trailer (21-item) safety inspection checklists, with the
  `*` markers for items meeting the minimum requirements of 34505.5 CVC
- **One year-log per unit**: each 90-day BIT inspection fills the next of
  12 mileage columns, exactly like the paper form
- OK / DEF / N/A dropdown per item; monthly inspector signature blocks
- **Service / Repair Report** section — date, mileage/hours, technician,
  and a free-text write-up per entry, with rows that grow as they're filled
- Auto-saves per unit to a shared `sf-bit.json`; any tech can reopen a
  unit's sheet at the next inspection and pick up where the last one left off
- Prints as a **one-page landscape PDF**, auto-filed into the same
  `YYYY-MM` folders as regular service records

### Fleet management
- **Maintenance Trackers** , per-unit reminders on a day and/or
  mileage interval, with OVERDUE / DUE SOON badges
- **Automatic BIT tracking** , every unit with a CHP 108 sheet gets a
  90-day tracker derived from its last signed inspection date. Nothing
  to set up; a unit joins the list when its first sheet is started
- **Defect Tracking** , DEF items from BIT sheets and flagged checklist
  items become open defects automatically on save; resolve with a note
- **Unit File** , everything known about one unit on a single screen
- **Fleet Dashboard** (PIN-protected), a third tab alongside Service
  Record and BIT. Read-only roll-up for whoever answers for the fleet:
  BIT compliance, open-defect aging, overdue PM, monthly throughput by
  tech. Updates live as other techs' work syncs in, and exports to CSV
  for the office. Behind the admin PIN because per-tech throughput isn't
  something to leave one click away on a shared shop terminal

### Workflow tools
- **Equipment Manager** (PIN-protected), add/edit/delete the master
  equipment list; changes auto-sync to all techs via OneDrive
- **Parts List** , parts by job, with CSV import/export
- **Service History** searchable log of every record ever saved
- **Mileage Tracking** , per-unit mileage entries with auto-logging
  when records are saved
- **Past Records** , browse saved PDFs by month
- **Upload Scan**, for techs who'd rather hand-write and photograph;
  The app names + files the picture automatically
- **In-app updates** , new builds are published to the shared folder and
  offered on next launch
- **Restore from backup** (PIN-protected), roll the shared data files
  back to any of the last 30 daily snapshots
- **Dark mode** , toggle in toolbar; print output is always white-paper

### Behind the scenes
- Auto-saving drafts (debounced, 400ms), close the app, reopen, you
  pick up where you left off
- Atomic JSON writes (`tmp` + rename), safe against crashes mid-save,
  important for OneDrive-synced files
- **Per-machine shards**, each PC writes only its own data files, so two
  techs saving at the same moment can't clobber each other through
  OneDrive (see Architecture below)
- **Record identity**, every write is stamped in the main process with
  the Windows account and machine that produced it — not typed, not
  forgeable from the form
- Daily backups of every shared file, 30 snapshots kept, restorable
  from inside the app
- HiDPI signature canvas, crisp on Retina / 4K displays
- Content-Security-Policy enforced, no remote network calls, no telemetry
- Sandbox + context-isolation enabled for the renderer

---

## Architecture

```
┌────────────────────────────────────────────────────────┐
│                Electron Main Process                   │
│  ┌──────────────────────────────────────────────────┐  │
│  │  main.js                                         │  │
│  │   • IPC handlers (PDF, history, mileage, scan)   │  │
│  │   • Atomic JSON file I/O                         │  │
│  │   • Config caching                               │  │
│  └──────────────────────────────────────────────────┘  │
│                        │                               │
│                contextBridge (preload.js)              │
│                        │                               │
│  ┌──────────────────────────────────────────────────┐  │
│  │  Renderer (index.html + inline JS)               │  │
│  │   • Form, modals, dark mode, signature pad       │  │
│  │   • No external libs, no bundler                 │  │
│  └──────────────────────────────────────────────────┘  │
└────────────────────────────────────────────────────────┘
                         │
                         ▼
        ┌──────────────────────────────────────────────┐
        │  OneDrive-synced shared folder               │
        │   • PDFs in YYYY-MM subfolders               │
        │   • sf-equipment.json      (whole-file)      │
        │   • sf-parts.json          (whole-file)      │
        │   • sf-history.pc-<PC>.json   ┐              │
        │   • sf-mileage.pc-<PC>.json   │ one file     │
        │   • sf-defects.pc-<PC>.json   │ per PC,      │
        │   • sf-trackers.pc-<PC>.json  │ merged       │
        │   • sf-bit.pc-<PC>.json       ┘ on read      │
        │   • backups/YYYY-MM-DD/                      │
        │   • installers/ + app-version.json           │
        └──────────────────────────────────────────────┘
                         │
                         ▼
                Other techs/office
            (read-only sync via OneDrive)
```

### Key architectural decisions

- **Electron, not a browser**: browsers can't write to arbitrary local
  paths, which is the whole point.
- **OneDrive sync, not Graph API**: zero auth complexity. The app
  writes to a local folder; OneDrive does the upload. Works in any
  Microsoft 365 environment without IT setup.
- **Shared JSON files instead of a database**: equipment list, history,
  and mileage live as JSON in the same SharePoint folder. Multi-user
  reads work freely; writes use atomic tmp-rename.
- **One file per machine, merged on read**: OneDrive syncs whole files,
  it doesn't merge them, so any read-modify-write of a shared file loses
  records when two techs save inside the same sync window. Each PC now
  writes only `sf-<store>.pc-<PC>.json`; reads merge every shard plus the
  pre-1.5 single files. Two PCs never write the same path, so there is
  nothing for OneDrive to reconcile. Edits and deletes of id-keyed
  entries resolve per entry by timestamp (newest wins, tombstones for
  deletes) rather than per file. No migration — legacy files are read
  forever and never rewritten.
- **PIN gate in main process**: PIN check happens in `main.js`, not
  in the renderer. The PIN is stored as a salted scrypt hash and never
  crosses the context bridge, so it isn't readable from DevTools or from
  the config file on disk.
- **No bundler**: a single inline `<script>` keeps the app trivial to
  debug and reason about. The whole renderer is one file.

---

## Project structure

```
service-record-app/
├── main.js                       # Electron main process + IPC handlers
├── preload.js                    # contextBridge (renderer ↔ main API)
├── index.html                    # The whole renderer (UI + JS)
├── package.json
├── RUNBOOK.md                    # Operations: deploy, update, restore, triage
├── test/
│   ├── static-checks.js          # Syntax + IPC wiring (~1s, no Electron)
│   └── smoke.js                  # Boots the real renderer headless
├── .github/workflows/ci.yml      # Runs both on push + PR
├── assets/
│   ├── icon.png                  # Company logo (header + app icon)
│   └── icon.ico                  # Windows shortcut icon
├── Create Desktop Shortcut.bat   # Tech-side installer (calls .vbs)
├── Create Desktop Shortcut.vbs   # Native WSH shortcut creator
├── Launch.bat                    # Standalone launcher
├── setup.bat                     # First-time npm install
├── .gitignore
├── LICENSE
└── README.md
```

---

## Quick start

### Run from source (development)

```bash
git clone https://github.com/Marcus-Wh/sf-service-record.git
cd sf-service-record
npm install
npm start
```

Requires Node.js 18+ and npm. The app will launch with the SharePoint
folder unconfigured , click the **📁 SharePoint** button in the toolbar
to point it at any folder you'd like saved records to land in.

### Run the tests

```bash
node test/static-checks.js     # syntax + IPC wiring, ~1s, no Electron needed
npx electron test/smoke.js     # boots the real renderer headless, ~15s
```

Run `static-checks.js` before every commit — a syntax error in the inline
renderer script kills the app silently, and this catches it in about a
second. Both run in CI on every push and pull request.

### Operating it

Deploying to a tech, publishing an update, restoring data, rotating the
PIN, and triaging a support call are all in **[RUNBOOK.md](RUNBOOK.md)**.

### Build a Windows installer

```bash
npm run build
```

Outputs to `dist/`. Note: `electron-builder` on Windows requires
**Developer Mode enabled** (Settings → Privacy & security → For
developers) to bypass symlink permission errors in `winCodeSign`.

### Distribute as a portable folder (no installer)

The `node_modules/` folder contains the Electron runtime, so the entire
app folder is portable. Drop it on any Windows PC and run
`Launch.bat` or use `Create Desktop Shortcut.bat` to install a Desktop icon.

---

## Configuration

On first run, the app stores its config at:

```
%APPDATA%\sf-service-record\sf-service-record.json
```

| Key | Purpose | Default |
|---|---|---|
| `sharepointPath` | Local folder where PDFs and shared JSONs live | `""` (prompted on save) |
| `adminPinHash` | Salted scrypt hash of the PIN that unlocks Equipment Manager and Restore | hash of `0000` (placeholder) |

**You must change the default PIN** before deploying to techs. Open
Equipment Manager → **🔑 Change PIN**. The app shows a red warning on that
screen for as long as the default is still in place.

The PIN is stored hashed, so it can't be set or recovered by editing the
config file. If it's forgotten, delete the `adminPinHash` key from
`sf-service-record.json` in `%APPDATA%\sf-service-record\` and restart —
it falls back to `DEFAULT_PIN` in `main.js`. The PIN is per PC, not shared.

Pre-1.5 configs that stored a plaintext `adminPin` are migrated to a hash
automatically on first launch, and the plaintext value is removed.

---

## Security notes

- No external network calls. CSP locks down `connect-src` to `'self'`.
- Only `https://` URLs accepted by the `open-external` IPC; no
  `file://` or `javascript:` schemes can be opened from the renderer.
- All file paths from the renderer are validated in main before being
  passed to `shell.openPath`.
- Renderer runs sandboxed with context isolation. No direct Node access.
- Admin PIN is stored as a salted scrypt hash and compared in constant time.
  It is never returned over the context bridge, so DevTools can't read it.
- Destructive admin actions (restore from backup) re-verify the PIN in the
  main process. The renderer's PIN gate is convenience, not the boundary.
- Every write to shared data is stamped in main with the Windows account and
  machine that produced it. A renderer that supplies its own `savedBy` is
  overwritten.
- Backup snapshot names are validated against `YYYY-MM-DD` before any path is
  built from them, so a restore can't be pointed outside the backups folder.
- **The default PIN is still `0000` in a fresh install** — change it in
  Equipment Manager before rolling out. See Configuration above.

---

## Tech stack

- **Electron 28** , desktop runtime
- **Vanilla JavaScript** , no framework, no bundler; the renderer is one
  file (`index.html`) with all UI and JS inline
- **Native HTML5 forms + CSS** , no UI library
- **Native Windows Script Host (VBScript)**, for the install-side
  shortcut creator (no PowerShell execution-policy headaches)
- **Atomic file I/O via `fs.renameSync`** for crash-safety on
  OneDrive-synced shared JSON files
- **No backend, no database, no auth provider, no telemetry**

---

## Author

Built by **Marcus White** for St. Francis Electric's fleet shop.
[github.com/Marcus-Wh](https://github.com/Marcus-Wh)

---

## License

[MIT](LICENSE) — free to fork, adapt, and deploy in your own shop.

