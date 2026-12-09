# Margin: setup guide (free, about 30 minutes, done once)

You don't need any coding or hosting knowledge for this. You'll do three things, all free:

1. **Put the app online** with GitHub Pages, which hosts websites for free with no time limit.
2. **Create a Google "Client ID"** so the app can save to your Google Drive.
3. **Install the app** on each of your devices.

After that, optionally: 4. add a free Gemini AI key, and 5. learn how updates work.

---

## Part 1: Put the app online (GitHub Pages)

1. Go to **https://github.com/signup** and create a free account. Your username will appear in your app's address, for example `alex` gives `https://alex.github.io/margin/`.
2. Once you're signed in, click **+** at the top right, then **New repository**.
   - Repository name: `margin`
   - Choose **Public**. GitHub Pages is free for public repositories. Only the app's *code* is public: your notes live on your devices and in *your* Google Drive and are never uploaded here.
   - Click **Create repository**.
3. On the new repository page, click the link **"uploading an existing file"**.
4. On your computer, open the folder `Goodnotes\app`. Select **everything inside it** (`index.html`, `config.js`, `sw.js`, `manifest.webmanifest`, and the folders `css`, `js`, `icons`, `vendor`) and drag it all into the GitHub page.
   - Drag the *contents* of `app`, not the `app` folder itself. `index.html` must end up at the top level of the repository.
   - Wait until every file shows in the list, then click **Commit changes**.
5. In the repository, open **Settings**, then **Pages** in the left menu.
   - Under **Build and deployment** → **Source**, choose **Deploy from a branch**.
   - Branch: **main**, folder: **/ (root)**, then click **Save**.
6. Wait 1 to 3 minutes and refresh the page. A message appears: *"Your site is live at https://YOURNAME.github.io/margin/"*. Open it and the app works.

Keep that address. You'll need it in Part 2.

---

## Part 2: Connect Google Drive (Google Client ID)

This tells Google "this app is allowed to ask me for access to my Drive". It's free, and you don't need a billing account or credit card.

1. Go to **https://console.cloud.google.com** and sign in with the Google account whose Drive you want to use (you can switch accounts later in the app).
2. Accept the terms if asked. At the top, click the project picker, then **New project**. Name it `Margin` and click **Create**, then make sure it is selected.
3. **Turn on the Drive API**: in the search bar type **Google Drive API**, open it, and click **Enable**.
4. **Set up the sign-in screen**: open the menu ☰ → **APIs & Services** → **OAuth consent screen**. Google may call this section **Google Auth Platform**, and it may show a **Get started** button.
   - App name: `Margin`. User support email and developer contact: your email.
   - Audience / User type: **External**.
   - Finish the wizard. You don't need to add any "scopes" manually.
   - Then, under **Audience** (or **Publishing status**), click **Publish app** → **Confirm**, so the status says **In production**.
     *Why:* in "Testing" mode Google logs you out of Drive every 7 days. Margin only asks for the limited `drive.file` permission (it can only see files it created itself), so publishing doesn't need any Google review.
5. **Create the Client ID**: go to **Clients** (or **APIs & Services** → **Credentials** → **+ Create credentials** → **OAuth client ID**).
   - Application type: **Web application**. Name: `Margin web`.
   - Under **Authorized JavaScript origins**, click **Add URI** and enter `https://YOURNAME.github.io`. Use your GitHub username, with no `/margin` and no slash at the end.
   - Leave "Authorized redirect URIs" empty and click **Create**.
6. Copy the **Client ID**. It looks like `1234567890-abc123def.apps.googleusercontent.com`. You don't need the client secret.
7. Put the ID in the app, using **one** of these methods:
   - **Easiest:** open your app → ⚙ **Settings** → **Google Drive** → paste it into **Google Client ID**, then click **Connect Google Drive**. You'd have to repeat this on each device.
   - **Best (do it once for all devices):** in your GitHub repository, click `config.js`, then the ✏️ pencil, and paste the ID between the quotes:
     `googleClientId: "1234567890-abc123def.apps.googleusercontent.com",`
     Click **Commit changes**, then follow the *Updating the app* steps in Part 5 so devices pick it up.
8. Click **Connect Google Drive** in the app and pick your account. You may see *"Google hasn't verified this app"*. That's expected for your own personal app: click **Advanced** → **Go to Margin**.

In your Drive, Margin creates and maintains a folder named **Margin Notes**:

```
Margin Notes/
  README.txt          what this folder is
  library.json        your folders and notebook list
  Notebooks/          one file per notebook
  Files/              PDFs, images and documents you imported
  Recordings/         lecture audio + transcripts
```

You never need to open it. **To switch Google account or drive:** Settings → Google Drive → **Switch account**. Your local notebooks stay on the device and are uploaded to the new account's Drive.

Drive sign-in lasts about an hour at a time (a Google rule for apps without a server). When it expires, tap the cloud button at the top of the library and sync resumes, usually without asking again. Your notes are saved on the device either way, so nothing is lost while it's disconnected.

---

## Part 3: Install the app on each device

Open `https://YOURNAME.github.io/margin/` and:

| Device | How to install |
|---|---|
| **iPad / iPhone** | Use **Safari** (not Chrome). Tap the **Share** button → **Add to Home Screen** → **Add**. Always open Margin from the home-screen icon. |
| **Android** | Use **Chrome**. Tap ⋮ → **Install app** (or **Add to Home screen**). |
| **Windows laptop** | Use **Edge** or **Chrome**. Click the install icon at the right of the address bar (a monitor with an arrow), or ⋯ → **Apps** → **Install Margin**. It then appears in the Start menu and works like a normal program. You can also right-click PDF files → *Open with* → Margin. |
| **Mac (later)** | Safari: **File → Add to Dock**. Or Chrome: install icon in the address bar. |

Connect Google Drive on each device (Part 2, step 8). All devices then share the same notebooks.

### Apple Pencil, touch and keyboard
- On iPad, the Pencil draws and your finger scrolls and zooms. Palm rejection turns on automatically once the Pencil is used. You can change this under Settings → **Pen & input**.
- Two-finger tap = undo, three-finger tap = redo.
- On Windows: press **?** in a notebook to see all keyboard shortcuts (P pen, H highlighter, E eraser, L lasso, T text, Ctrl+Z / Ctrl+Y, Ctrl+F find, Ctrl+scroll zoom, Space+drag to move). Surface Pen and other Windows pens work, including the eraser end.

---

## Part 4 (optional): AI help and automatic transcription

Margin can use **Gemini** (free) or **Claude** (paid) to explain, summarise and quiz you on your notes, read your handwriting, and transcribe lecture recordings.

**Gemini (recommended, has a free tier):**
1. Go to **https://aistudio.google.com/apikey** and sign in.
2. Click **Create API key** and copy it.
3. In Margin: Settings → **AI** → Provider **Gemini** → paste the key.

The free tier has daily limits, which is plenty for a student. Google may use free-tier requests to improve its products, so don't send anything confidential.

**Claude (paid, pay per use):** create a key at **https://console.anthropic.com** (it needs a small prepaid credit) and paste it under Settings → AI → Provider **Claude**.

Keys are stored only on the device where you paste them. They are never uploaded to Drive or GitHub.

**Recording lectures:** tap the 🎙 microphone in a notebook. Keep the screen on and the app open during the lecture (Margin asks the device to stay awake). Anything you write while recording is linked to that moment, so later you can tap the ink to jump to that part of the audio. Transcription:
- **Live captions** while recording, in Chrome/Edge on Windows/Mac and Safari on iPad/iPhone. They're free and use the device's own speech recognition.
- **AI transcript** after the lecture, with a Gemini key. It's more accurate and has timestamps. Turn on *Settings → Recording → Transcribe automatically with AI* to get it without tapping anything.

---

## Part 5: Updating the app later

When you get a new version of the app files:
1. Open `app/sw.js` and change the version line near the top, for example from `'margin-1.0.0'` to `'margin-1.0.1'`. This tells devices that an update exists.
2. Upload the changed files to your GitHub repository (**Add file → Upload files**, drag them in, **Commit changes**). Upload with the same folder structure: for a file in `js/`, open the `js` folder on GitHub first, then upload.
3. Next time each device opens Margin, it shows **"Update available"**. Tap **Reload**.

---

## Will this keep working for years?

It was designed for that:
- **No build tools, no servers, no subscriptions.** It's plain HTML/JavaScript files. A static GitHub Pages site doesn't expire, and there's no server for you to maintain or pay for.
- **Your data lives in two places you control:** on each device, and in your Google Drive in plain, readable formats (JSON notebooks, original PDFs, audio files). Even if the app disappeared, your files would still be there.
- **You can export any notebook to PDF** (⋯ → Export PDF) at any time.
- The parts most likely to change over 7 to 8 years are the outside services: Google sign-in and the AI providers' model names. The AI model can be chosen in Settings → AI without changing code, and the Drive connection uses Google's long-standing standard APIs.

## Troubleshooting

| Problem | Fix |
|---|---|
| "Error 400: redirect_uri_mismatch" or "origin not allowed" | The **Authorized JavaScript origin** must be exactly `https://YOURNAME.github.io`, with no `/margin` and no trailing slash. After you change it, Google can take 5 minutes to apply it. |
| Drive logs out every week | The consent screen is still in **Testing**. Publish it (Part 2, step 4). |
| Changes I uploaded don't show | Bump the version in `sw.js` (Part 5), then close and reopen the app. |
| iPad: app looks like a normal Safari page | Open it from the home-screen icon, not from Safari. |
| Recording stopped when the screen locked | Phones and tablets pause background audio. Keep Margin open and on screen. If the app crashed, the audio captured so far is recovered the next time you open it. |
| AI says "API key not valid" | Paste the key again in Settings → AI, making sure there are no extra spaces. |
