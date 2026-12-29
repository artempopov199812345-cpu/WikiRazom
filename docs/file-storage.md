# Attached files

The database says which files the wiki has, on which page each is and who may read it. The bytes are on disk.

```
<folder>/<first two hex digits>/<SHA-256>
<folder>/unused.json      files nothing refers to, and since when
<folder>/databases/<id>   the databases that use the folder
```

- Equal files are stored once per wiki, also after a page is copied or made from a template.
- A stored file never changes. A backup of the folder copies only the names it does not have yet.
- A file is written under a temporary name, flushed and renamed before the database transaction commits, so a page never
  names a file that is not there. Attaching the same file again replaces a damaged copy.

| Variable | Meaning | Default |
|---|---|---|
| `WIKI_FILES_DIR` | The folder. Docker Compose sets `/app/files`, the volume `files` | `files` in the data directory (`server/data/files`) |
| `WIKI_STORAGE_RESERVE_BYTES` | Free disk space an upload must leave, since PostgreSQL stops on a full disk. `0` turns the check off | 1 GiB |
| `WIKI_STORAGE_BYTES`, `WIKI_SPACE_BYTES` | Quotas: unique bytes of the wiki, and all files of one space | none |

Docker creates the volume at the first start, as it does the one of the database. To keep files on another disk, mount a
folder of it at `/app/files` instead; the container's user `app` must be able to write there. The server checks the folder
when it starts: it stops if the folder is not writable, and logs a warning if it lacks the files the database names.

A command run in the container next to the server, such as the Confluence import, must run as the same user (no `-u`).
Otherwise the server cannot add files to the folders the command made.

## Downloads

`GET /api/attachments/:id` checks access to the page and then streams the file, so its size does not matter for memory. It
answers a byte range (`206`) and `304` to a browser that has the file.

## Deleting

A deleted attachment is gone from the page at once. Its bytes stay until nothing refers to them for 7 days
(`UNUSED_FILE_DAYS`), so a backup that copies the folder after the database, or a database restored from a few days ago, still
finds them. The daily pass (`server/src/retention.ts`) keeps the list in `unused.json`. The
days count from the first pass that saw the file unused, or from the last time it was attached. A file only another database
knows is new to that list, so putting back an older backup does not delete newer files at once.

Give every wiki its own folder, a copy of the database made for tests included. When a second database starts with the folder,
the server deletes nothing from it and says so in the log, since it cannot tell whose the files are. After moving to another
database for good, delete the old id from `databases`.

## Files from earlier versions

Earlier versions kept the bytes in `attachment_blobs.data`. After the update the server moves them to disk in the
background, one by one, and removes each from the database once its copy reads back whole. Until then they open as before.
The disk needs room for a second copy meanwhile; the
database gives its space back after the last file, or a day later if a backup was using the table at that moment. An earlier version cannot read moved files: to go back, restore the
backup made before the update.

## Backup

`npm run backup` puts the database, the files it names and the studio into one archive. If a file is missing or damaged, the
command fails and names the archive `….incomplete`, so an earlier whole one stays. `npm run restore` leaves damaged files out
and restores the rest. This suits a small wiki. For a large one, and in Docker, back up the database
and the folder separately, **the database first**: the worst case is then a file no page names. The commands are in
[README.uk.md](../README.uk.md#резервне-копіювання).

## Code

| Path | What |
|---|---|
| `server/src/files.ts` | The folder: names, writing, checking. The only place to change for another kind of storage, together with the download route |
| `server/src/storage.ts` | Rows and quotas, moving out of the database, deleting unused files |
| `server/src/routes/attachments.ts` | Uploads and downloads |
| `server/scripts/backup-lib.ts` | Files in the archive |
| `server/test/files.test.ts` | Tests; races with uploads are in `postgres.concurrency.test.ts` |
