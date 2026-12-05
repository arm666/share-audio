# Share Audio

Play a video on one computer, and let phones or laptops on the same Wi-Fi listen to its sound.

- **WebRTC** (Opus, stereo, about 256 kbps, low delay) is used by default.
- **WebSocket** is the fallback. It sends raw 16-bit PCM and is used automatically if WebRTC can't connect within 8 seconds. You can also pick it by hand.

## Run

```bash
npm install
npm start          # or: PORT=3000 npm start
```

The terminal prints two addresses:

- **Host (video player):** `http://localhost:8080/`. Open it on the computer that has the video.
- **Listeners:** `http://<your-LAN-IP>:8080/listen`. Open it on the other devices and tap **Start listening**.
  It's easier to scan the **QR code** on the host page with a phone camera.

## Any device can be the player

Open the **player page** (`http://<computer-IP>:8080/`, without `/listen`) on a phone, tablet or another laptop. That device becomes a player too. Its video plays there and its sound streams to listeners.
- Several players can run at once on one server, each with its own listeners. Every player appears under **Nearby players** on the listen page, named by device ("iPhone", "Android phone", or the computer's name).
- To make the **phone the player and the laptop the listener**:
  1. On the phone, open `http://<laptop-IP>:8080/` and choose a video.
  2. On the laptop, open `http://localhost:8080/listen`.
  3. Press **Connect** next to "iPhone".
- Or scan the QR code on the phone's player page with another phone. The QR link opens the listen page already set to that player (`/listen?host=…`).
- Listeners who picked a player wait if it closes and reconnect when it opens again.
- Converting (MKV, AC3, DTS) and the Library only work on the computer running the server. On a phone, use files whose audio the phone can already play, such as MP4 with AAC.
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

Browsers can't decode the surround-sound formats most movies use, so the picture plays with no sound.
With **ffmpeg** installed, the player handles this on its own:

```bash
brew install ffmpeg
```

1. After about 1.5 s of playback, the player checks whether any audio was decoded. It also reacts if the browser rejects the file entirely.
2. If there's a problem, the file is passed to the local server and ffmpeg re-packages it as MP4 with stereo AAC audio.
   - Browser-friendly video (H.264, HEVC, AV1, VP9) is copied as-is, so this takes about a minute for a full movie.
   - Other video formats are re-encoded, which is much slower.
3. Playback switches to the converted copy at the same position.
4. If the movie has several audio tracks (languages, commentary), a track picker appears next to the title.
5. **Fix audio** runs the conversion by hand.

### History and resume

Converted movies are kept in `cache/` and listed under **History**.
- Click an entry to play it instantly, without the original file.
- Opening the original file again also plays the saved copy right away.
- The player remembers where you stopped and which audio and subtitle tracks you picked.
- The **×** next to an entry deletes its converted copy. Your original file is never touched.

### Subtitles

When a file has subtitle tracks, a **Subtitles** picker appears. It shows Off plus one entry per track, with language and title.
- Text subtitles (SRT, ASS/SSA, WebVTT, MP4 text) are turned into WebVTT and saved with the movie in History.
- Picture-based subtitles (Blu-ray PGS, DVD VobSub) are listed but disabled. Showing them would mean re-encoding the whole video.
- The track list is read from the start of the file, so the picker appears almost immediately for MKV files. For MP4s that store their track index at the end, it appears after conversion instead.
Uploaded originals are removed when the server stops. Only the host computer can use the conversion feature, not other devices on the network.

### Subtitle style

The **Aa** button next to the subtitle picker opens the style panel. You can set:
- Font
- Size (50–250 %)
- Bold
- Text color and opacity
- Background color and opacity
- Edge (drop shadow, outline, raised or depressed) with its color and opacity

Changes apply live and are remembered for every movie. **Reset to default** restores white text on a 65 % black background.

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

- **Desktop:** the player is on the left. The sidebar holds Invite (QR code and addresses), Listeners (with an output level meter), Other players nearby, and Library.
- **Tablet:** the sidebar moves below the player as a two-column grid.
- **Phone:** everything is in a single column. The video goes edge to edge, the top bar is compact, and the **Invite** button jumps to the QR code.
- The **keyboard** icon, or the <kbd>?</kbd> key, lists every shortcut.

## Notes

- Only one host page can be active at a time. Opening a second one takes over.
- On iPhone the volume slider has no effect on WebRTC audio. Use the hardware buttons instead.
- If the computer's firewall asks about incoming connections for `node`, allow them. Otherwise other devices can't reach the server and players can't find each other.
- There is about 0.25 s of delay with WebSocket and less with WebRTC. Neither is synced to the video picture on the host, so this is meant for listening, not lip-synced watching on two screens.
