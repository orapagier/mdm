# MDM download roadmap

December 7, 2026 · Linux and Windows desktop

The implementations below share MDM’s existing transfer engine, queue store, and batch picker. The most important release test is finishing an interrupted file from a renewed link and comparing the result with a known original.

## Available in the development build

| User task | Ideas combined | Where to use it |
| --- | --- | --- |
| Recover an expired direct link | Nexonic and Mister | Open **Details → Refresh link** on a paused or failed HTTP file, or send a replacement from the browser link context menu. MDM checks the checkpoint, final origin and path, size, strong ETag, and range support before reusing bytes. |
| Control a running transfer | Neat and Prism | The library footer sets a temporary HTTP bandwidth cap. **Details** changes a running native HTTP file’s speed and maximum connections. **Use current defaults** restores the settings for that run. |
| Schedule a batch | AB Download Manager | Create a named queue in **Settings → Schedule**. Choose its concurrency, weekdays, and time window. Assign individual files, imports, and browser captures, or move a paused or failed job in **Details**. An overnight window belongs to the weekday it starts. |
| Select and verify files | Nexonic and Mister | **Add URL** accepts a direct file with a SHA-256, a Metalink 4 file, or a public GitHub tagged or latest release page. The picker shows the publisher hash status and queues the selected assets. A supplied SHA-256 must match before the output gets its final name. |
| Recover from mirror and storage failures | Ghost Downloader | Verified Metalinks can supply alternate HTTP sources. On eligible source failures MDM retries with a single source and checks the final hash. A disk-space error stops the job and explains how to continue. |
| Diagnose browser integration | Prism and gduplessy/Downloader | Open **Connection details** in the extension popup for browser and extension information, native-host availability, desktop ping, and a copyable report. |

The library offers search and status filters. Settings groups preferences into General, Transfers, Schedule, Video, and Logins, with advanced connection options collapsed by default.

## What other downloaders contribute

| Project | Evidence and implication for MDM |
| --- | --- |
| Prism Download Manager | Launched in October 2026. An early snapshot records 659 GitHub stars in 17 days, and GitHub showed about 3.7k on December 7. Its browser integration screen can diagnose and repair the handoff. Its quick speed presets let someone free bandwidth during a call. Both ideas suit MDM’s existing browser bridge and limiter. [Launch history](https://dailylaunch.org/p/prism-download-manager) · [Project and integration screen](https://github.com/FortoGraphy/prism-download-manager) · [Release notes](https://github.com/FortoGraphy/prism-download-manager/releases) |
| Neat Download Manager | A running download accepts changes to its bandwidth limit and maximum connections. Give the active transfer its own controls in Details, with the connection ceiling under Advanced. MDM now exposes these controls for a running native HTTP file. [Neat features](https://www.neatdownloadmanager.com/index.php/en/) · [MDM dispatch](crates/mdm-core/src/engine/dispatch.rs) |
| Mister Download Manager | Its November 2026 Linux announcement and recovery guide show how a browser capture can repair a waiting job. It also lets users pick individual GitHub release assets and ZIP members. The release picker can reuse MDM’s batch window and digest verification. Selective ZIP retrieval is a later bandwidth-saving experiment. [Launch announcement](https://www.reddit.com/r/linuxapps/comments/1xr2yck/mister_download_manager_a_free_opensource/) · [Recovery guide](https://github.com/anefzaoui/misterdownloadmanager/blob/main/docs/guide-resume-broken-download.md) · [Project features](https://github.com/anefzaoui/misterdownloadmanager#what-it-does) |
| Firelink | Its 1.0 changelog dates to July 2026. The Add window handles duplicates, and Properties shows mirror and resume details. MDM already reuses an unfinished URL and format. The missing decision is what to do when a finished file still exists. [Changelog](https://github.com/nimbold/Firelink/blob/main/CHANGELOG.md) · [Firelink](https://github.com/nimbold/Firelink) · [MDM submission logic](crates/mdm-core/src/engine/submit.rs) |
| Ghost Downloader | Its recent release notes distinguish an unavailable mirror from a full disk. This informed separate handling of source and storage errors in the fetcher. [Release notes](https://github.com/XiaoYouChR/Ghost-Downloader-3/releases) |
| gduplessy/Downloader | Its extension offers native-host diagnostics, its reports redact sensitive request details, and it stores saved credentials in the OS keyring. These make practical companions to browser repair. MDM’s manual site logins currently live in plain-text settings. [Project](https://github.com/gduplessy/Downloader) |
| Nexonic and AB Download Manager | Keep the original three priorities: Nexonic’s expired-link refresh and verified Metalink imports, plus AB’s user-managed queues with independent schedules. MDM already has range checkpoints, an expected SHA-256 field, and a named queue model. [Nexonic](https://github.com/nexonic-technologies/nexonic-download-manager#downloads-and-scheduling) · [AB](https://abdownloadmanager.com/?lang=en-US) · [MDM fetcher](crates/mdm-core/src/fetch.rs) · [MDM queue model](crates/mdm-core/src/model.rs) |

## Remaining work before release

- **Recovery.** Exercise a real signed URL, a changed file with the same length, and an interruption with insufficient disk space. Compare the finished file against a reference digest. Check browser-to-desktop recovery in packaged Firefox and Chromium integrations on Linux and Windows. MDM currently requires a saved range checkpoint and a matching strong ETag. A separate fresh-download action could help when a server cannot provide one.
- **Scheduling and limits.** Run two transfers across a queue window boundary, change one file’s speed and connection count, then restart the app. Measure the aggregate cap and confirm both final hashes. Check the distinct handling required for a one-use browser response that MDM already holds.
- **Verified imports.** Exercise GitHub pagination and mixed hashed and unhashed assets against the live API. Run a Metalink with a stale mirror, a dropped connection, and a wrong digest through the packaged app. Showing which mirror failed and which one recovered the file is still open.
- **Finished-file collisions.** Firelink’s duplicate dialog would complement MDM’s existing in-flight reuse and filename numbering. On a destination collision, offer Open existing, Keep both, and Skip, and test simultaneous captures.
- **Saved logins.** Move manual site passwords to Windows Credential Manager or Linux Secret Service. Test locked, missing, and interrupted keyring migration before removing an existing login.

## How to decide what follows

Track successful browser handoffs, duplicate files created, bytes re-fetched after interruption, verified completions, and time to recover a failed transfer in repeatable fixtures. Run the packaged app on Linux and Windows. Extend the existing interleaved benchmark with the same large file over a fast link, a per-connection-limited origin, and a throttling origin. Report elapsed time, actual bytes transferred, server errors, and variation alongside connection counts. [MDM benchmark](packaging/bench.py) · [Single-use link fixtures](crates/mdm-core/tests/single_use.rs)

The first expansion candidate is a **playlist or gallery review window**: show the items, let people select a subset, skip completed entries, and resume the batch after restart. Reuse the existing batch picker and media resolver. Test it with a collection the user revisits to collect only new items. Torrent support, mobile clients, remote management, and a 256-connection ceiling are larger investments. Revisit them when demand or comparative benchmarks justify pushing a recovery or verification milestone back. [Nexonic collection workflow](https://github.com/nexonic-technologies/nexonic-download-manager#download-all-in-one-click)

A later experiment is **selective ZIP download** for range-capable HTTP servers. Let the user list archive members and fetch one small file from a large archive. Measure actual transferred bytes and verify the extracted member against a reference copy. If the server ignores ranges or the ZIP format is unsupported, offer the full archive with its size before starting. [Mister Download Manager](https://github.com/anefzaoui/misterdownloadmanager#what-it-does)
