// Buer Bastion v4 — Original Season 3 ("Combined Arms") Armor Controller for battle.training
// Architecture:
// - Fast 4-connected flat-array BFS with street-centering clearance & hull corner lookahead
// - Concentrated armored spearhead (heavy units push together; fast flanker caps off-flanks)
// - Squad-wide focus-fire targeting + velocity-lead ballistics + friendly-fire safety
// - Tile-exact LOS/cover awareness (rock, ruins, buildings, 4-tile forest cap, wreck/eng smoke)
// - Halt-to-fire zero-dispersion gunnery + front-armor angling + incoming-artillery dodging
// - Memory of last known enemy positions for turret pre-aiming and hunting

const FP = 65536;
const FULL = 4096;
const TWO_PI = Math.PI * 2;

let rules, map, side, W, H;
let passGrid = null;
let clearGrid = null;
let bfsQueue = null;
let bfsBuiltThisTick = false;
let distCache = new Map();
let prevContacts = new Map();
let lastSeenEnemy = null;
let stuckState = new Map();

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / TWO_PI) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }

function isTilePassable(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
  return passGrid[ty * W + tx] === 1;
}

function buildNavGrids() {
  W = map.width;
  H = map.height;
  passGrid = new Uint8Array(W * H);
  clearGrid = new Uint8Array(W * H);
  bfsQueue = new Int32Array(W * H);
  const spd = rules.terrainSpeed || {};
  for (let i = 0; i < W * H; i++) {
    const cls = map.terrain[i];
    passGrid[i] = (spd[cls] ?? 0) > 0 ? 1 : 0;
  }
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

function getFieldTo(gx, gy) {
  const tx = clamp(Math.floor(gx / FP), 0, W - 1);
  const ty = clamp(Math.floor(gy / FP), 0, H - 1);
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

// Compute squad-wide primary focus target (lowest HP / highest threat that multiple units can engage)
function selectFocusTarget(aliveUnits, contacts, smokes) {
  if (!contacts || contacts.length === 0) return null;
  let best = null, bestScore = -1e9;
  for (const c of contacts) {
    const cSpec = rules.units[c.kind];
    const isAir = Boolean(cSpec?.air);
    let inRangeCount = 0;
    let avgDist = 0;
    for (const u of aliveUnits) {
      const spec = rules.units[u.kind];
      const gun = spec.gun?.mode !== "none" ? spec.gun : spec.secondary;
      if (!gun || gun.mode === "none") continue;
      if (isAir && !gun.antiAir) continue;
      const d = dist(u.x, u.y, c.x, c.y);
      avgDist += d;
      if (d <= gun.maxRange * 1.1) {
        if (gun.mode !== "direct" || isAir || hasDirectLineOfFire(u.x, u.y, c.x, c.y, smokes)) {
          inRangeCount++;
        }
      }
    }
    const maxHp = cSpec?.hp ?? 100;
    const hpRatio = (c.hp ?? maxHp) / maxHp;
    let score = inRangeCount * 90 + (1.6 - hpRatio) * 140 - (avgDist / Math.max(1, aliveUnits.length) / FP) * 1.5;
    if (c.kind === "mbt") score += 45;
    if (c.kind === "apc") score += 40;
    if (c.kind === "artillery" || c.kind === "missile") score += 50;
    if (isAir) score += 20;
    if (score > bestScore) { bestScore = score; best = c; }
  }
  return best;
}

function chooseTarget(u, spec, contacts, allUnits, smokes, focusId) {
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
    if (d > activeGun.maxRange * 1.2) continue;
    if (activeGun.minRange && d < activeGun.minRange) continue;

    if (activeGun.mode === "direct") {
      if (!isAir && !hasDirectLineOfFire(u.x, u.y, c.x, c.y, smokes)) continue;
      if (!isAir && wouldHitFriendly(u, c.x, c.y, allUnits)) continue;
    }

    const maxHp = cSpec?.hp ?? 100;
    const hpRatio = (c.hp ?? maxHp) / maxHp;
    let score = (1.6 - hpRatio) * 140 - (d / FP) * 2.0;
    if (c.id === focusId) score += 95; // Strong squad focus-fire bonus!
    if (isAir && activeGun.antiAir) score += 85;
    if (c.kind === "artillery" || c.kind === "missile") score += 45;
    if (c.kind === "apc") score += 40;
    if (c.kind === "mbt") score += 35;
    if (d <= activeGun.maxRange) score += 65;
    if (score > bestScore) { bestScore = score; best = c; }
  }
  return best;
}

function pickSquadObjective(aliveUnits, objectives, tick) {
  const centerFallback = [Math.floor(W / 2) * FP + FP / 2, Math.floor(H / 2) * FP + FP / 2];
  if (!objectives || objectives.length === 0) return centerFallback;
  const centreOpens = rules.objectives?.centreOpensAt ?? 500;
  // Squad centroid
  let cx = 0, cy = 0;
  for (const u of aliveUnits) { cx += u.x; cy += u.y; }
  cx /= Math.max(1, aliveUnits.length);
  cy /= Math.max(1, aliveUnits.length);

  let best = null, bestScore = -1e9;
  for (const o of objectives) {
    const isCentre = (o.weight ?? 1) >= 3;
    if (isCentre && tick < centreOpens - 110) continue;
    const weHold = o.owner === side && o.state === "held";
    const dTiles = dist(cx, cy, o.x, o.y) / FP;
    let s = (o.weight ?? 1) * (weHold ? 15 : 85) - dTiles * 1.1;
    if (isCentre && tick >= centreOpens - 110) s += 80;
    if (o.owner !== null && o.owner !== side) s += 25; // prioritize flipping enemy-held points
    if (s > bestScore) { bestScore = s; best = o; }
  }
  return best ? [best.x, best.y] : centerFallback;
}

function pickFlankerObjective(u, objectives, squadObj, tick) {
  if (!objectives || objectives.length <= 1) return squadObj;
  const centreOpens = rules.objectives?.centreOpensAt ?? 500;
  let best = null, bestScore = -1e9;
  for (const o of objectives) {
    const isCentre = (o.weight ?? 1) >= 3;
    if (isCentre && tick < centreOpens - 80) continue;
    const weHold = o.owner === side && o.state === "held";
    const dTiles = dist(u.x, u.y, o.x, o.y) / FP;
    const sameAsSquad = dist(o.x, o.y, squadObj[0], squadObj[1]) < FP * 4;
    let s = (o.weight ?? 1) * (weHold ? 10 : 75) - dTiles * 1.3;
    if (!sameAsSquad && !weHold) s += 40; // fast flanker grabs uncontested side point
    if (s > bestScore) { bestScore = s; best = o; }
  }
  return best ? [best.x, best.y] : squadObj;
}

function checkIncomingDodge(u, incoming) {
  if (!incoming || incoming.length === 0) return null;
  for (const inc of incoming) {
    const r = (inc.radius ?? FP * 3.2) + FP * 1.5;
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
      // Twin MBT heavy spearhead + APC 2x capture/anti-air (wait: 4+4+3=11) -> OR MBT+APC+APC+Scout=12
      pick = ["mbt", "apc", "apc", "scout"];
    } else if (fam === "bridge") {
      // Twin MBT + APC (11) or MBT + MBT + Scout + Scout (12): direct firepower + vision across bridge
      pick = ["mbt", "mbt", "scout", "scout"];
    } else {
      // Nature: Twin MBT + APC (11 pts -> wait! 3 MBTs = 12 pts OR 2 MBT + 2 Scout = 12 pts!)
      pick = ["mbt", "mbt", "mbt"];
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
    lastSeenEnemy = null;
    stuckState.clear();
    buildNavGrids();
  },

  tick(o) {
    bfsBuiltThisTick = false;
    const tick = o.tick ?? 0;
    const contacts = o.contacts || [];
    const smokes = o.smokes || [];
    const incoming = o.incoming || [];
    const aliveUnits = o.units.filter((u) => u.alive);
    const units = [];

    if (contacts.length > 0) {
      lastSeenEnemy = { x: contacts[0].x, y: contacts[0].y, tick };
    }

    const focusTarget = selectFocusTarget(aliveUnits, contacts, smokes);
    const focusId = focusTarget ? focusTarget.id : null;
    const squadObj = pickSquadObjective(aliveUnits, o.objectives, tick);
    const spawn = map.spawns ? map.spawns[side] : [10, 10];
    const spawnX = spawn[0] * FP + FP / 2;
    const spawnY = spawn[1] * FP + FP / 2;

    for (const u of aliveUnits) {
      const spec = rules.units[u.kind];
      const isAir = Boolean(spec.air);
      const order = { id: u.id };

      const target = chooseTarget(u, spec, contacts, o.units, smokes, focusId);
      const hasAmmo = spec.ammo == null || (u.ammo ?? 1) > 0;

      // 1. Movement decision
      if (o.canMove) {
        const dodgeGoal = !isAir ? checkIncomingDodge(u, incoming) : null;
        if (dodgeGoal) {
          const mv = driveToward(u, spec, dodgeGoal[0], dodgeGoal[1], false, tick);
          order.throttle = mv.throttle;
          order.steer = mv.steer;
        } else if (!hasAmmo && u.kind === "mbt" && aliveUnits.length > 1) {
          // Out of shells: park on nearest unheld objective to cap or rearm at spawn if close
          const dSpawn = dist(u.x, u.y, spawnX, spawnY);
          const goal = dSpawn < FP * 30 ? [spawnX, spawnY] : squadObj;
          if (dist(u.x, u.y, goal[0], goal[1]) > FP * 2) {
            const mv = driveToward(u, spec, goal[0], goal[1], false, tick);
            order.throttle = mv.throttle;
            order.steer = mv.steer;
          } else {
            order.throttle = 0;
            order.steer = 0;
          }
        } else {
          const dTarget = target ? dist(u.x, u.y, target.x, target.y) : Infinity;
          const gunRange = spec.gun?.maxRange ?? (FP * 20);
          const inFireRange = target && dTarget <= gunRange * 0.94;
          const almostReady = (u.reload ?? 0) <= 12;

          // If we have a clear shot and gun is ready/nearly ready: HALT for 0° dispersion + front-armor facing!
          if (inFireRange && almostReady && hasAmmo) {
            order.throttle = 0;
            const faceDiff = angDiff(u.heading, angleTo(u.x, u.y, target.x, target.y));
            order.steer = Math.abs(faceDiff) > 40
              ? clamp(Math.round((faceDiff / Math.max(1, spec.turnRate)) * FP), -FP, FP)
              : 0;
          } else if (inFireRange && dTarget < gunRange * 0.62 && hasAmmo) {
            // Stand ground at optimal medium range, presenting front armor
            order.throttle = 0;
            const faceDiff = angDiff(u.heading, angleTo(u.x, u.y, target.x, target.y));
            order.steer = Math.abs(faceDiff) > 36
              ? clamp(Math.round((faceDiff / Math.max(1, spec.turnRate)) * FP), -FP, FP)
              : 0;
          } else if (focusTarget && dist(u.x, u.y, focusTarget.x, focusTarget.y) < FP * 36 && u.kind === "mbt" && hasAmmo) {
            // Concentrated armored push to bring all MBTs into firing line on the focus target!
            const mv = driveToward(u, spec, focusTarget.x, focusTarget.y, false, tick);
            order.throttle = mv.throttle;
            order.steer = mv.steer;
          } else {
            const goal = (u.kind === "scout")
              ? pickFlankerObjective(u, o.objectives, squadObj, tick)
              : squadObj;
            if (dist(u.x, u.y, goal[0], goal[1]) > FP * 2.2) {
              const mv = driveToward(u, spec, goal[0], goal[1], isAir, tick);
              order.throttle = mv.throttle;
              order.steer = mv.steer;
            } else if (target) {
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

      // 2. Weapons & velocity-lead aiming (plus turret pre-aiming toward last known enemy)
      if (target) {
        const [vx, vy] = estimateTargetVelocity(target, tick);
        const d = dist(u.x, u.y, target.x, target.y);

        if (spec.gun.mode === "direct") {
          const shellSpd = spec.gun.shellSpeed || FP * 2;
          const flightTicks = clamp(d / shellSpd, 0, 20);
          const leadX = clamp(Math.round(target.x + vx * flightTicks * 0.78), 0, W * FP - 1);
          const leadY = clamp(Math.round(target.y + vy * flightTicks * 0.78), 0, H * FP - 1);
          order.aimAt = [leadX, leadY];
          const aimAng = angleTo(u.x, u.y, leadX, leadY);
          const aimed = Math.abs(angDiff(u.turret, aimAng)) <= Math.max(12, spec.gun.aimTolerance);
          if (u.reload === 0 && hasAmmo && aimed && d <= spec.gun.maxRange) {
            if (!wouldHitFriendly(u, leadX, leadY, o.units)) {
              order.fire = true;
            }
          }
        } else if (spec.gun.mode === "indirect") {
          if (u.reload === 0 && hasAmmo && d >= spec.gun.minRange && d <= spec.gun.maxRange) {
            const leadX = clamp(Math.round(target.x + vx * 22), 0, W * FP - 1);
            const leadY = clamp(Math.round(target.y + vy * 22), 0, H * FP - 1);
            order.fire = [leadX, leadY];
          }
        }
      } else if (lastSeenEnemy && tick - lastSeenEnemy.tick < 200) {
        order.aimAt = [Math.round(lastSeenEnemy.x), Math.round(lastSeenEnemy.y)];
      } else {
        order.aimAt = [Math.round(squadObj[0]), Math.round(squadObj[1])];
      }

      units.push(order);
    }

    for (const c of contacts) {
      prevContacts.set(c.id, { x: c.x, y: c.y, tick });
    }

    return { units };
  },
};
