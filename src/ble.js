// Web Bluetooth transport for the Drift table.
//
// Two things matter and are easy to get wrong:
//  1. Web Bluetooth allows exactly one GATT operation at a time, so every read,
//     write and notify subscription goes through a single mutex.
//  2. The table pushes state and pattern lists on its own; there is no query
//     command. Sending ACK/startup frames nudges the firmware into emitting them.

import * as P from './protocol.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));

export const TIMING = {
  uploadCadence: 0.035,
  uploadSlowStartCadence: 0.08,
  slowStartPackets: 8,
  beginSettle: 0.35,
  endPhaseDelay: 0.5,
  endRetries: 4,
  endRetryDelay: 0.08,
  rxGateTimeoutData: 0.20,
  rxGateTimeoutEnd: 0.22,
  verifyPrecheckDelay: 3.0,
  largePatternThresholdPackets: 1600,
  largePatternCadence: 0.045,
};

export class DriftTable extends EventTarget {
  constructor() {
    super();
    this.device = null;
    this.server = null;
    this.writeChar = null;
    this.notifyChar = null;
    this.reader = new P.FrameReader();
    this.connected = false;
    this.initComplete = false;
    this.rxCounter = 0;
    this.txCounter = 0;
    this.lastRxAt = 0;
    this.state = null;
    this.imageIds = new P.ImageIdStream();
    this.patternIds = [];
    this.playlistNames = [];
    this.uploadStatusEvents = [];
    this.log = [];
    this.gatingProductive = null;
    this.inventory = [];
    this._chain = Promise.resolve();
    this._nudgeTimer = null;
    this._wakeLock = null;
    this._uploadActive = false;
    this._lastAutoAck = 0;
  }

  // -------------------------------------------------------------- plumbing

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  trace(kind, message) {
    const entry = { t: Date.now(), kind, message };
    this.log.push(entry);
    if (this.log.length > 600) this.log.splice(0, 200);
    this.emit('trace', entry);
  }

  // Serialise every GATT call; concurrent ops throw "operation already in progress".
  gatt(fn) {
    const run = this._chain.then(fn, fn);
    this._chain = run.then(() => {}, () => {});
    return run;
  }

  static get available() {
    return typeof navigator !== 'undefined' && !!navigator.bluetooth;
  }


  // -------------------------------------------------------------- connect

  async connect({ namePrefix = '' } = {}) {
    if (!DriftTable.available) {
      throw new Error('This browser has no Web Bluetooth. On Android use Chrome; on iPhone use a Web Bluetooth browser such as Bluefy.');
    }

    const options = namePrefix
      ? { filters: [{ namePrefix }], optionalServices: P.SERVICE_CANDIDATES }
      : { acceptAllDevices: true, optionalServices: P.SERVICE_CANDIDATES };

    this.trace('CONNECT', `requesting device ${namePrefix ? `namePrefix=${namePrefix}` : '(all)'}`);
    this.device = await navigator.bluetooth.requestDevice(options);
    this.device.addEventListener('gattserverdisconnected', () => this._onDisconnect());

    this.emit('status', { phase: 'connecting', name: this.device.name || 'table' });
    this.server = await this.gatt(() => this.device.gatt.connect());

    await this._discover();

    try {
      await this.gatt(() => this.notifyChar.startNotify());
    } catch (e) {
      throw new Error(`The table accepted the connection but refused to stream ` +
        `notifications on ${this.notifyChar.uuid.slice(4, 8)} (${e.message}). ` +
        `Channels seen: ${this.inventory.join('  ')}`);
    }
    this.notifyChar.addEventListener('characteristicvaluechanged', e => this._onNotify(e));
    this.connected = true;
    this.emit('status', { phase: 'subscribed', name: this.device.name || 'table' });

    await sleep(200);
    await this.send(P.STARTUP_PACKET, { label: 'startup' });

    // Wait for the firmware's init-complete frame, but do not block forever.
    const gotInit = await this._waitFor(() => this.initComplete, 12000);
    this.trace('INIT', gotInit ? 'init complete' : 'init wait timed out, continuing');

    this.startNudging();
    this.emit('status', { phase: 'ready', name: this.device.name || 'table', initComplete: this.initComplete });
    return { name: this.device.name || 'table', initComplete: this.initComplete };
  }

  // Characteristic discovery.
  //
  // Deliberately paranoid: different firmware revisions and different Android
  // GATT stacks expose this module in slightly different shapes, so nothing is
  // assumed beyond "an object that can actually do the job". Every candidate is
  // checked for the methods we will call before it is accepted, and the full
  // inventory is kept so a failure can be reported precisely.
  async _discover() {
    const canNotify = c => c && typeof c.startNotify === 'function' &&
      typeof c.addEventListener === 'function';
    const canWrite = c => c && (typeof c.writeValueWithoutResponse === 'function' ||
      typeof c.writeValueWithResponse === 'function' || typeof c.writeValue === 'function');
    const short = uuid => (typeof uuid === 'string' && uuid.length === 36)
      ? uuid.slice(4, 8).toLowerCase() : String(uuid).toLowerCase();

    let services = [];
    try {
      services = (await this.gatt(() => this.server.getPrimaryServices())) || [];
    } catch (e) {
      this.trace('DISCOVER', `getPrimaryServices failed: ${e.message}`);
    }

    // Always probe the named candidates too, not only when the bulk call comes
    // back empty: some Android GATT stacks return a partial list, which would
    // otherwise hide the vendor service we actually need.
    const seen = new Set(services.map(s => String(s.uuid).toLowerCase()));
    for (const candidate of P.SERVICE_CANDIDATES) {
      try {
        const extra = await this.gatt(() => this.server.getPrimaryService(candidate));
        const key = String(extra && extra.uuid).toLowerCase();
        if (extra && !seen.has(key)) { seen.add(key); services.push(extra); }
      } catch { /* service not present or blocked */ }
    }

    // Build a full inventory first, then choose. Choosing while walking makes a
    // bad early match impossible to recover from.
    const inventory = [];
    for (const service of services) {
      let chars = [];
      try { chars = (await this.gatt(() => service.getCharacteristics())) || []; }
      catch (e) { inventory.push({ svc: short(service.uuid), err: e.message }); continue; }

      for (const c of chars) {
        const props = c && c.properties ? c.properties : {};
        inventory.push({
          svc: short(service.uuid),
          chr: short(c && c.uuid),
          notify: !!props.notify, indicate: !!props.indicate,
          write: !!props.write, writeNR: !!props.writeWithoutResponse,
          canNotify: canNotify(c), canWrite: canWrite(c),
          ref: c,
        });
      }
    }

    this.inventory = inventory.map(e => {
      if (e.err) return `${e.svc}: error ${e.err}`;
      const props = [
        e.notify && 'notify', e.indicate && 'indicate',
        e.write && 'write', e.writeNR && 'writeNR',
      ].filter(Boolean).join(',') || 'none';
      // Only flag the genuinely odd case: it advertises a capability it cannot
      // actually perform. A write-only characteristic having no startNotify is
      // normal and should not look like a fault.
      const faults = [
        (e.notify || e.indicate) && !e.canNotify && 'no-startNotify',
        (e.write || e.writeNR) && !e.canWrite && 'no-write-method',
      ].filter(Boolean);
      return `${e.svc}/${e.chr} [${props}]${faults.length ? ' !' + faults.join('!') : ''}`;
    });
    this.trace('DISCOVER', `found ${inventory.length}: ${this.inventory.join('  ') || 'nothing'}`);

    const WRITE_SHORT = P.WRITE_UUID.slice(4, 8);
    const NOTIFY_SHORT = P.NOTIFY_UUID.slice(4, 8);

    // Preference order: the known UUID that works, then any characteristic
    // whose capabilities fit, matched on the 16-bit short form so a non-standard
    // base UUID does not hide it.
    const pickNotify = [
      e => e.chr === NOTIFY_SHORT && e.canNotify,
      e => (e.notify || e.indicate) && e.canNotify,
      e => e.canNotify,
    ];
    const pickWrite = [
      e => e.chr === WRITE_SHORT && e.canWrite,
      e => (e.writeNR || e.write) && e.canWrite,
      e => e.canWrite,
    ];

    const choose = tests => {
      for (const test of tests) {
        const hit = inventory.find(e => !e.err && test(e));
        if (hit) return hit;
      }
      return null;
    };

    const n = choose(pickNotify);
    const w = choose(pickWrite);
    this.notifyChar = n ? n.ref : null;
    this.writeChar = w ? w.ref : null;

    if (!this.notifyChar || !this.writeChar) {
      const detail = this.inventory.join('\n') || 'no services or characteristics were readable';
      throw new Error(
        `Could not find the table's data channel.\n\n` +
        `Wanted: ${WRITE_SHORT} to write, ${NOTIFY_SHORT} to listen.\n` +
        `${this.writeChar ? '' : 'No usable write characteristic. '}` +
        `${this.notifyChar ? '' : 'No usable notify characteristic. '}` +
        `\n\nWhat the device exposes:\n${detail}`);
    }

    this.trace('DISCOVER', `using write=${short(this.writeChar.uuid)} ` +
      `notify=${short(this.notifyChar.uuid)}` +
      (this.writeChar === this.notifyChar ? ' (same characteristic)' : ''));
  }

  async disconnect() {
    this.stopNudging();
    try { if (this.device?.gatt?.connected) this.device.gatt.disconnect(); } catch {}
    this._onDisconnect();
  }

  _onDisconnect() {
    const was = this.connected;
    this.connected = false;
    this.initComplete = false;
    this.writeChar = null;
    this.notifyChar = null;
    this.stopNudging();
    this._releaseWakeLock();
    if (was) { this.trace('DISCONNECT', 'link lost'); this.emit('status', { phase: 'disconnected' }); }
  }

  // -------------------------------------------------------------- transmit

  async send(bytes, { withResponse = false, label = '' } = {}) {
    if (!this.writeChar) throw new Error('not connected');
    const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    await this.gatt(async () => {
      const canNoResponse = this.writeChar.properties.writeWithoutResponse &&
        typeof this.writeChar.writeValueWithoutResponse === 'function';
      if (!withResponse && canNoResponse) await this.writeChar.writeValueWithoutResponse(buf);
      else if (typeof this.writeChar.writeValueWithResponse === 'function') await this.writeChar.writeValueWithResponse(buf);
      else await this.writeChar.writeValue(buf);
    });
    this.txCounter++;
    if (label) this.trace('TX', `${label} ${P.toHex(buf)}`);
  }

  async sendControl(bytes, { retries = 3, label = '' } = {}) {
    let lastErr;
    for (let attempt = 1; attempt <= retries; attempt++) {
      try { await this.send(bytes, { label: attempt === 1 ? label : `${label} retry${attempt}` }); return; }
      catch (e) { lastErr = e; await sleep(80); }
    }
    throw lastErr;
  }

  // -------------------------------------------------------------- receive

  _onNotify(event) {
    const value = event.target.value;
    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    for (const frame of this.reader.push(bytes)) this._handleFrame(frame);
  }

  _handleFrame(frame) {
    this.rxCounter++;
    this.lastRxAt = Date.now();
    const cmd = P.getCommand(frame);

    if (cmd === P.CMD.HEARTBEAT) {
      this.send(P.heartbeatReply()).catch(() => {});
      return;
    }

    // Auto-ACK, rate limited. State frames ask for an ACK and an ACK can prompt
    // another state frame, so an unthrottled responder can feed back on itself.
    if (P.requiresAck(frame)) {
      const now = Date.now();
      if (now - this._lastAutoAck >= 80) {
        this._lastAutoAck = now;
        this.send(P.ACK_PACKET).catch(() => {});
      }
    }

    if (cmd === P.CMD.INIT_COMPLETE) {
      if (!this.initComplete) { this.initComplete = true; this.trace('RX', 'init complete'); }
      return;
    }

    if (cmd === P.CMD.IMAGE_IDS) {
      // During an upload, 0x34 belongs to the upload callback channel instead.
      if (this.imageIds.ingest(frame)) {
        this.patternIds = this.imageIds.snapshot.slice();
        this.trace('RX', `pattern list: ${this.patternIds.length} ids`);
        this.emit('patterns', { ids: this.patternIds });
      }
      return;
    }

    if (cmd === P.CMD.CURRENT_STATE) {
      const decoded = P.decodeCurrentState(frame);
      if (decoded) {
        this.state = decoded;
        this.emit('state', decoded);
      }
      return;
    }

    if (cmd === P.CMD.PLAYLISTS) {
      const names = P.decodePlaylistNames(frame);
      if (names.length) {
        this.playlistNames = names;
        this.emit('playlists', { names });
      }
      return;
    }

    const status = P.decodeUploadStatus(frame);
    if (status) {
      this.uploadStatusEvents.push({ ...status, rxCounter: this.rxCounter, t: Date.now() });
      if (this.uploadStatusEvents.length > 400) this.uploadStatusEvents.splice(0, 150);
      this.emit('uploadStatus', status);
    }
  }

  async _waitFor(predicate, timeoutMs, pollMs = 50) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return true;
      await sleep(pollMs);
    }
    return predicate();
  }

  // Wait for any inbound frame; used to pace uploads to the table's appetite.
  async _rxGate(timeoutSeconds) {
    const start = this.rxCounter;
    const ok = await this._waitFor(() => this.rxCounter > start, timeoutSeconds * 1000, 8);
    return ok;
  }

  // One paced packet: write, wait briefly for the table to answer, then top up
  // the delay so the total matches the target cadence. The cadence is a floor on
  // elapsed time rather than an extra sleep, which is how the native client
  // behaves - a gate that resolves fast still yields the full cadence gap.
  async _sendPaced(frame, { cadenceMs, gateSeconds, gate = true }) {
    const started = performance.now();
    await this.send(frame);
    let observedRx = false;
    if (gate) observedRx = await this._rxGate(gateSeconds);
    const remaining = cadenceMs - (performance.now() - started);
    if (remaining > 0) await sleep(remaining);
    return observedRx;
  }

  // -------------------------------------------------------------- nudging

  startNudging(intervalMs = 2600) {
    this.stopNudging();
    this._nudgeTimer = setInterval(() => {
      if (!this.connected || this._uploadActive) return;
      this.send(P.ACK_PACKET).catch(() => {});
    }, intervalMs);
  }

  stopNudging() {
    if (this._nudgeTimer) { clearInterval(this._nudgeTimer); this._nudgeTimer = null; }
  }

  // Poll the firmware until it emits a fresh pattern list.
  async refreshPatterns({ attempts = 3, waitSeconds = 3 } = {}) {
    const startCounter = this.imageIds.counter;
    for (let a = 1; a <= attempts; a++) {
      await this.sendControl(P.STARTUP_PACKET, { retries: 1, label: 'enum nudge' });
      for (let p = 0; p < 5; p++) {
        await sleep(200);
        await this.send(P.ACK_PACKET).catch(() => {});
      }
      await sleep((waitSeconds * 1000) / attempts);
      if (this.imageIds.counter > startCounter) return this.patternIds.slice();
    }
    return this.patternIds.slice();
  }

  async refreshState({ waitSeconds = 2 } = {}) {
    const before = this.state;
    for (let i = 0; i < 3; i++) { await this.send(P.ACK_PACKET).catch(() => {}); await sleep(180); }
    await this._waitFor(() => this.state !== before, waitSeconds * 1000);
    return this.state;
  }

  // -------------------------------------------------------------- control

  async togglePlayPause() { await this.sendControl(P.TOGGLE_PLAY_PAUSE, { label: 'play/pause' }); }
  async next() { await this.sendControl(P.NEXT_PATTERN, { label: 'next' }); }
  async setSpeedPercent(pct) { await this.sendControl(P.setSpeedPercent(pct), { retries: 1, label: `speed ${pct}%` }); }
  async setBrightness(pct) { await this.sendControl(P.setBrightness(pct), { retries: 1, label: `brightness ${pct}%` }); }
  async setColorToken(tok) { await this.sendControl(P.setColorToken(tok), { retries: 1, label: `color ${tok}` }); }
  async setColorRgb(r, g, b) { await this.sendControl(P.setColorRgb(r, g, b), { retries: 1, label: `rgb ${r},${g},${b}` }); }
  async setShuffle(on) { await this.sendControl(P.setShufflePatterns(on), { retries: 1, label: `shuffle ${on}` }); }
  async setPauseBetween(on) { await this.sendControl(P.setPauseBetween(on), { retries: 1, label: `pause-between ${on}` }); }
  async startPlaylist(name) { await this.sendControl(P.startPlaylist(name), { label: `start playlist ${name}` }); }
  async createPlaylist(name, ids) { await this.sendControl(P.createPlaylist(name, ids), { label: `create playlist ${name}` }); }
  async deletePlaylist(name) { await this.sendControl(P.deletePlaylist(name), { label: `delete playlist ${name}` }); }
  async deletePattern(id) { await this.sendControl(P.deletePattern(id), { label: `delete pattern ${id}` }); }

  // The native sequence: select the pattern, brief pause, then kick drawing.
  // Verified afterwards, retrying once if the table did not take it.
  async startPattern(id, { verify = true } = {}) {
    await this.sendControl(P.startPattern(id), { label: `start pattern ${id}` });
    await sleep(100);
    await this.sendControl(P.startDraw(), { label: 'start draw' });
    if (!verify) return true;

    await sleep(450);
    await this.refreshState({ waitSeconds: 0.9 });
    const took = () => this.state && this.state.currentId === id && this.state.playState === 1;
    if (took()) return true;

    this.trace('START', `retry: state=${this.state?.currentId}/${this.state?.playState} wanted ${id}`);
    await this.sendControl(P.startPattern(id), { label: `start pattern ${id} retry` });
    await sleep(100);
    await this.sendControl(P.startDraw(), { label: 'start draw retry' });
    await sleep(600);
    await this.refreshState({ waitSeconds: 0.9 });
    return took();
  }

  // -------------------------------------------------------------- wake lock

  async _acquireWakeLock() {
    try {
      if ('wakeLock' in navigator) this._wakeLock = await navigator.wakeLock.request('screen');
    } catch { this._wakeLock = null; }
  }

  _releaseWakeLock() {
    try { this._wakeLock?.release(); } catch {}
    this._wakeLock = null;
  }

  // -------------------------------------------------------------- upload

  async upload(patternId, points, { onProgress = null, signal = null } = {}) {
    if (!this.connected) throw new Error('not connected');
    if (!points.length) throw new Error('pattern has no points');

    const { frames, packetCount } = P.buildUploadSequence(patternId, points);
    const dataFrames = frames.slice(1, frames.length - 1);
    const large = packetCount >= TIMING.largePatternThresholdPackets;
    const cadence = (large ? TIMING.largePatternCadence : TIMING.uploadCadence) * 1000;

    this._uploadActive = true;
    this.stopNudging();
    await this._acquireWakeLock();
    this.uploadStatusEvents = [];
    this.gatingProductive = null;
    const baselineIds = new Set(this.patternIds);
    const t0 = Date.now();

    const report = (phase, done, extra = {}) => {
      const pct = packetCount ? done / packetCount : 0;
      const elapsed = (Date.now() - t0) / 1000;
      const eta = pct > 0.02 ? (elapsed / pct) * (1 - pct) : null;
      onProgress?.({ phase, done, total: packetCount, pct, elapsed, eta, ...extra });
      this.emit('uploadProgress', { phase, done, total: packetCount, pct, elapsed, eta, ...extra });
    };

    try {
      this.trace('UPLOAD', `begin id=${patternId} points=${points.length} packets=${packetCount}${large ? ' (large profile)' : ''}`);
      report('begin', 0);
      await this.sendControl(frames[0], { retries: 3, label: 'upload begin' });
      await sleep(TIMING.beginSettle * 1000);

      let timeoutStreak = 0, gateHits = 0, gateMisses = 0;
      for (let i = 0; i < dataFrames.length; i++) {
        if (signal?.aborted) throw new Error('upload cancelled');

        const slow = i < TIMING.slowStartPackets;
        const got = await this._sendPaced(dataFrames[i], {
          cadenceMs: slow ? TIMING.uploadSlowStartCadence * 1000 : cadence,
          gateSeconds: TIMING.rxGateTimeoutData,
          gate: this.gatingProductive !== false,
        });

        // Gating is flow control, so it only earns its latency while the table
        // is actually answering. If it stays silent, fall back to pure cadence
        // instead of paying the gate timeout on every remaining packet.
        if (this.gatingProductive !== false) {
          if (got) { gateHits++; timeoutStreak = 0; }
          else { gateMisses++; timeoutStreak++; }
          if (this.gatingProductive === null && gateHits + gateMisses >= 20) {
            this.gatingProductive = gateHits > 0;
            this.trace('UPLOAD', `rx gating ${this.gatingProductive ? 'active' : 'disabled (table silent)'}`);
          }
          if (timeoutStreak >= 24) {
            this.gatingProductive = false;
            this.trace('UPLOAD', 'rx gating disabled after repeated timeouts');
          }
        }

        if ((i & 7) === 0 || i === dataFrames.length - 1) report('data', i + 1);
      }

      report('finalise', packetCount);
      await sleep(TIMING.endPhaseDelay * 1000);
      for (let attempt = 1; attempt <= TIMING.endRetries; attempt++) {
        await this.sendControl(frames[frames.length - 1], { retries: 1, label: `upload end ${attempt}` });
        const done = await this._waitFor(
          () => this.uploadStatusEvents.some(e => e.patternId === patternId && e.subtype === 0x03),
          TIMING.rxGateTimeoutEnd * 1000 + 400);
        if (done) break;
        await sleep(TIMING.endRetryDelay * 1000);
      }

      report('verify', packetCount);
      await sleep(TIMING.verifyPrecheckDelay * 1000);

      const commitMarker = this.uploadStatusEvents.some(e => e.patternId === patternId && e.subtype === 0x03);
      await this.refreshPatterns({ attempts: 3, waitSeconds: 4 });
      const present = this.patternIds.includes(patternId);
      const appeared = present && !baselineIds.has(patternId);

      const result = {
        patternId, packetCount, points: points.length,
        seconds: (Date.now() - t0) / 1000,
        commitMarker, present, appeared,
        verified: present || commitMarker,
      };
      this.trace('UPLOAD', `done id=${patternId} verified=${result.verified} marker=${commitMarker} present=${present} in ${result.seconds.toFixed(1)}s`);
      report('done', packetCount, { result });
      return result;
    } finally {
      this._uploadActive = false;
      this._releaseWakeLock();
      this.startNudging();
    }
  }
}
