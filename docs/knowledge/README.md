# Minecraft 26.3 knowledge subset

This directory contains a **verified file subset**, not a complete Minecraft knowledge database.

- Source: `misode/mcmeta`
- Fixed commits: data `538b2b167248c648b2198f2c0d56eced10dfc0cf`, summary `d96c75fec200c4580dd75e033a76341521165461`, registries `2240df2376509bfaf12becbb36e156e29f8ecb4d`
- Every checked file is listed in `FETCH-MANIFEST.json` with an immutable URL and SHA-256.
- Fetch and verification: `node scripts/fetch-mcmeta-26.3-subset.mjs`
- Import validation: `node dist/cli/main.js knowledge:import --root docs/knowledge/mcmeta-26.3-subset --manifest docs/research/26.3-evidence-manifest.json --recheck docs/research/26.3-evidence-recheck-2026-11-24.json`

The current import is intentionally partial: 30 files were checked and 3,344 facts were emitted with incomplete tag/predicate closure (the release is validated, not complete). The importer reports missing references as unknown; it does not turn the observed directory counts in the research manifest into imported counts. This subset does **not** prove block existence in a live world, collision geometry, inventory, tool durability, drops, or a reachable stone vein. Those require a trusted observed-server body and remain outside the offline boundary.

The upstream repository and files remain externally sourced; review its license and terms before redistribution. No Minecraft JAR, client asset, or server was downloaded here.
