// Pattern geometry -> Drift upload lane.
// Ported from convert_theta_rho.py (visual-sync mode) with the same order of operations:
//   theta -> degrees -> unwrap -> +offset -> optional winding flip
//   rho   -> normalized*scale -> clamped integer radius
//   angle -> DP branch solve -> millidegrees
//
// Why the DP: the upload lane stores angle as (millidegrees / 6) in a u16, so decoded
// angles only span [0, 393.216) deg at a 0.006 deg quantum. A point at phi can be
// encoded as phi, or as phi+360 when phi <= 33.216. Choosing per-point keeps motion
// continuous and pushes unavoidable seams into the low-radius centre where the sand
// barely shows them.

export const ANGLE_QUANTUM_DEG = 0.006;
export const MAX_DECODED_DEG = (0xffff * 6) / 1000;   // 393.21
export const RHO_MAX_OUT = 100000;

export const DEFAULTS = {
  thetaUnit: 'radians',
  unwrap: true,
  thetaOffsetDeg: 60,
  reverseWinding: true,
  rhoMode: 'normalized',
  rhoMaxOut: RHO_MAX_OUT,
  rhoScale: 1,
  rhoOffset: 0,
  rhoClipMin: 0,
  rhoClipMax: RHO_MAX_OUT,
  mode: 'visual-sync',
  centerDeadbandRadius: 800,
  perimeterSmoothing: true,
  perimeterThreshold: 0.995,
  perimeterArcStepDeg: 3,
  maxPoints: 0,
};

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export function thetaToDegrees(theta, unit) {
  switch (unit) {
    case 'radians': return theta * 180 / Math.PI;
    case 'degrees': return theta;
    case 'millidegrees': return theta / 1000;
    case 'turns': return theta * 360;
    default: throw new Error(`unsupported theta unit: ${unit}`);
  }
}

function degreesToThetaUnits(deg, unit) {
  switch (unit) {
    case 'radians': return deg * Math.PI / 180;
    case 'degrees': return deg;
    case 'millidegrees': return deg * 1000;
    case 'turns': return deg / 360;
    default: throw new Error(`unsupported theta unit: ${unit}`);
  }
}

const fullTurnForUnit = u => degreesToThetaUnits(360, u);

function shortestThetaDelta(start, end, unit) {
  const full = fullTurnForUnit(unit), half = full / 2;
  return ((end - start + half) % full + full) % full - half;
}

export function unwrapDegrees(values) {
  if (!values.length) return [];
  const out = [values[0]];
  for (let i = 1; i < values.length; i++) {
    let current = values[i];
    const prev = out[out.length - 1];
    let delta = current - prev;
    while (delta > 180) { current -= 360; delta = current - prev; }
    while (delta < -180) { current += 360; delta = current - prev; }
    out.push(current);
  }
  return out;
}

// ------------------------------------------------------------------ parsing

const LINE_SPLIT = /[\s,;\t]+/;

export function parseThetaRho(text) {
  const rows = [];
  let headerIdx = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(LINE_SPLIT).filter(Boolean);
    if (parts.length < 2) continue;

    if (headerIdx === null && parts.some(p => isNaN(parseFloat(p)))) {
      const lower = parts.map(p => p.toLowerCase().replace(/[^a-z]/g, ''));
      const t = lower.findIndex(p => p === 'theta' || p === 'angle' || p === 'a');
      const r = lower.findIndex(p => p === 'rho' || p === 'radius' || p === 'r');
      if (t >= 0 && r >= 0) { headerIdx = { t, r }; continue; }
      continue;
    }
    const ti = headerIdx ? headerIdx.t : 0;
    const ri = headerIdx ? headerIdx.r : 1;
    const theta = parseFloat(parts[ti]), rho = parseFloat(parts[ri]);
    if (!isFinite(theta) || !isFinite(rho)) continue;
    rows.push([theta, rho]);
  }
  return rows;
}

// Distinguish a source theta/rho file from an already-converted Drift upload file.
export function sniffFormat(text) {
  const rows = parseThetaRho(text);
  if (!rows.length) return { kind: 'empty', rows };
  const hasDecimal = /\d\.\d/.test(text);
  let maxT = 0, maxR = 0;
  for (const [t, r] of rows) { maxT = Math.max(maxT, Math.abs(t)); maxR = Math.max(maxR, Math.abs(r)); }
  if (!hasDecimal && maxR > 1.5 && maxT > 400) {
    return { kind: 'drift-upload', rows, thetaUnit: 'millidegrees', rhoMode: 'absolute', maxR };
  }
  let thetaUnit = 'radians';
  if (maxT > 7000) thetaUnit = 'millidegrees';
  else if (maxT > 20) thetaUnit = 'degrees';
  return { kind: 'theta-rho', rows, thetaUnit, rhoMode: maxR > 1.5 ? 'absolute' : 'normalized', maxR };
}

// ------------------------------------------------------------------ resampling

// Uniform arc-length resample in the unit disc, so decimation does not distort shape.
export function resampleRows(rows, targetCount, thetaUnit) {
  if (targetCount <= 1 || rows.length <= targetCount) return rows;
  const xy = rows.map(([t, r]) => {
    const a = thetaToDegrees(t, thetaUnit) * Math.PI / 180;
    return [Math.cos(a) * r, Math.sin(a) * r];
  });
  const cum = [0];
  for (let i = 1; i < xy.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(xy[i][0] - xy[i - 1][0], xy[i][1] - xy[i - 1][1]));
  }
  const total = cum[cum.length - 1];
  if (total <= 0) return rows.slice(0, targetCount);

  const out = [rows[0]];
  let j = 1;
  for (let k = 1; k < targetCount - 1; k++) {
    const want = (total * k) / (targetCount - 1);
    while (j < cum.length - 1 && cum[j] < want) j++;
    const lo = j - 1, span = cum[j] - cum[lo];
    const f = span > 0 ? (want - cum[lo]) / span : 0;
    // Interpolate along theta directly to preserve winding.
    const t = rows[lo][0] + (rows[j][0] - rows[lo][0]) * f;
    const r = rows[lo][1] + (rows[j][1] - rows[lo][1]) * f;
    out.push([t, r]);
  }
  out.push(rows[rows.length - 1]);
  return out;
}

// ------------------------------------------------------------------ perimeter arcs

function smoothPerimeterJumps(rows, { thetaUnit, rhoMode, perimeterThreshold, maxArcStepDeg }) {
  if (rows.length < 2) return { rows, smoothedEdges: 0, insertedPoints: 0 };
  const stepUnits = Math.abs(degreesToThetaUnits(maxArcStepDeg, thetaUnit));
  if (stepUnits <= 0) return { rows, smoothedEdges: 0, insertedPoints: 0 };

  let cutoff;
  if (rhoMode === 'normalized') cutoff = clamp(perimeterThreshold, 0, 1);
  else cutoff = Math.max(...rows.map(r => r[1])) * clamp(perimeterThreshold, 0, 1);

  const out = [rows[0]];
  let smoothedEdges = 0, insertedPoints = 0;
  for (let i = 1; i < rows.length; i++) {
    const [tp, rp] = rows[i - 1], [tc, rc] = rows[i];
    if (rp >= cutoff && rc >= cutoff) {
      const delta = shortestThetaDelta(tp, tc, thetaUnit);
      const steps = Math.floor(Math.abs(delta) / stepUnits);
      if (steps > 0) {
        smoothedEdges++;
        for (let s = 1; s <= steps; s++) {
          const f = s / (steps + 1);
          out.push([tp + delta * f, rp + (rc - rp) * f]);
        }
        insertedPoints += steps;
      }
    }
    out.push(rows[i]);
  }
  return { rows: out, smoothedEdges, insertedPoints };
}

// ------------------------------------------------------------------ angle solver

export function visualSyncAngles(thetasDeg, radiusValues, rhoMaxOut, branchSwitchMaxRadius) {
  if (!thetasDeg.length) return { q: [], branchSwitches: 0, worstSwitchRadius: 0 };

  const qPerDeg = 1000 / 6;
  const normDenom = rhoMaxOut > 0 ? rhoMaxOut : 1;

  const candidates = thetasDeg.map(theta => {
    let phi = theta % 360;
    if (phi < 0) phi += 360;
    const q0 = Math.round(phi * qPerDeg);
    const row = [q0];
    if (phi <= MAX_DECODED_DEG - 360) {
      const q1 = Math.round((phi + 360) * qPerDeg);
      if (q1 >= 0 && q1 <= 0xffff && q1 !== q0) row.push(q1);
    }
    return row;
  });

  const costs = [new Array(candidates[0].length).fill(0)];
  const prevChoice = [new Array(candidates[0].length).fill(-1)];

  for (let i = 1; i < candidates.length; i++) {
    const curr = new Array(candidates[i].length).fill(Infinity);
    const prevIdx = new Array(candidates[i].length).fill(-1);

    const rAvg = (radiusValues[i - 1] + radiusValues[i]) / 2;
    const rNorm = clamp(rAvg / normDenom, 0, 1);
    const jumpWeight = 0.05 + Math.pow(rNorm, 1.7);
    const branchChangePenalty = rAvg <= branchSwitchMaxRadius ? 0 : 900 + rNorm * 4200;

    for (let j = 0; j < candidates[i].length; j++) {
      const q = candidates[i][j];
      let bestCost = Infinity, bestK = -1;
      for (let k = 0; k < candidates[i - 1].length; k++) {
        let transition = Math.abs(q - candidates[i - 1][k]) * jumpWeight;
        if (k !== j) transition += branchChangePenalty;
        const total = costs[i - 1][k] + transition;
        if (total < bestCost) { bestCost = total; bestK = k; }
      }
      curr[j] = bestCost; prevIdx[j] = bestK;
    }
    costs.push(curr); prevChoice.push(prevIdx);
  }

  const endRow = costs[costs.length - 1];
  let endJ = 0;
  for (let j = 1; j < endRow.length; j++) if (endRow[j] < endRow[endJ]) endJ = j;

  const chosen = new Array(candidates.length).fill(0);
  let j = endJ;
  for (let i = candidates.length - 1; i >= 0; i--) {
    chosen[i] = candidates[i][j];
    if (i > 0) j = prevChoice[i][j];
  }

  let branchSwitches = 0, worstSwitchRadius = 0;
  for (let i = 1; i < chosen.length; i++) {
    const pb = candidates[i - 1].length > 1 ? candidates[i - 1].indexOf(chosen[i - 1]) : 0;
    const cb = candidates[i].length > 1 ? candidates[i].indexOf(chosen[i]) : 0;
    if (pb !== cb) { branchSwitches++; worstSwitchRadius = Math.max(worstSwitchRadius, radiusValues[i]); }
  }
  return { q: chosen, branchSwitches, worstSwitchRadius };
}

// ------------------------------------------------------------------ main entry

export function convertRows(inputRows, options = {}) {
  const o = { ...DEFAULTS, ...options };
  let rows = inputRows;
  let smoothedEdges = 0, insertedPoints = 0;

  if (o.maxPoints && rows.length > o.maxPoints) rows = resampleRows(rows, o.maxPoints, o.thetaUnit);

  if (o.perimeterSmoothing) {
    const r = smoothPerimeterJumps(rows, {
      thetaUnit: o.thetaUnit, rhoMode: o.rhoMode,
      perimeterThreshold: o.perimeterThreshold, maxArcStepDeg: o.perimeterArcStepDeg,
    });
    rows = r.rows; smoothedEdges = r.smoothedEdges; insertedPoints = r.insertedPoints;
  }

  let thetasDeg = rows.map(([t]) => thetaToDegrees(t, o.thetaUnit));
  if (o.unwrap) thetasDeg = unwrapDegrees(thetasDeg);
  if (o.thetaOffsetDeg) thetasDeg = thetasDeg.map(t => t + o.thetaOffsetDeg);
  if (o.reverseWinding) thetasDeg = thetasDeg.map(t => -t);

  const radiusValues = [];
  let rhoClipped = 0;
  for (const [, rho] of rows) {
    let work = o.rhoMode === 'normalized' ? clamp(rho, 0, 1) * o.rhoMaxOut : rho;
    work = work * o.rhoScale + o.rhoOffset;
    if (work < o.rhoClipMin || work > o.rhoClipMax) rhoClipped++;
    radiusValues.push(Math.round(clamp(work, o.rhoClipMin, o.rhoClipMax)));
  }

  let angleOut, branchSwitches = 0, worstSwitchRadius = 0;
  if (o.mode === 'visual-sync') {
    const r = visualSyncAngles(thetasDeg, radiusValues, o.rhoMaxOut, o.centerDeadbandRadius);
    angleOut = r.q.map(q => q * 6);
    branchSwitches = r.branchSwitches; worstSwitchRadius = r.worstSwitchRadius;
  } else {
    angleOut = thetasDeg.map(t => Math.round(t * 1000));
  }

  // Shift into the uploader's contiguous non-negative window [0, 65535*6].
  const safeSpan = 0xffff * 6;
  let shift = 0, wrapUnavoidable = false;
  if (angleOut.length) {
    const lo = -Math.min(...angleOut), hi = safeSpan - Math.max(...angleOut);
    if (lo <= hi) shift = Math.min(Math.max(0, lo), hi);
    else { shift = Math.max(0, lo); wrapUnavoidable = true; }
    if (shift !== 0) angleOut = angleOut.map(a => a + shift);
  }

  const points = angleOut.map((a, i) => [a, radiusValues[i]]);

  // Visual error: chord between the ideal angle and what the lane can encode.
  let visualErrMaxIn = 0, visualErrMeanIn = 0;
  if (o.mode === 'visual-sync' && points.length) {
    const tableRadiusIn = o.tableRadiusIn || 10.5;
    let total = 0;
    for (let i = 0; i < points.length; i++) {
      let ideal = thetasDeg[i] % 360; if (ideal < 0) ideal += 360;
      const decoded = ((Math.floor(points[i][0] / 6) % 0x10000) * 6) / 1000;
      const d = ((decoded - ideal + 180) % 360 + 360) % 360 - 180;
      const rNorm = o.rhoMaxOut > 0 ? points[i][1] / o.rhoMaxOut : 0;
      const err = 2 * rNorm * Math.sin(Math.abs(d * Math.PI / 180) / 2) * tableRadiusIn;
      visualErrMaxIn = Math.max(visualErrMaxIn, err);
      total += err;
    }
    visualErrMeanIn = total / points.length;
  }

  return {
    points,
    stats: {
      inputPoints: inputRows.length, outputPoints: points.length,
      packetCount: Math.ceil(points.length / 40),
      branchSwitches, worstSwitchRadius, rhoClipped,
      smoothedEdges, insertedPoints,
      thetaShiftApplied: shift, wrapUnavoidable,
      visualErrMaxIn, visualErrMeanIn,
    },
  };
}

export const formatDriftText = points => points.map(([a, r]) => `${a},${r}`).join('\n') + '\n';
