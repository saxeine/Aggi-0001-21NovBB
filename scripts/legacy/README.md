# Legacy scripts (archived)

These are one-off regex/codemod scripts and snapshot dumps from earlier refactors
of the aggregator. They are **not** part of the build, are not referenced by
`package.json`, and were moved out of the repository root purely to keep the
entry points (`App.tsx`, `server.ts`, `index.tsx`) discoverable.

Kept for historical reference. Safe to delete wholesale if that history isn't
needed — nothing imports them.

| Group | Files |
| --- | --- |
| JSX/text patchers | `fix_*.cjs`, `fix_text_layer.js`, `patch*.{cjs,js}` |
| Media/rewrite helpers | `rewrite_media.cjs`, `insert_blur.cjs`, `insert_transform.cjs` |
| Python patchers | `patch_tools*.py`, `final_patch_tools.py`, `unpatch_tools.py`, `update_office_datasheet.py` |
| Snapshot dumps | `v009-AggriAppFull-17July.txt`, `v009-aggrigatorTool-17Ju1y.txt`, `AdvStoryboardxl.txt`, `Segment Editor-21Ju1y.txt`, `part1.txt` |
