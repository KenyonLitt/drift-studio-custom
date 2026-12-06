# Drift Studio

A phone-first, server-free controller and pattern designer for HoMedics **Drift / Sandscape**
kinetic sand tables. It talks to the table directly from the browser over Web Bluetooth, so
there is no app, no bridge, no Raspberry Pi and no account.

Unofficial and not affiliated with HoMedics. Built from the reverse-engineered BLE protocol in
the `custom-drift-client` work and the [`joshlannin/drifted`](https://github.com/joshlannin/drifted)
project.

---

## What it does

* **Control** — play/pause, next, start any slot, speed, brightness, colour (preset tokens and
  a full RGB picker), shuffle, pause-between.
* **Patterns** — reads the slots in use from the table, shows them as a grid with your own
  names and auto-generated thumbnails, plays/renames/deletes them.
* **Playlists** — lists, starts, deletes and creates playlists on the table.
* **Studio** — build patterns from ten generators, import `.thr` / theta-rho text / already
  converted Drift `.txt`, trace **SVG** artwork, or halftone a **photo** into a spiral; preview
  as a lit sand relief; upload with progress, retry and verification.
* **Installable** — add to the Android home screen and it runs full screen, offline, from cache.

## Requirements

Web Bluetooth. **Chrome on Android** is the target. Desktop Chrome and Edge also work.
Safari on iOS does not support Web Bluetooth — a browser like Bluefy does.

The page must be served over **HTTPS** (or `localhost`). Opening the file from `file://`
mostly works in desktop Chrome but is unreliable on Android; host it instead.

## Running it

**Easiest** — put `dist/drift-studio.html` anywhere that serves HTTPS and open it. It is a
single self-contained file with everything inlined.

**GitHub Pages** — commit this folder, enable Pages on the repo, open
`https://<user>.github.io/<repo>/`. Then use Chrome's *Add to Home screen*.

**Locally, for development**

```bash
python3 -m http.server 8731
# then open http://localhost:8731/
```

## First run

1. Close the official HoMedics app. **The table accepts one connection at a time.**
2. Tap **Connect** and pick the table in the Bluetooth chooser. If the list is long, put a few
   letters of its name in Settings → device name filter to shorten it next time.
3. Go to **Studio**, pick a generator, and upload it to a free slot.
4. If the result comes out **mirrored or rotated**, fix it under *Table alignment* and upload
   again. See below.

## Table alignment

Two empirical constants depend on your table's handedness and home position. The source
project used different values on different code paths (+60° with mirroring on one, −60° on
another), which strongly suggests they vary per table and per firmware. So they are exposed as
live controls rather than baked in:

* **Rotation** — default +60°, the offset the original tooling used.
* **Mirror winding** — default on, matching the pipeline's `--reverse-winding`.

Change them, watch the preview, re-upload. Once a pattern lands correctly, those values are
saved and reused.

## How it works

### Transport
Plain BLE GATT. Write to `0000FFE9-…`, subscribe to `0000FFE4-…` — generic HM-10-style serial
UUIDs. Frames are `7B | total_length | command | payload… | checksum`, where the checksum is
the low byte of the sum of every preceding byte.

On connect: subscribe, send `7B06500201D4`, wait for a `0x4F` init frame, then answer `0x50`
heartbeats and auto-ACK state frames. There is no query command — the table pushes state on its
own, and sending ACK frames nudges the firmware into emitting pattern lists and state.

### The angle lane
This is the subtle part. Upload encodes angle as `millidegrees / 6` in a u16, so the table can
only represent `[0, 393.216)` degrees at a 0.006° quantum — barely more than one turn. A point
at angle φ can be written as φ, or as φ+360 when φ ≤ 33.216.

A pattern that winds many times therefore cannot be encoded monotonically. `src/convert.js`
solves the branch choice for the whole sequence with dynamic programming, weighting angular
jumps by radius so unavoidable seams get pushed into the centre where the sand hides them. This
is a direct port of the original `visual-sync` mode and produces **byte-identical output** to
the Python converter (verified on 46,102 points across two patterns).

### Upload
`0x13` begin → N × `0x53` data packets (40 points each, angle ÷ 6, radius ÷ 2, little-endian
u16) → `0x13` end, retried up to four times, then verified against a `0x34`/`0xB4` commit marker
and a fresh pattern enumeration.

Packets are paced at ~35 ms. Each write waits briefly for the table to answer, and the cadence
is a **floor on total packet time** rather than an added delay — matching the native client. If
the table stays silent for long enough, the wait is dropped and pacing falls back to cadence
alone, so a quiet table cannot make uploads crawl.

A screen wake lock is held for the duration. Switching apps mid-upload can still stall it.

## Where your data lives

The table stores **numbered slots only — no names**. Names, thumbnails and the uploaded geometry
are kept in this browser (IndexedDB + localStorage). Clearing site data loses them, so use
Settings → Export to back the library up to a JSON file.

Nothing is sent anywhere. There is no server component.

## Hosting build

`dist/pages/` is the build to host: `index.html` with every module inlined, plus
the worker, manifest and icons. One document means the offline cache can never
hold a half-updated mix of two builds, which is what made an earlier multi-file
deploy serve stale code after an update. Settings shows the running build stamp
and has a **Force update** button that clears all three cache layers.

## Layout

```
index.html                 markup + styling
app.js                     UI controller
src/protocol.js            frame encode/decode (verified against the Python original)
src/convert.js             theta/rho -> upload lane, incl. the DP angle solver
src/sources.js             SVG tracing, photo halftone, 10 generators
src/preview.js             path render + lit sand height-field render
src/store.js               IndexedDB library, settings, import/export
src/ble.js                 Web Bluetooth transport, pacing, upload + verify
dist/drift-studio.html     single-file build of all of the above
verify/                    test suite (see below)
```

## Tests

```bash
node verify/compare.mjs      # frame encoders vs the Python implementation + captured packets
node verify/convcheck.mjs    # conversion vs convert_theta_rho.py, byte for byte
python3 verify/e2e.py        # full UI + upload against a simulated table (needs the server up)
python3 verify/svgcheck.py   # SVG -> upload -> decode round-trip fidelity
python3 verify/bundle.py     # rebuild dist/drift-studio.html
```

`verify/mocktable.js` is a fake table that speaks the real wire protocol — heartbeats, init,
pattern enumeration, state frames, upload commit markers — so the whole path can be exercised
without hardware.

`verify/convcheck.mjs` expects the Python reference output; regenerate it with
`convert_theta_rho.py <pattern>.thr out.txt --conversion-mode visual-sync --reverse-winding`.

## Caveats

* The 21" (ST-400) is untested against real hardware by the upstream project; the protocol is
  shared with the tested 16" (ST-300), but alignment defaults may differ. That is what the
  alignment controls are for.
* Wi-Fi-only models (11" ST-200/ST-250, 10" premium wood) use a different transport and are
  **not** supported.
* Pattern deletion asks the table to clear a slot; firmware behaviour here is less well
  characterised than upload.
* Large uploads take a while. ~420 packets is roughly 20 seconds; the Studio estimates it.
