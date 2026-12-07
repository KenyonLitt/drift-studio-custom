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

### Ported from the working clients, not guessed
The session layer, command set, frame parser, upload sequence, playback logic
and wire conversion are ports from two independent clients that drive this
firmware:

- **[joshlannin/drifted](https://github.com/joshlannin/drifted)** (Swift) --
  the protocol, the reply policy, the upload handshake and the integer wire
  conversion. Its `spec/vectors/protocol.json` holds byte-exact examples of real
  frames and three full exchanges.
- **[afcragg78/ha-homedics-drift](https://github.com/afcragg78/ha-homedics-drift)**
  (Python, Home Assistant) -- the playback confirmation rule, the store-confirm
  timeout that scales with page count, the lamp-level model, and the `0x31/4`
  light-mode echo.

Two tests hold this client to them, and neither contains an opinion of mine:

- `verify/specvectors.mjs` replays `protocol.json`: all 16 host frames must be
  reproduced byte for byte, all 11 table frames must decode to the values the
  spec states, and all three exchanges must get, from this client's reply
  policy, the reply the spec shows.
- `verify/driftedparity.mjs` asserts the golden vectors from DriftedKit's own
  check suite.

The app carries the same vectors and checks them on the phone it is running on,
as section 1 of its own test report. If those fail, the build is wrong before a
table is involved.

Earlier versions reimplemented the protocol from a Python client and from notes.
The differences were not cosmetic; five of them stopped the table working:

| What this client used to do | What the table needs |
|---|---|
| Answer every message with one acknowledgement, on a 1.2 s timer, and send none at all during an upload | Reply to each message at once, with the reply **that message** asks for. Going quiet makes the table resend four times and restart the handshake. |
| Ignore the table's time request (`0x32/2`) | Answer it with `0x12/2`. Acknowledging it instead leaves the table asking forever. |
| Re-send the connection confirm every 2.6 s, and several times per refresh, to "nudge" state out of the table | Send it once. There is no query command: that confirm is what makes the table dump its patterns, playlists, palette and state, so re-sending it restarts the handshake underneath whatever else is happening. |
| Branch on the raw command byte, so `0x34` and `0xB4` looked like different commands, and reject any frame whose checksum was computed with the ack bit cleared | Strip the ack bit and keep it as a flag; accept the checksum either way, as the HoMedics app does. |
| Round `millidegrees / 6`, then reduce the result modulo one turn | Integer-divide. Rounding turns 359999 into 60000, which is out of range, and reducing that sends a rim point to angle 0 -- a seam instead of the edge of the disc. |

### One write per frame
Both working clients put a whole frame into a single BLE write and let the stack
fragment it below ATT: drifted calls `writeValue` on CoreBluetooth,
ha-homedics-drift calls `write_gatt_char(..., response=False)`. Neither splits a
frame itself.

This client used to split every frame into 20-byte writes, which makes the table
see several truncated frames instead of one. Every command short enough to fit in
one write worked -- speed is 6 bytes, play/pause 5, upload start and end 11 -- and
a 168-byte pattern page, arriving as nine fragments, never did. The symptom was an
upload whose Start was acknowledged and whose pages were then reported missing,
forever.

Writes are unsplit by default now, a setting saved by an older build is migrated
rather than kept, and the test report says which mode is in force and refuses to
call an upload meaningful while frames are being split.

### Brightness is two packets
`0x11/4` persists the level and is what the table reports back, in the status
frame and in its `0x31/4` light-mode echo. `0x14/7` sets the live level and is
what actually changes the LEDs, and it appears nowhere in the status frame. Only
sending `0x14/7` changes the light while leaving the table reporting the old
number for ever, which reads exactly like the command being ignored.

The same split applies to colour: `0x14/15` is a preview. On this firmware the
status frame can keep reporting the previously selected palette entry, so the
test report records a colour it cannot confirm as unconfirmable rather than
failed -- the light is the test, not the frame.

### Nothing here is the protocol as I imagine it
`verify/vectors/allowed-frames.json` is generated by reading the source of both
working clients: the explicit `(command, action)` pairs built in
ha-homedics-drift's `protocol.py`, the ones built in drifted's `Commands.swift`,
the pairs named in drifted's protocol documentation, and the pairs in the
published byte vectors. Nothing in that file is written by hand.

`verify/provenance.mjs` then calls every frame-building export of this client and
fails if any of them produces a pair that is not in that set. The app carries the
same set and audits it again from the wire: section 8 of its test report lists
every distinct frame the run actually sent, with where the evidence for it comes
from, and fails if anything was sent that neither working client sends.

This exists because of a specific failure. An earlier build kept a list of
candidate encodings to try when the right one was unknown, and one of the
candidates for brightness was `0x14/12`. A sweep picked it, the app saved the
choice, and from then on every brightness change reset the table's controller
mid-motion -- which looked like the lamp not working, then a homing fault, then
colour, playback and uploads all failing. That pair appears nowhere in either
working client, in any vector, or in any documentation.

Three things follow from it, and all three are tested:

- The guessing is gone. The candidate lists are deleted, and a saved choice from
  an older build is discarded on load.
- `0x14/12`, `0x14/16` and all of `0x15` are refused in the transport itself, not
  at the call sites, so no stored setting or stray call can send one.
  `0x14/16` is a real command -- ha-homedics-drift drives a power switch with it
  -- that this app simply does not use; the other two no working client sends.
- Every frame is traceable, before the build ships and again from the wire
  afterwards.

### Test everything, in the app
The Settings tab has a **Run every test** button. One run writes a single report:
the published byte vectors checked against the running build, what the table said
during the handshake, the fully decoded status frame, any latched fault, every
command sent one at a time with the table's own status as the verdict, an upload
into slot 50000, a playlist written and selected, link statistics and the frame
log. It restores the speed, lamp, colour and flags it changed, uploads only to
ids from 50000 up, and deletes nothing.

A live check passes only when a status packet that arrived **after** the command
shows the field changed. "Sent without an error" is not a pass.

### Transport
### Transport
### The angle lane
Each point on the wire is two u16: theta as `millidegrees / 6`, and radius as `rho x 50000`.
The theta field is a u16, but the firmware only accepts **0..59999** — exactly one turn at a
0.006 degree quantum. Values above that are out of range, not a second lap.

Theta is therefore sent modulo 360, and the table unwraps it only across the 314->46 degree
boundary. Two consequences, both of which bite:

- **Consecutive points must be under about 45 degrees apart** or the ball takes the long way
  round. `src/convert.js` densifies first (default 28 degrees, the reference client's own
  recommendation of 0.5 rad), interpolating radius alongside angle, and only then wraps.
- **Winding is not encodable.** There is no second branch to choose, so there is no branch
  choice to solve.

This is a deliberate divergence from the Python converter, which had both bugs: it emitted theta
up to 65535 and left large steps in place. On the two reference patterns it produces 1593 and 114
out-of-range points respectively, and leaves single steps of 152 and 116 degrees. `verify/convcheck.mjs`
pins this precisely: with densifying off, output must be byte-identical to the Python converter
**except** where Python went out of range and we reduce mod one turn, and any other difference
fails. With the shipping defaults it asserts the firmware's own invariants instead.

### Upload
`0x13/1` Start -> **wait for `0x34/2`** -> N x `0x53` pages (40 points each) at 100 ms ->
`0x13/2` End -> `0x34/3`.

The waits are the whole point. The table ignores Start while a previous upload is still open, and
pages sent before its go-ahead are discarded — which is what made uploads silently fail here for
a long time. Only `0x34/3` means the pattern is stored:

- `0x34/1` with a **non-empty** list names the pages to resend.
- `0x34/1` with an **empty** list looks like success but means the closing pages were lost. The
  upload stays open and five seconds later the table deletes the file. The client resends the tail
  and sends End again.
- `0x34/5` straight after Start means that id is the one currently drawing, so it is refused.

Pages are paced at 100 ms, with an ACK keepalive at 1.2 s so the link never goes 2 s without a
host frame (which resets the BLE session) and never 5 s between upload messages (which deletes the
file). Custom patterns go in ids **50000 and up**: low ids belong to the HoMedics app, whose
playlists keep referring to them after the patterns are gone.

### What the table needs that is not obvious
Every item here produced a symptom that looked like a dead table or a broken client.

| Symptom | Cause |
|---|---|
| Stops after one pattern | `loop` is off, or the current playlist is empty. An empty playlist makes the table pick id 0, which it refuses. |
| A fault repeats every second and nothing plays | Alarm codes 8-17 **latch until the table is power-cycled**. Nothing a client sends clears them. |
| Alarm 10, "cannot open pattern file" | A playlist entry points at an id with no file. The HoMedics app's playlists empty out when their patterns are deleted. |
| Colour reverts on disconnect | `0x14/15` alone is only a preview. It takes `0x14/15`, then `0x14/13 "Temp"`, then `0x11/4`, then the lamp level again. |
| Lamp stays dark though commands are accepted | A lamp level of 0 latches off until a non-zero level is sent, even across `0x11/4`. |
| Play does nothing | A table paused mid-pattern swallows the first play or two. Toggle play/pause first, then resend play until the state shows the pattern drawing. |
| Stock patterns appear between yours | `random` mode is on. |
| Table stops responding to plays entirely | `0x14/16` power=false parks the ball and plays are ignored until a play/pause toggle. The client never sends it. |

Two commands are never sent, by construction rather than convention: `0x14/12`, which resets the
controller, and `0x15/*`, which is firmware update. The subtype scanner refuses both even if asked.

Playlists have limits the firmware does not check, so the client does: at most 20 ids (more
overruns the controller's RAM and can crash it), names of 18 characters or fewer, and no id 0.
Names outside a filesystem-safe set fail the save and leave a latched fault, so an unusable name
is corrected before anything is sent rather than refused after.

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
node verify/provenance.mjs    # every frame this app sends is one a working client sends
node verify/specvectors.mjs   # replays spec/vectors/protocol.json: frames, decodes, exchanges
node verify/guardcheck.mjs    # the transmit guard refuses the frames that must never go out
node verify/driftedparity.mjs # golden byte vectors from DriftedKit's own check suite
node verify/compare.mjs      # frame encoders vs the Python client + captured packets
node verify/realframes.mjs   # decoders against frames captured from a real ST-400
node verify/convcheck.mjs    # conversion: parity with Python, plus the firmware's invariants
python3 verify/apicheck.py   # static check that only real Web Bluetooth methods are called
python3 verify/discovery.py  # GATT layout handling across five service shapes
python3 verify/e2e.py        # full UI + upload against a simulated table (needs the server up)
python3 verify/xfermodes.py  # uploads survive every chunking mode
python3 verify/sweeps.py     # the encoding sweeps and what they adopt
python3 verify/cachecheck.py # service worker serves fresh code after a deploy
python3 verify/bundle.py     # rebuild dist/drift-studio.html
```

`verify/mocktable.js` is a fake table speaking the real wire protocol — heartbeats, init, pattern
enumeration, state frames in the documented `0x35/1` layout, the full upload handshake including a
dropped tail page, playlist writes, and alarms.

Two things this suite has learned to do, the hard way:

- **The mock must mirror the hardware, not the client.** An early version implemented a method name
  that does not exist in Web Bluetooth, so 37 tests validated a bug that failed instantly on a real
  phone. `verify/apicheck.py` now checks call names against the spec, and the mock is written from
  the protocol documentation rather than from whatever made the tests pass.
- **A measuring instrument has to be checked against reality.** A sweep once reported "no effect"
  for every colour variant while the table in the room was visibly changing colour; the fields it
  compared were decoded from the wrong offsets. Verification now diffs whole status frames.

`verify/convcheck.mjs` expects the Python reference output; regenerate it with
`convert_theta_rho.py <pattern>.thr out.txt --conversion-mode visual-sync --reverse-winding`.

## Caveats

* The 21" (ST-400) is untested against real hardware by the upstream project; the protocol is
  shared with the tested 16" (ST-300), but alignment defaults may differ. That is what the
  alignment controls are for.
* Wi-Fi-only models (11" ST-200/ST-250, 10" premium wood) use a different transport and are
  **not** supported.
* Pattern deletion asks the table to clear a slot. Deleting an id the table does not have raises
  alarm 13, which latches until a power-cycle, so only ids the table lists are deleted.
* Large uploads take a while: pages are paced at 100 ms, so ~420 pages is around 45 seconds.
* The corrected brightness, colour and light-mode encodings come from the protocol documentation
  of a client known to drive this firmware, cross-checked against frames captured from this table.
  They are not yet confirmed against the hardware here; the previous encodings demonstrably were
  not working, and `verify/compare.mjs` records each divergence and its reason.
