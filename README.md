<p align="center"><img src="app/assets/logo-512.png" width="96" alt="Fling logo"></p>

# Fling

*By CimanesDev.* Fling is a Windows app for tossing files to up to five groupmates in one session. Pair with a code, check one group code together, then drag a file onto a groupmate, or off the edge of your screen toward them. It lands on theirs, and they choose whether to accept it.

**[Download the Fling installer](https://github.com/CimanesDev/Fling/releases/latest/download/Fling-Setup-x64.exe)** · [Portable zip](https://github.com/CimanesDev/Fling/releases/latest/download/Fling-windows-x64.zip) · [Website](https://cimanesdev.github.io/Fling/) · [All releases](https://github.com/CimanesDev/Fling/releases)

## Install

1. Download and run `Fling-Setup-x64.exe`. It installs Fling for your Windows account only (no admin rights), adds it to the Start menu and the desktop, and registers an uninstaller under *Installed apps*. It is not code-signed yet, so Windows may show *Windows protected your PC*: choose **More info → Run anyway**.
2. At the end, the installer offers to allow Fling through Windows Firewall on **private networks** (Windows asks for permission once). Say yes, or other PCs and your phone can't reach Fling. Public networks stay blocked.
3. Prefer no install? Download `Fling-windows-x64.zip`, extract it anywhere and open `Fling.exe`. Windows Firewall then asks the first time someone starts a session.

Everyone in the group needs Fling on their own PC and must be on the same Wi-Fi or wired network. Nothing to sign up for, and no server to set up.

**What's new in Fling**

- **Your phone, by QR code.** Choose *Connect your phone* in the sidebar and scan the code with the phone's camera. The phone opens a small page in its browser (iPhone and Android, nothing to install) where it sends photos, files and notes to your PC and gets back whatever you drop on *Your phone* in Fling. Everything after the page itself is sealed with XSalsa20-Poly1305 under a key that only travels inside the QR code, in the part of the address browsers never send, so other devices on the Wi-Fi can't read or fake it. *New code* disconnects the old phone. The phone needs the same Wi-Fi as the PC; files are up to 100 MB each, like everywhere in Fling.
- **A real installer.** `Fling-Setup-x64.exe` installs per user without admin rights, with Start menu and desktop shortcuts and an uninstaller, installs Microsoft's WebView2 runtime if a PC lacks it, and offers to set up the firewall rule. The portable zip is still there.
- **Several files at once.** Drop or pick up to 20 files together. They arrive as one offer with *Accept all*, and up to three transfers run at the same time per person while more wait their turn. You can send again while something is still sending.
- **Links and tabs.** Drag a link, or the site icon beside a browser's address bar, onto someone or off the screen edge. Or use the link button on their card. Links arrive straight away with *Open* and *Copy*, and stay in *Received*.
- **Folders.** Drop a whole folder. Fling zips it on the way out and unpacks it on the other side, so it arrives as a folder with *Open folder*.
- **Text and screenshots.** The clipboard button on someone's card opens *Send*: paste a link, a note or some code, or send the image you just copied (a screenshot with Win+Shift+S, say). Notes arrive with *Copy* and stay in *Received* under *Links & text*.
- **Updates by itself.** Fling checks GitHub for a new release when it starts and installs it when you click *Update*. It installs only zips signed with Fling's release key, and you can turn checking off in Settings.
- **Named sessions and filters.** The host can name a session (say, "Physics lab"). *Received* remembers who sent each file and in which session, and filters by either. *Clear* empties the list in the app; your files stay in the save folder.
- **Settings.** Swap the edge cards for a minimal orange line, turn off the edge preview while dragging, accept files automatically, or keep Fling in the system tray beside the clock instead of the taskbar. *Preview screen edges* in the app menu shows where the edges appear.
- **Received library.** A *Received* tab lists everything in your save folder, with thumbnails, search and type filters. Open any file right inside the app: images, PDFs, video, audio, text and code, and CSV tables. There's no need to dig through Downloads.
- **Preview after every transfer.** Accepting a file shows a *Just received* card with a large preview and a one-click full viewer. Senders see a thumbnail of what they're sending and a *Delivered* confirmation.
- **One group code.** Everyone in a session sees the same eight-character code and confirms it once. A new groupmate joining later changes the code, so the group checks it again with them.
- **A desk, not a drop box.** You sit in the middle. Groupmates sit on your left or right, the side their screen is on, and Fling remembers where each person sits. Drag a file onto a person, or off that edge of your screen. Several people on one side split that edge between them, top to bottom.
- **Invite codes that last.** The invite code works for the whole session, so people can join mid-way, up to six in total.
- **Pairs on your network by itself.** The host's Fling is the pairing service. Joiners type the 8-digit code and Fling finds the host on the local network. No hosted server or account is needed.
- **A calmer layout that never scrolls.** Every screen fits the window, and the library pages through files instead of scrolling. An orange bar marks the side of each card that faces you once you can send to that person.
- **Drag guidance.** As soon as you start dragging a file or link (from Explorer, the desktop or a browser, with a mouse, touchpad or pen), skeleton targets peek out from each edge that has someone on it, and fill in as you get closer. It completes into the real drop target when the file reaches the edge.

The in-app viewer only reads files. Types that can run code (`.exe`, `.bat`, `.ps1`, `.msi` and similar) are never opened from Fling, only shown in Explorer. Other files open in their default app only when you choose **Open in app**.

## Requirements

- A 64-bit Windows PC with Microsoft's WebView2 Runtime already installed. The packaged app launched and two local clients transferred a file in testing on Windows 10 Pro, build 19045. Fling uses the system runtime and runs as an unsigned portable app.
- An app copy on each device. You can try the one-PC demo offline.
- For separate devices on one network: the same Wi-Fi or wired network, with Fling allowed through Windows Firewall on private networks. Some school, office and public Wi-Fi blocks devices from reaching each other; a phone hotspot or home router works.
- For devices on different networks: a secure pairing service that all of them can reach (see below). If the devices cannot reach each other directly, a configured TURN relay is required and both networks must allow it.
- A writable Windows Downloads folder on a filesystem that supports hard links and NTFS alternate data streams. Incoming files are saved there with an internet zone marker.

## Try it on one PC

1. Extract the Windows ZIP and launch `Fling.exe`.
2. Select **Try the one-PC demo**. In the first window, enter your name and select **Create code**. You can open another demo partner from the setup window before starting the session.
3. Enter the eight-digit code in each demo partner window and select **Join session**. Check that every window shows the same group code, then choose **It matches** on each.
4. Use the arrow on a card to seat each groupmate on your left or right. Drag a local file from Explorer onto their card, or to that screen edge. Release there or use **Send file…** on their card. Only that person gets the offer. They can choose **Accept** or **Decline** directly from the notification or in the app.
5. In the receiving window, the *Just received* card previews the new file. **Preview** opens it in the built-in viewer, and **Show in folder** selects it in Explorer. The **Received** tab shows every file in the save folder. **Open folder** in the bottom bar opens the folder itself. **Change…** sets the folder for future transfers. The first demo partner starts with `Downloads\Fling Demo`. Additional demo partners use numbered folders, and the regular app starts with `Downloads\Fling`.

The regular instance runs the pairing service; demo partners connect to it on the same PC. The window's **X** ends the session and quits Fling. Minimize it instead to keep the session going: incoming offers can still be accepted or declined while Fling is minimized.

On current builds, offers show a thumbnail for supported PNG, JPEG, and WebP files up to 4 MiB. Bigger images and other files show their name, type, and size. A thumbnail is a small copy shared with the chosen recipient before they decide. Fling decodes the source to make a separate JPEG thumbnail. It does not open the actual file on the receiver.

## Use it on separate devices

**Same network (the usual case).** Install Fling on every PC. One person chooses **Start a session**; everyone else chooses **Join a session** and types the 8-digit code. Leave **Connection settings** empty: Fling asks the local network which PC hosts that code. If it can't find the host (some networks block broadcasts), type the address shown in the host's sidebar, such as `192.168.1.23`, under **Connection settings** instead.

**Different networks.** Every device needs access to the same secure pairing service. This project includes the service and a reverse-proxy configuration. It does not include a hosted endpoint.

1. On a server with Docker Compose, point a DNS name you control at the server and make ports 80 and 443 reachable. Copy the source folder to the server.
2. Copy `.env.example` to `.env` and set `EDGEDROP_DOMAIN`. Run `docker compose up -d --build`. Caddy handles HTTPS and forwards WebSocket connections at `/pair`. Check `https://YOUR_DOMAIN/health` for a response of `ok`.
3. In the apps, expand **Connection settings** and enter `wss://YOUR_DOMAIN/pair` on each device. Join the same room and confirm the group code. Seat each groupmate on the side their screen is on. The pairing service from 0.3 still works. To use previews, update both sender and receiver to 0.4.
4. For direct connections that fail on school or guest Wi-Fi, configure the service with a TURN deployment that supports shared-secret credentials, such as coturn. Set `TURN_URLS` to a comma-separated list of its client URLs and `TURN_SECRET` to the relay's configured shared secret. Where available, include a `turns:` URL over TCP 443 on a dedicated relay hostname or address. An optional `STUN_URL` helps find direct paths. Restart the Compose service after changing settings. TURN uses outbound relay bandwidth and is subject to the school network's connection rules.

The invitation code admits up to six people including the host, for as long as the host keeps the session open. Each device uses one WebRTC certificate for all of its connections, and the group code is a hash of every member's certificate fingerprint. If any connection were intercepted, the two ends would see different codes. Compare it on every screen and confirm that it matches before sending. The signaling service exchanges pairing details and WebRTC connection information. With a direct connection, file bytes stay between the clients. With TURN, the relay forwards encrypted WebRTC traffic. Incoming files require approval, receive a Windows zone marker, never overwrite another file, and are never opened automatically.

## Development

Build the Rust desktop app using a Windows MSVC Rust toolchain, Windows SDK, and WebView2:

```powershell
cd native
cargo build --locked --release
cargo test --locked --release
.\target\release\edgedrop.exe
```

To build the installer the way releases do (from the repository root, after `npm ci`): `npx tauri build --bundles nsis`. It writes `native\target\release\bundle\nsis\Fling_<version>_x64-setup.exe`.

The signaling service uses Node.js 24. From the source root:

```powershell
npm ci
npm test
npm run server
```

The pairing service defaults to loopback. Keep port 8787 private when using a TLS reverse proxy, and enable `TRUST_PROXY` only when that proxy overwrites `X-Real-IP`.

From the source root, run `cargo build --manifest-path native/Cargo.toml --locked --release --features qa`, then set `$env:EDGEDROP_TEST_QA = '1'` and run `node --test test/native.test.js`. The test creates three WebView2 clients, drives the Rust file-drop handler, clicks the notification while the main window is minimized, and checks the selection in Explorer. Build without `--features qa` to restore the regular app.
