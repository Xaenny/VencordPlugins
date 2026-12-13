# VencordPlugins

Vencord userplugins. The repo lives at `G:\VencordPlugins`; the Vencord checkout it is built
into lives at `C:\Users\thorb\Vencord`.

## Always end an update with the deploy steps

After **every** change to plugin code, show the user this block verbatim — they run it by hand,
and a change that isn't copied into Vencord never reaches Discord:

```powershell
cd G:\VencordPlugins
git pull
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\sync-to-vencord.ps1 -Vencord C:\Users\thorb\Vencord -Build
```

(The script pulls on its own too, unless `-NoPull` is passed. It prints the commit it syncs
from - if that is not the commit just pushed, nothing else matters. It also pulls the Vencord
checkout, because Vencord's own webpack lookups go stale with every Discord bundle and a stale
one throws inside a React render, which is a client crash rather than a broken plugin.)

Add `-Release` to build without `--dev`. Dev builds keep Vencord's tracer live (every webpack
lookup times itself and logs), hold the full pre-patch source of every patched module, and make a
stale lookup throw inside a React render rather than degrade. That last one is why `--dev` is the
default here - it surfaces a stale patch immediately instead of letting it rot - but it is a
developer's trade, not a user's, so `-Release` exists for when the client just has to be fast.

A failed Vencord pull is now **fatal** - the script refuses to build rather than printing a warning
that scrolls past. `-AllowStaleVencord` overrides it. It also prints the version and flags a
checkout more than 14 days old.

### `scripts/doctor.ps1` - run this before diagnosing anything

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\doctor.ps1
```

Prints the repo commit, the Vencord checkout's version/branch/commit/age/build time, and - the part
that kept being assumed rather than checked - **which Vencord each Discord install is patched to**.
Rebuilding a checkout only reaches Discord if that Discord points at it: patch Stable and run PTB,
or leave an older checkout patched, and every rebuild succeeds while the client loads something
else. The script reads the path out of each patched `app.asar` and compares it, so that is visible
rather than inferred.

### A stale Vencord checkout is the first suspect for any client crash

Three sessions have been spent reading plugin code when the real fault was a Vencord weeks behind
Discord. Both of these were fixed upstream *before* they were reported here:

- `findExportedComponent found no module` - opening **any** plugin's settings took the client down.
  That is Vencord's own `PluginModal` rendering `Modal` from `@webpack/common`, which was
  `findExportedComponentLazy("Modal")` until 2026-09-26. **Current Vencord contains no
  `findExportedComponentLazy` call at all**, so this error is proof on its own that the running
  build is old - whatever the checkout on disk says.
- `Cannot read properties of undefined (reading 'SUCCESS')` - `Toasts.Type` was removed outright on
  2026-10-03. Reading a property off a Vencord-resolved object **throws** rather than giving
  `undefined`, so a toast can abort the handler that called it.

Churn also runs the other way - a *new* Vencord breaking code that was fine:

- v1.15.11 (2026-10-16) re-signed `showToast`: one object now, `showToast({ text, variant })`, and
  the old `"failure"` variant is spelled `"critical"`.
- v1.15.16 (`2bf2440c`, 2026-10-25) finished the components migration and **deleted the compat shims
  from `@webpack/common`**: `Forms`, `Button`, `Text`, `Switch` and `TooltipContainer` are gone.
  They live in Vencord's own component files now - `@components/Button`, `@components/Heading`,
  `@components/Paragraph`, `@components/Divider`, `@components/Text` - which is strictly better for
  us, because those are real React components rather than webpack lookups that can go stale.
  `BaseText` still exists but is `Text as never`, so it no longer type-checks as JSX; use `Text`
  from `@components/Text`. `Forms.FormTitle tag="h5"` becomes a plain `<Heading>` - h5 is its
  default.
- v1.15.22 (`7d6d15f`, 2026-12) dropped `ref` from `TextInput`'s props, so a
  `Pick<ComponentPropsWithRef<TextInput>, ... | "ref">` stops satisfying its constraint and every
  call site starts reporting a missing required prop. Don't pick what you don't pass. It also
  **replaced eslint with oxlint** - `pnpm lint` runs `oxlint` against `.oxlintrc.json`, and an
  eslint invocation now fails with "couldn't find eslint.config". `src/userplugins` is in Vencord's
  `.gitignore` and oxlint skips ignored paths, so linting our code means copying it somewhere else
  in the tree first.

So before touching a plugin: check the `Vencord v… at: <commit>` line the sync script prints. If
the crash is inside Vencord's own UI (settings, modals, the toolbox), it is not ours to fix.

### A failed build is why Discord will not start

Worth knowing on its own, because it looks like a Discord problem rather than a build one. A missing
export fails **esbuild**, not just `tsc`, and esbuild writes nothing on failure - so `dist/renderer.js`
never gets written. Vencord's main process then does this, at `src/main/ipcMain.ts`:

```js
e.returnValue = readFileSync(join(__dirname, "renderer.js"), "utf-8");
```

No try/catch. A missing renderer bundle throws in the main process, and Discord does not start at
all. So "Discord won't start" after an update means **read the build output**, not the client: the
patcher, preload and main bundles are written before the renderer and will all say `Done in …ms`
while the renderer is the one that failed.

#### When Vencord will not update, get git's stderr - do not infer

This cost a week. The checkout sat 45 commits behind while every update attempt reported nothing
useful, and the cause turned out to be a single local edit to Vencord's `package.json` that made
`git pull` abort. Five days went on reasoning about *which* Vencord was loaded; one line of git's
own output settled it.

Vencord's native updater runs git in the folder the client actually loads from, so this asks the
right folder without needing to know where it is. Paste into Discord's console:

```js
(async () => {
  const r = await VencordNative.updater.update();
  if (r.ok) { console.log("pull returned:", r.value); return; }
  console.log("message:", r.error?.message);
  console.log("stderr :", r.error?.stderr);   // git's verbatim reason - this is the answer
  console.log("stdout :", r.error?.stdout);   // "Updating <from>..<to>" names both commits
})();
```

`VencordNative.updater.rebuild()` and `.getUpdates()` are worth knowing for the same reason: they
separate "git did not move" from "the build did not run" from "the client was not restarted".

If `package.json` keeps going dirty, suspect corepack's auto-pin rewriting the `packageManager`
field; `COREPACK_ENABLE_AUTO_PIN=0` stops it.

**Always spell the block with `powershell -NoProfile -ExecutionPolicy Bypass -File`.** Calling
`.\scripts\sync-to-vencord.ps1` directly is refused on a default machine ("Die Ausführung von
Skripts auf diesem System ist deaktiviert"), and `Set-ExecutionPolicy -Scope Process` only lasts
until that window closes, so the next update hits it again.

Or the manual equivalent:

```powershell
cd G:\VencordPlugins
git pull
Copy-Item G:\VencordPlugins\<plugin> C:\Users\thorb\Vencord\src\userplugins\ -Recurse -Force
cd C:\Users\thorb\Vencord
pnpm build --dev
pnpm inject
```

Then a full Discord restart. Mention which plugin folders actually changed.

**The pull is the step that gets forgotten, and skipping it looks exactly like "your fix did
nothing":** the plugins rebuild happily, just from stale source. Before re-diagnosing anything,
confirm the running build is the new one - FavoriteMedia logs `Starting revision <REVISION>` on
start, and `REVISION` in `FavoriteMedia/index.tsx` must be bumped whenever that plugin changes.

## How this repo reaches Vencord

`scripts/install.ps1` (via `install.bat`) sets up Vencord, the plugins and a dev build from
scratch, and updates all of it when re-run. `scripts/sync-to-vencord.ps1` does just the
copy-and-build half. Both were executed for real against a Vencord checkout, not only written.

### There must be exactly one clone of this repo

The installer's `-plugins` default is "next to this exe, else `%USERPROFILE%\VencordPlugins`", so
running the exe from anywhere but `G:\VencordPlugins` silently creates and then keeps updating a
**second clone** at `C:\Users\thorb\VencordPlugins`. Both are called VencordPlugins, both look
right in any log line that prints only a commit subject, and only one of them is the one being
committed to.

That is what broke the client on 2026-11-05. The second clone still sat on the **pre-rewrite
history** from the authorised re-authoring, so `git pull --ff-only` saw two unrelated lineages and
refused with "Not possible to fast-forward". It had been stuck 17 commits / since 2026-09-10 ever
since, and the giveaway is subtle: `git log` shows the right commit *subject* under the wrong SHA
(`ef61948` locally for what is `a37302c` upstream). The installer updated Vencord to v1.15.16,
built two-month-old plugins against it, lost the renderer bundle to the missing exports, and Discord
stopped starting - with every step before the build printing a tick.

So: `git -C <clone> log -1` is not enough to tell two clones apart; compare the **SHA** against
`origin/master`. A failed plugins pull is now **fatal** in the installer (`-allow-stale-plugins`
overrides), because "stale plugins merely lag behind" turned out to be false - stale plugins against
a fresh Vencord is a client that will not launch.

The installer also **repairs this case itself** now, because printing `git reset --hard` and quitting
got the same wall hit three runs in a row: a remedy you have to go and paste is a context switch away
from double-clicking an exe, so it does not get run. `git cherry <upstream> HEAD` is what makes that
safe to automate - it compares patch ids, so it marks a rewritten duplicate `-` and genuinely new
work `+`. No `+` lines and a clean tree means the reset provably loses nothing, and the installer
just does it. Either guard failing, and it refuses and prints the command instead. The dirty check is
not optional: `reset --hard` discards uncommitted edits too, and the reflog cannot give those back.


Plugins must be **copied** into `src\userplugins`. Junctions and symlinks break the build:
esbuild resolves them to their real path outside the Vencord tree, and `@api/*`, `@utils/*` and
`@webpack/*` stop resolving. Junctioning the whole repo is worse — Vencord imports every entry in
`src\userplugins` and would choke on `README.md` and `scripts`.

The repo and the copies have drifted before (the client was running a FavoriteMedia patch that
existed nowhere in this repository, so fixes pushed here did nothing). If a fix "doesn't work",
check that the copy in `src\userplugins` is actually this code before re-diagnosing.

## Writing patches and webpack lookups

The user builds with `pnpm build --dev`. On dev builds Vencord's `handleModuleNotFound` **throws**,
so a stale `find*Lazy` evaluated inside a React render takes down the whole client. This is what
made every message containing an image crash Discord.

- Never match on Discord's minified locals (`E`, `A`, `Y`, `kx`, `g9`, `bW`). They are regenerated
  on every client build. Match on structure, `\i`, and property names that survive minification.
- Prefer `#{intl::SOME_KEY}` anchors — intl keys survive minification entirely.
- For component lookups use the non-throwing helpers in `FavoriteMedia/utils.ts`
  (`lazyResolve`, `findComponentSafely`, which go through `find(..., { isIndirect: true })`), give
  several candidate filters, and render a fallback or nothing when none match.
- Wrap anything injected into Discord's own render tree in `ErrorBoundary.wrap(..., { noop: true })`.

### A lookup that finds the *wrong* component is the failure mode nothing here guarded

`findComponentSafely` only ever handled "no candidate matched" - it renders a fallback. It has no
answer for a candidate that matches the wrong component, because that one *renders*, and then throws
from inside Discord's tree. On 2026-12-13 the Image tab died on `Cannot read properties of undefined
(reading 'useStore')`: the search bar's last-resort filter was

```ts
["onClear:", "query:", "inputProps:"]
```

which matched **four** modules, three of them the pickers' own store-driven bars that read
`props.store.useStore(...)`. `find` takes the lowest module id, which was one of those, and we pass
no `store`.

Two things follow, and both are now in the code:

- **A loose fallback is worse than no fallback.** Every candidate has to be narrow enough to pick
  only a component you can actually drive - not just narrow enough to usually win. Candidate order
  is not protection: Vencord's `find` only sees modules that have been **initialized**, so the
  narrow candidates can find nothing in a live client and hand over to the loose one. That is
  precisely what happened here.
- **Wrap the resolved component in an `ErrorBoundary` with a fallback**, not only the thing you
  inject. `ManaSearchBar` is now `ErrorBoundary.wrap(..., { fallback: ... })` in both FavoriteMedia
  and SavedTexts, so a future mismatch degrades to a plain `<input>` instead of taking the tab down.

Good anchors for a component are the ones that say what it *is*: a string literal it renders
(`role:"searchbox"`), an icon it imports by name (`StarOutlineIcon` - export names survive
minification, minified locals do not), an action it dispatches (`FAVORITE_GIF`). A bag of generic
property names is not an anchor; every component has property names.

## Verifying a patch against the real Discord build

`node scripts/verify-patches.mjs [ptb|stable|canary]` does this for every patch in the repo. It
reads the patches out of the plugin sources (so it cannot drift from what ships), downloads the
chunks the app actually loads, splits them on webpack module headers, and prints the module each
`find` selects and whether the `match` still hits it. Exit code is non-zero if anything is broken.
**Run it after every Discord or Vencord update, before re-diagnosing anything.**

It checks the **component lookups** too, and that half exists because the patches were the only half
when the `useStore` crash above shipped. For every `findComponentSafely` filter it prints the module
each candidate selects, and flags a candidate matching more than one - which is exactly what the
broken search-bar filter did. Every candidate is reported, not just the first one that resolves,
because which one wins in a live client depends on what is initialized and this cannot know that.

One caveat worth keeping straight: it matches whole modules, where Vencord's `componentByCode`
matches the stringified **export**. So an 86KB picker module can contain every fragment of a filter
without any one component containing them all. It only errs towards flagging, so `AMBIGUOUS` is a
prompt to go and look rather than proof of a mismatch, and it does not fail the run on its own.

Two things it knows that are easy to get wrong by hand:

- `find` iterates modules in ascending id order, so the **lowest** matching id wins. The intended
  module has to be the first match, not just a match.
- Some of our patches match on text *Vencord* injects (`Vencord.Api.ChatButtons._injectButtons`),
  which does not exist in Discord's bundle. Vencord's own patch has to be applied to the module
  first or ours looks broken when it isn't.
