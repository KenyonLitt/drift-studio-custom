// Drift sand table wire protocol.
// Ported from drift_protocol.py / ble_drift_client.py (reverse-engineered HoMedics Drift BLE).
// Frame layout: 7B | total_length | command | payload... | checksum(sum of all prior bytes & 0xFF)

export const WRITE_UUID  = '0000ffe9-0000-1000-8000-00805f9b34fb';
export const NOTIFY_UUID = '0000ffe4-0000-1000-8000-00805f9b34fb';

// Services that may expose the characteristics above. Web Bluetooth only reveals
// services named up front, so we ask for every plausible candidate.
export const SERVICE_CANDIDATES = [
  0xffe5, 0xffe0, 0xffe9, 0xffe4, 0xfff0, 0xffb0, 0xff00, 0xffe1,
  '0000ffe5-0000-1000-8000-00805f9b34fb',
  '0000ffe0-0000-1000-8000-00805f9b34fb',
  '0000fff0-0000-1000-8000-00805f9b34fb',
  'generic_access', 'device_information',
];

export const CMD = {
  UPLOAD: 0x13, START: 0x14, PLAYLIST: 0x10, LEGACY: 0x11,
  PLAYLISTS: 0x30, COLORS: 0x31, CONFIG: 0x32, IMAGE_IDS: 0x33,
  IMAGE_IDS_34: 0x34, CURRENT_STATE: 0x35, COLLECTIONS: 0x36,
  IMAGE_IDS_37: 0x37, INIT_COMPLETE: 0x4f, HEARTBEAT: 0x50,
  UPLOAD_DATA_LEGACY: 0x52, UPLOAD_DATA: 0x53,
  UPLOAD_STATUS_B4: 0xb4, IMAGE_IDS_B7: 0xb7, UPLOAD_DATA_FIRST: 0xd3,
};

export const COMMAND_NAMES = {
  0x13:'UPLOAD', 0x14:'START', 0x30:'PLAYLISTS', 0x31:'COLORS', 0x32:'CONFIG',
  0x33:'IMAGE_IDS', 0x34:'IMAGE_IDS_VARIANT_34', 0x35:'CURRENT_STATE',
  0x36:'COLLECTIONS', 0x37:'IMAGE_IDS_VARIANT_37', 0x4f:'INIT_COMPLETE',
  0x50:'HEARTBEAT', 0x52:'UPLOAD_DATA_LEGACY', 0x53:'UPLOAD_DATA',
  0xb4:'UPLOAD_STATUS_B4', 0xb7:'IMAGE_IDS_VARIANT_B7', 0xd3:'UPLOAD_DATA_FIRST',
};

const ACK_COMMANDS = new Set([0x30, 0x31, 0x32, 0x33, 0x35, 0x36]);

export const hex2 = v => (v & 0xff).toString(16).toUpperCase().padStart(2, '0');
export const hex4 = v => (v & 0xffff).toString(16).toUpperCase().padStart(4, '0');

export function fromHex(hex) {
  const clean = hex.replace(/\s+/g, '');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
  return out;
}

export function toHex(bytes) {
  return Array.from(bytes, b => hex2(b)).join('');
}

export function checksumHex(packetHex) {
  let total = 0;
  for (let i = 0; i < packetHex.length; i += 2) total += parseInt(packetHex.substr(i, 2), 16);
  return hex2(total & 0xff);
}

// length byte == total frame length (payload + 4)
export function wrapCommand(command, payloadHex = '') {
  if (payloadHex.length % 2 !== 0) throw new Error('payloadHex must have an even length');
  const length = payloadHex.length / 2 + 4;
  if (length > 0xff) throw new Error(`frame too long: ${length}`);
  let hex = '7B' + hex2(length) + hex2(command) + payloadHex;
  return fromHex(hex + checksumHex(hex));
}

export function encodeLE(value, sizeBytes) {
  if (sizeBytes <= 0) throw new Error('sizeBytes must be positive');
  if (value < 0) throw new Error('value must be non-negative');
  const max = Math.pow(2, sizeBytes * 8) - 1;
  if (value > max) throw new Error(`value ${value} does not fit in ${sizeBytes} bytes`);
  let hex = '';
  for (let i = 0; i < sizeBytes; i++) hex += hex2(Math.floor(value / Math.pow(2, 8 * i)) & 0xff);
  return hex;
}

// ---------------------------------------------------------------- fixed frames

export const STARTUP_PACKET    = fromHex('7B06500201D4');
export const ACK_PACKET        = fromHex('7B04D04F');
export const TOGGLE_PLAY_PAUSE = fromHex('7B05140397');
export const NEXT_PATTERN      = fromHex('7B05140498');

// Reply to a 0x50 heartbeat. Byte-identical to STARTUP_PACKET.
export const heartbeatReply = () => wrapCommand(0x50, '0201');

// ---------------------------------------------------------------- control

export const startPattern = id => wrapCommand(0x14, '01' + encodeLE(id, 2));

// NOTE: byte-identical to setPauseBetween(false). The native client sends this
// right after startPattern to kick drawing; subtype 0x0B appears to do double duty.
export const startDraw = () => wrapCommand(0x14, '0B00');

export function setSpeedRaw(raw) {
  if (raw < 0 || raw > 255) throw new Error('speed must be 0-255');
  return wrapCommand(0x14, '06' + hex2(raw));
}

export const SPEED_RAW_MIN = 30;
export const SPEED_RAW_MAX = 75;
export const speedPercentToRaw = pct =>
  SPEED_RAW_MIN + Math.round((Math.max(0, Math.min(100, pct)) / 100) * (SPEED_RAW_MAX - SPEED_RAW_MIN));
export const speedRawToPercent = raw =>
  Math.round(((Math.max(SPEED_RAW_MIN, Math.min(SPEED_RAW_MAX, raw)) - SPEED_RAW_MIN) /
    (SPEED_RAW_MAX - SPEED_RAW_MIN)) * 100);
export const setSpeedPercent = pct => setSpeedRaw(speedPercentToRaw(pct));

export function setBrightness(pct) {
  if (pct < 0 || pct > 100) throw new Error('brightness must be 0-100');
  return wrapCommand(0x11, '04000F0000' + hex2(pct));
}

export const resendColors    = () => wrapCommand(0x11, '05');
export const resendColorsAsk = () => wrapCommand(0x91, '05');

export function setColorToken(token) {
  const t = String(token).trim();
  if (!t) throw new Error('color token cannot be empty');
  if (t.length > 4) throw new Error('color token must be 1-4 ASCII chars');
  let hex = '';
  for (const ch of t) {
    const code = ch.charCodeAt(0);
    if (code > 0x7f) throw new Error('color token must be ASCII');
    hex += hex2(code);
  }
  return wrapCommand(0x14, '0D' + hex + '00');
}

export function setColorRgb(r, g, b) {
  for (const [v, n] of [[r,'red'],[g,'green'],[b,'blue']]) {
    if (v < 0 || v > 255) throw new Error(`${n} must be 0-255`);
  }
  return wrapCommand(0x14, '08' + '01' + hex2(r) + hex2(g) + hex2(b));
}

export const setShufflePatterns = on => wrapCommand(0x14, '0A' + (on ? '01' : '00'));
export const setPauseBetween    = on => wrapCommand(0x14, '0B' + (on ? '01' : '00'));

// ---------------------------------------------------------------- playlists

function asciiZ(name) {
  let hex = '';
  for (const ch of name) {
    const code = ch.charCodeAt(0);
    if (code > 0x7f) throw new Error('playlist name must be ASCII');
    hex += hex2(code);
  }
  return hex + '00';
}

export function createPlaylist(name, patternIds) {
  if (!name) throw new Error('playlist name cannot be empty');
  if (!patternIds || !patternIds.length) throw new Error('playlist needs at least one pattern');
  if (patternIds.length > 255) throw new Error('playlist supports at most 255 patterns');
  let payload = '01' + asciiZ(name) + hex2(patternIds.length);
  for (const id of patternIds) {
    if (id < 0 || id > 0xffff) throw new Error(`pattern id ${id} out of range`);
    payload += encodeLE(id, 2);
  }
  return wrapCommand(0x10, payload);
}

export const deletePlaylist = name => wrapCommand(0x10, '02' + asciiZ(name));
export const startPlaylist  = name => wrapCommand(0x10, '08' + asciiZ(name));

// ---------------------------------------------------------------- upload

export const uploadBegin = (patternId, packetCount) =>
  wrapCommand(0x13, '01' + encodeLE(patternId, 2) + encodeLE(packetCount, 4));
export const uploadEnd = (patternId, packetCount) =>
  wrapCommand(0x13, '02' + encodeLE(patternId, 2) + encodeLE(packetCount, 4));
export const deletePattern = patternId =>
  wrapCommand(0x13, '03' + '01' + encodeLE(patternId, 2));

export const UPLOAD_CHUNK_POINTS = 40;
const clampU16 = v => (v < 0 ? 0 : v > 0xffff ? 0xffff : v);

// The native app's mode16 path divides angle by 6 (0.006 deg quantum, cyclic)
// and radius by 2 (0..100000 -> 0..50000).
export function normalizePointsForU16(points) {
  const out = [];
  for (const [angle, radius] of points) {
    const a = ((Math.floor(angle / 6) % 0x10000) + 0x10000) % 0x10000;
    out.push([a, clampU16(Math.floor(radius / 2))]);
  }
  return out;
}

export function buildUploadDataPacket(packetNumber, points, command = 0x53) {
  let payload = '01' + hex2(points.length) + encodeLE(packetNumber, 2);
  for (const [angle, radius] of points) {
    payload += encodeLE(clampU16(angle), 2) + encodeLE(clampU16(radius), 2);
  }
  return wrapCommand(command, payload);
}

export function chunkPoints(points, size = UPLOAD_CHUNK_POINTS) {
  const out = [];
  for (let i = 0; i < points.length; i += size) out.push(points.slice(i, i + size));
  return out;
}

export function buildUploadSequence(patternId, points) {
  const chunks = chunkPoints(normalizePointsForU16(points));
  const frames = [uploadBegin(patternId, chunks.length)];
  chunks.forEach((chunk, i) => frames.push(buildUploadDataPacket(i + 1, chunk, 0x53)));
  frames.push(uploadEnd(patternId, chunks.length));
  return { frames, packetCount: chunks.length };
}

// ---------------------------------------------------------------- inbound

export const getCommand = p => (p && p.length >= 3 ? p[2] : null);
export const commandName = p => {
  const c = getCommand(p);
  return c === null ? 'UNKNOWN' : (COMMAND_NAMES[c] || `UNKNOWN_0x${hex2(c)}`);
};
export const requiresAck = p => ACK_COMMANDS.has(getCommand(p));

export function verifyChecksum(frame) {
  if (!frame || frame.length < 4) return false;
  let total = 0;
  for (let i = 0; i < frame.length - 1; i++) total += frame[i];
  return (total & 0xff) === frame[frame.length - 1];
}

// Tolerant frame splitter: notifications usually arrive whole, but this copes
// with coalesced or fragmented deliveries on small MTUs.
export class FrameReader {
  constructor() { this.buf = []; }
  push(bytes) {
    for (const b of bytes) this.buf.push(b);
    const frames = [];
    while (this.buf.length >= 2) {
      if (this.buf[0] !== 0x7b) { this.buf.shift(); continue; }
      const len = this.buf[1];
      if (len < 4) { this.buf.shift(); continue; }
      if (this.buf.length < len) break;
      frames.push(new Uint8Array(this.buf.slice(0, len)));
      this.buf.splice(0, len);
    }
    if (this.buf.length > 4096) this.buf = [];
    return frames;
  }
}

// 0x34 / 0xB4 compact upload status callbacks: subtype + LE16 pattern id.
export function decodeUploadStatus(frame) {
  if (!frame || frame.length < 7) return null;
  const cmd = getCommand(frame);
  if (cmd !== 0xb4 && cmd !== 0x34) return null;
  const payload = frame.subarray(3, frame.length - 1);
  if (payload.length !== 3) return null;
  const subtype = payload[0];
  if (cmd === 0x34 && subtype !== 0x02 && subtype !== 0x03) return null;
  if (cmd === 0xb4 && ![0x01, 0x02, 0x03].includes(subtype)) return null;
  return { cmd, subtype, patternId: payload[1] | (payload[2] << 8) };
}

// 0x33 stream: 0x01 begin, 0x03 data (LE16 ids after a 3-byte header), 0x02 end.
export class ImageIdStream {
  constructor() { this.active = false; this.buffer = []; this.snapshot = null; this.counter = 0; }
  ingest(frame) {
    if (!frame || frame.length < 5) return false;
    const cmd = frame[2], subtype = frame[3];
    if (cmd !== 0x33) return false;
    if (subtype === 0x01) { this.active = true; this.buffer = []; return false; }
    if (subtype === 0x03) {
      if (!this.active) { this.active = true; this.buffer = []; }
      const payload = frame.subarray(3, frame.length - 1);
      if (payload.length < 3) return false;
      const data = payload.subarray(3);
      for (let i = 0; i + 1 < data.length; i += 2) this.buffer.push(data[i] | (data[i + 1] << 8));
      return false;
    }
    if (subtype === 0x02) {
      if (this.active) {
        const seen = new Set(), deduped = [];
        for (const id of this.buffer) { if (!seen.has(id)) { seen.add(id); deduped.push(id); } }
        this.snapshot = deduped; this.counter++;
      }
      this.active = false; this.buffer = [];
      return true;
    }
    return false;
  }
}

const findSeq = (hay, needle, from = 0) => {
  outer: for (let i = from; i <= hay.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
};
const le16 = (buf, i) => buf[i] | (buf[i + 1] << 8);

export const RUNSTATE = { 0: 'stopped', 1: 'playing', 2: 'paused' };

// 0x35 current state. Field offsets are relative to an "A_11"/"B_11" firmware
// version marker; empirically derived from packet captures.
export function decodeCurrentState(frame) {
  try {
    if (!frame || frame.length < 8 || frame[2] !== 0x35) return null;
    const payload = frame.subarray(5, frame.length - 1);
    let vi = findSeq(payload, [0x41, 0x5f, 0x31, 0x31]);           // "A_11"
    if (vi < 0) vi = findSeq(payload, [0x42, 0x5f, 0x31, 0x31]);   // "B_11"
    if (vi < 20) return null;

    const currentId    = le16(payload, vi - 12);
    const progressA    = le16(payload, vi - 9);
    const progressB    = le16(payload, vi - 10);
    const playStateRaw = le16(payload, vi - 8);
    const playState    = playStateRaw & 0x00ff;
    const aux1         = le16(payload, vi - 6);
    const aux2         = le16(payload, vi - 4);
    const progress = (((progressA >> 8) & 0xff) === (playState & 0xff)) ? progressB : progressA;

    let name = '';
    const marker = findSeq(payload, [0xff, 0xff, 0xff, 0x4b]);
    if (marker >= 0) {
      const start = marker + 4;
      let end = start;
      while (end < payload.length && payload[end] !== 0x00) end++;
      if (end > start) name = String.fromCharCode(...payload.subarray(start, end)).replace(/[^\x20-\x7e]/g, '');
    }

    const isPlaylist = frame[4] !== 0x00;
    return {
      name, currentId, progress, playState, playStateRaw, aux1, aux2, isPlaylist,
      runState: RUNSTATE[playState] || `unknown(${playState})`,
      pauseBetweenEnabled: isPlaylist ? Boolean(aux1 & 0x0001) : null,
      playlistTrackIndexHint: isPlaylist ? (aux2 & 0x00ff) : null,
    };
  } catch { return null; }
}

// 0x30 subtype 0x03 carries null-terminated ASCII playlist names.
export function decodePlaylistNames(frame) {
  if (!frame || frame.length < 6 || frame[2] !== 0x30) return [];
  const payload = frame.subarray(3, frame.length - 1);
  if (!payload.length || payload[0] !== 0x03) return [];
  const names = [];
  let run = [];
  for (let i = 1; i < payload.length; i++) {
    const v = payload[i];
    if (v === 0x00) {
      if (run.length >= 2) {
        const name = String.fromCharCode(...run).trim();
        if (name && /[a-zA-Z]/.test(name)) names.push(name);
      }
      run = [];
    } else if (v >= 0x20 && v <= 0x7e) {
      if (run.length < 64) run.push(v);
    } else run = [];
  }
  const seen = new Set(), out = [];
  for (const n of names) {
    const k = n.toLowerCase();
    if (!seen.has(k)) { seen.add(k); out.push(n); }
  }
  return out;
}
