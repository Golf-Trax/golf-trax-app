# Course and green map pipeline

Offline tools that turn public data into one small map file per US golf course. Nothing here ships in the app.

- `mapper.py`: drawn outlines + USGS 3DEP 1 m heights -> course JSON (format in its docstring)
- `naip.py`: public-domain aerial photos through Microsoft's Planetary Computer
- `preview/`: the try-it page and the script that packs courses for it
- `test_mapper.py`: checks on made-up surfaces

Generated maps are not committed. Outlines drawn by OpenStreetMap contributors are ODbL (share-alike, credit required),
so they stay in a separate layer from outlines this pipeline draws itself.
