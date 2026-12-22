# Twitch & Kick VOD Downloader

Standalone, publishable version of the site (clip downloader + VOD trimmer +
9:16 converter for Twitch and Kick). Plain Node.js — **zero npm dependencies**.

## Run locally

```bash
node server.js          # or: npm start
# open http://localhost:3000
```

The port comes from `process.env.PORT` (default 3000), which is what Render
and most hosts inject.

Requirements on the host:

- **Node.js ≥ 18** (uses global `fetch`).
- **`curl` in PATH** — Kick's site blocks the TLS fingerprint of Node's fetch
  from many IPs; Kick API/page requests are made through curl as a workaround.
- **`ffmpeg` in PATH (optional, recommended)** — when present, downloaded
  segments are remuxed on the fly into a real MP4 container (stream copy, no
  re-encode). Without it the raw TS stream is sent instead (still playable,
  but some editors prefer the MP4 container).

## How it works

- **Twitch clips** — resolved via Twitch's public GQL endpoint; the browser
  gets signed MP4 URLs per quality.
- **Twitch VODs** — metadata via GQL; the video is read from the VOD's
  CloudFront DVR tree (derived from the preview thumbnail), split in ~10s
  segments. The trimmer downloads only the chosen segments (3 in parallel)
  and joins them server-side.
- **Kick clips** — `kick.com/api/v2/clips/<id>` gives an HLS playlist of byte
  ranges over one file; the server fetches exactly those ranges and joins them.
- **Kick VODs** — the VOD page carries an AWS IVS master playlist
  (`stream.kick.com`); qualities/sizes come from its variants.
- Trims estimated above **~1.2 GB** are refused with an explanation.
- The **9:16 converter** runs entirely in the visitor's browser
  (canvas + MediaRecorder) with the free-tier watermark.

## Deploy on Render (free tier)

1. Push this folder to a GitHub repo (or use Render's "Public Git repository").
2. Render dashboard → **New → Web Service** → connect the repo.
3. Settings:
   - **Runtime:** Node
   - **Build Command:** *(leave empty — no dependencies)*
   - **Start Command:** `node server.js`
   - **Instance Type:** Free
4. Deploy. Render gives you a `https://<name>.onrender.com` URL and sets
   `PORT` automatically.
5. Notes on the free tier: the service sleeps after ~15 min idle (first hit
   takes ~30–50s to wake) and has limited bandwidth — fine for launch; a
   paid instance removes the sleep. ffmpeg is not guaranteed on Render's
   native environment; without it downloads still work (TS stream).

## Point the domain (Hostinger DNS)

Domain: **twitchkickvoddownloader.com** (registered at Hostinger).

Option A — subdomain first (zero risk, recommended to start):

1. Hostinger → Domains → twitchkickvoddownloader.com → **DNS / Nameservers**.
2. Add a record: **Type** `CNAME`, **Name** `www`, **Target**
   `<name>.onrender.com`, TTL default.
3. In Render → your service → **Settings → Custom Domains**, add
   `www.twitchkickvoddownloader.com` and follow Render's verification.
4. For the root domain (`twitchkickvoddownloader.com` without `www`),
   Render asks for an `A` record or ALIAS/ANAME flattening; Hostinger DNS
   supports `ALIAS` on the root in most panels — if not available, keep the
   site on `www` and add a redirect, or move DNS to Cloudflare (free), which
   supports CNAME flattening at the root.

Option B — move DNS to Cloudflare (free) if you want the root domain on
Render and free CDN/cache in front of the pages later.

After DNS propagates (minutes to a few hours), Render provisions the HTTPS
certificate automatically.

## Pages

| Route | Purpose |
|---|---|
| `/` | Home — clip downloader + VOD trimmer |
| `/twitch-clip-downloader` | SEO page: "twitch clip downloader" |
| `/kick-clip-downloader` | SEO page: "kick clip downloader" / "kick vod downloader" |
| `/vod-trimmer` | SEO page: "twitch vod trimmer" / "download part of a twitch vod" |
| `/converter` | SEO page: "twitch clip to tiktok" — 9:16 converter |
| `/pricing` | Free vs Pro $4.99/mo (Coming soon — no fake checkout) |
| `/faq` | FAQ |

Ad slots are labeled placeholders (`Advertisement`) ready to be replaced by
AdSense code after approval.
