// Pattern sources: SVG artwork, raster images, and built-in generators.
// All produce rows of [theta(radians), rho(0..1)] for convert.js.

const TAU = Math.PI * 2;

// ------------------------------------------------------------------ SVG
// Browser-native sampling: getPointAtLength does the curve maths for us, so
// every path command (arcs, cubics, smooth curves) is handled by the engine.

function splitSubpaths(d) {
  // Break a 'd' into subpaths so separate shapes never get bridged by a
  // straight travel line during sampling.
  const parts = [];
  const re = /[Mm][^Mm]*/g;
  let m;
  let cursor = [0, 0];
  while ((m = re.exec(d)) !== null) {
    const seg = m[0].trim();
    if (!seg) continue;
    if (seg[0] === 'm' && parts.length) {
      // Relative moveto continues from the previous subpath's start reference.
      parts.push({ d: seg, relative: true });
    } else {
      parts.push({ d: seg, relative: false });
    }
  }
  if (!parts.length) return [d];
  // Relative subsequent movetos need absolute context; let the browser resolve
  // them by keeping the original path when any relative moveto appears.
  if (parts.some(p => p.relative)) return [d];
  return parts.map(p => p.d);
}

function shapeToPathD(el) {
  const num = (name, dflt = 0) => {
    const v = parseFloat(el.getAttribute(name));
    return isFinite(v) ? v : dflt;
  };
  switch (el.tagName.toLowerCase()) {
    case 'path': return el.getAttribute('d') || '';
    case 'line': return `M${num('x1')},${num('y1')} L${num('x2')},${num('y2')}`;
    case 'circle': {
      const cx = num('cx'), cy = num('cy'), r = num('r');
      if (r <= 0) return '';
      return `M${cx - r},${cy} A${r},${r} 0 1 0 ${cx + r},${cy} A${r},${r} 0 1 0 ${cx - r},${cy} Z`;
    }
    case 'ellipse': {
      const cx = num('cx'), cy = num('cy'), rx = num('rx'), ry = num('ry');
      if (rx <= 0 || ry <= 0) return '';
      return `M${cx - rx},${cy} A${rx},${ry} 0 1 0 ${cx + rx},${cy} A${rx},${ry} 0 1 0 ${cx - rx},${cy} Z`;
    }
    case 'rect': {
      const x = num('x'), y = num('y'), w = num('width'), h = num('height');
      if (w <= 0 || h <= 0) return '';
      return `M${x},${y} H${x + w} V${y + h} H${x} Z`;
    }
    case 'polygon': case 'polyline': {
      const pts = (el.getAttribute('points') || '').trim().split(/[\s,]+/).map(Number);
      if (pts.length < 4) return '';
      let d = `M${pts[0]},${pts[1]}`;
      for (let i = 2; i + 1 < pts.length; i += 2) d += ` L${pts[i]},${pts[i + 1]}`;
      return el.tagName.toLowerCase() === 'polygon' ? d + ' Z' : d;
    }
    default: return '';
  }
}

export function svgToPolylines(svgText, { sampleStep = 1.2, dropDecorative = true } = {}) {
  if (typeof document === 'undefined') throw new Error('SVG import requires a browser');

  const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
  if (doc.querySelector('parsererror')) throw new Error('could not parse that SVG');
  const srcSvg = doc.querySelector('svg');
  if (!srcSvg) throw new Error('no <svg> element found');

  // A hidden, attached SVG so geometry queries resolve.
  const host = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  host.setAttribute('width', '10'); host.setAttribute('height', '10');
  host.style.cssText = 'position:absolute;left:-9999px;top:-9999px;opacity:0;pointer-events:none';
  const vb = srcSvg.getAttribute('viewBox');
  if (vb) host.setAttribute('viewBox', vb);
  document.body.appendChild(host);

  const polylines = [];
  try {
    const nodes = srcSvg.querySelectorAll('path,line,circle,ellipse,rect,polygon,polyline');
    for (const el of nodes) {
      const style = (el.getAttribute('display') || '') + (el.getAttribute('visibility') || '');
      if (/none|hidden/i.test(style)) continue;

      const d = shapeToPathD(el);
      if (!d) continue;

      for (const sub of splitSubpaths(d)) {
        const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        p.setAttribute('d', sub);
        host.appendChild(p);
        let len = 0;
        try { len = p.getTotalLength(); } catch { len = 0; }
        if (len > 0.01) {
          const steps = Math.max(2, Math.min(20000, Math.ceil(len / sampleStep)));
          const pts = [];
          for (let i = 0; i <= steps; i++) {
            const pt = p.getPointAtLength((len * i) / steps);
            pts.push([pt.x, pt.y]);
          }
          polylines.push({ pts, length: len });
        }
        host.removeChild(p);
      }
    }
  } finally {
    document.body.removeChild(host);
  }

  if (!polylines.length) throw new Error('no drawable geometry in that SVG');

  // Their turtle lesson: when one element dominates, the rest are layout
  // artifacts rather than part of the drawing.
  if (dropDecorative && polylines.length > 1) {
    const sorted = [...polylines].sort((a, b) => b.length - a.length);
    const main = sorted[0].length;
    const rest = sorted.slice(1).reduce((s, p) => s + p.length, 0);
    if (main >= rest * 5) return [sorted[0]];
    return sorted.filter(p => p.length >= main * 0.02);
  }
  return polylines;
}

// Greedy nearest-endpoint chaining, with reversal allowed, so travel moves stay short.
export function stitchPolylines(polylines) {
  const remaining = polylines.map(p => p.pts.slice());
  if (!remaining.length) return [];
  const out = remaining.shift().slice();

  while (remaining.length) {
    const tail = out[out.length - 1];
    let best = 0, bestDist = Infinity, bestRev = false;
    for (let i = 0; i < remaining.length; i++) {
      const seg = remaining[i];
      const dStart = Math.hypot(seg[0][0] - tail[0], seg[0][1] - tail[1]);
      const dEnd = Math.hypot(seg[seg.length - 1][0] - tail[0], seg[seg.length - 1][1] - tail[1]);
      if (dStart < bestDist) { bestDist = dStart; best = i; bestRev = false; }
      if (dEnd < bestDist) { bestDist = dEnd; best = i; bestRev = true; }
    }
    const seg = remaining.splice(best, 1)[0];
    out.push(...(bestRev ? seg.reverse() : seg));
  }
  return out;
}

// Cartesian points -> theta/rho about the artwork's own bounding-box centre
// (not the SVG canvas centre, which is often offset).
export function cartesianToRows(pts, { flipY = true, centerMode = 'bbox' } = {}) {
  if (!pts.length) return [];
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [x, y] of pts) {
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  let cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  if (centerMode === 'centroid') {
    cx = pts.reduce((s, p) => s + p[0], 0) / pts.length;
    cy = pts.reduce((s, p) => s + p[1], 0) / pts.length;
  }

  let maxR = 0;
  const rel = pts.map(([x, y]) => {
    const dx = x - cx, dy = (flipY ? -(y - cy) : (y - cy));
    maxR = Math.max(maxR, Math.hypot(dx, dy));
    return [dx, dy];
  });
  if (maxR <= 0) return [[0, 0]];

  const rows = [];
  let prevTheta = null;
  for (const [dx, dy] of rel) {
    let theta = Math.atan2(dy, dx);
    if (prevTheta !== null) {
      // Keep the angle continuous so unwrap sees a smooth sequence.
      while (theta - prevTheta > Math.PI) theta -= TAU;
      while (theta - prevTheta < -Math.PI) theta += TAU;
    }
    prevTheta = theta;
    rows.push([theta, Math.hypot(dx, dy) / maxR]);
  }
  return rows;
}

export function svgToRows(svgText, opts = {}) {
  const polylines = svgToPolylines(svgText, opts);
  const stitched = stitchPolylines(polylines);
  return cartesianToRows(stitched, opts);
}

// ------------------------------------------------------------------ raster images
// Amplitude-modulated spiral: a dense spiral whose radius wobbles by local
// darkness. Standard sand-table halftone; reads well at table scale.

export async function imageToRows(blobOrUrl, {
  turns = 110, amplitude = 0.42, samplesPerTurn = 420, invert = false, gamma = 1,
} = {}) {
  if (typeof document === 'undefined') throw new Error('image import requires a browser');
  const img = await loadImage(blobOrUrl);

  const N = 420;
  const canvas = document.createElement('canvas');
  canvas.width = N; canvas.height = N;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, N, N);
  const scale = Math.min(N / img.width, N / img.height);
  const w = img.width * scale, h = img.height * scale;
  ctx.drawImage(img, (N - w) / 2, (N - h) / 2, w, h);
  const data = ctx.getImageData(0, 0, N, N).data;

  const lum = (x, y) => {
    const px = Math.max(0, Math.min(N - 1, Math.round(x)));
    const py = Math.max(0, Math.min(N - 1, Math.round(y)));
    const i = (py * N + px) * 4;
    const a = data[i + 3] / 255;
    const v = (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) / 255;
    const onWhite = v * a + (1 - a);
    return Math.pow(Math.max(0, Math.min(1, onWhite)), gamma);
  };

  const total = Math.max(64, Math.round(turns * samplesPerTurn));
  const rows = [];
  const waveFreq = samplesPerTurn / 7;   // wobbles per turn
  for (let i = 0; i <= total; i++) {
    const f = i / total;
    const theta = f * turns * TAU;
    const baseR = f;
    const px = N / 2 + Math.cos(theta) * baseR * (N / 2 - 1);
    const py = N / 2 - Math.sin(theta) * baseR * (N / 2 - 1);
    let dark = 1 - lum(px, py);
    if (invert) dark = 1 - dark;
    const wob = Math.sin((i / total) * total * (TAU / waveFreq));
    const r = baseR + (dark * amplitude * wob) / turns;
    rows.push([theta, Math.max(0, Math.min(1, r))]);
  }
  return rows;
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('could not decode that image'));
    img.src = typeof src === 'string' ? src : URL.createObjectURL(src);
  });
}

// ------------------------------------------------------------------ generators

const sample = (n, fn) => {
  const rows = [];
  for (let i = 0; i <= n; i++) rows.push(fn(i / n, i));
  return rows;
};

export const GENERATORS = {
  'clear-out': {
    label: 'Clear (centre out)',
    desc: 'Tight spiral from the middle to the rim. Wipes the tray flat.',
    params: { turns: { min: 10, max: 160, value: 70, step: 1, label: 'Turns' } },
    build: ({ turns }) => sample(turns * 180, f => [f * turns * TAU, f]),
  },
  'clear-in': {
    label: 'Clear (rim in)',
    desc: 'Same sweep, inward. Good lead-in before a detailed pattern.',
    params: { turns: { min: 10, max: 160, value: 70, step: 1, label: 'Turns' } },
    build: ({ turns }) => sample(turns * 180, f => [f * turns * TAU, 1 - f]),
  },
  spiral: {
    label: 'Spiral',
    desc: 'Adjustable loose spiral.',
    params: {
      turns: { min: 2, max: 80, value: 18, step: 1, label: 'Turns' },
      wobble: { min: 0, max: 0.4, value: 0, step: 0.01, label: 'Wobble' },
      lobes: { min: 2, max: 24, value: 6, step: 1, label: 'Wobble lobes' },
    },
    build: ({ turns, wobble, lobes }) => sample(turns * 240, f => {
      const th = f * turns * TAU;
      return [th, Math.max(0, Math.min(1, f + wobble * Math.sin(th * lobes) * f))];
    }),
  },
  rose: {
    label: 'Rose',
    desc: 'r = cos(k·θ). Petal count depends on k.',
    params: {
      k: { min: 1, max: 16, value: 5, step: 1, label: 'k (petals)' },
      cycles: { min: 1, max: 40, value: 12, step: 1, label: 'Overlays' },
      drift: { min: 0, max: 0.5, value: 0.08, step: 0.01, label: 'Drift' },
    },
    build: ({ k, cycles, drift }) => sample(cycles * 1400, f => {
      const th = f * cycles * TAU;
      const base = Math.abs(Math.cos(k * th));
      return [th, Math.max(0, Math.min(1, base * (1 - drift) + drift * f))];
    }),
  },
  maurer: {
    label: 'Maurer rose',
    desc: 'Straight chords across a rose. Dense, lacy, very sand-friendly.',
    params: {
      n: { min: 2, max: 14, value: 6, step: 1, label: 'n' },
      d: { min: 1, max: 180, value: 71, step: 1, label: 'd (degrees)' },
      laps: { min: 1, max: 8, value: 2, step: 1, label: 'Laps' },
    },
    build: ({ n, d, laps }) => {
      const rows = [];
      const steps = 360 * laps;
      for (let i = 0; i <= steps; i++) {
        const k = i * d * Math.PI / 180;
        rows.push([k, Math.abs(Math.sin(n * k))]);
      }
      return densify(rows, 10);
    },
  },
  spirograph: {
    label: 'Spirograph',
    desc: 'Hypotrochoid. Classic looping geometry.',
    params: {
      R: { min: 2, max: 14, value: 7, step: 1, label: 'Outer R' },
      r: { min: 1, max: 13, value: 3, step: 1, label: 'Inner r' },
      d: { min: 1, max: 14, value: 5, step: 1, label: 'Pen offset' },
      laps: { min: 1, max: 40, value: 14, step: 1, label: 'Laps' },
    },
    build: ({ R, r, d, laps }) => {
      const pts = sample(laps * 1200, f => {
        const t = f * laps * TAU;
        const k = (R - r) / r;
        return [(R - r) * Math.cos(t) + d * Math.cos(k * t),
                (R - r) * Math.sin(t) - d * Math.sin(k * t)];
      });
      return cartesianToRows(pts, { flipY: false });
    },
  },
  lissajous: {
    label: 'Lissajous',
    desc: 'Two out-of-phase oscillations. Woven ribbon look.',
    params: {
      a: { min: 1, max: 16, value: 5, step: 1, label: 'a' },
      b: { min: 1, max: 16, value: 4, step: 1, label: 'b' },
      phase: { min: 0, max: 3.14, value: 1.57, step: 0.01, label: 'Phase' },
      laps: { min: 1, max: 30, value: 8, step: 1, label: 'Laps' },
    },
    build: ({ a, b, phase, laps }) => {
      const pts = sample(laps * 1500, f => {
        const t = f * laps * TAU;
        return [Math.sin(a * t + phase), Math.sin(b * t)];
      });
      return cartesianToRows(pts, { flipY: false });
    },
  },
  star: {
    label: 'Star polygon',
    desc: 'Points joined by skipping round the circle.',
    params: {
      points: { min: 5, max: 60, value: 19, step: 1, label: 'Points' },
      skip: { min: 2, max: 29, value: 9, step: 1, label: 'Skip' },
      laps: { min: 1, max: 12, value: 3, step: 1, label: 'Repeats' },
    },
    build: ({ points, skip, laps }) => {
      const pts = [];
      const n = points * laps;
      for (let i = 0; i <= n; i++) {
        const a = ((i * skip) % points) / points * TAU;
        pts.push([Math.cos(a), Math.sin(a)]);
      }
      return densify(cartesianToRows(pts, { flipY: false }), 60);
    },
  },
  heart: {
    label: 'Heart',
    desc: 'Nested hearts. Reliable crowd-pleaser.',
    params: { rings: { min: 1, max: 24, value: 9, step: 1, label: 'Rings' } },
    build: ({ rings }) => {
      const pts = [];
      for (let ring = rings; ring >= 1; ring--) {
        const s = ring / rings;
        for (let i = 0; i <= 600; i++) {
          const t = (i / 600) * TAU;
          const x = 16 * Math.pow(Math.sin(t), 3);
          const y = 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t);
          pts.push([x * s / 17, y * s / 17]);
        }
      }
      return cartesianToRows(pts, { flipY: false });
    },
  },
  moire: {
    label: 'Moiré rings',
    desc: 'Offset circles that interfere into bands.',
    params: {
      rings: { min: 4, max: 60, value: 26, step: 1, label: 'Rings' },
      offset: { min: 0, max: 0.5, value: 0.18, step: 0.01, label: 'Offset' },
    },
    build: ({ rings, offset }) => {
      const pts = [];
      for (let i = 1; i <= rings; i++) {
        const r = i / rings;
        const ox = offset * Math.cos(i * 0.7), oy = offset * Math.sin(i * 0.7);
        for (let j = 0; j <= 500; j++) {
          const t = (j / 500) * TAU;
          pts.push([ox + r * Math.cos(t) * (1 - offset), oy + r * Math.sin(t) * (1 - offset)]);
        }
      }
      return cartesianToRows(pts, { flipY: false });
    },
  },
};

// Subdivide long straight hops so the table draws them as deliberate strokes.
function densify(rows, perSegment) {
  if (rows.length < 2 || perSegment <= 1) return rows;
  const out = [rows[0]];
  for (let i = 1; i < rows.length; i++) {
    const [t0, r0] = rows[i - 1], [t1, r1] = rows[i];
    for (let s = 1; s <= perSegment; s++) {
      const f = s / perSegment;
      out.push([t0 + (t1 - t0) * f, r0 + (r1 - r0) * f]);
    }
  }
  return out;
}

export function buildGenerator(key, params) {
  const gen = GENERATORS[key];
  if (!gen) throw new Error(`unknown generator: ${key}`);
  const merged = {};
  for (const [k, def] of Object.entries(gen.params || {})) {
    merged[k] = params && params[k] !== undefined ? Number(params[k]) : def.value;
  }
  return gen.build(merged);
}
