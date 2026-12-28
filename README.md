# PST viewer

Browse, search and export Outlook PST and OST files in the browser. No Outlook, no upload, no server, no build step and no runtime dependencies.

It has to be served over HTTP: opening `index.html` straight from disk does not work, because browsers block JavaScript modules there. Use the GitHub Pages address, or `npm start` locally.

## What it does

- Opens several `.pst` and `.ost` files at once: Outlook 97-2002 (ANSI), 2003 onwards (Unicode) and the 4K-page OST format from Outlook 2013.
- Lists folders and messages, and shows HTML, RTF and plain text bodies, headers, attachments, attached messages, and the main fields of calendar items, contacts and tasks.
- Searches one folder or every open file. Supports `from:`, `to:`, `subject:`, `has:attachment`, `after:2024-01-31`, `before:2024-01-31` and "quoted phrases".
- Saves attachments, single messages as `.eml`, and folders or search results as `.mbox`.

## Memory

Each file gets its own web worker, which reads 64 KB pieces with `File.slice()` and keeps small fixed-size caches. The message list draws only the visible rows. Files over 16 MB being saved are assembled in the browser's on-disk private storage, not in memory.

Measured in headless Chrome with a 4.8 GB, 60,000-message synthetic file: 327 MB for all of Chrome when idle, and 790 MB at its peak while saving a 2.2 GB attachment.

## Speed

Outlook scatters a folder's data across the file, so on a hard drive the time goes on seeking. The viewer:

- shows the 25 most recently added messages first, then replaces them with the full list
- gathers the reads it needs and does them in disk order
- reads every folder's list in the background, pausing whenever you open something
- saves those lists in the browser's private storage, so a folder opens at once on later visits

On a slow drive, the first full read of a folder with tens of thousands of messages can still take most of a minute.

## Privacy and hostile mail

- Saved folder lists hold senders, recipients, subjects, dates and sizes, unencrypted, in this browser's profile. They never hold message text or attachments. "Delete saved lists" removes them, and unused ones are removed after 30 days the next time the page is opened.
- The page's Content Security Policy blocks network requests from the page and its workers.
- Message HTML is stripped of active content and shown in a sandboxed frame without scripts. Remote images never load. Links do not open: clicking one shows its real address.
- Large saves leave a temporary copy in the browser's private storage. It is removed after 15 minutes, or the next time the page is opened if the tab was closed first.
- Attachments are saved exactly as they are stored. They are not scanned.

## Limits

- Files using "high encryption" cannot be opened. Password-protected files open without the password, because PST passwords do not encrypt anything.
- Attachment contents are not searched, only their names.
- Deleted items that Outlook has already purged are not recovered.
- Search shows up to 5,000 results.
- This is a viewer, not an evidence tool. Work on a copy and keep the original.

## Development

```
npm install
npm start                                   # http://localhost:8137
npm test                                    # unit tests
node test/crosscheck.js file.pst            # compare with pst-extractor
node test/index-check.js file.pst            # compare fast listing with row-by-row reading
node test/make-pst.js big.pst 60000 2200 2  # synthetic file: messages, attachment MB, attachments
node test/browser.js ui out file.pst        # drive headless Chrome
node test/browser.js folders out file.pst   # time opening the largest folders
node test/firefox.js out file.pst           # drive headless Firefox
```

The browser tests write screenshots and exports to the `out` folder, and the scripts print subjects and names. Git ignores that folder. If you test with real mail, do not share what they produce.

The reader in `src/pst` was written from Microsoft's published [MS-PST](https://learn.microsoft.com/openspecs/office_file_formats/ms-pst/) specification. [pst-extractor](https://github.com/epfromer/pst-extractor) is used in tests only, as an independent check.
