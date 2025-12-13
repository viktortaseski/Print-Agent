const path = require("path");
require("dotenv").config({
    path: path.resolve(__dirname, ".env"),
    override: true,
});

const { printBatch, setPrinterQueue } = require("./print/receipt");

const BATCH_MAX_COUNT = Number(process.env.BATCH_MAX_COUNT || 200);
const BATCH_IDLE_SLEEP = Number(process.env.BATCH_IDLE_SLEEP || 120);
const BASE_WORKER_NAME = (process.env.WORKER_NAME || "").trim();
const DEFAULT_API_BASE = process.env.API_BASE || "";

function normalizeBase(raw) {
    if (!raw) return "";
    const trimmed = raw.replace(/\/+$/, "");
    return trimmed.endsWith("/api") ? trimmed : `${trimmed}/api`;
}

function normalizePayload(p) {
    if (!p) return {};
    if (typeof p === "string") {
        try {
            return JSON.parse(p);
        } catch {
            return {};
        }
    }
    return p;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readJsonList(raw) {
    try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [parsed];
    } catch (err) {
        throw new Error(`Failed to parse MULTI_PRINTERS/PRINTERS_JSON: ${err.message}`);
    }
}

function splitList(raw) {
    return raw
        .split(/[;,]/)
        .map((value) => value.trim())
        .filter(Boolean);
}

function createPrinterContext(rawConfig = {}, index = 0) {
    const rawId =
        rawConfig.printerId ??
        rawConfig.id ??
        rawConfig.printer_id ??
        process.env[`PRINTER_${index + 1}_ID`];
    const printerId = Number(rawId);
    if (!Number.isInteger(printerId) || printerId <= 0) {
        throw new Error(`Printer config #${index + 1} is missing a valid printerId`);
    }

    const rawToken =
        rawConfig.token ??
        rawConfig.api_token ??
        rawConfig.apiToken ??
        process.env[`PRINTER_${index + 1}_TOKEN`] ??
        process.env.PRINT_API_TOKEN;
    const token = typeof rawToken === "string" ? rawToken.trim() : rawToken;
    if (!token) {
        throw new Error(`Printer #${printerId} is missing an API token`);
    }

    const baseCandidate =
        rawConfig.apiBase ??
        rawConfig.api_base ??
        DEFAULT_API_BASE ??
        process.env[`PRINTER_${index + 1}_API_BASE`];
    if (!baseCandidate) {
        throw new Error(
            `Printer #${printerId} has no API_BASE configured (set API_BASE or provide apiBase per printer)`
        );
    }
    const api = normalizeBase(String(baseCandidate));

    const workerSource =
        rawConfig.workerName ??
        rawConfig.worker ??
        rawConfig.worker_name ??
        process.env[`PRINTER_${index + 1}_WORKER`] ??
        BASE_WORKER_NAME;

    const queueName =
        rawConfig.queueName ??
        rawConfig.queue_name ??
        process.env[`PRINTER_${index + 1}_QUEUE`] ??
        process.env.PRINTER_QUEUE ??
        null;

    const labelHint =
        rawConfig.label ??
        rawConfig.labelHint ??
        rawConfig.label_hint ??
        process.env[`PRINTER_${index + 1}_LABEL`] ??
        `Printer ${printerId}`;

    const ctx = {
        printerId,
        token,
        api,
        workerName: typeof workerSource === "string" ? workerSource.trim() : "",
        queueName: queueName ? String(queueName).trim() : null,
        label: labelHint ? String(labelHint).trim() : `Printer ${printerId}`,
        authHeaders: { Authorization: `Bearer ${token}` },
        headersJSON: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        printerInfo: null,
    };

    return ctx;
}

function parsePrinterConfigs() {
    const rawJson = process.env.MULTI_PRINTERS || process.env.PRINTERS_JSON;
    const idsList = process.env.PRINTER_IDS;
    const tokensList =
        process.env.PRINTER_TOKENS ||
        process.env.PRINT_API_TOKENS ||
        process.env.PRINTER_API_TOKENS;

    let rawConfigs = [];

    if (rawJson) {
        rawConfigs = readJsonList(rawJson);
    } else if (idsList && tokensList) {
        const ids = splitList(idsList);
        const tokens = splitList(tokensList);
        if (ids.length !== tokens.length) {
            throw new Error("PRINTER_IDS and PRINTER_TOKENS must contain the same number of entries");
        }
        rawConfigs = ids.map((id, idx) => ({
            printerId: Number(id),
            token: tokens[idx],
        }));
    } else if (process.env.PRINT_API_TOKEN || process.env.PRINTER_ID) {
        rawConfigs = [
            {
                printerId: Number(process.env.PRINTER_ID),
                token: process.env.PRINT_API_TOKEN,
            },
        ];
    }

    const contexts = rawConfigs.map((raw, idx) => createPrinterContext(raw, idx));
    if (contexts.length === 0) {
        throw new Error(
            "No printers configured. Provide PRINT_API_TOKEN/PRINTER_ID or MULTI_PRINTERS/PRINTER_IDS + PRINTER_TOKENS"
        );
    }

    const multiple = contexts.length > 1;
    contexts.forEach((ctx) => {
        if (!ctx.workerName) {
            ctx.workerName = multiple ? `printer-${ctx.printerId}` : BASE_WORKER_NAME || `printer-${ctx.printerId}`;
        } else if (multiple) {
            ctx.workerName = `${ctx.workerName}-${ctx.printerId}`;
        }
    });

    return contexts;
}

async function fetchPrinterConfig(ctx) {
    const search = new URLSearchParams({ printerId: String(ctx.printerId) });
    const response = await fetch(`${ctx.api}/print-jobs/config?${search.toString()}`, {
        method: "GET",
        headers: ctx.authHeaders,
    });
    if (!response.ok) {
        throw new Error(`printer ${ctx.printerId} config failed: ${response.status}`);
    }
    const data = await response.json();
    if (!data?.printer) throw new Error(`printer ${ctx.printerId} config missing payload`);
    return data.printer;
}

async function claimJob(ctx) {
    const body = {
        worker: ctx.workerName,
        printerId: ctx.printerId,
    };
    const response = await fetch(`${ctx.api}/print-jobs/claim`, {
        method: "POST",
        headers: ctx.headersJSON,
        body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`printer ${ctx.printerId} claim failed: ${response.status}`);
    const data = await response.json();
    return data.job || null;
}

async function markDone(ctx, id) {
    await fetch(`${ctx.api}/print-jobs/${id}/done`, {
        method: "POST",
        headers: ctx.headersJSON,
        body: JSON.stringify({ printerId: ctx.printerId }),
    });
}

async function markError(ctx, id, msg) {
    await fetch(`${ctx.api}/print-jobs/${id}/error`, {
        method: "POST",
        headers: ctx.headersJSON,
        body: JSON.stringify({
            printerId: ctx.printerId,
            error: String(msg || "").slice(0, 500),
        }),
    });
}

async function preparePrinter(ctx) {
    const config = await fetchPrinterConfig(ctx);
    ctx.printerInfo = config;
    if (config.apiBase) {
        const normalized = normalizeBase(config.apiBase);
        if (normalized && normalized !== ctx.api) {
            ctx.api = normalized;
            console.log(`[agent] printer ${ctx.printerId}: updated API base from config -> ${ctx.api}`);
        }
    }
    if (config.queueName) {
        ctx.queueName = config.queueName;
    }
    if ((!BASE_WORKER_NAME || !BASE_WORKER_NAME.length) && !ctx.workerName && config.label) {
        ctx.workerName = `${config.label}-${ctx.printerId}`.replace(/\s+/g, "-").toLowerCase();
    }
    ctx.label = config.label || ctx.label || `Printer ${ctx.printerId}`;

    console.log(
        `[agent] printer ${ctx.printerId}: ${ctx.label} (restaurant ${config.restaurantId || "?"}) queue=${ctx.queueName || "default"
        }`
    );
}

async function processPrinter(ctx) {
    const batch = [];
    while (batch.length < BATCH_MAX_COUNT) {
        const job = await claimJob(ctx);
        if (!job) break;
        batch.push(job);
    }

    if (batch.length === 0) {
        return false;
    }

    const payloads = batch.map((job) => normalizePayload(job.payload));
    const queue = ctx.queueName || ctx.printerInfo?.queueName || process.env.PRINTER_QUEUE;
    if (queue) {
        setPrinterQueue(queue);
    }

    console.log(
        `[agent] printer ${ctx.printerId}: printing ${payloads.length} job(s) on queue ${queue || "default"}`
    );

    try {
        await printBatch(payloads);
        await Promise.all(batch.map((job) => markDone(ctx, job.id)));
        return true;
    } catch (err) {
        console.error(
            `[agent] printer ${ctx.printerId} batch error:`,
            err && err.message ? err.message : err
        );
        if (batch.length) {
            try {
                await Promise.all(batch.map((job) => markError(ctx, job.id, err.message || String(err))));
            } catch {
                // ignore secondary errors
            }
        }
        await sleep(200);
        return false;
    }
}

async function runAllLoops(contexts) {
    console.log(
        `[agent] started. tracking printers: ${contexts
            .map((ctx) => `${ctx.printerId} (${ctx.workerName})`)
            .join(", ")}`
    );

    for (; ;) {
        let processedAny = false;
        for (const ctx of contexts) {
            const processed = await processPrinter(ctx);
            processedAny = processedAny || processed;
        }
        if (!processedAny) {
            await sleep(BATCH_IDLE_SLEEP);
        }
    }
}

async function bootstrap() {
    try {
        const contexts = parsePrinterConfigs();
        for (const ctx of contexts) {
            await preparePrinter(ctx);
        }
        await runAllLoops(contexts);
    } catch (err) {
        console.error("[agent] startup failed:", err.message || err);
        process.exit(1);
    }
}

bootstrap();
