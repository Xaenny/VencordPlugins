/*
 * Checks every patch in this repo against a live Discord build, without touching Discord.
 *
 *   node scripts/verify-patches.mjs [ptb|stable|canary]
 *
 * Discord re-minifies on every client update, so a patch that matched last week can silently stop
 * matching - and a patch that stops matching is a plugin that quietly does nothing. This downloads
 * the chunks the app actually loads, splits them on webpack module headers, and for each patch
 * reports the module its `find` selects and whether the `match` still hits it.
 *
 * The patches are read out of the plugin sources rather than copied here, so this cannot drift from
 * what ships. `find` picks the LOWEST matching module id, the same rule Vencord's own `find` uses.
 *
 * It checks the component lookups too, and that half exists because the patches were the only half
 * for a while. A `findComponentSafely` filter can fail in a way a patch cannot: instead of matching
 * nothing it matches the *wrong* component, which renders and throws from inside Discord's tree. So
 * for each lookup this reports the module the first matching candidate selects, and flags a
 * candidate that matches more than one - the lowest id wins, and it is worth knowing it is the one
 * you meant.
 */

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const HOSTS = { ptb: "https://ptb.discord.com", stable: "https://discord.com", canary: "https://canary.discord.com" };
const HOST = HOSTS[process.argv[2] ?? "ptb"] ?? HOSTS.ptb;

/*
 * Patches that match on text Vencord injects rather than on Discord's own code. Vencord's patch has
 * to be applied to the module first or ours can never match - it is looking at text that does not
 * exist in the bundle. Keyed by the marker that gives it away.
 */
const VENCORD_PATCHES = [
    {
        marker: "Vencord.Api.ChatButtons._injectButtons",
        name: "ChatInputButtonAPI",
        match: /0===(\i)\.length(?=.{0,25}?\(0,\i\.jsxs?\)\(.{0,75}?children:\1)/,
        replace: "(Vencord.Api.ChatButtons._injectButtons($1,arguments[0]),$&)"
    }
];

/** Vencord rewrites \i to a minified-identifier pattern before matching. */
function canonicalize(rx) {
    if (typeof rx === "string") return rx;
    const source = rx.source.replaceAll(/(\\*)\\i/g, (m, escapes) =>
        escapes.length % 2 === 0 ? `${escapes}(?:[A-Za-z_$][\\w$]*)` : m.slice(1));
    return new RegExp(source, rx.flags.replace("g", ""));
}

const test = (pattern, text) => typeof pattern === "string" ? text.includes(pattern) : canonicalize(pattern).test(text);

/** Pulls the `patches: [...]` array out of a plugin's source. It is literals only, so eval is enough. */
function patchesOf(file) {
    const src = readFileSync(file, "utf8");
    const at = src.indexOf("patches:");
    if (at === -1) return [];

    let depth = 0, i = src.indexOf("[", at);
    const start = i;
    for (; i < src.length; i++) {
        if (src[i] === "[") depth++;
        else if (src[i] === "]" && --depth === 0) break;
    }

    // eslint-disable-next-line no-eval
    const patches = (0, eval)(`(${src.slice(start, i + 1)})`);
    return patches.flatMap(patch => {
        const replacements = [patch.replacement].flat().filter(Boolean);
        return replacements.map(r => ({ find: patch.find, match: r.match }));
    });
}

/*
 * Pulls the candidate filter lists out of findComponentSafely("name", [...]) calls. Same trick as
 * patchesOf: find the balanced bracket and eval it, so the checked filters are the shipped ones.
 */
function lookupsOf(file) {
    const src = readFileSync(file, "utf8");
    const out = [];
    const call = /findComponentSafely(?:<[^>]*>)?\(\s*("(?:[^"\\]|\\.)*")\s*,\s*\[/g;

    for (let m; (m = call.exec(src));) {
        let depth = 0, i = src.indexOf("[", m.index + m[0].length - 1);
        const start = i;
        for (; i < src.length; i++) {
            if (src[i] === "[") depth++;
            else if (src[i] === "]" && --depth === 0) break;
        }

        // eslint-disable-next-line no-eval
        const candidates = (0, eval)(`(${src.slice(start, i + 1)})`);
        out.push({ name: JSON.parse(m[1]), candidates: candidates.map(code => [code].flat()) });
    }
    return out;
}

const plugins = readdirSync(REPO, { withFileTypes: true })
    .filter(e => e.isDirectory())
    .map(e => ["index.tsx", "index.ts"].map(f => join(REPO, e.name, f)).find(existsSync))
    .filter(Boolean)
    .map(file => ({ plugin: file.split("/").at(-2), file }));

const all = [];
for (const { plugin, file } of plugins) {
    for (const [n, p] of patchesOf(file).entries()) all.push({ plugin, n: n + 1, ...p });
}
if (!all.length) { console.error("no patches found"); process.exit(1); }

/*
 * Lookups live in whichever file renders the component, not only index.tsx, so every source file of
 * every plugin directory gets scanned.
 */
const lookups = [];
for (const dir of readdirSync(REPO, { withFileTypes: true }).filter(e => e.isDirectory())) {
    for (const name of readdirSync(join(REPO, dir.name)).filter(f => /\.tsx?$/.test(f))) {
        for (const lk of lookupsOf(join(REPO, dir.name, name))) {
            lookups.push({
                plugin: dir.name,
                ...lk,
                /*
                 * An intl anchor is a hash of the key, computed by Vencord at runtime, so it cannot
                 * be matched against raw bundle text from here. Reported as skipped rather than
                 * broken - a wrong answer is worse than no answer.
                 */
                candidates: lk.candidates.map((code, n) => ({
                    n: n + 1,
                    code,
                    skip: code.some(s => s.includes("#{intl::")),
                    hits: []
                }))
            });
        }
    }
}

const curl = url => execFileSync("curl", ["-sS", "--max-time", "120", "-A", "Mozilla/5.0 Chrome/140.0.0.0", url],
    { maxBuffer: 1 << 30, encoding: "utf8" });

const chunks = [...new Set(curl(`${HOST}/app`).match(/\/assets\/[A-Za-z0-9_.-]+\.js/g) ?? [])];
console.error(`${HOST}: ${all.length} patches against ${chunks.length} chunks`);

// Both shapes Discord's bundles use: `123456(a,b,c){` and `123456:(a,b,c)=>{`
const HEADER = /(?<![\w$.])(\d{3,7})(?::?\((?:[\w$,]*)\)(?:=>)?)\{/g;
function modulesOf(source) {
    const heads = [];
    HEADER.lastIndex = 0;
    for (let m; (m = HEADER.exec(source));) heads.push({ id: Number(m[1]), start: m.index });
    return heads.map((h, i) => ({ id: h.id, src: source.slice(h.start, heads[i + 1]?.start ?? source.length) }));
}

const candidates = all.map(() => []);
for (const [i, url] of chunks.entries()) {
    let body;
    try { body = curl(`${HOST}${url}`); } catch { continue; }
    if ((i + 1) % 60 === 0) console.error(`  ...${i + 1}/${chunks.length}`);
    const wanted = all.some(p => test(p.find, body))
        || lookups.some(lk => lk.candidates.some(c => !c.skip && c.code.every(s => body.includes(s))));
    if (!wanted) continue;

    const modules = modulesOf(body);
    all.forEach((p, n) => {
        for (const mod of modules) if (test(p.find, mod.src)) candidates[n].push(mod);
    });

    /*
     * This matches the whole module where Vencord's componentByCode matches the stringified export,
     * so it over-reports: an 86KB picker module can contain every fragment of a filter without any
     * one component containing them all. That asymmetry is deliberate - it only ever errs towards
     * flagging, so AMBIGUOUS below is a prompt to go and look, never proof of a mismatch, and it
     * never fails the run on its own.
     */
    for (const lk of lookups) {
        for (const c of lk.candidates) {
            if (c.skip) continue;
            for (const mod of modules) if (c.code.every(s => mod.src.includes(s))) c.hits.push(mod.id);
        }
    }
}

console.log("");
let broken = 0;
all.forEach((p, i) => {
    const label = `${p.plugin} #${p.n}`;
    const matching = candidates[i].sort((a, b) => a.id - b.id);

    if (!matching.length) { console.log(`FIND FAILS    ${label}  find=${p.find}`); broken++; return; }

    const winner = matching[0];
    let source = winner.src, note = "";

    // the marker is plain text; the patch source has it regex-escaped, so compare without backslashes
    const matchText = String(p.match).replaceAll("\\", "");
    const pre = VENCORD_PATCHES.find(v => matchText.includes(v.marker));
    if (pre) {
        const rx = canonicalize(pre.match);
        if (!rx.test(source)) { console.log(`PRE FAILS     ${label}  Vencord's ${pre.name} no longer matches module ${winner.id}`); broken++; return; }
        source = source.replace(rx, pre.replace);
        note = ` (after Vencord's ${pre.name})`;
    }

    const ok = test(p.match, source);
    if (!ok) broken++;
    const others = matching.length > 1 ? ` [${matching.length} modules match find: ${matching.slice(0, 4).map(m => m.id).join(",")}${matching.length > 4 ? "..." : ""}]` : "";
    console.log(`${ok ? "ok           " : "MATCH FAILS  "}${label}  module ${winner.id}${note}${others}`);
});

/*
 * Every candidate is reported, not just the one that wins here, because which one wins at runtime is
 * not something this can know. Vencord's `find` only sees modules that have been *initialized*, and
 * this reads the raw bundle - so a candidate that resolves cleanly here can find nothing in the
 * client and hand over to the next one. That is exactly how the Image tab broke: the narrow
 * candidates matched nothing live, and a loose last-resort took over and selected a store-driven
 * search bar. So a dangerous candidate is dangerous wherever it sits in the list, and each one has
 * to be narrow enough to stand on its own.
 */
console.log("\n--- component lookups ---");
let lost = 0, ambiguous = 0;
for (const lk of lookups) {
    const checkable = lk.candidates.filter(c => !c.skip);
    const resolved = checkable.find(c => c.hits.length);

    if (!resolved && !checkable.length) {
        console.log(`skipped       ${lk.plugin} "${lk.name}"  (intl anchors only - cannot be checked from here)`);
        continue;
    }

    if (!resolved) lost++;
    console.log(`${resolved ? "ok           " : "NO MATCH     "} ${lk.plugin} "${lk.name}"`);

    for (const c of lk.candidates) {
        const tag = `#${c.n} ${JSON.stringify(c.code)}`;
        if (c.skip) { console.log(`                  skipped   ${tag}  (intl anchor)`); continue; }

        const ids = [...new Set(c.hits)].sort((a, b) => a - b);
        if (!ids.length) { console.log(`                  none      ${tag}`); continue; }
        if (ids.length === 1) { console.log(`                  ${c === resolved ? "WINS   " : "spare  "}   ${tag} -> ${ids[0]}`); continue; }

        ambiguous++;
        console.log(`                  AMBIGUOUS ${tag} -> ${ids.join(",")}  (${ids.length} modules, lowest wins)`);
    }
}

const lines = [
    broken === 0 ? "ALL PATCHES OK" : `${broken} PATCH(ES) BROKEN`,
    lost === 0 ? "ALL LOOKUPS RESOLVE" : `${lost} LOOKUP(S) RESOLVE TO NOTHING`
];
/*
 * Ambiguity is a warning, not a failure. A filter can legitimately match several modules and still
 * take the right one - but it is also exactly how the Image tab ended up rendering a store-driven
 * search bar and throwing on `undefined.useStore`, so it does not get to pass silently either.
 */
if (ambiguous) lines.push(`${ambiguous} ambiguous candidate(s) - narrow them, or check the lowest id is the right component`);
console.log(`\n${lines.join("\n")}`);

process.exit(broken === 0 && lost === 0 ? 0 : 1);
