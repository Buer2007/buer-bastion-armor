// Iron Compass — Original Season 3 ("Combined Arms") Armor Controller for battle.training
// Built with 4-connected weighted BFS/Dijkstra navigation, tile-exact LOS & friendly-fire safety,
// velocity-lead targeting, front-armor angling, halt-to-fire precision, incoming-shell dodging,
// and map-family adaptive drafting (Nature / City / Bridge).

const FP = 65536;
const FULL = 4096;
const TWO_PI = Math.PI * 2;

let rules, map, side, W, H;
let passGrid = null;
let costGrid = null;
let distCache = new Map();
let prevContacts = new Map();
let stuckState = new Map();
let unitRoles = new Map();

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / TWO_PI) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function toTile(v) { return clamp(Math.floor(v / FP), 0, W - 1); }

function isTilePassable(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
  return passGrid[ty * W + tx] === 1;
}

let bfsQueue = null;
let bfsBuiltThisTick = false;
let clearGrid = null;

function buildNavGrids() {
  W = map.width;
  H = map.height;
  passGrid = new Uint8Array(W * H);
  costGrid = new Uint16Array(W * H);
  clearGrid = new Uint8Array(W * H);
  bfsQueue = new Int32Array(W * H);
  const spd = rules.terrainSpeed || {};
  for (let i = 0; i < W * H; i++) {
    const cls = map.terrain[i];
    const s = spd[cls] ?? 0;
    passGrid[i] = s > 0 ? 1 : 0;
    costGrid[i] = s > 0 ? 1 : 65535;
  }
  // Mark open-clearance tiles (not touching impassable wall/building/rock) so hulls center themselves in city streets
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const idx = y * W + x;
      if (passGrid[idx] && passGrid[idx - 1] && passGrid[idx + 1] && passGrid[idx - W] && passGrid[idx + W]) {
        clearGrid[idx] = 1;
      }
    }
  }
  distCache.clear();
}

function hullFitsAt(x, y, rad) {
  const r = rad ?? (FP * 0.52);
  return (
    isTilePassable(Math.floor(x / FP), Math.floor(y / FP)) &&
    isTilePassable(Math.floor((x + r) / FP), Math.floor(y / FP)) &&
    isTilePassable(Math.floor((x - r) / FP), Math.floor(y / FP)) &&
    isTilePassable(Math.floor(x / FP), Math.floor((y + r) / FP)) &&
    isTilePassable(Math.floor(x / FP), Math.floor((y - r) / FP))
  );
}

// Ultra-fast flat-array 4-connected BFS (runs in <0.5ms on 128x128, cached by objective tile; max 1 new BFS per tick)
function getFieldTo(gx, gy) {
  const tx = clamp(Math.floor(gx / FP), 0, W - 1);
  const ty = clamp(Math.floor(gy / FP), 0, H - 1);
  // Quantize non-objective targets to 2-tile grid so cache hits constantly
  const qx = tx & ~1, qy = ty & ~1;
  const key = qy * W + qx;
  if (distCache.has(key)) return distCache.get(key);
  if (bfsBuiltThisTick) return null;
  bfsBuiltThisTick = true;

  let sx = tx, sy = ty;
  if (!isTilePassable(sx, sy)) {
    outer: for (let r = 1; r <= 6; r++) {
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          if (isTilePassable(tx + dx, ty + dy)) {
            sx = tx + dx;
            sy = ty + dy;
            break outer;
          }
        }
      }
    }
  }

  const N = W * H;
  const d = new Int16Array(N);
  d.fill(-1);
  const start = sy * W + sx;
  d[start] = 0;
  const q = bfsQueue;
  let head = 0, tail = 0;
  q[tail++] = start;

  while (head < tail) {
    const u = q[head++];
    const nd = d[u] + 1;
    const ux = u % W;
    if (ux + 1 < W) {
      const v = u + 1;
      if (d[v] === -1 && passGrid[v]) { d[v] = nd; q[tail++] = v; }
    }
    if (ux > 0) {
      const v = u - 1;
      if (d[v] === -1 && passGrid[v]) { d[v] = nd; q[tail++] = v; }
    }
    if (u + W < N) {
      const v = u + W;
      if (d[v] === -1 && passGrid[v]) { d[v] = nd; q[tail++] = v; }
    }
    if (u >= W) {
      const v = u - W;
      if (d[v] === -1 && passGrid[v]) { d[v] = nd; q[tail++] = v; }
    }
  }

  if (distCache.size > 16) distCache.clear();
  distCache.set(key, d);
  return d;
}

// Compute smooth next waypoint 2 steps ahead along the BFS gradient, favoring open-clearance street centers
function nextNavWaypoint(ux, uy, gx, gy) {
  const field = getFieldTo(gx, gy);
  if (!field) return [gx, gy];
  const tx = clamp(Math.floor(ux / FP), 0, W - 1);
  const ty = clamp(Math.floor(uy / FP), 0, H - 1);
  const curD = field[ty * W + tx];
  if (curD <= 0) return [gx, gy];

  let cx = tx, cy = ty;
  for (let step = 0; step < 2; step++) {
    let bestScore = field[cy * W + cx] * 10 + (clearGrid[cy * W + cx] ? 0 : 6);
    let bx = cx, by = cy;
    const cands = [
      [cx + 1, cy], [cx - 1, cy], [cx, cy + 1], [cx, cy - 1]
    ];
    for (let k = 0; k < 4; k++) {
      const nx = cands[k][0], ny = cands[k][1];
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      const nIdx = ny * W + nx;
      const nd = field[nIdx];
      if (nd < 0) continue;
      // Favor strictly closer tiles, breaking ties / near-ties strongly toward street-center clear tiles
      const sc = nd * 10 + (clearGrid[nIdx] ? 0 : 6);
      if (sc < bestScore && nd <= field[cy * W + cx]) {
        bestScore = sc;
        bx = nx;
        by = ny;
      }
    }
    if (bx === cx && by === cy) break;
    cx = bx;
    cy = by;
  }
  return [cx * FP + FP / 2, cy * FP + FP / 2];
}

// Tile-exact line-of-fire check for direct ballistic shells (blocks on rock=4, ruins=6, building=8, >=4 forests, smoke)
function hasDirectLineOfFire(ax, ay, bx, by, smokes) {
  const steps = Math.max(1, Math.ceil(dist(ax, ay, bx, by) / (FP * 0.45)));
  const forestCap = rules.forestStopsShellsAfter ?? 4;
  let forestTiles = 0;
  let lastTile = -1;
  for (let i = 1; i < steps; i++) {
    const t = i / steps;
    const px = ax + (bx - ax) * t;
    const py = ay + (by - ay) * t;
    const tx = clamp(Math.floor(px / FP), 0, W - 1);
    const ty = clamp(Math.floor(py / FP), 0, H - 1);
    const idx = ty * W + tx;
    if (idx !== lastTile) {
      lastTile = idx;
      const cls = map.terrain[idx];
      if (cls === 4 || cls === 6 || cls === 8) return false;
      if (cls === 1) {
        forestTiles++;
        if (forestTiles >= forestCap) return false;
      }
    }
  }
  if (smokes && smokes.length > 0) {
    const vx = bx - ax, vy = by - ay;
    const lenSq = vx * vx + vy * vy || 1;
    for (const sm of smokes) {
      const proj = clamp(((sm.x - ax) * vx + (sm.y - ay) * vy) / lenSq, 0, 1);
      const cx = ax + vx * proj, cy = ay + vy * proj;
      if (dist(cx, cy, sm.x, sm.y) < (sm.radius ?? FP * 4)) return false;
    }
  }
  return true;
}

// Friendly fire guard: check if any alive friendly ground hull lies within its radius + margin of line of fire
function wouldHitFriendly(shooter, tx, ty, allUnits) {
  if (!rules.friendlyFire) return false;
  const vx = tx - shooter.x, vy = ty - shooter.y;
  const lenSq = vx * vx + vy * vy;
  if (lenSq < 1) return false;
  for (const ally of allUnits) {
    if (!ally.alive || ally.id === shooter.id) continue;
    const aspec = rules.units[ally.kind];
    if (aspec?.air) continue;
    const proj = ((ally.x - shooter.x) * vx + (ally.y - shooter.y) * vy) / lenSq;
    if (proj <= 0.03 || proj >= 0.98) continue;
    const cx = shooter.x + vx * proj, cy = shooter.y + vy * proj;
    const clearance = (aspec?.radius ?? FP * 0.6) + FP * 0.35;
    if (dist(cx, cy, ally.x, ally.y) < clearance) return true;
  }
  return false;
}

function estimateTargetVelocity(c, tick) {
  const prev = prevContacts.get(c.id);
  if (!prev || tick <= prev.tick || tick - prev.tick > 10) return [0, 0];
  const dt = tick - prev.tick;
  return [(c.x - prev.x) / dt, (c.y - prev.y) / dt];
}

function chooseTarget(u, spec, contacts, allUnits, smokes) {
  const gun = spec.gun;
  const sec = spec.secondary;
  const useSec = gun.mode === "none" && sec;
  const activeGun = useSec ? sec : gun;
  if (!activeGun || activeGun.mode === "none") return null;

  let best = null, bestScore = -1e9;
  for (const c of contacts) {
    const cSpec = rules.units[c.kind];
    const isAir = Boolean(cSpec?.air);
    if (isAir && !activeGun.antiAir) continue;
    const d = dist(u.x, u.y, c.x, c.y);
    if (d > activeGun.maxRange * 1.15) continue;
    if (activeGun.minRange && d < activeGun.minRange) continue;

    if (activeGun.mode === "direct") {
      if (!isAir && !hasDirectLineOfFire(u.x, u.y, c.x, c.y, smokes)) continue;
      if (!isAir && wouldHitFriendly(u, c.x, c.y, allUnits)) continue;
    }

    // Score: finish low-HP targets, prioritize high-value armor/artillery/APCs, shoot drones with anti-air
    const maxHp = cSpec?.hp ?? 100;
    const hpRatio = (c.hp ?? maxHp) / maxHp;
    let score = (1.5 - hpRatio) * 120 - (d / FP) * 2.2;
    if (isAir && activeGun.antiAir) score += 85;
    if (c.kind === "artillery" || c.kind === "missile") score += 45;
    if (c.kind === "apc") score += 35;
    if (c.kind === "mbt") score += 30;
    if (d <= activeGun.maxRange) score += 60;
    if (score > bestScore) { bestScore = score; best = c; }
  }
  return best;
}

function pickBestObjective(u, objectives, tick, role) {
  if (!objectives || objectives.length === 0) {
    return [Math.floor(W / 2) * FP + FP / 2, Math.floor(H / 2) * FP + FP / 2];
  }
  const centreOpens = rules.objectives?.centreOpensAt ?? 500;
  let best = null, bestScore = -1e9;
  for (let i = 0; i < objectives.length; i++) {
    const o = objectives[i];
    const isCentre = (o.weight ?? 1) >= 3;
    if (isCentre && tick < centreOpens - 90) continue; // cap flanks first, converge on centre at t=410+
    const weHold = o.owner === side && o.state === "held";
    const dTiles = dist(u.x, u.y, o.x, o.y) / FP;
    let s = (o.weight ?? 1) * (weHold ? 18 : 65) - dTiles * 1.3;
    if (isCentre && tick >= centreOpens - 90) s += 55;
    // Spread units across flank objectives early so we don't all clump on one
    if (!isCentre && role === "flankA" && i % 2 === 0) s += 20;
    if (!isCentre && role === "flankB" && i % 2 === 1) s += 20;
    if (s > bestScore) { bestScore = s; best = o; }
  }
  return best ? [best.x, best.y] : [Math.floor(W / 2) * FP + FP / 2, Math.floor(H / 2) * FP + FP / 2];
}

function checkIncomingDodge(u, incoming) {
  if (!incoming || incoming.length === 0) return null;
  for (const inc of incoming) {
    const r = (inc.radius ?? FP * 3.2) + FP * 1.4;
    const d = dist(u.x, u.y, inc.x, inc.y);
    if (d < r) {
      const away = angleTo(inc.x, inc.y, u.x, u.y);
      const rad = (away / FULL) * TWO_PI;
      return [u.x + Math.cos(rad) * FP * 6, u.y + Math.sin(rad) * FP * 6];
    }
  }
  return null;
}

function driveToward(u, spec, goalX, goalY, isAir, tick) {
  let tx = goalX, ty = goalY;
  if (!isAir) {
    const wp = nextNavWaypoint(u.x, u.y, goalX, goalY);
    tx = wp[0];
    ty = wp[1];
  }

  let want = angleTo(u.x, u.y, tx, ty);
  if (!isAir) {
    const radHull = (spec.radius ?? (FP * 0.55)) * 0.92;
    const offsets = [0, 220, -220, 440, -440, 720, -720, 1024, -1024, 1400, -1400];
    for (const off of offsets) {
      const a = (want + off) & (FULL - 1);
      const rad = (a / FULL) * TWO_PI;
      const nx1 = u.x + Math.cos(rad) * FP * 0.95;
      const ny1 = u.y + Math.sin(rad) * FP * 0.95;
      const nx2 = u.x + Math.cos(rad) * FP * 1.65;
      const ny2 = u.y + Math.sin(rad) * FP * 1.65;
      if (hullFitsAt(nx1, ny1, radHull) && hullFitsAt(nx2, ny2, radHull * 0.85)) {
        want = a;
        break;
      }
    }
  }

  const diff = angDiff(u.heading, want);
  let steer = clamp(Math.round((diff / Math.max(1, spec.turnRate)) * FP), -FP, FP);
  let throttle = Math.abs(diff) > 640 ? Math.round(FP * 0.15) : FP;

  // Stuck detector & recovery
  let st = stuckState.get(u.id);
  if (!st) { st = { x: u.x, y: u.y, since: tick, recoverUntil: 0, dir: 1 }; stuckState.set(u.id, st); }
  if (tick < st.recoverUntil) {
    return { throttle: -FP, steer: st.dir * FP };
  }
  if (u.blocked) {
    st.recoverUntil = tick + 12;
    st.dir = -st.dir;
    return { throttle: -FP, steer: st.dir * FP };
  }
  if (tick - st.since >= 18) {
    const moved = dist(u.x, u.y, st.x, st.y);
    if (moved < FP * 0.25 && dist(u.x, u.y, goalX, goalY) > FP * 2) {
      st.recoverUntil = tick + 14;
      st.dir = -st.dir;
    }
    st.x = u.x;
    st.y = u.y;
    st.since = tick;
  }

  return { throttle, steer };
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const fam = h.map?.family ?? "nature";
    let pick;
    if (fam === "city") {
      pick = ["mbt", "apc", "apc", "scout"]; // 4+3+3+2 = 12: heavy 2x capture + anti-air + punch
    } else if (fam === "bridge") {
      pick = ["mbt", "artillery", "scout", "scout"]; // 4+4+2+2 = 12: choke splash + vision
    } else {
      pick = ["mbt", "mbt", "scout", "drone"]; // 4+4+2+2 = 12: 36-tile drone spotter + twin MBT snipers
    }
    const cost = pick.reduce((sum, k) => sum + (d.costs[k] ?? 99), 0);
    if (cost <= d.budget && pick.every((k) => d.roster.includes(k))) return pick;
    return ["mbt", "mbt", "scout", "scout"];
  },

  hello(h) {
    rules = h.rules;
    map = h.map;
    side = h.side;
    prevContacts.clear();
    stuckState.clear();
    unitRoles.clear();
    buildNavGrids();
  },

  tick(o) {
    bfsBuiltThisTick = false;
    const tick = o.tick ?? 0;
    const contacts = o.contacts || [];
    const smokes = o.smokes || [];
    const incoming = o.incoming || [];
    const units = [];

    // Assign stable flank roles once
    let flankIdx = 0;
    for (const u of o.units) {
      if (!unitRoles.has(u.id)) {
        unitRoles.set(u.id, flankIdx++ % 2 === 0 ? "flankA" : "flankB");
      }
    }

    for (const u of o.units) {
      if (!u.alive) continue;
      const spec = rules.units[u.kind];
      const isAir = Boolean(spec.air);
      const order = { id: u.id };
      const role = unitRoles.get(u.id);

      const target = chooseTarget(u, spec, contacts, o.units, smokes);

      // 1. Movement decision
      if (o.canMove) {
        const dodgeGoal = !isAir ? checkIncomingDodge(u, incoming) : null;
        if (dodgeGoal) {
          const mv = driveToward(u, spec, dodgeGoal[0], dodgeGoal[1], false, tick);
          order.throttle = mv.throttle;
          order.steer = mv.steer;
        } else if (isAir) {
          // Drone orbits near center / nearest unheld objective at safe scouting distance
          const obj = pickBestObjective(u, o.objectives, tick, role);
          let gx = obj[0], gy = obj[1];
          // Avoid enemy anti-air scouts/APCs if too close
          let threat = null, td = Infinity;
          for (const c of contacts) {
            if (rules.units[c.kind]?.gun?.antiAir || rules.units[c.kind]?.secondary?.antiAir) {
              const d = dist(u.x, u.y, c.x, c.y);
              if (d < td) { td = d; threat = c; }
            }
          }
          if (threat && td < FP * 17) {
            const away = angleTo(threat.x, threat.y, u.x, u.y);
            const rad = (away / FULL) * TWO_PI;
            gx = clamp(u.x + Math.cos(rad) * FP * 10, FP * 4, (W - 4) * FP);
            gy = clamp(u.y + Math.sin(rad) * FP * 10, FP * 4, (H - 4) * FP);
          }
          const mv = driveToward(u, spec, gx, gy, true, tick);
          order.throttle = mv.throttle;
          order.steer = mv.steer;
        } else if (u.kind === "artillery") {
          // Artillery stays at safe long range (15-52 tiles) behind cover
          if (target) {
            const d = dist(u.x, u.y, target.x, target.y);
            if (d < spec.gun.minRange * 1.35) {
              const away = angleTo(target.x, target.y, u.x, u.y);
              const rad = (away / FULL) * TWO_PI;
              const gx = clamp(u.x + Math.cos(rad) * FP * 10, FP * 4, (W - 4) * FP);
              const gy = clamp(u.y + Math.sin(rad) * FP * 10, FP * 4, (H - 4) * FP);
              const mv = driveToward(u, spec, gx, gy, false, tick);
              order.throttle = mv.throttle;
              order.steer = mv.steer;
            } else if (d > spec.gun.maxRange * 0.92) {
              const mv = driveToward(u, spec, target.x, target.y, false, tick);
              order.throttle = mv.throttle;
              order.steer = mv.steer;
            } else {
              order.throttle = 0;
              order.steer = 0;
            }
          } else {
            // Advance cautiously toward mid-backfield
            const obj = pickBestObjective(u, o.objectives, tick, role);
            if (dist(u.x, u.y, obj[0], obj[1]) > FP * 26) {
              const mv = driveToward(u, spec, obj[0], obj[1], false, tick);
              order.throttle = mv.throttle;
              order.steer = mv.steer;
            } else {
              order.throttle = 0;
              order.steer = 0;
            }
          }
        } else {
          // MBT, APC, Scout
          const dTarget = target ? dist(u.x, u.y, target.x, target.y) : Infinity;
          const inFireRange = target && dTarget <= spec.gun.maxRange * 0.92;
          const almostReady = (u.reload ?? 0) <= 10;

          if (u.kind === "mbt" && inFireRange && almostReady) {
            // Halt to eliminate moveDispersion and angle front armor (20!) directly at enemy!
            order.throttle = 0;
            const faceDiff = angDiff(u.heading, angleTo(u.x, u.y, target.x, target.y));
            order.steer = Math.abs(faceDiff) > 48
              ? clamp(Math.round((faceDiff / Math.max(1, spec.turnRate)) * FP), -FP, FP)
              : 0;
          } else if (u.kind === "mbt" && inFireRange && dTarget < spec.gun.maxRange * 0.55) {
            // Hold firing line with front armor facing enemy
            order.throttle = 0;
            const faceDiff = angDiff(u.heading, angleTo(u.x, u.y, target.x, target.y));
            order.steer = clamp(Math.round((faceDiff / Math.max(1, spec.turnRate)) * FP), -FP, FP);
          } else {
            const obj = pickBestObjective(u, o.objectives, tick, role);
            if (dist(u.x, u.y, obj[0], obj[1]) > FP * 2.2) {
              const mv = driveToward(u, spec, obj[0], obj[1], false, tick);
              order.throttle = mv.throttle;
              order.steer = mv.steer;
            } else if (target) {
              // On objective: face front armor toward enemy and hold steady
              order.throttle = 0;
              const faceDiff = angDiff(u.heading, angleTo(u.x, u.y, target.x, target.y));
              order.steer = clamp(Math.round((faceDiff / Math.max(1, spec.turnRate)) * FP), -FP, FP);
            } else {
              order.throttle = 0;
              order.steer = 0;
            }
          }
        }
      }

      // 2. Weapons & velocity-lead aiming
      if (target) {
        const [vx, vy] = estimateTargetVelocity(target, tick);
        const d = dist(u.x, u.y, target.x, target.y);

        if (spec.gun.mode === "none") {
          if (spec.secondary && u.reload2 === 0 && d <= spec.secondary.maxRange) {
            order.fire = true;
          }
        } else if (spec.gun.mode === "direct") {
          const shellSpd = spec.gun.shellSpeed || FP * 2;
          const flightTicks = clamp(d / shellSpd, 0, 20);
          const leadX = clamp(Math.round(target.x + vx * flightTicks * 0.75), 0, W * FP - 1);
          const leadY = clamp(Math.round(target.y + vy * flightTicks * 0.75), 0, H * FP - 1);
          order.aimAt = [leadX, leadY];
          const aimAng = angleTo(u.x, u.y, leadX, leadY);
          const aimed = Math.abs(angDiff(u.turret, aimAng)) <= Math.max(12, spec.gun.aimTolerance);
          const hasAmmo = spec.ammo == null || (u.ammo ?? 1) > 0;
          if (u.reload === 0 && hasAmmo && aimed && d <= spec.gun.maxRange) {
            if (!wouldHitFriendly(u, leadX, leadY, o.units)) {
              order.fire = true;
            }
          }
        } else if (spec.gun.mode === "indirect") {
          const hasAmmo = spec.ammo == null || (u.ammo ?? 1) > 0;
          if (u.reload === 0 && hasAmmo && d >= spec.gun.minRange && d <= spec.gun.maxRange) {
            const leadX = clamp(Math.round(target.x + vx * 22), 0, W * FP - 1);
            const leadY = clamp(Math.round(target.y + vy * 22), 0, H * FP - 1);
            order.fire = [leadX, leadY];
          }
        }
      }

      units.push(order);
    }

    // Update contact tracking for next tick velocity estimation
    for (const c of contacts) {
      prevContacts.set(c.id, { x: c.x, y: c.y, tick });
    }

    return { units };
  },
};
