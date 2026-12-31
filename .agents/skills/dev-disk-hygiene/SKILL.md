---
name: dev-disk-hygiene
description: Audit and safely clean development disk bloat across Windows C: temp dirs, T3/Codex handoffs and worktrees, untracked .superpowers artifacts, WSL distros, package/browser caches, and Docker images/volumes/VHDX without touching active branches or tracked files. Always dry-run and log first; delete only after user approval.
---

# Dev Disk Hygiene

## Core rule: dry-run first, protect active work

Never delete anything during the audit phase. Always map active work first, produce a tiered size breakdown with exact paths, and execute only the tiers or items the user approves.

## Phase 1: Build the protected active-work allowlist

Before scanning or classifying any folder as disposable:

1. **Scan unsettled T3 threads** across all projects using `t3_thread_list` (`allProjects: true`, checking unsettled/recent threads in each active project).
2. **Read active threads** (`t3_thread_read`) that are running, paused awaiting approval, or holding open draft PRs. Extract every active branch, checkout, handoff folder (`~/.t3/handoffs/<run-id>`, `AppData\Local\T3Code\handoffs\*`, `<Repo>-handoffs\*`), `C:\tmp\*` workdir, and `.superpowers\sdd\*` folder they depend on.
3. **Record every protected path** in an explicit "Do not touch" section before classifying anything else.

## Phase 2: Read-only disk, git, WSL, and Docker audit

Measure sizes (using fast Python `os.scandir` traversal, skipping symlinks) and inspect metadata across:

1. **Root and temp dirs:** `C:\tmp`, `C:\Temp`, `C:\*-SD-*`, `C:\Users\<user>\AppData\Local\*-SD-*`, `C:\Users\<user>\AppData\Local\Temp` (grouped by project/tool prefix).
2. **Git worktrees and repo internals:** run `git worktree list --porcelain` across major repos (`Projects\*`). For every worktree, record existence, branch, `git status --porcelain` dirty count, and whether HEAD is merged into `origin/main` or `origin/master` (`git merge-base --is-ancestor`). Inside active repos, measure `tmp/`, `.superpowers/`, `qualification-evidence/`, and stray caches (`.codex_npm_cache`, etc.), and run `git ls-files <path>` so tracked files are separated from untracked bloat.
3. **Handoffs and agent workdirs:** `~/.t3/handoffs`, `~/.t3/worktrees`, `~/.t3/userdata`, `~/.codex/worktrees`, `~/.codex/handoffs`, `~/.codex/sessions`, `orca/workspaces`, `AppData\Local\T3Code\handoffs`, `AppData\Local\T3Handoffs`, `AppData\Local\T3-Handoffs`, `AppData\Local\*-Handoffs`, and sibling `<Repo>-*` backup/worktree folders.
4. **WSL registrations:** run `wsl -l -v` and inspect `HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss` to map every distro to its `BasePath` and `ext4.vhdx` size. Flag any stopped temporary distro whose backing folder lives inside a repo `tmp/` dir.
5. **Global caches and stray installs:** `AppData\Local\pip`, `AppData\Local\uv`, `AppData\Local\npm-cache`, `AppData\Local\pnpm` / `pnpm-cache`, `.gradle`, `AppData\Local\ms-playwright`, `.cache\puppeteer`, `.chromium-browser-snapshots`, `.cache\huggingface`, stray `C:\Users\<user>\node_modules`, `AppData\Local\CrashDumps`, `*-updater` folders.
6. **Docker state:** measure `AppData\Local\Docker\wsl\disk\docker_data.vhdx` and check its NTFS sparse flag (`fsutil sparse queryflag`). If Docker responds (use short timeouts; note `docker system df` can take >30s on 200+ GB VHDXs, so check `docker ps -a`, `docker images -q`, and `docker volume ls` first), count running vs. exited containers, total images, and named vs. anonymous/test volumes.
7. **Baseline non-dev context:** note any massive non-dev folders (e.g., `Google\Play Games`, `Comfy-Desktop`, `Ubuntu` VHDX) strictly as context so the user understands total drive usage without recommending touching them.

## Phase 3: Tiered audit report

Write a structured audit report (artifact in the conversation brain directory) grouped into:

- **Protected active work (do not delete):** linked to the exact active T3 threads verbatim.
- **Tier 1 (safe now):** completed `C:\tmp` mirrors, `*-SD-*` diagnostic runs, repo-local caches (`.codex_npm_cache`), untracked old `.superpowers` runs (preserving every `git ls-files` tracked file), finished `tmp/` dirs, clean merged worktrees, completed handoffs, and safe `AppData\Local\Temp` dev leftovers.
- **Tier 2 (confirm first):** full project backups, legacy/superseded repos, active-branch regenerable build dirs (`build/`, `.dart_tool/`), and dirty or unmerged (`AHEAD`) worktrees.
- **Tier 3 (caches, Docker, VHDX compaction):** regenerable package/browser/model caches, accidental home `node_modules`, crash dumps/updaters, `.t3\userdata` logs/browser-artifacts, Docker safe prune, and elevated `Optimize-VHD` compaction. Explicitly mark `.codex\sessions`, `thread_history_1.sqlite`, and `.t3\userdata\statev2.sqlite` as skip-by-default.

Ask the user which tiers/items to run before deleting anything.

## Phase 4: Safe execution protocol (after approval)

Follow every safeguard below during deletion:

1. **Pre-cleanup snapshot:** record `git status --short` for every active main repo before touching disk.
2. **Archive dirty/ahead worktree diffs:** before removing any dirty or unmerged worktree approved in Tier 2, save `git log -n 3 --stat`, `git status --short`, and `git diff` (capped per file) into `<brain-scratch>/saved-worktree-patches/`.
3. **Unregister temp WSL distros first:** run `wsl --unregister <name>` before deleting any folder backing a stopped WSL distro.
4. **Git-aware `.superpowers` pruning:** compute `git ls-files .superpowers` + protected active run folders first; delete only untracked files/dirs outside that protected set.
5. **Fast long-path-safe deletion on Windows:** use the `\\?\` prefix and strip read-only attributes (`stat.S_IWRITE`). For directories with 100k+ small entries (such as `%TEMP%`), use native Python `os.scandir`/`os.unlink`/`os.rmdir` in a thread pool rather than spawning `cmd /c rmdir` per entry.
6. **Prune git worktree metadata:** after removing worktrees, run `git -C <repo> worktree prune` on each affected repo.
7. **Package caches:** run `pnpm store prune` from a pnpm-managed repo (not an npm-pinned repo) so Windows hard-linked stores stay intact; never `rm -rf AppData\Local\pnpm\store`.
8. **Docker safe prune (never destroy live or named DB data):**
   - Inspect all remaining containers (`docker ps -aq` -> `docker inspect`) to build sets of `mounted_vols` and `used_image_ids`.
   - Remove only exited throwaway integration containers (e.g., `tf-int-*`), never running containers or named DB containers (`allnurseacademy-postgres`, `tidalforms-redis`, `lwp-twenty-probe-*`).
   - Remove only unmounted anonymous 64-hex volumes and unmounted test volumes (`<hex>-a<n>_(postgres|redis)`, `phase-(p2b2|read-public)-*`) in small batches (4 to 50) to avoid daemon timeouts; preserve all mounted and named service volumes (`postiz_*`, `*_redis-data`, `*_db-data`, etc.).
   - Remove unused images in batches of 25 (`docker rmi -f` excluding `used_image_ids`), then run `docker image prune -a -f` and `docker builder prune -a -f`, then `docker system df`.
   - Never pass `--volumes` blindly to `docker system prune`.
9. **VHDX compaction:** check whether the current shell is Administrator (`IsInRole(Administrator)`). Never attempt to bypass UAC or stop Docker Desktop if the shell cannot compact. When non-elevated, provide the exact copy-pasteable elevated PowerShell block (`docker desktop stop`, `wsl --shutdown`, `Optimize-VHD -Path ... -Mode Full`, `docker desktop start`).
10. **Post-cleanup verification:** re-check `Get-PSDrive C`, verify every active repo's `git status --short` matches the pre-cleanup baseline, verify `git worktree list`, and confirm every protected path still exists. Report exact before/after GB freed.
