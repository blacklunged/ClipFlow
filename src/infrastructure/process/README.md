# Media process resources

`MediaResourceManager` limits heavy media work to one active operation per Node.js process. Calls acquire a FIFO slot before starting; aborting a queued call removes it without starting its operation. The shared default manager is used by `FfmpegExecutor`, `FfmpegDecoder`, `FfmpegClipRenderer`, `ClipyyyAdapter` and `WorkRenderService`. Nested calls inherit the active slot through `AsyncLocalStorage`, so a renderer can call its executor without deadlocking.

Before an operation starts, the manager checks free space for the requested path (or its nearest existing parent). The default reserve is 256 MiB and can be changed with `CLIPFLOW_MIN_FREE_DISK_BYTES`. Insufficient space rejects launch explicitly; media adapters do not start their child process.

Orphan cleanup is intentionally conservative. It removes only directories with the exact names created by ClipFlow (`render-*`, `.clipflow-render-*`, UUID job directories) after the age threshold and never follows symlinks. Attempts registered as active are preserved. The default age is 30 minutes; `CLIPFLOW_ORPHAN_MAX_AGE_MS` overrides it. Cleanup scans only the configured staging or jobs root and leaves unrelated names untouched.

The current limit is shared by all adapters inside one Node.js process. Running multiple media-processing processes on the same host would require a host-wide lock in a later deployment stage.
