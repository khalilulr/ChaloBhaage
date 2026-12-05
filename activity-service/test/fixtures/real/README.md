# Real GPX Test Fixtures

Place sanitized real-world `.gpx` activity files in this directory so the domain
fixture suite (`src/domain/fixtures/fixtures.spec.ts`) can verify Haversine
distance and split monotonicity against real GPS recordings.

## What to Record
- Outdoor `run` or `walk` activities recorded on Android/iOS GPS (ideally 2–10 km,
  including curves, elevation changes, and brief stops).
- Standard GPX 1.1 XML with `<trkpt lat="..." lon="...">`, `<ele>`, and `<time>` tags.
- Optionally include a top-level `<distance>` or `<extensions><distance>` value in
  metres if the exporter provides an official summary distance (tested within ±2%).

## File Naming
Use descriptive, lowercase kebab-case filenames ending in `.gpx`, e.g.:
- `cubbon-park-5k-run.gpx`
- `lalbagh-3k-walk.gpx`

## Privacy Requirement (Mandatory)
- **Never commit personal home, work, or routine start/end locations.**
- Always **trim at least the first 200 m and the last 200 m** of the track before
  adding a file to this directory.
- Strip any device serial numbers, user names, or private metadata from `<metadata>`.
