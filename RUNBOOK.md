# SF Service Record — Operations Runbook

For whoever maintains this app. It assumes no prior knowledge of the codebase.
Everything here is an operational task, not a code change.

If you only read one thing: **the shared folder is the database.** Back it up,
don't reorganize it, and don't let anyone "clean up" the `sf-*.json` files.

---

## 1. Where everything lives

| What | Where |
|---|---|
| App config (per PC) | `%APPDATA%\sf-service-record\sf-service-record.json` |
| Logs (per PC) | `%APPDATA%\sf-service-record\logs\main.log` |
| Shared data | the SharePoint/OneDrive folder set with the 📁 button in the toolbar |
| Saved PDFs | `<shared>\YYYY-MM\` |
| Daily backups | `<shared>\backups\YYYY-MM-DD\` |
| Update installers | `<shared>\installers\` |

Shared data files in `<shared>`:

| File | Contents |
|---|---|
| `sf-equipment.json` | master equipment list (not sharded — see §4) |
| `sf-parts.json` | parts list by job (not sharded) |
| `sf-history.pc-<PC>.json` | every service record saved by that PC |
| `sf-mileage.pc-<PC>.json` | mileage/hours entries by unit |
| `sf-defects.pc-<PC>.json` | defects logged or edited by that PC |
| `sf-trackers.pc-<PC>.json` | maintenance trackers |
| `sf-bit.pc-<PC>.json` | CHP 108 year-logs |
| `sf-<name>.json` (no PC) | pre-1.5 data — still read, never written again |
| `app-version.json` | update manifest (see §3) |

**Do not delete the files without a PC name in them.** They hold everything
recorded before v1.5 and nothing rewrites them.

---

## 2. Getting a tech set up

1. Copy the app folder to their PC (or run the installer from `<shared>\installers\`).
2. Run `Create Desktop Shortcut.bat`.
3. Open the app → 📁 **SharePoint** in the toolbar → point at the synced folder.
4. Confirm the equipment list loads. If it doesn't, the folder is wrong.

That's it. No accounts, no sign-in — the app writes to a local folder and
OneDrive does the rest.

---

## 3. Publishing an update

**Currently published: 1.5.1** (2026-08-13). See §9 for what shipped when.

1. On your dev PC: verify in dev mode first (`dev-launch.bat`). **Do not build
   before the change is verified running.**
2. Bump `version` in `package.json`.
3. `npm run build` → produces `dist\SF Service Record Setup <version>.exe`.
   Requires Windows Developer Mode enabled (Settings → Privacy & security → For
   developers) or `winCodeSign` fails on symlink permissions.
4. Copy the installer into `<shared>\installers\`.
5. Edit `<shared>\app-version.json`:

```json
{
  "version": "1.5.1",
  "installer": "installers/SF Service Record Setup 1.5.1.exe",
  "notes": "What changed, in words a tech will understand.",
  "mandatory": false
}
```

Techs get a prompt on next launch. Config, equipment, and history live outside
the install directory, so upgrades preserve everything.

**To roll back:** point `app-version.json` at the older installer and lower the
`version` string. Clients only upgrade when the manifest version is *higher*
than theirs, so a rollback needs each affected PC to reinstall manually.

---

## 4. Why the data files have PC names in them

OneDrive syncs whole files. It does not merge them. When two techs saved at the
same time, one of them used to silently lose their record, or OneDrive produced
a `-DESKTOP-XYZ` conflict copy nobody noticed.

Since v1.5 each PC only ever writes its own file, and the app merges them all
when reading. Two PCs never write the same path, so there is nothing for
OneDrive to reconcile.

Consequences worth knowing:

- **Never merge or rename these files by hand.** Deleting one deletes that PC's
  records.
- Editing an entry created on another PC writes a new copy into *your* file;
  the newest `savedAt` wins on read.
- Deleting a tracker writes a "tombstone" rather than removing the row, because
  the original may live in another PC's file.
- `sf-equipment.json` and `sf-parts.json` are **not** sharded. They're edited
  deliberately by one person at a time, not written per-record. If two people
  edit equipment simultaneously, last save wins — coordinate.

---

## 5. Restoring data after a bad day

The app snapshots every `sf-*.json` into `<shared>\backups\YYYY-MM-DD\` on the
first launch of each day, keeping 30 days.

**In the app:** Equipment Manager (needs the PIN) → **♻ Restore Backup** → pick
a date → Restore.

Before restoring, understand:

- It is **fleet-wide**. Restored files sync to everyone via OneDrive.
- Work logged since that snapshot is rolled back.
- Current files are copied to `<shared>\backups\pre-restore-<timestamp>\` first,
  so a wrong restore can be undone by copying that folder's contents back.
- Files that exist now but aren't in the snapshot are left alone, not deleted.

If the app won't start at all, do it by hand: copy the contents of the backup
folder into `<shared>`, overwriting.

---

## 6. The admin PIN

Gates the Equipment Manager, the Fleet Dashboard tab, and Restore. Stored as a
salted scrypt hash in each PC's config file — **it cannot be read or hand-edited
any more.**

The Dashboard unlock lasts until the app is closed; Equipment Manager and
Restore re-prompt every time.

- **To change it:** Equipment Manager → 🔑 **Change PIN**.
- **If it's forgotten:** delete `adminPinHash` from
  `%APPDATA%\sf-service-record\sf-service-record.json` on that PC and restart.
  It falls back to the default (`0000` unless `DEFAULT_PIN` in `main.js` was
  changed) — then change it immediately.
- The PIN is **per PC**, not shared. Changing it on one machine does not change
  it elsewhere.
- The app shows a red warning in Equipment Manager while the PIN is still the
  default. Don't ship to techs in that state.

---

## 7. When a tech reports a problem

1. Ask them to click 🗒 **Open Log Folder** in the toolbar and email `main.log`.
2. Check the top of the log for the version and the SharePoint path.
3. Common causes:

| Symptom | Usual cause |
|---|---|
| Equipment list empty | SharePoint folder not set, or set to the wrong folder |
| "Save failed" | OneDrive is offline, or the folder is a cloud-only placeholder |
| Records missing | check that PC's own `sf-*.pc-<PC>.json` — it may just not have synced yet |
| Text fields go dead after saving | a `shell.showItemInFolder` call is missing its focus restore (see §8) |
| Update prompt never appears | `app-version.json` version isn't higher, or the installer path in it is wrong |

---

## 8. Landmines for whoever edits the code

- **Explorer steals focus.** Every `shell.showItemInFolder` must be paired with
  a 150ms `win.focus()` timeout, or every text field in the app goes dead until
  restart. `restoreFocus()` in `main.js` exists for this.
- **Verify in dev before building.** `dev-launch.bat` runs from source. A broken
  build pushed to `installers/` upgrades everyone automatically.
- **The renderer is one big file.** `index.html` holds all the UI and JS. A
  syntax error there kills the app silently — `node test/static-checks.js`
  catches it in about a second. Run it before every commit.
- **Never write to a shared file that isn't yours.** Use the shard helpers in
  `main.js` (`appendShard`, `upsertShard`, `deleteShard`, `saveShardedKeyed`).
- **The PIN check belongs in main.** The renderer gate is convenience only;
  anything destructive re-verifies in `main.js`.
- **Equipment autofill overwrites only what it wrote.** `pickAsset` in
  `index.html` rewrites year/make/model/VIN/unit # only when the field is empty
  or still holds the previously picked unit's value — tracked in the hidden
  `#last-picked-code`. Guarding on `!el.value` instead (as it did before 1.5.1)
  strands the old vehicle's VIN on the record when a tech switches units.

Tests:

```bash
node test/static-checks.js     # syntax + IPC wiring, ~1s
npx electron test/smoke.js     # boots the real renderer, ~15s
```

Both run in CI on every push and pull request (`.github/workflows/ci.yml`).

---

## 9. What shipped when

Only what a maintainer needs to know months later. Full detail is in the git
log and the pull requests.

| Version | Published | What changed |
|---|---|---|
| 1.5.1 | 2026-08-13 | The block beside the signature read "Job #" after the top field was renamed to Location — both now say Location. Fixed: switching the vehicle on a record left the previous unit's year, make, model, VIN, and unit # behind (see §8). |
| 1.5.0 | never published | Built, but the manifest was never pointed at it. Per-PC data shards, record identity, hashed admin PIN, dashboard behind the PIN. Its changes reached techs through 1.5.1. |
| 1.4.0 | 2026-07-13 | Fleet menu: maintenance trackers, defect tracking, unit file. Daily backups of shared data. CI added. |
| 1.3.0 | 2026-07-13 | BIT Inspection tab: digital CHP 108 (Rev. 6-05) year-log, one sheet per unit per year. Truck/tractor and trailer checklists, monthly inspector signatures, service/repair report. Saves to `sf-bit.json`, prints one-page landscape. |
| 1.2.1 | 2026-07-06 | First version techs could auto-update to — the manifest + `updater.bat` mechanism in §3 starts here. Also custom in-app dialogs (native confirm/alert was causing the focus-loss in §8), parts list with CSV import/export, rolling file log, atomic JSON writes. |
| 1.2.0 and earlier | 2026-05-28 and before | Hand-installed from a USB kit; no auto-update, so nothing before 1.2.1 is in `installers\`. Build artifacts are still in `dist\` if one is ever needed. |

Techs on 1.4.0 upgrade straight to 1.5.1, so the 1.5.1 release notes in
`app-version.json` lead with the 1.5.0 shard change — that is the part they
notice, not the label fix.
