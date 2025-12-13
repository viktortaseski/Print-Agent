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

function groupItemsByCategory(payloadItems = [], payload = {}) {
    const directGroups = Array.isArray(payload.itemsByCategory) ? payload.itemsByCategory : null;
    if (directGroups && directGroups.length) {
        return directGroups
            .map((group) => {
                const items = Array.isArray(group.items) ? group.items : [];
                if (!items.length) return null;
                const label = String(group.category_name || group.category_slug || "Uncategorized").trim() || "Uncategorized";
                return {
                    label,
                    slug: group.category_slug || null,
                    items,
                };
            })
            .filter(Boolean);
    }

    const buckets = new Map();
    for (const item of payloadItems) {
        if (!item) continue;
        const slug = String(item.category_slug || "").trim().toLowerCase();
        const name = String(item.category_name || item.category || item.categorySlug || item.categoryName || "").trim();
        const key = slug || name.toLowerCase() || "uncategorized";
        if (!buckets.has(key)) {
            buckets.set(key, {
                label: name || slug || "Uncategorized",
                items: [],
            });
        }
        buckets.get(key).items.push(item);
    }

    return Array.from(buckets.values()).filter((group) => group.items.length);
}

function firstText(...values) {
    for (const value of values) {
        if (Array.isArray(value)) {
            const nested = firstText(...value);
            if (nested) return nested;
            continue;
        }
        if (typeof value === "string") {
            const trimmed = value.trim();
            if (trimmed) return trimmed;
        }
    }
    return "";
}

function extractPersonName(candidate) {
    if (!candidate) return "";
    if (typeof candidate === "string") return candidate.trim();
    if (typeof candidate === "object") {
        return firstText(
            candidate.username,
            candidate.userName,
            candidate.name,
            candidate.fullName,
            candidate.full_name,
            candidate.displayName,
            candidate.display_name,
            candidate.email
        );
    }
    return "";
}

function resolveOrderActor(payload = {}, fallbackCashier) {
    const roleRaw = firstText(
        payload.createdByRole,
        payload.created_by_role,
        payload.orderSource,
        payload.order_source,
        payload.orderOrigin,
        payload.order_origin,
        payload.source,
        payload.origin
    );
    const normalizedRole = roleRaw ? roleRaw.toLowerCase() : "";

    let waiterName = firstText(
        payload.waiterUsername,
        payload.waiter_username,
        payload.waiter_name,
        payload.waiterLabel,
        payload.waiter_label,
        payload.waiterDisplayName,
        payload.waiter_display_name,
        payload.employeeUsername,
        payload.employee_username,
        payload.employee_name,
        payload.employeeDisplayName,
        payload.employee_display_name
    );

    if (!waiterName) {
        const personCandidates = [
            payload.waiter,
            payload.waiterUser,
            payload.waiter_user,
            payload.createdBy,
            payload.created_by,
            payload.employee,
            payload.assignedWaiter,
            payload.assigned_waiter,
        ];
        for (const person of personCandidates) {
            waiterName = extractPersonName(person);
            if (waiterName) break;
        }
    }

    const customerValueRaw = firstText(
        payload.customerOrderLabel,
        payload.customerOrderText,
        payload.customerLabel,
        payload.customer_label,
        payload.orderLabel,
        payload.order_label,
        payload.customerNote,
        payload.customer_note
    );
    const customerValue = customerValueRaw || "Customer order";

    const truthy = (val) => {
        if (val === true) return true;
        if (typeof val === "string") {
            const normalized = val.trim().toLowerCase();
            return normalized === "true" || normalized === "1" || normalized === "yes";
        }
        return false;
    };

    const isCustomer = [
        normalizedRole === "customer",
        normalizedRole === "qr",
        normalizedRole === "code",
        normalizedRole === "selfserv",
        normalizedRole === "self-serve",
        truthy(payload.customerOrder),
        truthy(payload.isCustomerOrder),
        truthy(payload.viaCustomer),
    ].some(Boolean);

    if (isCustomer) {
        return { label: "Customer", value: customerValue };
    }

    if (
        [
            normalizedRole === "waiter",
            normalizedRole === "staff",
            normalizedRole === "employee",
            normalizedRole === "server",
        ].some(Boolean) || waiterName
    ) {
        return { label: "Waiter", value: waiterName || "—" };
    }

    if (!normalizedRole && !waiterName && (!fallbackCashier || /^selfserv$/i.test(fallbackCashier))) {
        return { label: "Customer", value: customerValue };
    }

    const cashierValue = firstText(fallbackCashier);
    const cashierLabel = firstText(payload.cashierLabel, payload.cashier_label) || "Cashier";
    return { label: cashierLabel, value: cashierValue || "—" };
}

function buildReceipt(payload = {}) {
    const defaultCashier = process.env.RECEIPT_CASHIER || "SelfServ";
    const {
        headerTitle = process.env.RECEIPT_NAME || "SELFSERV",
        phone,
        address,
        taxId,
        restaurant = {},
        orderId,
        createdAtISO,
        tableName,
        cashier = defaultCashier,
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
    buf.push(feed(2));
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
    const actor = resolveOrderActor(payload, cashier);
    const metaLabel = actor.label || "Cashier";
    const metaValue = actor.value || cashier || "—";
    buf.push(justify(`${metaLabel}:`, metaValue));
    buf.push(rule("-"));

    // 4) ITEMS (each prints its own note/blank below)
    buf.push(alignLeft(), sizeNormal(), boldOff());
    const groupedItems = groupItemsByCategory(items, payload);
    if (groupedItems.length) {
        groupedItems.forEach((group, idx) => {
            const label = String(group.label || "").trim() || "Uncategorized";
            buf.push(boldOn(), line(label.toUpperCase()), boldOff());
            group.items.forEach(it => {
                buf.push(itemLineWithNote(it.quantity, it.name, it.note));
            });
            if (idx !== groupedItems.length - 1) buf.push(line(""));
        });
    } else {
        items.forEach(it => buf.push(itemLineWithNote(it.quantity, it.name, it.note)));
    }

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

    const source = payload && typeof payload === "object" ? payload : {};
    const buf = buildReceipt({ ...source, cut: source.cut ?? "full" });

    await sendRawToPrinter(buf);
}

async function printBatch(payloads = []) {
    if (!Array.isArray(payloads) || payloads.length === 0) return;
    const buffers = payloads.map((payload) => buildReceipt(payload || {}));
    const merged = buffers.length === 1 ? buffers[0] : Buffer.concat(buffers);
    await sendRawToPrinter(merged);
}

module.exports = { printReceipt, buildReceipt, printBatch, setPrinterQueue };
