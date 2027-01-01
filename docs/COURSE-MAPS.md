# Course and green maps

Optional, like sync and analytics. With `VITE_COURSE_MAPS_URL` unset at build time
nothing is fetched and no map appears anywhere. Set it to the public folder holding
the files below: an `https://` URL, or a path on the app's own origin
(`/course-maps`).

Any tool may produce these files. The app depends only on what is written here.

## Files

```
<base>/idx/<lat>_<lon>.json    index, one file per 1-degree square
<base>/maps/<id>.json          one file per course
```

Serve them as JSON, gzipped or Brotli'd. On another origin, allow the app's origin with
CORS. **A file that does not exist must answer 404**: the app reads a 404 index tile as
"no maps in this square", and anything else unexpected as a fault to retry later.
Upload `maps/` before `idx/`, so the index never lists a file that isn't there yet.

### Index tile

Named by the square's south-west corner, `Math.floor` of each: latitude 39.4, longitude
-76.6 is `39_-77.json`. The body is an array of rows:

```json
[["46bb9424-…", "Pine Ridge Golf Course", -76.58029, 39.44388, 20]]
```

id (letters, digits, `-`, `_`), name (may be empty), longitude, latitude, number of
greens. A course is listed once, in the square its own point falls in; the app reads
neighbouring tiles when it is near an edge. Leave out courses with `held` set.

### Map file

Lengths are integer **decimetres** in a local frame: x east and y north of the origin
`o`, in NAD83 UTM.

| Field | Meaning |
|---|---|
| `v` | Format version, `1`. Others are ignored by this build. |
| `id`, `name`, `state`, `lon`, `lat` | As in the index. |
| `o` | `[UTM zone, easting, northing]` of the origin, in metres. |
| `laser` | `[survey project, year]`. |
| `held` | Present = the whole map is withheld. The app treats it as no map, and drops a copy it already has at the next monthly check. |
| `greens[]` | See below. |
| `f`, `b`, `t`, `w` | Fairways, bunkers, tees, water: `[{k: [x,y,…], z?}]`. Optional. |
| `holes[]` | Optional: `{n, m?, loop?, par?, g, t, l}`. |

`greens[]`:

| Field | Meaning |
|---|---|
| `i` | Stable id. The player's own choice of green for a hole is stored against it, so keep it across rebuilds. |
| `p`, `c`, `a` | Outline ring, centre `[x,y]`, area in m². |
| `g` | Heights: `x`,`y` of the patch's top-left corner (same local frame), `w`×`h` cells of 1 m, row 0 north, `b` height of the top-left cell in cm, `z` base64 int8 steps in cm. Each cell is its west neighbour plus the step; the first column steps from the cell to the north. |
| `s` | `[median, 90th percentile]` slope in percent. |
| `d` | Present = the outline looks wrong. The green is drawn grey, without slopes or yardages. |

Also `practice`: `1` on a practice green.

`holes[]`: `n` is the hole number or null, `m` how the hole was found (absent = drawn on the
map, `ref` = numbered on its green or tee, `inferred` = worked out from the layout alone), `loop` the name of a nine or course where there
are several, `g` an index into `greens`, `t` the tees longest first (`{x,y,z?}`, `z` in
decimetres), `l` the line of play from tee to green. Without `holes`, or where it is
unsure, the player points to the green once and the app remembers.

The app reads a file right through before storing it. One that is broken, or in a newer
format, is not stored, and never replaces a map the player already has.

## Hole numbers

Many maps have greens, tees and lines of play but no numbers. When a map is opened for a
course with a scorecard, `src/domain/holeNumbering.ts` works the numbers out on the phone:
it looks for the one way to lay the card over the map where the lengths fit all the card's
tee sets and every green is a believable walk from the next tee. It can also move tees to
another green where the pairing in the file looks wrong, and fit a nine carded as 18.

- **Who wins.** The player's own pick, then numbers drawn on the map, then ours.
  Numbers the pipeline guessed from the layout alone are shown only when the card backs
  them, or when there is no card.
- **Several courses on one map** (loops, numbers past 18, or eight or more holes without a
  number): drawn numbers don't say which nine the card means, so `findHole` gives no answer
  until the player picks a green or the card settles it.
- **Worked-out numbers are marked**: `7*` with a note on the course page, and a line under the
  yardages in a round.
- **Clash.** If the card fits far better with other numbers than the drawn ones, for instance
  with the nines the other way round, the drawn numbers stay and the app warns.
- **Refusal.** A hole gets a number only when its chance of being right is at least 97.5%, or
  88% once 70% of the card is that sure. Nothing is tried with under 85% of the card's greens.

Measured on courses with drawn, numbered holes, with lines, numbers and tags hidden and the
holes inferred again by `pipeline/holes.py`. None of them trained that model. The scores and
cut-offs were fitted on other courses than these:

| Card | Rounds | Every hole right | No number shown | Holes shown | Wrong among those shown |
|---|---|---|---|---|---|
| Real yardages (OSM `dist` tags) | 92 | 52% | 20% | 74% | 0.45% (95% interval 0.1–0.9) |
| Simulated from line lengths with real card errors | 840 | 27% | 25% | 52% | 0.87% (0.6–1.3) |

These courses are better drawn than the ones without numbers, so expect more refusals there.
The score tables come from counting, apart from a few corners with too few cases, which are set to 0.
Refit them if the pipeline changes.

## Slope

Percent slope is the gradient of the least-squares plane through each 5×5 m window of
heights. `slopeField` in `src/domain/courseMap.ts` and `plane_slope` in
`pipeline/mapper.py` must agree; `courseMap.test.ts` holds values written by the Python.

## Matching

`src/domain/courseMatch.ts` pairs a GolfCourseAPI course with a map by distance (5 km at
most) and name, and refuses unless there is one clear winner. Sister courses, a
neighbour sharing half a name and two equal candidates all mean "no map". Unnamed maps
are used only within 800 m with no other map within 2 km, and only with at least 70% of the
greens the card needs. Courses without coordinates,
including hand-entered ones, get no map.

## On the phone

Choosing a course starts a background download into the `courseMaps` table. It works
offline from then on. Maps are checked again after 30 days, "no map" after 7. Only a file with `held`
takes a map away; a missing index, an unclear match or an unreadable file leaves it, and the
player's green choices are kept in every case. At clubs with 27 greens or more those choices
hold for one round. They are public data: they never sync, and are not in backups.

## Rules of Golf

The round screen follows Rule 4.3a; the course page is for planning and practice and
says so.

- **Size.** In a round a green may be drawn at no more than 3/8 inch to 5 yards, 1:480,
  and not magnified. Browsers do not know a screen's true size: a CSS inch is 96 px by
  definition, while phones fit roughly 115–165 CSS px into a real inch. Using 96 on
  phone-width screens therefore lands below the limit, usually at about 60% of it.
  Wider screens use 72, since monitors go down to about 80. Pinch zoom is divided out.
  Not covered: an operating system's screen magnifier, and zooming a desktop browser
  with the keyboard.
- **Elevation.** Measuring elevation change is not allowed in a round, nor is a
  distance adjusted for it. Climb and "plays" distances appear only on the course page.
- **Local rules.** A competition can ban green maps entirely; the panel says so.

"Plays" adds one yard per yard of climb, for holes of one straight shot up to 250 yards.
Irons land at about 45°, where that is simple geometry. It is not offered elsewhere.

## Yardages

Front, middle and back lie along the straight line from the player through the green's
centre. From the tee they follow the line of play, starting at the tee whose length is
closest to the scorecard's, or the longest tee when the card has no yardage. The phone's own error (shown as "give or take") is normally
larger than the map's. A fix looser than 25 m or older than 20 s is not used: the yardage from
the tee is shown instead. Following stops while the app is out of sight. Phones report WGS84 and the maps use NAD83, a difference of 1–2 m
in the US that is not corrected.

## Who may see a map

`decideMapAccess` in `src/domain/mapAccess.ts` holds the rule (home course free, others
by subscription). `src/course-maps/access.ts` is the only place the app asks, and its
gate is off. Turning it on needs a saved home course and a subscription check, and since
the files are public it would hide maps in the app rather than protect them.

## Credits

Wherever outlines show: "Course outlines © OpenStreetMap contributors (ODbL)" and
"Heights: USGS 3DEP" (`MapCredits.tsx`). Test data is made up
(`src/test/courseMapFixture.ts`); don't commit OpenStreetMap extracts to this repository.
