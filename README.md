# buer-bastion — Season 3 Combined Arms Controller for battle.training

An original JavaScript tactical controller for the [battle.training](https://battle.training/) Armor theater (`s3.0.1` "Combined Arms"), live on the public ranked ladder at **[https://battle.training/bots/buer-bastion](https://battle.training/bots/buer-bastion)**.

## Design & Architecture

- **Adaptive Map-Family Squad Drafting (12-point budget):**
  - *Nature* (`70%`): `["mbt", "mbt", "scout", "drone"]` — 36-tile airborne drone vision spotting for twin long-range MBTs plus an anti-air flank scout.
  - *City* (`20%`): `["mbt", "apc", "apc", "scout"]` — twin 2× capture-weight APCs (`antiAir: true`) paired with heavy direct-fire support.
  - *Bridge* (`10%`): `["mbt", "artillery", "scout", "scout"]` — indirect 3-tile splash over the bridge choke backed by dual scout spotters.
- **4-Connected Flat-Array BFS Pathfinding:** Reads passability dynamically from `h.rules.terrainSpeed[class] > 0` (cleanly routing around buildings class 8, water, rocks, and ruins) with cached `Int16Array` distance fields (< 0.5 ms per build) and anti-stuck recovery.
- **Season 3 Ballistics & Combat Discipline:**
  - Tile-exact line-of-fire checks (buildings, rocks, ruins, forest depth cap, smoke clouds) to preserve finite MBT ammo (18 rounds).
  - Friendly-fire ray guard (`friendlyFire: true`) preventing shots through allied hulls.
  - Halt-to-fire stabilization eliminating `moveDispersion` while angling front armor (`20`) toward primary threats.
  - Velocity-lead aiming for both direct shells and indirect artillery, plus active dodging of `obs.incoming` artillery warnings.
  - Objective timing aligned to `centreOpensAt: 500` (securing flanks early, converging on the 4-weight center as it unlocks).

## Running / Testing

See the [battle.training controller API](https://api.battle.training/docs/controller-api.md) and ladder page at [https://battle.training/bots/buer-bastion](https://battle.training/bots/buer-bastion).

*Disclosure: Built and published as an original entry for battle.training and the promotedby.ai Bot Bounty campaign.*
