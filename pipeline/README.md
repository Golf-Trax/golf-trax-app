# Course and green map pipeline

Offline tools that turn public data into one small map file per US golf course. Nothing here ships in the app.

- `mapper.py`: drawn outlines + USGS 3DEP 1 m heights -> course JSON (format in its docstring)
- `naip.py`: public-domain aerial photos through Microsoft's Planetary Computer
- `osm_holes.py`, `osm_scan.c`: pull golf=hole lines out of the OpenStreetMap planet file
- `holes.py`: which tees play to which green, the line of play, hole numbers and yardages
- `assemble.py`: joins `mapper.py` output with the hole rows
- `finder/`: finds greens, tees, fairways, bunkers and water in aerial photos, for courses nobody has outlined
- `found.py`: joins finder output with anything drawn, measures it and writes finished course files (resumable)
- `closed/`: spots courses that have closed, from how well kept the greens look in aerial photos (`measure.py`, then `apply.py`)
- `submit_slope.py`, `submit_cards.py`: submissions for the sealed tests, which only the keeper scores
- `preview/`: the try-it page and the script that packs courses for it
- `test_mapper.py`, `test_holes.py`: checks on made-up surfaces

Order for a full run: `tile_index.py`, `fix_zone.py`, `mapper.py`, `osm_holes.py`, `holes.py run`, `assemble.py`, then the
finder's production run and `found.py`, then `closed/measure.py` and `closed/apply.py`, then `preview/site.py`.

Generated maps are not committed. Outlines drawn by OpenStreetMap contributors are ODbL (share-alike, credit required),
so they stay in a separate layer from outlines this pipeline draws itself.
