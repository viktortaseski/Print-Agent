// drain queue quickly, print once per batch
const path = require("path");
require("dotenv").config({
    path: path.resolve(__dirname, ".env"),
    override: true,
});

const { printBatch, setPrinterQueue } = require("./print/receipt");

const RAW_BASE = process.env.API_BASE || "";
const TOKEN = process.env.PRINT_API_TOKEN;
if (!TOKEN) {
    console.error("Missing PRINT_API_TOKEN in .env");
    process.exit(1);
}
if (!RAW_BASE) {
    console.error("Missing API_BASE in .env (needed for initial handshake)");
    process.exit(1);
}

const normalizeBase = (raw) => {
    if (!raw) return "";
    const trimmed = raw.replace(/\/+$/, "");
    return trimmed.endsWith("/api") ? trimmed : `${trimmed}/api`;
};

let API = normalizeBase(RAW_BASE);

// Hard cap to be safe (avoid infinite loops if queue refills)
const BATCH_MAX_COUNT = Number(process.env.BATCH_MAX_COUNT || 200);
const BATCH_IDLE_SLEEP = Number(process.env.BATCH_IDLE_SLEEP || 120);

let WORKER_NAME = process.env.WORKER_NAME || "mac-kitchen-01";
let printerInfo = null;

const authHeaders = { Authorization: `Bearer ${TOKEN}` };
const headersJSON = { "Content-Type": "application/json", ...authHeaders };

function normalizePayload(p) {
    if (!p) return {};
    if (typeof p === "string") { try { return JSON.parse(p); } catch { return {}; } }
    return p;
}

function currentApi(path) {
    return `${API}${path}`;
}

async function fetchPrinterConfig() {
    const r = await fetch(currentApi("/print-jobs/config"), {
        method: "GET",
        headers: authHeaders,
    });
    if (!r.ok) throw new Error(`printer config failed: ${r.status}`);
    const data = await r.json();
    if (!data?.printer) throw new Error("printer config missing");
    if (!data.printer.queueName) throw new Error("printer queue_name missing in config");
    return data.printer;
}

async function claimJob() {
    const r = await fetch(currentApi("/print-jobs/claim"), {
        method: "POST",
        headers: headersJSON,
        body: JSON.stringify({ worker: WORKER_NAME })
    });
    if (!r.ok) throw new Error(`claim failed: ${r.status}`);
    const data = await r.json();
    return data.job || null;
}

async function markDone(id) {
    await fetch(currentApi(`/print-jobs/${id}/done`), {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}` }
    });
}

async function markError(id, msg) {
    await fetch(currentApi(`/print-jobs/${id}/error`), {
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

async function bootstrap() {
    try {
        const config = await fetchPrinterConfig();
        printerInfo = config;

        let activeQueue = null;
        if (config.queueName) {
            activeQueue = setPrinterQueue(config.queueName);
        }

        if (!process.env.WORKER_NAME && config.label) {
            WORKER_NAME = config.label;
        }

        if (config.apiBase && normalizeBase(config.apiBase) !== API) {
            API = normalizeBase(config.apiBase);
            console.log("[agent] updated API base from config:", API);
        }

        console.log(
            `[agent] printer ready: ${config.label || "Printer"} (restaurant ${config.restaurantId || "?"})`
        );
        if (activeQueue) {
            console.log(`[agent] using queue: ${activeQueue}`);
        }

        await loop();
    } catch (err) {
        console.error("[agent] startup failed:", err.message || err);
        process.exit(1);
    }
}

bootstrap();
