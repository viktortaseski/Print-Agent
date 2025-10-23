const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");

let PRINTER = process.env.PRINTER_QUEUE || "PrinterCMD_ESCPO_POS80_Printer_USB";

function setPrinterQueue(name) {
    if (typeof name === "string" && name.trim()) {
        PRINTER = name.trim();
    }
    return PRINTER;
}
const CHARS_PER_LINE = 48;

// --- ESC/POS shorthands ---
const init = () => Buffer.from([0x1b, 0x40]);            // ESC @
const alignLeft = () => Buffer.from([0x1b, 0x61, 0x00]);  // ESC a 0
const alignCenter = () => Buffer.from([0x1b, 0x61, 0x01]);// ESC a 1
const alignRight = () => Buffer.from([0x1b, 0x61, 0x02]); // ESC a 2
const boldOn = () => Buffer.from([0x1b, 0x45, 0x01]);     // ESC E 1
const boldOff = () => Buffer.from([0x1b, 0x45, 0x00]);    // ESC E 0
const sizeNormal = () => Buffer.from([0x1d, 0x21, 0x00]); // GS ! 0x00
const sizeBig = () => Buffer.from([0x1d, 0x21, 0x11]);    // GS ! 0x11
const feed = (n = 1) => Buffer.from([0x1b, 0x64, n]);     // ESC d n
const cutPartial = () => Buffer.from([0x1d, 0x56, 0x42, 0x00]); // GS V 66 0
const cutFull = () => Buffer.from([0x1d, 0x56, 0x00]);    // GS V 0

const rule = (char = "-") => Buffer.from((char.repeat(CHARS_PER_LINE) + "\n"), "ascii");
const line = (txt = "") => Buffer.from((String(txt).slice(0, CHARS_PER_LINE) + "\n"), "ascii");

function wrapText(text, width) {
    const words = String(text || "").split(/\s+/);
    const lines = [];
    let cur = "";
    for (const w of words) {
        const trial = cur ? cur + " " + w : w;
        if (trial.length > width) {
            if (cur) lines.push(cur);
            if (w.length > width) { lines.push(w.slice(0, width)); cur = w.slice(width); }
            else cur = w;
        } else cur = trial;
    }
    if (cur) lines.push(cur);
    return lines;
}

function justify(left, right) {
    const L = String(left ?? "");
    const R = String(right ?? "");
    const spaces = CHARS_PER_LINE - L.length - R.length;
    if (spaces >= 1) return line(L + " ".repeat(spaces) + R);

    const out = [];
    const wrapped = wrapText(L, CHARS_PER_LINE);
    wrapped.forEach((w, i) => {
        if (i === wrapped.length - 1) {
            const s2 = CHARS_PER_LINE - w.length - R.length;
            if (s2 >= 1) out.push(line(w + " ".repeat(s2) + R));
            else { out.push(line(w)); out.push(line(R.padStart(CHARS_PER_LINE))); }
        } else out.push(line(w));
    });
    return Buffer.concat(out);
}

function itemLineWithNote(qty, name, note) {
    const q = `${Math.max(1, Number(qty) || 0)}x`;
    let nameWidth = CHARS_PER_LINE - q.length - 1; // "Qx " prefix
    if (nameWidth < 10) nameWidth = 10;

    const out = [];

    // Item name (can wrap)
    out.push(sizeNormal(), boldOff(), alignLeft());
    const parts = wrapText(String(name || "Item"), nameWidth);
    parts.forEach((part, i) => {
        if (i === 0) out.push(line(`${q} ${part}`));
        else out.push(line(`   ${part}`));
    });

    // Note or blank line under the item
    const noteText = String(note || "").trim();
    if (noteText.length > 0) {
        const indent = "   "; // simulate a "tab" with spaces (more reliable on ESC/POS)
        const noteWidth = CHARS_PER_LINE - indent.length;
        const nlines = wrapText(noteText, noteWidth);
        nlines.forEach(nl => out.push(line(indent + nl)));
    } else {
        out.push(line("")); // single blank line when no note
    }

    return Buffer.concat(out);
}

function buildReceipt(payload = {}) {
    const {
        headerTitle = process.env.RECEIPT_NAME || "SELFSERV",
        phone,
        address,
        taxId,
        restaurant = {},
        orderId,
        createdAtISO,
        tableName,
        cashier = "SelfServ",
        items = [],
        payment = "PAYMENT DUE",
        cut = "full",
    } = payload;

    const restaurantName =
        restaurant.name ||
        restaurant.restaurantName ||
        payload.restaurantName ||
        headerTitle;

    const phoneLine =
        restaurant.phone ||
        restaurant.phone_number ||
        payload.restaurantPhone ||
        phone ||
        process.env.RECEIPT_PHONE ||
        "";

    const addressLine =
        restaurant.address ||
        restaurant.address_line ||
        payload.restaurantAddress ||
        address ||
        process.env.RECEIPT_ADDRESS ||
        "";

    const taxIdLine =
        restaurant.tax_id ||
        restaurant.taxId ||
        payload.restaurantTaxId ||
        taxId ||
        process.env.RECEIPT_TAX_ID ||
        "";

    const nowStr = createdAtISO ? new Date(createdAtISO).toLocaleString() : new Date().toLocaleString();

    const buf = [];

    // 1) RESET
    buf.push(init());

    // 2) HEADER
    buf.push(alignCenter(), boldOn(), sizeBig(), line(headerTitle || "SELFSERV"));
    buf.push(sizeNormal(), boldOff());
    if (restaurantName && restaurantName !== headerTitle) {
        buf.push(boldOn(), line(restaurantName), boldOff());
    }
    if (phoneLine) buf.push(line(`Phone: ${phoneLine}`));
    if (addressLine) buf.push(line(addressLine));
    if (taxIdLine) buf.push(line(`Tax ID: ${taxIdLine}`));

    // 3) META
    buf.push(feed(1));
    buf.push(boldOn(), justify(`Order: #${orderId ?? "—"}`, nowStr), boldOff());
    if (tableName) buf.push(justify("Table:", tableName));
    buf.push(justify("Cashier:", cashier));
    buf.push(rule("-"));

    // 4) ITEMS (each prints its own note/blank below)
    buf.push(alignLeft(), sizeNormal(), boldOff());
    items.forEach(it => buf.push(itemLineWithNote(it.quantity, it.name, it.note)));

    // 5) PAYMENT (no order-level note section anymore)
    buf.push(rule("-"));
    buf.push(justify("Payment", payment));

    // 6) FOOTER + CUT
    buf.push(feed(1));
    buf.push(alignCenter(), boldOn(), line("Thank you for your order!"), boldOff());
    buf.push(line("Keep this receipt for your records."));
    buf.push(feed(10));
    buf.push(cut === "partial" ? cutPartial() : cutFull());

    return Buffer.concat(buf);
}

function sendRawToPrinter(raw) {
    return new Promise((resolve, reject) => {
        if (process.env.DEBUG_SAVE_RAW === "1") {
            try { fs.writeFileSync("last-receipt.bin", raw); } catch { }
        }

        const tmpDir = os.tmpdir();
        const fname = `escpos-${Date.now()}-${Math.random().toString(36).slice(2)}.bin`;
        const fpath = path.join(tmpDir, fname);

        try { fs.writeFileSync(fpath, raw); } catch (e) { return reject(e); }

        const lp = spawn("lp", ["-d", PRINTER, "-o", "raw", fpath]);

        let stdout = "", stderr = "";
        lp.stdout?.on("data", d => (stdout += d.toString()));
        lp.stderr?.on("data", d => (stderr += d.toString()));
        lp.on("error", err => { try { fs.unlinkSync(fpath); } catch { } reject(err); });
        lp.on("close", code => {
            try { fs.unlinkSync(fpath); } catch { }
            if (code === 0) {
                const m = stdout.match(/request id is\s+([^\s]+)/i);
                console.log(`[agent] CUPS: ${m ? m[1] : stdout.trim() || "ok"}`);
                resolve();
            } else {
                reject(new Error(stderr || stdout || `lp exit ${code}`));
            }
        });
    });
}

async function printReceipt(payload) {
    try { spawn("cupsenable", [PRINTER]); } catch { }
    try { spawn("cupsaccept", [PRINTER]); } catch { }

    const buf = buildReceipt({
        headerTitle: payload.headerTitle,
        phone: payload.phone,
        address: payload.address,
        orderId: payload.orderId,
        tableName: payload.tableName,
        createdAtISO: payload.createdAtISO,
        items: payload.items || [],
        payment: payload.payment || "PAYMENT DUE",
        cut: "full",
    });

    await sendRawToPrinter(buf);
}

async function printBatch(payloads = []) {
    let all = Buffer.alloc(0);
    for (const p of payloads) all = Buffer.concat([all, buildReceipt(p || {})]);
    await sendRawToPrinter(all);
}

module.exports = { printReceipt, buildReceipt, printBatch, setPrinterQueue };
