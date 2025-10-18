// drain queue quickly, print once per batch
const path = require("path");
require("dotenv").config({
    path: path.resolve(__dirname, ".env"),
    override: true,
});

const { printBatch } = require("./print/receipt");

const RAW_BASE = process.env.API_BASE || "";
const TOKEN = process.env.PRINT_API_TOKEN;
if (!RAW_BASE || !TOKEN) {
    console.error("Missing API_BASE or PRINT_API_TOKEN in .env");
    process.exit(1);
}

const BASE = RAW_BASE.replace(/\/+$/, "");
const API = BASE.endsWith("/api") ? BASE : `${BASE}/api`;

// Hard cap to be safe (avoid infinite loops if queue refills)
const BATCH_MAX_COUNT = Number(process.env.BATCH_MAX_COUNT || 200);
const BATCH_IDLE_SLEEP = Number(process.env.BATCH_IDLE_SLEEP || 120);

const WORKER_NAME = process.env.WORKER_NAME || "mac-kitchen-01";
const headersJSON = { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` };

function normalizePayload(p) {
    if (!p) return {};
    if (typeof p === "string") { try { return JSON.parse(p); } catch { return {}; } }
    return p;
}

async function claimJob() {
    const r = await fetch(`${API}/print-jobs/claim`, {
        method: "POST",
        headers: headersJSON,
        body: JSON.stringify({ worker: WORKER_NAME })
    });
    if (!r.ok) throw new Error(`claim failed: ${r.status}`);
    const data = await r.json();
    return data.job || null;
}

async function markDone(id) {
    await fetch(`${API}/print-jobs/${id}/done`, {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}` }
    });
}

async function markError(id, msg) {
    await fetch(`${API}/print-jobs/${id}/error`, {
        method: "POST",
        headers: headersJSON,
        body: JSON.stringify({ error: String(msg || "").slice(0, 500) })
    });
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function loop() {
    console.log("[agent] started. polling:", API);
    for (; ;) {
        let batch = [];
        try {
            // DRAIN MODE: keep claiming until no job or cap reached
            while (batch.length < BATCH_MAX_COUNT) {
                const j = await claimJob();
                if (!j) break;
                batch.push(j);
            }

            if (batch.length === 0) { await sleep(BATCH_IDLE_SLEEP); continue; }

            // print all at once (continuous)
            const payloads = batch.map(j => normalizePayload(j.payload));
            console.log("[agent] printing", payloads.length, "job(s)");
            await printBatch(payloads);

            // mark all done
            await Promise.all(batch.map(j => markDone(j.id)));
            // immediate next cycle
        } catch (e) {
            console.error("[agent] batch error:", e.message || e);
            if (batch.length) {
                try { await Promise.all(batch.map(j => markError(j.id, e.message || String(e)))); } catch { }
            }
            await sleep(200);
        }
    }
}

loop();
