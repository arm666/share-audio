# Share Audio

Play a video on one computer, and let phones or laptops listen to its sound: on the same Wi-Fi, or anywhere by a 6-character player code.

- **WebRTC** (Opus, stereo, about 256 kbps, low delay) is used by default.
- **WebSocket** is the fallback on the same Wi-Fi (local server only). It sends raw 16-bit PCM and is used automatically if WebRTC can't connect within 8 seconds. You can also pick it by hand.

## Two versions

Both share the same player (`web/`): live decoding, player code, Recently played, localStorage and Clear. The local server adds what needs a computer running Node.

| | Web version (GitHub Pages) | Local server (`npm start`) |
|---|---|---|
| Install | Nothing: open the link | Node.js (ffmpeg optional) |
| Listeners | Any network, by code or QR | Same Wi-Fi (no internet needed), and any network by code |
| Finding players | Code or QR code | Code, QR code, or automatic ("Nearby players") |
| AC3, E-AC3, DTS, TrueHD | Decoded live in the browser, nothing saved | Same |
| MKV in Safari | Not possible: use Chrome or Edge | Converted copy (with ffmpeg), kept in `cache/` |
| Fallback if WebRTC is blocked | None | Raw audio over WebSocket (same Wi-Fi) |

## Web version

Lives in `web/`; shares styles, icons, shortcuts and subtitle styling with `public/`.

- **Player:** open the site, choose a video. The page shows a 6-character code and a QR code.
- **Listeners:** scan the QR code, or open `listen.html` and type the code.
- Devices find each other through PeerJS's free public server; the audio then goes directly between them (WebRTC, stereo Opus at 256 kbps). Your video file never leaves the player.
- **Audio browsers can't play** (AC3, E-AC3, DTS, TrueHD) is decoded live by ffmpeg.wasm while the video plays: a few seconds at a time, just ahead of the picture, kept in sync (also after seeking, changing speed or switching audio tracks). The decoder is about 30 MB, downloaded the first time a file needs it.
- **Saved in localStorage**, under `sa:`: recently played files, resume positions, audio and subtitle choices, subtitles (as WebVTT), volume and subtitle style. **Clear** (under Recently played) removes all of it except the player code, so links you've shared keep working.
- A web page can't reopen a file by itself: clicking a recently played movie asks you to choose it again, then continues where you stopped.
- Safari can't show MKV video; use Chrome or Edge for MKV files.

Try it locally:

```bash
npm install
npm run web        # http://localhost:8090/
```

Publish: push to GitHub, then in the repository choose **Settings → Pages → Source: GitHub Actions**. Every push to `main` deploys to `https://<user>.github.io/<repo>/` (see `.github/workflows/pages.yml`).

The decoder (ffmpeg.wasm) is GPL-licensed, as is ffmpeg.

## Local server

### Run

```bash
npm install
npm start          # or: PORT=3000 npm start
```

The terminal prints two addresses:

- **Host (video player):** `http://localhost:8080/`. Open it on the computer that has the video.
- **Listeners:** `http://<your-LAN-IP>:8080/listen`. Open it on the other devices and tap **Start listening**.
  It's easier to scan the **QR code** on the host page with a phone camera.

The player also shows a **6-character code**. On the listen page, type it under **Have a code?**:
- A player on this Wi-Fi is then reached through this server.
- Any other player (for example the web version on someone's phone) is reached over the internet, through the web version's listen page, which this server also serves at `/web/listen.html`.
- Listeners on other networks can use the code on the GitHub Pages listen page too. Under the code, the player says whether that works right now (it needs internet).
- **New code** (under the addresses) stops old codes from reaching this player.

## Any device can be the player

Open the **player page** (`http://<computer-IP>:8080/`, without `/listen`) on a phone, tablet or another laptop. That device becomes a player too. Its video plays there and its sound streams to listeners.
- Several players can run at once on one server, each with its own listeners. Every player appears under **Nearby players** on the listen page, named by device ("iPhone", "Android phone", or the computer's name).
- To make the **phone the player and the laptop the listener**:
  1. On the phone, open `http://<laptop-IP>:8080/` and choose a video.
  2. On the laptop, open `http://localhost:8080/listen`.
  3. Press **Connect** next to "iPhone".
- Or scan the QR code on the phone's player page with another phone. The QR link opens the listen page already set to that player (`/listen?host=…`).
- Listeners who picked a player wait if it closes and reconnect when it opens again.
- Live decoding of AC3, DTS and the like works on these devices too, in browsers that can run it. Converting copies only works on the computer running the server.
- Keep the phone's screen on while it is the player. Mobile browsers pause pages in the background.

## Finding players automatically

At startup, every server looks for other Share Audio servers on the same network. It also announces itself, using a small UDP broadcast on port 41820. No setup is needed.
- The listen page has a **Nearby players** list. Each entry shows what that player is playing and has a **Connect** (or **Switch**) button. A phone that opened one computer's page can listen to any of them, and remembers the last one it picked.
- The host page shows the other players under **Other players nearby**.
- The terminal prints `Found "<name>" on the network` when it finds one.
- Each server uses the computer's name ("arm's MacBook Pro"). Run `NAME="Living room" npm start` to choose a different one.

## Use

1. On the host page, choose a video or audio file, or drag it onto the player. The file plays locally and is never uploaded.
2. Untick **Play sound here too** if only the other devices should play the sound.
3. Play, pause and seek as normal. Listeners hear whatever the player is playing.
4. The **Listeners** panel shows each connected device and whether it uses WebRTC or WebSocket.

## Codecs (MKV, AC3, E-AC3, DTS, TrueHD, …)

Browsers can't decode the surround-sound formats most movies use, so the picture plays with no sound. The player handles this on its own, without converting anything:

1. For MKV and similar files it reads the track list first. For others, after about 1.5 s of playback it checks whether any audio was decoded.
2. Audio the browser can't play is decoded in the browser by ffmpeg.wasm while the video plays, a few seconds ahead of the picture, and kept in sync (also after seeking, changing speed or switching audio tracks). The decoder (about 30 MB) is loaded the first time a file needs it; the local server sends it from `node_modules`.
3. If the movie has several audio tracks (languages, commentary), a track picker appears next to the title.
4. **Each listener can pick their own language.** When the movie has more than one audio track, the listen page shows a language picker ("Same as player", "English – Surround 5.1", "Spanish – Stereo", …). The player decodes the extra track only while someone listens to it, and switches the listener's sound without reconnecting. The choice is kept by name, so it carries over to the next file with the same language.
4. **Fix audio** starts the live decoding by hand (for example in Safari, which can't report whether audio was decoded).

### Files the browser can't show at all

Safari, for example, can't show MKV video. On the computer running the server, with ffmpeg installed (`brew install ffmpeg`), the player offers **Convert a copy on this computer**:
- ffmpeg re-packages it as MP4 with stereo AAC audio. Browser-friendly video (H.264, HEVC, AV1, VP9) is copied as-is, so this takes about a minute for a full movie.
- The copy is saved in `cache/` and listed under **Converted copies**, where it plays without the original file. The **×** deletes it; your original file is never touched.
- To convert, the page sends the file to the server on the same computer; that temporary copy is removed when the server stops.
- In Chrome or Edge this is never needed.

### Recently played and resume

Everything is kept in this browser's localStorage (under `sa:`), not on the server:
- **Recently played** lists the last 30 files, where you stopped, and how many subtitle tracks are saved. Clicking one asks you to choose the file again, then continues where you stopped.
- The player remembers the position and the audio and subtitle tracks you picked, per file.
- **Clear** removes all of it, plus volume and subtitle style. It keeps the player code and the player's id on the server, so shared links and QR codes keep working.

### Subtitles

When a file has subtitle tracks, a **Subtitles** picker appears. It shows Off plus one entry per track, with language and title.
- Text subtitles (SRT, ASS/SSA, WebVTT, MP4 text) are read in the browser, turned into WebVTT and saved in localStorage. Reading them goes through the whole file once, so it takes a moment for a full movie.
- Picture-based subtitles (Blu-ray PGS, DVD VobSub) are listed but disabled. Showing them would mean re-encoding the whole video.

### Subtitle style

The **Aa** button next to the subtitle picker opens the style panel. You can set:
- Font
- Size (50–250 %)
- Bold
- Text color and opacity
- Background color and opacity
- Edge (drop shadow, outline, raised or depressed) with its color and opacity

Changes apply live and are remembered for every movie. **Reset to default** restores white text on a 65 % black background.

## Notification while listening

While a device is listening, its notifications and lock screen show **Now playing**: the movie title, the player's name and the connection state (Connecting…, Listening, Waiting for player, Not connected). Pause there stops listening; play starts again. On a computer, Chrome shows the same in its media controls (the music-note button in the toolbar).

Browsers only show this for real media, so while listening the page also loops a silent sound. Both listen pages do this (`public/now-playing.js`).

## Keyboard shortcuts (VLC-style)

| Key | Action |
| --- | --- |
| Space | Play / pause |
| ← / → | Back / forward 10 s |
| ⌥ Option + ← / → | Back / forward 1 min |
| ⇧ Shift + ← / → | Back / forward 3 s |
| ↑ / ↓ (also ⌘ + ↑ / ↓) | Volume up / down 5 % |
| M | Mute |
| F (or double-click) | Fullscreen |
| V | Next subtitle track (cycles through Off) |
| B | Next audio track |
| [ / ] / = | Slower / faster / normal speed |

The volume and mute controls only change what **this computer** plays.
Listeners always get the full-level audio and set their own volume on the listen page.
The browser's own volume slider is hidden, because it would also turn down the sound for listeners.

## Layout

- **Desktop:** the player is on the left. The sidebar holds folding sections: Invite (QR code, player code and addresses), Listeners (with a level meter while someone listens), Nearby players, Recently played (with Clear) and, when there are any, Converted copies. Each section remembers whether it is open.
- **Titles** are shown cleaned up ("Wicker (2026) (1080p WEB-DL x265).mkv" becomes "Wicker (2026)"); the full file name is in the tooltip.
- **Tablet:** the sidebar moves below the player as a two-column grid.
- **Phone:** everything is in a single column. The video goes edge to edge, the top bar is compact, and the **Invite** button jumps to the QR code.
- The **keyboard** icon, or the <kbd>?</kbd> key, lists every shortcut.

## Notes

- Only one host page can be active at a time. Opening a second one takes over.
- On iPhone the volume slider has no effect on WebRTC audio. Use the hardware buttons instead.
- If the computer's firewall asks about incoming connections for `node`, allow them. Otherwise other devices can't reach the server and players can't find each other.
- There is about 0.25 s of delay with WebSocket and less with WebRTC. Neither is synced to the video picture on the host, so this is meant for listening, not lip-synced watching on two screens.
