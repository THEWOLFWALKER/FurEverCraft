# Workspace note documentation consistency audit — `b9d1abb`

**done-limited** audit of the source tree; no feature behavior changed and no Windows ZIP was rebuilt.

## Findings

The workspace-note implementation is intentionally not a general Web UI feature. It is available only through the local source CLI/HTTP path:

```sh
printf 'activity: explore\n' | npm run serve -- \
  --loopback-player --workspace-note-stdin \
  --note-server-profile simulated \
  --note-account <account> --note-world <world> --note-dimension overworld
```

The actual CLI requires paired loopback operation, the four complete scope fields, and an explicit stdin note. The note is strict UTF-8, non-empty, no NUL, at most 4096 bytes, and has a five-second input deadline. Results are only `explore`, `gather`, or `unspecified`; `workspace consult` and `workspace cancel <consultId>` use the authenticated attach/HTTP path and do not persist or replay a note after restart. No note is accepted when pairing is disabled, scope is partial, or model/network capability is enabled.

`README.md`, `docs/user-testing/offline.md`, and `docs/user-testing/windows-offline.md` did not previously describe this feature. The normal README/offline walkthroughs therefore do not accidentally recommend stale workspace commands, bad arguments, restart replay, or no-note operation; the Windows guide is explicitly a packaged offline acceptance guide and does not claim this Linux/source-only feature. RC3 does not include workspace note.

## Verification

- `npm run build` passed before help inspection.
- `node dist/cli/main.js serve --help` shows `--workspace-note-stdin` and all four `--note-*` scope options, plus pairing options.
- `node dist/cli/main.js attach --help` shows only the generic URL/pair-file options; workspace commands are attach console commands, not unsupported flags.
- Source grep confirmed workspace terms are confined to the implementation/help/evidence rather than user guides.
- No documentation or product source changes were necessary for this audit.
