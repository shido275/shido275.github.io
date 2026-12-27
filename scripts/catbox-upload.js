#!/usr/bin/env node
/* Upload every WAV in the music manifest to catbox.moe and write a link map.
 *
 * Run this on your own computer, on a normal home connection. Catbox refuses
 * uploads from cloud servers and many VPNs with HTTP 412 "Invalid uploader".
 *
 *   node catbox-upload.js
 *       Upload all WAV files. If music-manifest.json sits next to the script
 *       (a repo clone) or in the current folder, the WAV files are read from
 *       disk; otherwise the manifest and the WAV files are read from
 *       raw.githubusercontent.com. Files already in the link map are skipped,
 *       so an interrupted run can simply be started again.
 *
 *   node catbox-upload.js --verify
 *       After each upload, download the catbox copy and compare its SHA-256
 *       with the source file. Slower, but proves every byte arrived intact.
 *
 *   node catbox-upload.js --out links.json
 *   node catbox-upload.js --repo C:\path\to\shido275.github.io
 *
 * The script asks for the 25-character userhash without showing it on screen.
 * Set CATBOX_USERHASH in the environment to skip the question. The hash is
 * only sent in the upload request; it is never printed or written to disk.
 *
 * Output: catbox-links.json (or the --out file), saved after every upload:
 *   { "Music/EPs/.../track.wav": "https://files.catbox.moe/xxxxxx.wav", ... }
 *
 * Needs Node.js 16 or newer. No other programs or packages.
 */

"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const https = require("https");
const path = require("path");
const readline = require("readline");

const RAW_ROOT = "https://raw.githubusercontent.com/shido275/shido275.github.io/main/";
const API_URL = process.env.CATBOX_API_URL || "https://catbox.moe/user/api.php";
const USER_AGENT = "shido275-site-catbox-upload/1.0";
const PAUSE_BETWEEN_UPLOADS_MS = 3000;
const RETRY_DELAYS_MS = [5000, 15000];
const REQUEST_TIMEOUT_MS = 10 * 60 * 1000;

function usage() {
    console.log(`Upload every WAV in music-manifest.json to catbox.moe and save the links.

Usage:
  node catbox-upload.js [options]

Options:
  --repo <folder>  repo folder that holds music-manifest.json and Music/
  --out <file>     where to write the link map (default: catbox-links.json)
  --verify         download each uploaded file and compare SHA-256 checksums
  -h, --help       show this text

The userhash is asked for at the prompt (hidden while you type). You can
also set it in the environment variable CATBOX_USERHASH before running.`);
}

function parseArgs(argv) {
    const opts = { repo: "", out: "catbox-links.json", verify: false, help: false };
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === "--help" || arg === "-h") {
            opts.help = true;
        } else if (arg === "--verify") {
            opts.verify = true;
        } else if (arg === "--repo" || arg === "--out") {
            const value = argv[i + 1];
            if (!value || value.startsWith("--")) throw new Error(`${arg} needs a value.`);
            opts[arg.slice(2)] = value;
            i += 1;
        } else if (arg.startsWith("--repo=")) {
            opts.repo = arg.slice("--repo=".length);
        } else if (arg.startsWith("--out=")) {
            opts.out = arg.slice("--out=".length);
        } else {
            throw new Error(`Unknown option: ${arg}. Use --help for the options.`);
        }
    }
    return opts;
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function formatBytes(bytes) {
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
    return `${bytes} bytes`;
}

function rawUrlFor(rel) {
    return RAW_ROOT + rel.split("/").map(encodeURIComponent).join("/");
}

/* GET a file into memory. Follows up to five redirects. */
function httpGet(urlStr, depth) {
    const level = depth || 0;
    return new Promise((resolve, reject) => {
        let url;
        try {
            url = new URL(urlStr);
        } catch (error) {
            reject(new Error(`Bad URL: ${urlStr}`));
            return;
        }
        const mod = url.protocol === "http:" ? http : https;
        const req = mod.request(url, { method: "GET", headers: { "User-Agent": USER_AGENT } }, res => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && level < 5) {
                res.resume();
                httpGet(new URL(res.headers.location, url).toString(), level + 1).then(resolve, reject);
                return;
            }
            const chunks = [];
            res.on("data", chunk => chunks.push(chunk));
            res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
            res.on("error", reject);
        });
        req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error("Request timed out")));
        req.on("error", reject);
        req.end();
    });
}

/* Read only the response headers of a URL (a one-byte Range request).
   Tells us the size catbox reports, the Content-Type and the CORS header. */
function probe(urlStr, depth) {
    const level = depth || 0;
    return new Promise((resolve, reject) => {
        let url;
        try {
            url = new URL(urlStr);
        } catch (error) {
            reject(new Error(`Bad URL: ${urlStr}`));
            return;
        }
        const mod = url.protocol === "http:" ? http : https;
        let settled = false;
        const finish = value => {
            if (settled) return;
            settled = true;
            resolve(value);
        };
        const fail = error => {
            if (settled) return;
            settled = true;
            reject(error);
        };
        const req = mod.request(url, { method: "GET", headers: { Range: "bytes=0-0", "User-Agent": USER_AGENT } }, res => {
            const headers = res.headers;
            res.on("error", () => {});
            if (res.statusCode >= 300 && res.statusCode < 400 && headers.location && level < 3) {
                res.resume();
                probe(new URL(headers.location, url).toString(), level + 1).then(value => {
                    finish(value);
                }, fail);
                return;
            }
            const range = String(headers["content-range"] || "");
            const fromRange = Number((range.match(/\/(\d+)\s*$/) || [])[1]) || 0;
            const fromLength = Number(headers["content-length"]) || 0;
            const info = {
                status: res.statusCode,
                total: res.statusCode === 206 ? fromRange : fromLength,
                type: String(headers["content-type"] || ""),
                cors: String(headers["access-control-allow-origin"] || ""),
                acceptRanges: String(headers["accept-ranges"] || "")
            };
            finish(info);
            res.destroy();
        });
        req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error("Request timed out")));
        req.on("error", fail);
        req.end();
    });
}

/* POST one file as multipart/form-data to the catbox user API. */
function uploadToCatbox(bytes, filename, userhash) {
    return new Promise((resolve, reject) => {
        let url;
        try {
            url = new URL(API_URL);
        } catch (error) {
            reject(new Error(`Bad upload URL: ${API_URL}`));
            return;
        }
        const mod = url.protocol === "http:" ? http : https;
        const boundary = `----catbox${crypto.randomBytes(16).toString("hex")}`;
        const head = Buffer.from(
            `--${boundary}\r\n` +
            "Content-Disposition: form-data; name=\"reqtype\"\r\n\r\n" +
            "fileupload\r\n" +
            `--${boundary}\r\n` +
            "Content-Disposition: form-data; name=\"userhash\"\r\n\r\n" +
            `${userhash}\r\n` +
            `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="fileToUpload"; filename="${filename}"\r\n` +
            "Content-Type: audio/wav\r\n\r\n",
            "utf8"
        );
        const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
        const req = mod.request(url, {
            method: "POST",
            headers: {
                "Content-Type": `multipart/form-data; boundary=${boundary}`,
                "Content-Length": head.length + bytes.length + tail.length,
                "User-Agent": USER_AGENT
            }
        }, res => {
            const chunks = [];
            res.on("data", chunk => chunks.push(chunk));
            res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
            res.on("error", reject);
        });
        req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error("Upload timed out")));
        req.on("error", reject);
        req.write(head);
        req.write(bytes);
        req.end(tail);
    });
}

/* A filename with only plain ASCII, so multipart headers stay simple. Catbox
   replaces the name with a random code anyway; only the .wav ending matters. */
function safeFilename(rel) {
    const base = path.posix.basename(rel).replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_").trim();
    return /\.wav$/i.test(base) ? base : "track.wav";
}

/* Ask a question on the terminal without echoing what is typed. */
function askHidden(question) {
    return new Promise((resolve, reject) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
        let muted = false;
        const original = typeof rl._writeToOutput === "function" ? rl._writeToOutput.bind(rl) : text => rl.output.write(text);
        rl._writeToOutput = function writeToOutput(text) {
            if (!muted) {
                original(text);
                return;
            }
            if (/\r?\n$/.test(text)) rl.output.write("\n");
        };
        rl.on("SIGINT", () => {
            rl.close();
            reject(new Error("Cancelled."));
        });
        rl.question(question, answer => {
            rl.close();
            resolve(answer);
        });
        muted = true;
    });
}

/* Accept "abc..." or the whole "Your userhash is: abc..." line pasted from the
   account page; keep only the 25-character hash. */
function cleanUserhash(value) {
    let text = String(value || "").trim();
    const colon = text.lastIndexOf(":");
    if (colon !== -1) text = text.slice(colon + 1).trim();
    text = text.replace(/\s+/g, "");
    return text;
}

function findRepoDir(explicit) {
    if (explicit) {
        const dir = path.resolve(explicit);
        return fs.existsSync(path.join(dir, "music-manifest.json")) ? { dir, explicit: true } : { dir: "", explicit: true };
    }
    for (const dir of [process.cwd(), path.resolve(__dirname, "..")]) {
        if (fs.existsSync(path.join(dir, "music-manifest.json"))) return { dir, explicit: false };
    }
    return { dir: "", explicit: false };
}

function loadLinks(outFile, order) {
    const links = {};
    if (!fs.existsSync(outFile)) return links;
    try {
        const parsed = JSON.parse(fs.readFileSync(outFile, "utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not a link map");
        for (const key of Object.keys(parsed)) {
            if (typeof parsed[key] === "string" && /^https?:\/\//i.test(parsed[key].trim())) {
                links[key] = parsed[key].trim();
            }
        }
    } catch (error) {
        const backup = `${outFile}.bak`;
        fs.copyFileSync(outFile, backup);
        console.log(`Existing ${path.basename(outFile)} could not be read (${error.message}).`);
        console.log(`A copy was kept as ${backup}; starting a new map.`);
        return {};
    }
    return links;
}

function saveLinks(outFile, links, order) {
    const ordered = {};
    const add = key => {
        if (typeof links[key] === "string" && /^https?:\/\//i.test(links[key])) ordered[key] = links[key];
    };
    order.forEach(add);
    Object.keys(links).forEach(key => {
        if (!Object.prototype.hasOwnProperty.call(ordered, key)) add(key);
    });
    const tmp = `${outFile}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(ordered, null, 2)}\n`);
    fs.renameSync(tmp, outFile);
}

function sha256(bytes) {
    return crypto.createHash("sha256").update(bytes).digest("hex");
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
        usage();
        return 0;
    }
    const major = Number(String(process.versions.node).split(".")[0]);
    if (major < 16) {
        console.error(`Node.js 16 or newer is needed (this is ${process.versions.node}).`);
        return 1;
    }
    const outFile = path.resolve(opts.out);

    /* ------------------------------------------------------------ manifest */
    let repoDir = "";
    let manifest;
    const found = findRepoDir(opts.repo);
    if (found.explicit && !found.dir) {
        console.error(`No music-manifest.json in ${path.resolve(opts.repo)}.`);
        return 1;
    }
    if (found.dir) {
        repoDir = found.dir;
        manifest = JSON.parse(fs.readFileSync(path.join(repoDir, "music-manifest.json"), "utf8"));
        console.log(`Reading the file list from ${path.join(repoDir, "music-manifest.json")}.`);
    } else {
        console.log("No music-manifest.json on this computer; reading it from GitHub.");
        const res = await httpGet(rawUrlFor("music-manifest.json"));
        if (res.status !== 200) throw new Error(`Could not read the manifest from GitHub (HTTP ${res.status}).`);
        manifest = JSON.parse(res.body.toString("utf8"));
    }
    if (!Array.isArray(manifest)) throw new Error("music-manifest.json is not a list.");

    const seen = new Set();
    const tracks = [];
    for (const track of manifest) {
        const rel = String((track && track.audioUrl) || "").split("#")[0].split("?")[0].replace(/^\/+/, "");
        if (!/\.wav$/i.test(rel) || seen.has(rel)) continue;
        seen.add(rel);
        tracks.push(rel);
    }
    if (!tracks.length) {
        console.error("No WAV files found in the manifest.");
        return 1;
    }

    const links = loadLinks(outFile, tracks);
    const pending = tracks.filter(rel => !links[rel]);
    const doneBefore = tracks.length - pending.length;
    if (!pending.length) {
        console.log(`All ${tracks.length} WAV files are already recorded in ${outFile}. Nothing to upload.`);
        return 0;
    }
    console.log(`${tracks.length} WAV files in the manifest: ${doneBefore} already recorded, ${pending.length} to upload.`);

    /* ------------------------------------------------------------ userhash */
    let userhash = cleanUserhash(process.env.CATBOX_USERHASH || "");
    if (!userhash) {
        if (!process.stdin.isTTY) {
            console.error("No userhash. Set CATBOX_USERHASH, or run the script in a terminal so it can ask for it.");
            return 1;
        }
        console.log("Enter your catbox userhash (25 characters). It stays hidden while you type.");
        console.log("It is the value after \"Your userhash is:\" on your catbox.moe account page.");
        userhash = cleanUserhash(await askHidden("Userhash: "));
    }
    if (!/^[0-9a-f]{25}$/i.test(userhash)) {
        console.error("That is not a catbox userhash. A userhash is 25 letters and digits (0-9, a-f), with no other text.");
        return 1;
    }
    userhash = userhash.toLowerCase();

    /* ------------------------------------------------------------- uploads */
    let uploaded = 0;
    let failed = null;
    let warnCount = 0;

    for (let i = 0; i < pending.length; i += 1) {
        const rel = pending[i];
        const label = `[${i + 1}/${pending.length}] ${rel}`;

        let bytes;
        try {
            const localPath = repoDir ? path.join(repoDir, ...rel.split("/")) : "";
            if (localPath && fs.existsSync(localPath)) {
                bytes = fs.readFileSync(localPath);
            } else {
                console.log(`${label}  downloading from GitHub...`);
                const res = await httpGet(rawUrlFor(rel));
                if (res.status !== 200) throw new Error(`GitHub answered HTTP ${res.status} for ${rel}`);
                bytes = res.body;
            }
        } catch (error) {
            failed = { rel, status: 0, text: `could not read the source file: ${error.message}` };
            break;
        }
        console.log(`${label} (${formatBytes(bytes.length)})`);

        let url = "";
        for (let attempt = 0; ; attempt += 1) {
            let retryable = false;
            let detail = "";
            let status = 0;
            try {
                const res = await uploadToCatbox(bytes, safeFilename(rel), userhash);
                status = res.status || 0;
                const text = res.body.toString("utf8").trim();
                const firstWord = text.split(/\s+/)[0] || "";
                if (res.status === 200 && /^https?:\/\//i.test(firstWord)) {
                    url = firstWord;
                    break;
                }
                detail = text || `HTTP ${res.status}`;
                /* Catbox answers "Invalid uploader", "Uploads paused...", etc.
                   Those are not worth an instant retry. HTTP 5xx and network
                   errors are. */
                retryable = !(res.status === 412 || /invalid uploader|paused|doesn't have a user|no album/i.test(text));
            } catch (error) {
                detail = error.message || String(error);
                retryable = true;
            }
            if (!retryable || attempt >= RETRY_DELAYS_MS.length) {
                failed = { rel, status, text: detail };
                break;
            }
            const wait = RETRY_DELAYS_MS[attempt];
            console.log(`  upload problem: ${detail}. Trying again in ${Math.round(wait / 1000)} s.`);
            await sleep(wait);
        }
        if (failed) break;

        /* Check the catbox copy before recording it. */
        let problem = "";
        let summary = "";
        try {
            const info = await probe(url);
            if (info.total && info.total !== bytes.length) {
                problem = `catbox reports ${info.total} bytes, but the source has ${bytes.length}`;
            } else {
                const bits = [];
                if (info.total) bits.push(formatBytes(info.total));
                bits.push(info.type || "no Content-Type");
                if (info.status === 206) bits.push("range requests ok");
                else bits.push(`range request answered HTTP ${info.status}`);
                if (info.cors) bits.push(`CORS ${info.cors}`);
                else {
                    bits.push("NO CORS HEADER");
                    warnCount += 1;
                }
                if (info.status !== 206 || !info.cors) warnCount += 1;
                summary = `  ${bits.join(", ")}`;
            }
        } catch (error) {
            summary = `  warning: could not check the uploaded file (${error.message})`;
            warnCount += 1;
        }
        if (problem) {
            failed = { rel, status: 0, text: `the catbox copy failed the size check: ${problem}` };
            break;
        }

        if (opts.verify) {
            try {
                const copy = await httpGet(url);
                if (copy.status !== 200) throw new Error(`HTTP ${copy.status}`);
                if (copy.body.length !== bytes.length || sha256(copy.body) !== sha256(bytes)) {
                    failed = { rel, status: 0, text: "the catbox copy does not match the source file (SHA-256 differs)" };
                    break;
                }
                summary += ", SHA-256 matches";
            } catch (error) {
                failed = { rel, status: 0, text: `could not verify the catbox copy: ${error.message}` };
                break;
            }
        }

        links[rel] = url;
        saveLinks(outFile, links, tracks);
        uploaded += 1;
        console.log(`  uploaded: ${url}`);
        console.log(summary.trim());
        if (i < pending.length - 1) await sleep(PAUSE_BETWEEN_UPLOADS_MS);
    }

    if (failed) {
        saveLinks(outFile, links, tracks);
        console.error("");
        console.error(`Stopped at: ${failed.rel}`);
        console.error(`Catbox answered: ${failed.text}${failed.status ? ` (HTTP ${failed.status})` : ""}`);
        if (/invalid uploader/i.test(failed.text)) {
            console.error("What to do: turn off any VPN or proxy, wait a few minutes, then run the script again.");
            console.error("It continues from the saved link map and skips files that are already uploaded.");
            console.error("If a home connection also gets \"Invalid uploader\" or \"Uploads paused\", the problem is on");
            console.error("catbox's side (datacenter block, rate limit or paused uploads) and only catbox can fix it.");
        } else if (/paused/i.test(failed.text)) {
            console.error("What to do: catbox has paused uploads on their side. Wait, then run the script again.");
            console.error("Files already uploaded stay recorded in the link map.");
        } else {
            console.error("What to do: check your internet connection, then run the script again. It continues from the");
            console.error("saved link map and skips files that are already uploaded.");
        }
        console.error(`${uploaded} file(s) uploaded in this run. Progress is saved in ${outFile}.`);
        return 1;
    }

    console.log("");
    console.log(`Done. All ${tracks.length} WAV files are recorded in ${outFile}.`);
    if (warnCount) console.log(`${warnCount} warning(s) appeared above; check them before using the links.`);
    return 0;
}

main().then(code => {
    process.exitCode = code;
}).catch(error => {
    console.error(`Error: ${error && error.message ? error.message : error}`);
    process.exitCode = 1;
});
