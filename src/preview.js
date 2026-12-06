// Canvas previews. Two views:
//   'path' - the stroke the ball will trace, fast, good for thumbnails
//   'sand' - a height field carved by a rolling ball, then lit, so you can
//            judge how the finished tray will actually read

export function pointsToXY(points, { radiusMax = 100000 } = {}) {
  const xy = new Float32Array(points.length * 2);
  for (let i = 0; i < points.length; i++) {
    // Decode exactly what the table will receive: u16 angle lane, 0.006 deg quantum.
    const q = (Math.floor(points[i][0] / 6) % 0x10000 + 0x10000) % 0x10000;
    const a = (q * 6 / 1000) * Math.PI / 180;
    const r = Math.max(0, Math.min(1, points[i][1] / radiusMax));
    xy[i * 2] = Math.cos(a) * r;
    xy[i * 2 + 1] = Math.sin(a) * r;
  }
  return xy;
}

export function renderPath(canvas, points, {
  radiusMax = 100000, stroke = '#2f2a24', background = '#e8ddc8',
  tray = true, lineWidth = 1, progress = 1,
} = {}) {
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  const cx = W / 2, cy = H / 2, R = Math.min(W, H) / 2 - 2;

  ctx.clearRect(0, 0, W, H);
  if (tray) {
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.fillStyle = background;
    ctx.fill();
    ctx.save();
    ctx.clip();
  }

  const xy = pointsToXY(points, { radiusMax });
  const n = Math.max(2, Math.floor((points.length) * Math.max(0, Math.min(1, progress))));
  ctx.beginPath();
  for (let i = 0; i < n; i++) {
    const x = cx + xy[i * 2] * R, y = cy - xy[i * 2 + 1] * R;
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
  ctx.strokeStyle = stroke;
  ctx.lineWidth = lineWidth;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.stroke();

  if (tray) {
    ctx.restore();
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(0,0,0,0.25)';
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }
  return { drawn: n, total: points.length };
}

// ---------------------------------------------------------------- sand relief

export function renderSand(canvas, points, {
  radiusMax = 100000, grid = 0, ballRadius = 0, progress = 1,
  light = [-0.55, -0.75], sandColor = [226, 208, 176], onProgress = null,
} = {}) {
  const W = canvas.width, H = canvas.height;
  const G = grid || Math.min(520, Math.max(220, Math.min(W, H)));
  const br = ballRadius || Math.max(2.2, G / 150);

  const height = new Float32Array(G * G);
  const half = G / 2;

  // Precompute one ball stamp: a carved trough with raised shoulders.
  const reach = Math.ceil(br * 2.4);
  const stamp = [];
  for (let dy = -reach; dy <= reach; dy++) {
    for (let dx = -reach; dx <= reach; dx++) {
      const d = Math.hypot(dx, dy);
      if (d > reach) continue;
      if (d <= br) {
        stamp.push([dx, dy, -1, -(1 - Math.pow(d / br, 2)) * 1.0]);
      } else {
        const t = (d - br) / (reach - br);
        stamp.push([dx, dy, 1, Math.pow(1 - t, 1.6) * 0.55]);
      }
    }
  }

  const xy = pointsToXY(points, { radiusMax });
  const nPts = Math.max(2, Math.floor(points.length * Math.max(0, Math.min(1, progress))));

  // Walk the path at roughly one cell per step so the groove is continuous.
  let prevX = half + xy[0] * (half - reach);
  let prevY = half - xy[1] * (half - reach);
  const applyStamp = (px, py) => {
    const ix = Math.round(px), iy = Math.round(py);
    for (let s = 0; s < stamp.length; s++) {
      const sx = ix + stamp[s][0], sy = iy + stamp[s][1];
      if (sx < 0 || sy < 0 || sx >= G || sy >= G) continue;
      const idx = sy * G + sx;
      if (stamp[s][2] < 0) height[idx] = stamp[s][3];
      else if (height[idx] < stamp[s][3]) height[idx] = stamp[s][3];
    }
  };
  applyStamp(prevX, prevY);

  for (let i = 1; i < nPts; i++) {
    const x = half + xy[i * 2] * (half - reach);
    const y = half - xy[i * 2 + 1] * (half - reach);
    const dist = Math.hypot(x - prevX, y - prevY);
    const steps = Math.max(1, Math.ceil(dist));
    for (let s = 1; s <= steps; s++) {
      applyStamp(prevX + (x - prevX) * (s / steps), prevY + (y - prevY) * (s / steps));
    }
    prevX = x; prevY = y;
    if (onProgress && (i & 2047) === 0) onProgress(i / nPts);
  }

  // Light the height field.
  const img = new ImageData(G, G);
  const px = img.data;
  const lx = light[0], ly = light[1];
  const ln = Math.hypot(lx, ly, 1);
  const Lx = lx / ln, Ly = ly / ln, Lz = 1 / ln;
  const scale = G / 44;

  for (let y = 0; y < G; y++) {
    for (let x = 0; x < G; x++) {
      const i = y * G + x;
      const o = i * 4;
      const dxCell = x - half + 0.5, dyCell = y - half + 0.5;
      if (Math.hypot(dxCell, dyCell) > half - 1) { px[o + 3] = 0; continue; }

      const hl = height[i - (x > 0 ? 1 : 0)];
      const hr = height[i + (x < G - 1 ? 1 : 0)];
      const hu = height[i - (y > 0 ? G : 0)];
      const hd = height[i + (y < G - 1 ? G : 0)];
      const gx = (hr - hl) * scale, gy = (hd - hu) * scale;

      const nn = Math.hypot(gx, gy, 1);
      const diff = Math.max(0, (-gx * Lx - gy * Ly + Lz) / nn);
      const h = height[i];
      const ao = 1 + Math.max(-0.45, Math.min(0.2, h * 0.35));
      const spec = Math.pow(diff, 22) * 0.35;
      const shade = Math.min(1.35, 0.30 + 0.82 * diff) * ao + spec;

      px[o]     = Math.min(255, sandColor[0] * shade);
      px[o + 1] = Math.min(255, sandColor[1] * shade);
      px[o + 2] = Math.min(255, sandColor[2] * shade);
      px[o + 3] = 255;
    }
  }

  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, W, H);
  const off = document.createElement('canvas');
  off.width = G; off.height = G;
  off.getContext('2d').putImageData(img, 0, 0);
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  const R = Math.min(W, H);
  ctx.drawImage(off, (W - R) / 2, (H - R) / 2, R, R);
  ctx.restore();

  // Tray rim.
  ctx.beginPath();
  ctx.arc(W / 2, H / 2, R / 2 - 1, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(40,30,18,0.35)';
  ctx.lineWidth = 2;
  ctx.stroke();
  return { grid: G, points: nPts };
}

// Small, cheap thumbnail for library tiles.
export function renderThumb(canvas, points, { radiusMax = 100000 } = {}) {
  return renderPath(canvas, points, {
    radiusMax, lineWidth: 0.7, stroke: 'rgba(42,36,28,0.85)', background: '#ded2ba',
  });
}
