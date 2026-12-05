# Windows helper dry-run tests

On Windows, `npm run test:offline -- tests/windows/helper-dryrun.test.ts --maxWorkers=1 --minWorkers=1` uses Windows PowerShell with `-DryRun`. On Linux with Mono (`mcs`, `mono`, `System.Web.Extensions`, and `System.Drawing` installed), compile the same core and opt into the shared subprocess contracts:

```sh
fixture_dir=$(mktemp -d)
mcs -langversion:5 -r:System.Web.Extensions -r:System.Drawing \
  -main:MonoDryRunEntry -out:"$fixture_dir/helper-dryrun.exe" \
  native/windows/FurEverCraft.Helper.Core.cs tests/windows/MonoDryRunEntry.cs
FEC_TEST_MONO_RUNNER="$(command -v mono)" \
  FEC_TEST_MONO_DRYRUN_EXE="$fixture_dir/helper-dryrun.exe" \
  npm run test:offline -- tests/windows/helper-dryrun.test.ts --maxWorkers=1 --minWorkers=1
```

Use only the fixture executable compiled above: its entry point forces dry-run, and `dryRunFailReleaseKey` injects failures only in the fake input sink. Linux Mono does not exercise Windows PowerShell bootstrap, the Windows runtime monitor, or actual OS input/capture.
