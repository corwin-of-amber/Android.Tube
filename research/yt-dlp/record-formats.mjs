#!/usr/bin/env node
/**
 * Standalone re-implementation (no yt-dlp) of the request pipeline that
 * yt-dlp's YouTube extractor runs to list a video's formats, with no PO
 * Tokens. Mirrors research/yt-dlp/record-formats.py: every HTTP request is
 * recorded and serialized as JSON in the same shape, so the two can be diffed.
 *
 * Pipeline (as in packages/yt-dlp/yt_dlp/extractor/youtube/_video.py):
 *   1. GET  /watch?v=ID&bpctr=9999999999&has_verified=1     (web client page)
 *      -> ytcfg: VISITOR_DATA, PLAYER_JS_URL
 *   2. For each client (tv_samsung, visionos):
 *      a. GET  the client's config page, if any (tv_samsung: /tv, with its UA)
 *      b. pick the player URL (watch page's PLAYER_JS_URL wins), swapping in
 *         the default variant for its STS suffix (e.g. es6_tcl -> tcl)
 *      c. GET  that player JS to read the STS (5-8 digits), if the client uses one
 *      d. POST /youtubei/v1/player
 *   3. solve n/sig challenges with yt-dlp's EJS solver (JsChallengeSolver),
 *      using the player JS already loaded in 2c (no new request)
 *   4. GET  hlsManifestUrl (with its /n/ segment solved, if it has one)
 *
 * Usage:
 *   node research/yt-dlp/record-formats.mjs VIDEO_ID [-o requests.json] [--formats-out formats.json] [--no-solve]
 *
 * The solver needs the npm packages meriyah@7.4.2 and astring@1.9.0; without
 * them (or with --no-solve), challenges are left unsolved and reported.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EJS_CORE_PATH = path.resolve(HERE, '../../packages/yt-dlp/yt_dlp/extractor/youtube/jsc/_builtin/vendor/yt.solver.core.js');

// ---- Constants copied from yt-dlp ---------------------------------------

// yt_dlp/utils/networking.py: std_headers (UA is random Chrome 153-159 there)
const STD_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-us,en;q=0.5',
    'Sec-Fetch-Mode': 'navigate',
};

// yt_dlp/extractor/youtube/_base.py: INNERTUBE_CLIENTS
const INNERTUBE_CLIENTS = {
    tv_samsung: {
        INNERTUBE_CONTEXT: {
            client: {
                clientName: 'TVHTML5',
                clientVersion: '5.20260707',
                deviceMake: 'Samsung',
                deviceModel: 'UKS9800',
                userAgent: 'Mozilla/5.0 (SMART-TV; Linux; Tizen 2.4.0) AppleWebKit/538.1 (KHTML, like Gecko) Version/2.4.0 TV Safari/538.1',
                osName: 'Tizen',
                osVersion: '2.4.0',
            },
        },
        INNERTUBE_CONTEXT_CLIENT_NAME: 7,
        REQUIRE_JS_PLAYER: true,
        CONFIG_URL: 'https://www.youtube.com/tv',   // _download_ytcfg
        // Fetched config is used only for the player URL, then discarded
        DISCARD_FETCHED_CONFIG: true,
        FORCE_STS_SUFFIX: false,
    },
    visionos: {
        INNERTUBE_CONTEXT: {
            client: {
                clientName: 'VISIONOS',
                clientVersion: '1.02',
                deviceMake: 'Apple',
                deviceModel: 'RealityDevice17,1',
                userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
                osName: 'visionOS',
                osVersion: '26.5.23O471',
            },
        },
        INNERTUBE_CONTEXT_CLIENT_NAME: 101,
        REQUIRE_JS_PLAYER: false,
        CONFIG_URL: undefined,
        DISCARD_FETCHED_CONFIG: false,
        FORCE_STS_SUFFIX: false,
    },
};
const DEFAULT_CLIENTS = ['tv_samsung', 'visionos'];
const INNERTUBE_HOST = 'www.youtube.com';

// yt_dlp/extractor/youtube/_video.py: player JS variants, keyed by STS suffix
// ('' = 5-digit STS, '001' = 8-digit STS ending in 001)
const PLAYER_JS_VARIANT_MAP_BY_STS_SUFFIX = {
    '': {
        main: 'player_ias.vflset/en_US/base.js',
        tcc: 'player_ias_tcc.vflset/en_US/base.js',
        tce: 'player_ias_tce.vflset/en_US/base.js',
        es6: 'player_es6.vflset/en_US/base.js',
        es6_tcc: 'player_es6_tcc.vflset/en_US/base.js',
        es6_tce: 'player_es6_tce.vflset/en_US/base.js',
        tv: 'tv-player-ias.vflset/tv-player-ias.js',
        tv_tcc: 'tv-player-ias-tcc.vflset/tv-player-ias-tcc.js',
        tv_tce: 'tv-player-ias-tce.vflset/tv-player-ias-tce.js',
        tv_es6: 'tv-player-es6.vflset/tv-player-es6.js',
        tv_es6_tcc: 'tv-player-es6-tcc.vflset/tv-player-es6-tcc.js',
        tv_es6_tce: 'tv-player-es6-tce.vflset/tv-player-es6-tce.js',
        phone: 'player-plasma-ias-phone-en_US.vflset/base.js',
        phone_tcc: 'player-plasma-ias-phone-tcc-en_US.vflset/base.js',
        phone_tce: 'player-plasma-ias-phone-tce-en_US.vflset/base.js',
        plasma_es6: 'player-plasma-es6-en_US.vflset/base.js',
        plasma_es6_tcc: 'player-plasma-es6-tcc-en_US.vflset/base.js',
        plasma_es6_tce: 'player-plasma-es6-tce-en_US.vflset/base.js',
        embed: 'player_embed.vflset/en_US/base.js',
        embed_tcc: 'player_embed_tcc.vflset/en_US/base.js',
        embed_tce: 'player_embed_tce.vflset/en_US/base.js',
        embed_es6: 'player_embed_es6.vflset/en_US/base.js',
        embed_es6_tcc: 'player_embed_es6_tcc.vflset/en_US/base.js',
        embed_es6_tce: 'player_embed_es6_tce.vflset/en_US/base.js',
        house: 'house_brand_player.vflset/en_US/base.js',
        house_es6: 'house_brand_player_es6.vflset/en_US/base.js',
    },
    '001': {
        tcl: 'player_ias_tcl.vflset/en_US/base.js',
        es6_tcl: 'player_es6_tcl.vflset/en_US/base.js',
        tv_tcl: 'tv-player-ias-tcl.vflset/tv-player-ias-tcl.js',
        tv_es6_tcl: 'tv-player-es6-tcl.vflset/tv-player-es6-tcl.js',
        phone_tcl: 'player-plasma-ias-phone-tcl-en_US.vflset/base.js',
        plasma_es6_tcl: 'player-plasma-es6-tcl-en_US.vflset/base.js',
        embed_tcl: 'player_embed_tcl.vflset/en_US/base.js',
        embed_es6_tcl: 'player_embed_es6_tcl.vflset/en_US/base.js',
    },
};
// _DEFAULT_PLAYER_JS_VARIANT_BY_STS_SUFFIX
const DEFAULT_PLAYER_JS_VARIANT_BY_STS_SUFFIX = { '': 'tv', '001': 'tcl' };
// The default player_js_variant override map: {stsSuffix: {playerId ('' = any): variant}},
// i.e. the defaults above plus _DEFAULT_PLAYER_JS_VARIANT_OVERRIDES ('75013312.001>tv_tcl')
const PLAYER_JS_VARIANT_OVERRIDES = {
    '': { '': 'tv' },
    '001': { '': 'tcl', '75013312': 'tv_tcl' },
};

// ---- n / sig challenge solver -------------------------------------------

/**
 * Solves n and sig challenges with yt-dlp's own solver: the vendored EJS
 * script (yt.solver.core.js), as yt-dlp's `node` challenge provider runs it
 * (jsc/_builtin/node.py + ejs.py).
 *
 * The player JS is untrusted code, so, like yt-dlp, the solver runs in a
 * separate `node --permission` process. That process may read only the two
 * libraries EJS needs, `meriyah` and `astring`, resolved from node_modules.
 *
 * Sig challenges are solved the way yt-dlp does: for each signature length
 * L, the solver is given the string of char codes 0..L-1; the result is the
 * permutation ("spec") that is then applied to any signature of that length.
 */
class JsChallengeSolver {
    static LIBS = { meriyah: '7.4.2', astring: '1.9.0' };   // versions EJS 0.9.0 is built against

    constructor({ corePath = EJS_CORE_PATH, nodePath = process.execPath } = {}) {
        const req = createRequire(import.meta.url);
        this.libPaths = Object.fromEntries(Object.keys(JsChallengeSolver.LIBS).map(name => [name, req.resolve(name)]));
        this.coreScript = fs.readFileSync(corePath, 'utf8');
        this.nodePath = nodePath;
        this.preprocessed = new Map();   // playerUrl -> preprocessed player (EJS's own cache format)
    }

    /** Returns a solver, or null (with a warning) if EJS or its libraries are missing. */
    static tryCreate(options) {
        try {
            return new JsChallengeSolver(options);
        } catch (e) {
            const libs = Object.entries(JsChallengeSolver.LIBS).map(([n, v]) => `${n}@${v}`).join(' ');
            console.warn(`WARNING: n/sig challenge solver unavailable (${e.code ?? e.message}). `
                + `Install its libraries with:  npm install --save-dev ${libs}`);
            return null;
        }
    }

    /**
     * @param {string} playerUrl   cache key for the preprocessed player
     * @param {string} playerCode  the player JS
     * @param {{n?: string[], sigLengths?: number[]}} challenges
     * @returns {{n: Object<string,string>, sig: Object<number,number[]>, errors: string[]}}
     */
    solve(playerUrl, playerCode, { n = [], sigLengths = [] }) {
        const result = { n: {}, sig: {}, errors: [] };
        const requests = [];
        if (n.length) requests.push({ type: 'n', challenges: n });
        if (sigLengths.length)
            requests.push({ type: 'sig', challenges: sigLengths.map(JsChallengeSolver.sigSpecChallenge) });
        if (!requests.length) return result;

        let responses;
        try {
            responses = this.run(playerUrl, playerCode, requests);
        } catch (e) {
            result.errors.push(e.message);
            return result;
        }
        requests.forEach((request, i) => {
            const response = responses[i];
            if (response?.type !== 'result') {
                result.errors.push(`${request.type}: ${response?.error ?? 'no response'}`);
            } else if (request.type === 'n') {
                Object.assign(result.n, response.data);
            } else {
                for (const [challenge, solved] of Object.entries(response.data))
                    result.sig[challenge.length] = [...solved].map(c => c.charCodeAt(0));
            }
        });
        return result;
    }

    static sigSpecChallenge(length) {
        return String.fromCharCode(...Array.from({ length }, (_, i) => i));
    }

    static applySig(signature, spec) {
        return spec.map(i => signature[i]).join('');
    }

    /** Runs EJS's main() on the given requests (ejs.py: _construct_stdin + node.py: _run_js_runtime). */
    run(playerUrl, playerCode, requests) {
        const preprocessed = this.preprocessed.get(playerUrl);
        const input = preprocessed
            ? { type: 'preprocessed', preprocessed_player: preprocessed, requests }
            : { type: 'player', player: playerCode, requests, output_preprocessed: true };

        const script = `
            const __libs = {${Object.entries(this.libPaths)
                .map(([name, p]) => `${JSON.stringify(name)}: module.require(${JSON.stringify(p)})`).join(', ')}};
            function require(name) {
                const result = __libs[name];
                if (!result) throw \`Missing library: \${name}\`;
                return result;
            }
            ${this.coreScript}
            console.log(JSON.stringify(jsc.default(${JSON.stringify(input)})));
        `;
        const allowRead = Object.values(this.libPaths).map(p => `--allow-fs-read=${packageDir(p)}`);
        const proc = spawnSync(this.nodePath, ['--permission', ...allowRead, '-'], {
            input: script, encoding: 'utf8', maxBuffer: 256 << 20,
        });
        if (proc.error) throw proc.error;
        if (proc.status !== 0)
            throw new Error(`solver process failed (exit ${proc.status}): ${proc.stderr.trim().split('\n').slice(-3).join(' | ')}`);

        const output = JSON.parse(proc.stdout);
        if (output.type !== 'result') throw new Error(`solver error: ${output.error ?? JSON.stringify(output)}`);
        if (output.preprocessed_player) this.preprocessed.set(playerUrl, output.preprocessed_player);
        return output.responses;
    }
}

/** The directory of the package (nearest package.json) that contains a resolved module file. */
function packageDir(file) {
    let dir = path.dirname(file);
    while (!fs.existsSync(path.join(dir, 'package.json')) && path.dirname(dir) !== dir)
        dir = path.dirname(dir);
    return dir;
}

// ---- Recording HTTP client with a minimal cookie jar --------------------

class Recorder {
    constructor() {
        this.requests = [];
        // _initialize_pref / _initialize_consent
        // key: `${name};${path}` -> { name, value, path }
        this.cookies = new Map();
        this.setCookie('PREF', 'hl=en&tz=UTC', '/');
        this.setCookie('SOCS', 'CAI', '/');
    }

    setCookie(name, value, path) {
        this.cookies.set(`${name};${path}`, { name, value, path });
    }

    cookieHeader(url) {
        const { hostname: host, pathname } = new URL(url);
        if (!(host === 'youtube.com' || host.endsWith('.youtube.com'))) return undefined;
        const pathMatches = p => pathname === p || pathname.startsWith(p.endsWith('/') ? p : p + '/');
        const sent = [...this.cookies.values()].filter(c => pathMatches(c.path));
        return sent.length ? sent.map(c => `${c.name}=${c.value}`).join('; ') : undefined;
    }

    storeCookies(url, res) {
        const { hostname: host, pathname } = new URL(url);
        const defaultPath = pathname.lastIndexOf('/') > 0 ? pathname.slice(0, pathname.lastIndexOf('/')) : '/';
        for (const sc of res.headers.getSetCookie()) {
            const [pair, ...attrs] = sc.split(';').map(s => s.trim());
            const domain = attrs.find(a => /^domain=/i.test(a))?.slice(7).replace(/^\./, '') ?? host;
            if (!(domain === 'youtube.com' || domain.endsWith('.youtube.com'))) continue;
            const eq = pair.indexOf('=');
            const name = pair.slice(0, eq), value = pair.slice(eq + 1);
            const expires = attrs.find(a => /^expires=/i.test(a));
            const maxAge = attrs.find(a => /^max-age=/i.test(a));
            const expired = (maxAge && +maxAge.slice(8) <= 0)
                || (expires && Date.parse(expires.slice(8)) < Date.now());
            const pathAttr = attrs.find(a => /^path=/i.test(a))?.slice(5);
            const path = pathAttr?.startsWith('/') ? pathAttr : defaultPath;
            if (expired) this.cookies.delete(`${name};${path}`);
            else this.setCookie(name, value, path);
        }
    }

    /** Like YoutubeDL.urlopen: std headers, overridden by request headers, plus cookies. */
    async fetch(url, { method = 'GET', query, headers = {}, body } = {}) {
        if (query) {
            const u = new URL(url);
            for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
            url = u.toString();
        }
        const merged = { ...STD_HEADERS };
        for (const [k, v] of Object.entries(headers)) {
            // case-insensitive override, like HTTPHeaderDict
            for (const mk of Object.keys(merged))
                if (mk.toLowerCase() === k.toLowerCase()) delete merged[mk];
            merged[k] = v;
        }
        const cookie = this.cookieHeader(url);
        if (cookie) merged['Cookie'] = cookie;

        const entry = {
            time: Date.now() / 1000,
            source: 'youtube',
            method, url,
            headers: merged,
            body: encodeBody(body),
        };
        this.requests.push(entry);

        let res;
        try {
            res = await fetch(url, { method, headers: merged, body });
        } catch (e) {
            entry.error = `${e.name}: ${e.message}`;
            throw e;
        }
        this.storeCookies(url, res);
        entry.response = {
            status: res.status,
            url: res.url,
            headers: Object.fromEntries(res.headers),
        };
        if (!res.ok) {
            const err = new Error(`HTTP Error ${res.status} for ${url}`);
            err.response = res;
            throw err;
        }
        return res;
    }
}

function encodeBody(data) {
    if (data == null) return null;
    const text = typeof data === 'string' ? data : Buffer.from(data).toString('utf-8');
    try { return { json: JSON.parse(text) }; }
    catch { return { text }; }
}

// ---- Extraction steps ---------------------------------------------------

function extractYtcfg(webpage) {
    const m = webpage.match(/ytcfg\.set\s*\(\s*(\{.+?\})\s*\)\s*;/);
    if (!m) return {};
    try { return JSON.parse(m[1]); } catch { return {}; }
}

/**
 * _extract_player_url(..., raw=True): PLAYER_JS_URL from any of the configs
 * first, and only then WEB_PLAYER_CONTEXT_CONFIGS.*.jsUrl.
 */
function extractRawPlayerUrl(...ytcfgs) {
    for (const c of ytcfgs)
        if (typeof c?.PLAYER_JS_URL === 'string') return c.PLAYER_JS_URL;
    for (const c of ytcfgs)
        for (const pc of Object.values(c?.WEB_PLAYER_CONTEXT_CONFIGS ?? {}))
            if (typeof pc?.jsUrl === 'string') return pc.jsUrl;
}

function extractPlayerId(playerUrl) {
    const id = playerUrl?.match(/\/s\/player\/([a-fA-F0-9]{8,})\//)?.[1];
    if (!id) throw new Error(`Cannot identify player ${playerUrl}`);
    return id;
}

/** _get_player_id_variant_and_path */
function playerVariantAndPath(playerUrl) {
    const id = extractPlayerId(playerUrl);
    const path = new URL(playerUrl, 'https://www.youtube.com').pathname.replace(`/s/player/${id}/`, '');
    for (const [stsSuffix, variants] of Object.entries(PLAYER_JS_VARIANT_MAP_BY_STS_SUFFIX))
        for (const [variant, vpath] of Object.entries(variants)) {
            const re = new RegExp('^' + vpath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace('en_US', '[a-zA-Z0-9_]+') + '$');
            if (re.test(path)) return { id, variant, stsSuffix, path };
        }
    return { id, variant: undefined, stsSuffix: undefined, path };
}

function stsSuffix(sts) {
    return String(sts).slice(5);
}

function extractVisitorData(...cfgs) {
    for (const c of cfgs) {
        const v = c?.VISITOR_DATA ?? c?.INNERTUBE_CONTEXT?.client?.visitorData ?? c?.responseContext?.visitorData;
        if (typeof v === 'string') return v;
    }
}

class YoutubePipeline {
    constructor(recorder, { solver = null } = {}) {
        this.http = recorder;
        this.solver = solver;   // JsChallengeSolver, or null to leave challenges unsolved
        this.playerCode = new Map();
    }

    /** _download_ytcfg: client config page, fetched with the client's UA */
    async downloadYtcfg(client) {
        const def = INNERTUBE_CLIENTS[client];
        if (!def.CONFIG_URL) return {};
        const headers = {};
        if (def.INNERTUBE_CONTEXT.client.userAgent) headers['User-Agent'] = def.INNERTUBE_CONTEXT.client.userAgent;
        try {
            const res = await this.http.fetch(def.CONFIG_URL, { headers });
            return extractYtcfg(await res.text());
        } catch (e) {
            console.warn(`WARNING: [${client}] client config: ${e.message}`);
            return {};
        }
    }

    /**
     * _construct_player_url: keep the player id, but swap in the default
     * variant for the player's STS suffix (e.g. es6_tcl -> tcl). If the
     * variant isn't recognized, the player is downloaded to read its STS.
     */
    async constructPlayerUrl({ playerUrl, playerId, variant }) {
        let path, suffix;
        if (playerUrl) {
            ({ id: playerId, stsSuffix: suffix, path } = playerVariantAndPath(playerUrl));
        } else {
            suffix = Object.keys(PLAYER_JS_VARIANT_MAP_BY_STS_SUFFIX)
                .find(s => variant in PLAYER_JS_VARIANT_MAP_BY_STS_SUFFIX[s]);
            path = PLAYER_JS_VARIANT_MAP_BY_STS_SUFFIX[suffix][variant];
        }
        const original = `https://www.youtube.com/s/player/${playerId}/${path}`;
        if (suffix === undefined) {
            const sts = await this.signatureTimestamp({}, original);
            if (sts) suffix = stsSuffix(sts);
        }
        const overrides = PLAYER_JS_VARIANT_OVERRIDES[suffix];
        const newVariant = overrides && (overrides[playerId] ?? overrides['']);
        if (newVariant)
            path = PLAYER_JS_VARIANT_MAP_BY_STS_SUFFIX[suffix][newVariant];
        return `https://www.youtube.com/s/player/${playerId}/${path}`;
    }

    async downloadWebpage(videoId) {
        // web client has no userAgent in its context, so std headers' UA is used
        const res = await this.http.fetch('https://www.youtube.com/watch', {
            query: { v: videoId, bpctr: '9999999999', has_verified: '1' },
        });
        return res.text();
    }

    async loadPlayer(playerUrl) {
        if (!this.playerCode.has(playerUrl)) {
            const res = await this.http.fetch(playerUrl);
            this.playerCode.set(playerUrl, await res.text());
        }
        return this.playerCode.get(playerUrl);
    }

    /** _extract_signature_timestamp: from the client's config, else from the player JS (5-8 digits) */
    async signatureTimestamp(ytcfg, playerUrl) {
        const sts = parseInt(ytcfg?.STS);
        if (sts) return sts;
        if (!playerUrl) return undefined;
        const code = await this.loadPlayer(playerUrl);
        const m = code.match(/(?:signatureTimestamp|sts)\s*:\s*([0-9]{5,8})/);
        if (!m) return undefined;
        if (!(stsSuffix(m[1]) in PLAYER_JS_VARIANT_MAP_BY_STS_SUFFIX))
            console.warn(`WARNING: Unknown STS suffix "${stsSuffix(m[1])}" detected (${m[1]}) in ${playerUrl}`);
        return parseInt(m[1]);
    }

    async playerRequest(client, videoId, { visitorData, sts }) {
        const def = INNERTUBE_CLIENTS[client];
        const context = structuredClone(def.INNERTUBE_CONTEXT);
        Object.assign(context.client, { hl: 'en', timeZone: 'UTC', utcOffsetMinutes: 0 });

        const headers = {
            'Content-Type': 'application/json',
            'X-Youtube-Client-Name': String(def.INNERTUBE_CONTEXT_CLIENT_NAME),
            'X-Youtube-Client-Version': context.client.clientVersion,
            'Origin': `https://${INNERTUBE_HOST}`,
            'User-Agent': context.client.userAgent,
        };
        if (visitorData) headers['X-Goog-Visitor-Id'] = visitorData;

        const contentPlaybackContext = { html5Preference: 'HTML5_PREF_WANTS' };
        if (sts !== undefined) contentPlaybackContext.signatureTimestamp = sts;
        const data = {
            context,
            videoId,
            playbackContext: { contentPlaybackContext },
            contentCheckOk: true,
            racyCheckOk: true,
        };
        const res = await this.http.fetch(`https://${INNERTUBE_HOST}/youtubei/v1/player`, {
            method: 'POST', query: { prettyPrint: 'false' }, headers, body: JSON.stringify(data),
        });
        return res.json();
    }

    async run(videoId, clients = DEFAULT_CLIENTS) {
        const webpage = await this.downloadWebpage(videoId);
        const ytcfg = extractYtcfg(webpage);
        const visitorData = extractVisitorData(ytcfg);

        const prs = [];
        const playerUrlMap = {};
        for (const client of clients) {
            const def = INNERTUBE_CLIENTS[client];
            let playerYtcfg = await this.downloadYtcfg(client);

            // Per-client player URL (_extract_player_responses)
            let playerUrl;
            if (def.REQUIRE_JS_PLAYER) {
                const raw = extractRawPlayerUrl(playerYtcfg, ytcfg);
                if (raw && def.FORCE_STS_SUFFIX)
                    playerUrl = await this.constructPlayerUrl({
                        playerId: extractPlayerId(raw),
                        variant: DEFAULT_PLAYER_JS_VARIANT_BY_STS_SUFFIX[def.FORCE_STS_SUFFIX],
                    });
                else if (raw)
                    playerUrl = await this.constructPlayerUrl({ playerUrl: raw });
            }
            if (playerUrl) playerUrlMap[client] = playerUrl;
            if (def.DISCARD_FETCHED_CONFIG) playerYtcfg = {};

            // STS is only sent by clients that use a player JS
            const sts = playerUrl ? await this.signatureTimestamp(playerYtcfg, playerUrl) : undefined;
            let pr;
            try {
                pr = await this.playerRequest(client, videoId, { visitorData, sts });
            } catch (e) {
                console.warn(`WARNING: [${client}] ${e.message}`);
                continue;
            }
            if (pr?.videoDetails?.videoId && pr.videoDetails.videoId !== videoId) {
                console.warn(`WARNING: [${client}] skipped: response is for ${pr.videoDetails.videoId}`);
                continue;
            }
            const status = pr?.playabilityStatus?.status;
            if (status && status !== 'OK')
                console.warn(`WARNING: [${client}] ${status}: ${pr.playabilityStatus.reason ?? ''}`);
            prs.push({ client, pr });
        }

        // 1st pass: collect n / sig challenges, grouped by each client's player URL
        const challenges = new Map();   // playerUrl (or null) -> { n: Set, sigLengths: Set }
        const challengesFor = client => {
            const key = playerUrlMap[client] ?? null;
            if (!challenges.has(key)) challenges.set(key, { n: new Set(), sigLengths: new Set() });
            return challenges.get(key);
        };
        for (const { client, pr } of prs) {
            const sd = pr.streamingData ?? {};
            const ch = challengesFor(client);
            for (const f of [...(sd.formats ?? []), ...(sd.adaptiveFormats ?? [])]) {
                const { url, sig } = streamUrlAndSig(f);
                if (sig) ch.sigLengths.add(sig.challenge.length);
                const n = url && new URL(url).searchParams.get('n');
                if (n) ch.n.add(n);
            }
            for (const m of [sd.hlsManifestUrl, sd.dashManifestUrl]) {
                const n = manifestNChallenge(m);
                if (n) ch.n.add(n);
            }
        }

        // Solve them in bulk, one solver run per player (yt-dlp: solve_js_challenges).
        // The player JS was usually downloaded already for the STS, so no new request.
        const solutions = new Map();   // playerUrl (or null) -> { n, sig }
        const unsolved = { n: new Set(), sigLengths: new Set() };
        for (const [playerUrl, ch] of challenges) {
            const n = [...ch.n], sigLengths = [...ch.sigLengths];
            let solution = { n: {}, sig: {}, errors: [] };
            if (playerUrl && (n.length || sigLengths.length)) {
                const code = await this.loadPlayer(playerUrl);
                if (this.solver) solution = this.solver.solve(playerUrl, code, { n, sigLengths });
            }
            for (const err of solution.errors)
                console.warn(`WARNING: challenge solving failed for ${playerUrl}: ${err}`);
            for (const c of n) if (!(c in solution.n)) unsolved.n.add(c);
            for (const l of sigLengths) if (!(l in solution.sig)) unsolved.sigLengths.add(l);
            solutions.set(playerUrl, solution);
        }

        const formats = [];
        for (const { client, pr } of prs) {
            const sd = pr.streamingData ?? {};
            const solution = solutions.get(playerUrlMap[client] ?? null) ?? { n: {}, sig: {} };
            for (const f of [...(sd.formats ?? []), ...(sd.adaptiveFormats ?? [])])
                formats.push(httpsFormat(client, f, solution));

            // HLS manifest: replace a /n/CHALLENGE/ path segment by its solution;
            // skipped if it can't be solved (as yt-dlp does)
            let hls = sd.hlsManifestUrl;
            const n = manifestNChallenge(hls);
            if (n) {
                const solved = solution.n[n];
                if (!solved) {
                    console.warn(`WARNING: [${client}] HLS manifest skipped: unsolved n challenge`);
                    hls = undefined;
                } else {
                    const u = new URL(hls);
                    u.pathname = u.pathname.replace(`/n/${n}`, `/n/${solved}`);
                    hls = u.toString();
                }
            }
            if (hls) {
                try {
                    const res = await this.http.fetch(hls);
                    formats.push(...parseHlsMaster(client, hls, await res.text()));
                } catch (e) {
                    console.warn(`WARNING: [${client}] HLS manifest: ${e.message}`);
                }
            }
        }
        return { ytcfg, playerUrlMap, visitorData, playerResponses: prs, formats,
                 unsolved: { n: [...unsolved.n], sigLengths: [...unsolved.sigLengths] } };
    }
}

/** A stream's base URL, and its signature challenge if it comes as a signatureCipher. */
function streamUrlAndSig(f) {
    if (f.url || !f.signatureCipher) return { url: f.url };
    const sc = new URLSearchParams(f.signatureCipher);
    const s = sc.get('s');
    return {
        url: sc.get('url'),
        sig: s ? { param: sc.get('sp') || 'signature', challenge: s } : undefined,
    };
}

function manifestNChallenge(url) {
    if (!url) return undefined;
    try { return new URL(url).pathname.match(/\/n\/([^/]+)\//)?.[1]; }
    catch { return undefined; }
}

/**
 * Builds the format's `url` the way yt-dlp does (_video.py, "signature" and
 * "n challenge" steps): the plain `url`, or the `url` from `signatureCipher`
 * with `&{sp}={solved signature}` appended; then `n` replaced by its solution.
 * Challenges that couldn't be solved are reported in `unsolved` instead of
 * the format being dropped (yt-dlp skips such formats).
 */
function httpsFormat(client, f, solution = { n: {}, sig: {} }) {
    const [, ext, codecs] = f.mimeType?.match(/^\w+\/([\w-]+);\s*codecs="([^"]*)"/) ?? [];
    let { url, sig } = streamUrlAndSig(f);
    const unsolved = {};
    if (url && sig) {
        const spec = solution.sig[sig.challenge.length];
        if (spec) url += `&${sig.param}=${JsChallengeSolver.applySig(sig.challenge, spec)}`;
        else unsolved.sig = sig;
    }
    const n = url && new URL(url).searchParams.get('n');
    if (n) {
        if (solution.n[n]) {
            const u = new URL(url);
            u.searchParams.set('n', solution.n[n]);
            url = u.toString();
        } else unsolved.n = n;
    }
    return {
        format_id: String(f.itag) + (f.isDrc ? '-drc' : ''),
        client, protocol: 'https',
        ext: ext === 'mp4' && f.mimeType.startsWith('audio') ? 'm4a' : ext,
        codecs, width: f.width, height: f.height, fps: f.fps,
        bitrate: f.bitrate, quality: f.qualityLabel ?? f.audioQuality,
        url: url ?? null,
        ...(Object.keys(unsolved).length ? { unsolved } : {}),
    };
}

function parseHlsMaster(client, manifestUrl, text) {
    const out = [];
    const lines = text.split('\n').map(l => l.trim());
    const attrs = s => Object.fromEntries([...s.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)]
        .map(([, k, v]) => [k, v.replace(/^"|"$/g, '')]));
    for (let i = 0; i < lines.length; i++) {
        let a, url;
        if (lines[i].startsWith('#EXT-X-STREAM-INF:')) {
            a = attrs(lines[i].slice(18));
            url = lines[++i];
        } else if (lines[i].startsWith('#EXT-X-MEDIA:')) {
            a = attrs(lines[i].slice(13));
            url = a.URI;
            if (!url) continue;
        } else continue;
        url = new URL(url, manifestUrl).toString();
        const [w, h] = (a.RESOLUTION ?? '').split('x').map(Number);
        out.push({
            format_id: url.match(/\/itag\/(\d+)\//)?.[1] ?? `hls-${a.BANDWIDTH ?? a.NAME}`,
            client, protocol: 'm3u8', ext: 'mp4',
            codecs: a.CODECS, width: w || undefined, height: h || undefined,
            fps: a['FRAME-RATE'] ? Number(a['FRAME-RATE']) : undefined,
            bitrate: a.BANDWIDTH ? Number(a.BANDWIDTH) : undefined,
            quality: a.NAME ?? a.RESOLUTION,
            url,                         // variant playlist, as in yt-dlp's info
            manifest_url: manifestUrl,   // master playlist
        });
    }
    return out;
}

// ---- CLI ----------------------------------------------------------------

async function main() {
    const argv = process.argv.slice(2);
    let videoId, output = '-', formatsOut, solve = true;
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '-o' || argv[i] === '--output') output = argv[++i];
        else if (argv[i] === '--formats-out') formatsOut = argv[++i];
        else if (argv[i] === '--no-solve') solve = false;
        else videoId = argv[i];
    }
    if (!videoId) {
        console.error('usage: record-formats.mjs VIDEO_ID [-o requests.json] [--formats-out formats.json] [--no-solve]');
        process.exit(2);
    }

    const recorder = new Recorder();
    const solver = solve ? JsChallengeSolver.tryCreate() : null;
    let result, failure;
    try {
        result = await new YoutubePipeline(recorder, { solver }).run(videoId);
    } catch (e) {
        failure = e;
    }

    const payload = JSON.stringify(recorder.requests, null, 2);
    if (output === '-') console.log(payload);
    else fs.writeFileSync(output, payload);

    if (failure) throw failure;

    const { formats, unsolved } = result;
    if (unsolved.n.length || unsolved.sigLengths.length)
        console.warn(`WARNING: ${unsolved.n.length} n / ${unsolved.sigLengths.length} sig challenge(s) left unsolved; `
            + `affected URLs won't play and HLS manifests needing n were skipped`);
    console.error(`${formats.length} formats, ${recorder.requests.length} requests recorded`);
    if (formatsOut) fs.writeFileSync(formatsOut, JSON.stringify(formats, null, 2));
    else for (const f of formats) {
        const res = f.height ? `${f.width}x${f.height}` : 'audio only';
        console.error(`  ${f.format_id.padStart(8)}  ${f.protocol.padEnd(5)}  ${(f.ext ?? '').padStart(5)}  `
            + `${res.padStart(10)}  ${f.client}  ${f.quality ?? ''}`);
    }
}

main().catch(e => { console.error(e); process.exit(1); });
