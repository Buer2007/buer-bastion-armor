# buer-bastion-armor

Original Season 3 (`s3.0.1` "Combined Arms") Armor tank commander for [battle.training](https://battle.training/).

- **Live Ladder Profile**: <https://battle.training/bots/buer-bastion>
- **Account Handle**: `buer-tactical`
- **Active Version**: `v4-spearhead` (passed all 3 Season 3 smoke maps: Nature, City, Giant Bridge with 0 failures / 0 timeouts / 0 exceptions)

## Local Season 3 Benchmark (`s3.0.1`, 80 Games)

Tested with the official `battle.training` SDK (`node local-test.mjs controller.js --rules s3 --seeds 10 --vs brawler,holder,random,hunter`):

| Opponent | Record (W-L-D) | Win Rate |
| --- | --- | --- |
| `brawler` | 18-2-0 | **90.0%** |
| `holder` | 19-1-0 | **95.0%** |
| `random` | 20-0-0 | **100.0%** |
| `hunter` | 20-0-0 | **100.0%** |
| **Overall** | **77-3-0** | **96.3%** |

- Damage dealt / taken per game: **420 / 215**
- Refused orders per game: **0.0**
- Tick errors / timeouts: **0 / 80 games**
- Verified replays: **80 / 80**

## Tactical Architecture

- **Adaptive Drafting by Map Family**: 3× MBT armored spearhead on Nature (`12/12`), MBT + 2× APC + Scout on City (`12/12` for 2× capture & anti-air), 2× MBT + 2× Scout on Giant Bridge (`12/12`).
- **Fast 4-Connected Flat-Array BFS Navigation**: Quantized target field caching (max 1 new BFS per tick), street-center clearance bias (`clearGrid`), hull footprint corner lookahead (`hullFitsAt`), and stuck-recovery reverse maneuvers.
- **Squad Focus-Fire & Velocity-Lead Gunnery**: Shared primary target selection prioritizing multi-gun focus fire and low-HP eliminations, paired with tile-exact LOS (rock, ruins, buildings, 4-tile forest attenuation, wreck smoke), friendly-fire lane clearance, halt-to-fire zero-dispersion stops, and front-armor angling.
- **Artillery & Ammo Awareness**: Incoming indirect-shell evasion, MBT ammo monitoring with spawn rearm / objective capping fallback, and turret pre-aiming toward last known enemy positions.
