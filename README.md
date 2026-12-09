# Margin

A handwriting notes app for iPad, iPhone, Android, Windows and Mac. It installs from the browser as an app, saves to your own Google Drive, and costs nothing to run.

**First time? Read [SETUP-GUIDE.md](SETUP-GUIDE.md).** It covers putting the app online, connecting Drive and installing it on each device.

## Features
- **Notebooks** with paper templates (blank, lined, grid, dotted, Cornell, music), paper colours, covers, folders, favourites, search and sort.
- **Writing:** pressure-sensitive pen (fountain/ball), highlighter, stroke or area eraser, lasso (move, resize, recolour, copy, convert handwriting to text), text boxes, images, unlimited undo/redo.
- **Apple Pencil & styluses** with palm rejection; finger pan, zoom and flick scrolling; two-finger undo and three-finger redo; Surface Pen eraser.
- **Keyboard on Windows/Mac:** shortcuts for every tool (press `?` in a notebook).
- **PDFs & documents:** drop a PDF, Word (.docx), image, text or HTML file in to write directly on its pages, or *attach* it to a notebook and keep it open side by side while you take notes.
- **Lecture recording:** audio with live captions, an AI transcript with timestamps, tap-the-ink-to-replay, summaries, and crash recovery.
- **AI (Gemini or Claude):** explain, summarise, quiz, and read handwriting from the selection, the page, the attached document or the lecture transcript, then add the answer to the page.
- **Google Drive sync:** everything is stored in an auto-organised `Margin Notes` folder, it can switch accounts, and conflicts are kept as copies. Margin works fully offline and syncs when back online.
- **Export** any notebook or document to PDF, with vector ink.

## Folder layout
```
app/        ← the whole app; this is what you upload to GitHub Pages
  index.html, config.js, sw.js, manifest.webmanifest
  css/app.css
  js/       main, library, editor, pageview (canvas & input), ink, docs (PDF/DOCX),
            recorder, ai, drive, exporter, store, db, settings, settingsui, ui, util, icons
  vendor/   pdf.js, mammoth (docx), pdf-lib (export): bundled, no internet CDN needed
  icons/
tools/
  devserver.py   run locally: python tools/devserver.py 8766 → http://localhost:8766
  make_icons.py  regenerate app icons
```

## Design notes (for whoever maintains it)
- Plain ES modules, **no build step and no npm**, so there are no dependencies to rot. Third-party libraries are vendored copies with fixed versions.
- Storage is local-first in IndexedDB. Drive (scope `drive.file`) is a sync target using Google Identity Services token flow, with no backend.
- The service worker caches everything for offline use. Bump `VERSION` in `sw.js` on each release. The service worker is disabled on `localhost` unless you add `?sw=1`.
- AI keys stay in `localStorage` on each device and are never synced.
