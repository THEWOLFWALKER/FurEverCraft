// Optional Linux Mono fixture. Compile alongside the helper core; no arguments can enable OS input.
internal static class MonoDryRunEntry
{
    public static int Main()
    {
        return FurEverCraft.Helper.Core.Run(true);
    }
}
