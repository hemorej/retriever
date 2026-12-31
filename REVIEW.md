# Review rules

Check any change to `watcher.js`, `db.js`, the file operations in
`main/index.js` or the renderer's fs events against these rules. Breaking one
is a regression.

## Tags, notes and groups

Every file has its own tags and note. A group lives in one folder.

| # | Action | Tags and note | Group |
|---|---|---|---|
| R1 | Rename a file (app, Finder, or while the app is closed), including its case only | kept | kept |
| R2 | Rename or move a folder, including its case only | kept, each on the same file even among identical ones | kept |
| M1 | Move some members of a group to another folder | kept | movers leave |
| M2 | Move all members together to one folder | kept | kept |
| C1 | Copy or duplicate (app or Finder) | copy gets its own; editing either leaves the other alone | copy not joined; original unchanged |
| C2 | Delete the original after copying it | copy keeps its own | original leaves |
| E1 | Edit and save over a file (any app, or rotate/strip here) | kept | kept |
| E2 | Rename or move a file after E1 | kept | as R1, M1, M2 |
| D1 | Delete in the app (trash, or "Replace") | records purged | leaves |
| D2 | Delete outside the app | record kept dormant, for the file that returns or reappears elsewhere | leaves |

A group left with fewer than two files on hand is dissolved.

A case-only rename must also leave one tile per file: no ghost under the old
name.

## Priorities

- **No leftovers.** A dormant record must never give its tags, note or group to
  the wrong file. A file identical to a present tracked file is that file's
  copy, not a stale record's heir, unless the record was lost from the same
  path or moments ago.
- **Restoring is best effort.** Tags and notes coming back after a restore is
  nice to have, and never worth weakening the rule above.

## Known limits

- M2 needs the members to leave within a couple of seconds of each other; moved
  one at a time outside the app, they leave the group.
- A Finder copy is recognised by having been written after its original was
  first tagged, grouped or noted. Identical files that were there before are
  left alone, though renaming or retouching the metadata of one later can make
  it look like a copy.
- A file edited and renamed while its folder isn't watched can't be matched.
- A file moved to a folder is matched when that folder is next opened.
- A folder with no photos anywhere in it, renamed in Finder by case only, keeps
  its old spelling in the tree until a rescan.
- `_originals/` backups made by metadata stripping are copies (C1).
