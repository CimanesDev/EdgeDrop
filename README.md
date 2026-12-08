<p align="center"><img src="app/assets/logo-512.png" width="96" alt="Fling logo"></p>

# Fling

*Formerly EdgeDrop.* Fling is a Windows app for tossing files to up to five groupmates in one session. Pair with a code, check a short security code together, then drag a file off the edge of your screen. It lands on theirs, and they choose whether to accept it.

**What's new in Fling**

- **Received library.** A *Received* tab lists everything in your save folder, with thumbnails, search and type filters. Open any file right inside the app: images, PDFs, video, audio, text and code, and CSV tables. There's no need to dig through Downloads.
- **Preview after every transfer.** Accepting a file shows a *Just received* card with a large preview and a one-click full viewer. Senders see a thumbnail of what they're sending and a *Delivered* confirmation.
- **A clearer security check.** The verification code is shown in large type with four matching symbols (for example 🦊 Fox · 🚀 Rocket) and a plain *Codes match* or *They're different* choice. When you're checking several people, tabs replace the old dropdown.
- **A calmer layout that never scrolls.** A sidebar holds your group, which doubles as the *send to* picker, and your save folder. Every screen fits the window. The library pages through files instead of scrolling. An orange bar marks the edge of the window that faces your partner's screen.
- **Drag guidance.** When a file drag heads for the sending edge, or passes over Fling, a skeleton target peeks out from that screen edge and fills in as you get closer. It completes into the real drop target when the file reaches the edge.

The in-app viewer only reads files. Types that can run code (`.exe`, `.bat`, `.ps1`, `.msi` and similar) are never opened from Fling, only shown in Explorer. Other files open in their default app only when you choose **Open in app**.

## Requirements

- A 64-bit Windows PC with Microsoft's WebView2 Runtime already installed. The packaged app launched and two local clients transferred a file in testing on Windows 10 Pro, build 19045. Fling uses the system runtime and runs as an unsigned portable app.
- An app copy on each laptop. You can try the one-PC demo offline.
- For two laptops, both must be able to reach the same secure pairing service. They can use different Wi-Fi networks. If the laptops cannot reach each other directly, a configured TURN relay is required and both networks must allow it.
- A writable Windows Downloads folder on a filesystem that supports hard links and NTFS alternate data streams. Incoming files are saved there with an internet zone marker.

## Try it on one PC

1. Extract the Windows ZIP and launch `edgedrop.exe`.
2. Select **Try the one-PC demo**. In the first window, enter your name and select **Create code**. You can open another demo partner from the setup window before starting the session.
3. Enter the eight-digit code in each demo partner window and select **Join session**. Compare the code and symbols for each pair, then choose **Codes match** on both screens. When several checks are pending, use the name tabs to pick who you are checking.
4. Select a verified groupmate in the sidebar. Drag a local file from Explorer to the chosen edge. The panel shows the recipient and filename while you drag. Release there or use **Choose file**. Only that recipient gets the offer. They can choose **Accept & save** or **Decline** directly from the notification or in the app.
5. In the receiving window, the *Just received* card previews the new file. **Preview** opens it in the built-in viewer, and **Show in folder** selects it in Explorer. The **Received** tab shows every file in the save folder. **Open folder** in the bottom bar opens the folder itself. **Change…** sets the folder for future transfers. The first demo partner starts with `Downloads\Fling Demo`. Additional demo partners use numbered folders, and the regular app starts with `Downloads\Fling`.

The regular instance starts a loopback-only pairing server for this demo. The default pairing URL reaches only that PC. The window's **X** minimizes Fling to the taskbar, leaving the session active. To exit, choose **⋯ → Quit Fling**. Incoming offers can still be accepted or declined while Fling is minimized.

On current builds, offers show a thumbnail for supported PNG, JPEG, and WebP files up to 4 MiB. Bigger images and other files show their name, type, and size. A thumbnail is a small copy shared with the chosen recipient before they decide. Fling decodes the source to make a separate JPEG thumbnail. It does not open the actual file on the receiver.

## Use it on two laptops

Both laptops need the app ZIP and access to the same secure pairing service. This project includes the service and a reverse-proxy configuration. It does not include a hosted endpoint.

1. On a server with Docker Compose, point a DNS name you control at the server and make ports 80 and 443 reachable. Copy the source folder to the server.
2. Copy `.env.example` to `.env` and set `EDGEDROP_DOMAIN`. Run `docker compose up -d --build`. Caddy handles HTTPS and forwards WebSocket connections at `/pair`. Check `https://YOUR_DOMAIN/health` for a response of `ok`.
3. In the apps, expand **Connection settings** and enter `wss://YOUR_DOMAIN/pair` on each laptop. Join the same room and confirm the verification codes with the groupmates you want to share with. Set **Left** or **Right** to choose which edge sends files. The pairing service from 0.3 still works. To use previews, update both sender and receiver to 0.4.
4. For direct connections that fail on school or guest Wi-Fi, configure the service with a TURN deployment that supports shared-secret credentials, such as coturn. Set `TURN_URLS` to a comma-separated list of its client URLs and `TURN_SECRET` to the relay's configured shared secret. Where available, include a `turns:` URL over TCP 443 on a dedicated relay hostname or address. An optional `STUN_URL` helps find direct paths. Restart the Compose service after changing settings. TURN uses outbound relay bandwidth and is subject to the school network's connection rules.

The invitation code admits up to six people including the host, and expires after three minutes. An active group can keep sharing after the invite code expires. Each two-person verification code is derived from the WebRTC endpoints. Compare it on both screens and confirm that it matches before sending. The signaling service exchanges pairing details and WebRTC connection information. With a direct connection, file bytes stay between the clients. With TURN, the relay forwards encrypted WebRTC traffic. Incoming files require approval, receive a Windows zone marker, never overwrite another file, and are never opened automatically.

## Development

Build the Rust desktop app using a Windows MSVC Rust toolchain, Windows SDK, and WebView2:

```powershell
cd native
cargo build --locked --release
cargo test --locked --release
.\target\release\edgedrop.exe
```

The signaling service uses Node.js 24. From the source root:

```powershell
npm ci
npm test
npm run server
```

The pairing service defaults to loopback. Keep port 8787 private when using a TLS reverse proxy, and enable `TRUST_PROXY` only when that proxy overwrites `X-Real-IP`.

From the source root, run `cargo build --manifest-path native/Cargo.toml --locked --release --features qa`, then set `$env:EDGEDROP_TEST_QA = '1'` and run `node --test test/native.test.js`. The test creates three WebView2 clients, drives the Rust file-drop handler, clicks the notification while the main window is minimized, and checks the selection in Explorer. Build without `--features qa` to restore the regular app.
