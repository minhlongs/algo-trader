# OmniRoute combo reorder — Neon to position #1

**Date:** 2026-12-20 02:53 UTC
**Status:** ✅ Applied and verified

## Outcome

Reordered the `agy/gemini-4-neon-*` model entry to position #1 (index 0) in all 17 combos that contain it on the OmniRoute host (`ssh omni`, 192.168.1.231:2222, user `macbookprom1`). Priority-strategy combos try index 0 first, so recovered longtho quota will be consumed by Neon before Helium.

## Target

- DB: `~/omniroute-zunef/storage.sqlite` on `omni` (only live instance is the 20129 zunef instance; 20128 is retired).
- Account: `Antigravity CLI (M1 Max - longtho)` (`0085d792-025d-43d5-9f7e-562a33c44873`) is the only active `agy` connection (priority 1).
- `gemini_weekly` quota reset window: `2026-12-20T13:39:16Z`.

## Change

- Backup: `~/omniroute-zunef/backups/combos-pre-neon-first-20261220-025224.json` (25 combo rows, full columns).
- Transaction (`BEGIN IMMEDIATE`): for each combo containing a model starting with `agy/gemini-4-neon`, remove it from its current index (1 or 3) and insert at index 0; set `data.updatedAt` and `updated_at` to now. All other model entries and fields untouched.

17 combos changed: claude-opus-4-8[1m], claude-opus-4-8, claude-opus-4-7[1m], claude-opus-4-7, claude-opus-4-6[1m], claude-opus-4-6, claude-sonnet-5-0, claude-sonnet-4-6, claude-sonnet-4-5, claude-cache-opt, claude-auto, claude-opus-5-5, claude-sonnet-5-5, claude-opus-5-0, claude-fable-5, claude-hms-worker, claude-security-review.

8 combos without Neon unchanged: claude-haiku-4-5, claude-haiku-5-5, casa-fable, casa-opus, casa-sonnet, casa-haiku, qwen4-code, qwen4-poly.

## Verification

- All 17 combos now have `agy/gemini-4-neon-*` at index 0; none fail.
- Integrity diff vs backup across all 25 combos: no model count change, no model entry added/removed/altered beyond order, no other JSON field changed.
- No process restart needed: combo handler caches have a 10s TTL and the DB is now the updated source. `/api/combos` requires management auth (401 without token), so live verification was done directly on SQLite.

## Rollback

Restore `data` and `updated_at` (and other columns) per combo from the backup JSON file above.

## Unresolved questions

- Interpretation check: implemented literal "position #1" = index 0 overall. If the intent was only to place Neon ahead of Helium while keeping BDDevLab/Mirai first in the 5.5 combos, re-run with a swap-only rule — backup allows exact revert.
