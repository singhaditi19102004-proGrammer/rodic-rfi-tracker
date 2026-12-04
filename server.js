import express from "express";
import Database from "better-sqlite3";
import fs from "fs";
import path from "path";

const app = express();
app.use(express.json());

const dbPath = process.env.DB_PATH || "./rfi.db";
fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
const db = new Database(dbPath);

const LAYERS = ["Embankment", "Subgrade", "GSB", "WMM", "DBM", "BC"];

db.exec(`
  CREATE TABLE IF NOT EXISTS rfis (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    rfi_code TEXT NOT NULL,
    package_code TEXT NOT NULL,
    layer TEXT NOT NULL,
    start_m INTEGER NOT NULL,
    end_m INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'Submitted',
    version INTEGER NOT NULL DEFAULT 1,
    notes TEXT DEFAULT '',
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS approved_stretches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    package_code TEXT NOT NULL,
    layer TEXT NOT NULL,
    start_m INTEGER NOT NULL,
    end_m INTEGER NOT NULL,
    rfi_id INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    rfi_id INTEGER,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    old_val TEXT,
    new_val TEXT,
    created_at TEXT NOT NULL
  );
`);

function seedIfEmpty() {
  const count = db.prepare("SELECT COUNT(*) AS c FROM rfis").get().c;
  if (count > 0) return;

  const now = new Date().toISOString();
  const insRfi = db.prepare(`
    INSERT INTO rfis (rfi_code, package_code, layer, start_m, end_m, status, version, notes, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
  `);
  const insApp = db.prepare(`
    INSERT INTO approved_stretches (package_code, layer, start_m, end_m, rfi_id)
    VALUES (?, ?, ?, ?, ?)
  `);
  const insAud = db.prepare(`
    INSERT INTO audit_log (rfi_id, actor, action, old_val, new_val, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  const r1 = insRfi.run("PKG-1/GSB/0001", "PKG-1", "GSB", 10000, 10500, "Approved", "Initial GSB stretch A", now).lastInsertRowid;
  const r2 = insRfi.run("PKG-1/GSB/0002", "PKG-1", "GSB", 10700, 11000, "Approved", "Initial GSB stretch B", now).lastInsertRowid;
  insApp.run("PKG-1", "GSB", 10000, 10500, r1);
  insApp.run("PKG-1", "GSB", 10700, 11000, r2);
  insAud.run(r1, "system", "SEED_APPROVED", null, "GSB 10000-10500", now);
  insAud.run(r2, "system", "SEED_APPROVED", null, "GSB 10700-11000", now);
}

seedIfEmpty();

function mergeIntervals(intervals) {
  if (!intervals.length) return [];
  const sorted = [...intervals].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [[sorted[0][0], sorted[0][1]]];
  for (let i = 1; i < sorted.length; i++) {
    const [s, e] = sorted[i];
    const last = merged[merged.length - 1];
    if (s <= last[1]) {
      last[1] = Math.max(last[1], e);
    } else {
      merged.push([s, e]);
    }
  }
  return merged;
}

function findMissingRanges(startM, endM, approvedIntervals) {
  const merged = mergeIntervals(approvedIntervals);
  const missing = [];
  let cursor = startM;

  for (const [s, e] of merged) {
    if (e <= cursor) continue;
    if (s > cursor) {
      missing.push([cursor, Math.min(s, endM)]);
    }
    cursor = Math.max(cursor, e);
    if (cursor >= endM) break;
  }
  if (cursor < endM) {
    missing.push([cursor, endM]);
  }
  return missing;
}

function fmtChainage(meters) {
  const km = Math.floor(meters / 1000);
  const m = String(meters % 1000).padStart(3, "0");
  return `${km}+${m}`;
}

export function createRfi({ package_code = "PKG-1", layer, start_m, end_m, actor = "contractor_1" }) {
  start_m = Number(start_m);
  end_m = Number(end_m);
  const layerIdx = LAYERS.indexOf(layer);
  if (layerIdx === -1) throw { status: 400, message: "Invalid layer" };
  if (!(start_m >= 0 && end_m > start_m && end_m <= 20000)) {
    throw { status: 400, message: "Chainage must be within 0+000 to 20+000 with end greater than start" };
  }

  // Check overlap with open or approved RFIs on same package + layer
  const existing = db.prepare(`
    SELECT start_m, end_m, status FROM rfis
    WHERE package_code = ? AND layer = ? AND status IN ('Submitted', 'Scheduled', 'Inspected', 'Approved', 'Partly approved')
  `).all(package_code, layer);

  for (const row of existing) {
    if (Math.max(start_m, row.start_m) < Math.min(end_m, row.end_m)) {
      throw {
        status: 409,
        message: `Overlapping RFI exists on ${package_code} ${layer} (${fmtChainage(row.start_m)} to ${fmtChainage(row.end_m)})`
      };
    }
  }

  // Check prerequisite layer below is approved across whole range
  if (layerIdx > 0) {
    const prevLayer = LAYERS[layerIdx - 1];
    const prevApproved = db.prepare(`
      SELECT start_m, end_m FROM approved_stretches WHERE package_code = ? AND layer = ?
    `).all(package_code, prevLayer).map((r) => [r.start_m, r.end_m]);

    const gaps = findMissingRanges(start_m, end_m, prevApproved);
    if (gaps.length > 0) {
      const gapText = gaps.map(([a, b]) => `${fmtChainage(a)} to ${fmtChainage(b)}`).join(", ");
      throw {
        status: 422,
        message: `${prevLayer} not approved on ${gapText}`
      };
    }
  }

  const now = new Date().toISOString();
  const num = String(Math.floor(Math.random() * 9000) + 1000);
  const rfiCode = `${package_code}/${layer}/${num}`;
  const info = db.prepare(`
    INSERT INTO rfis (rfi_code, package_code, layer, start_m, end_m, status, version, notes, updated_at)
    VALUES (?, ?, ?, ?, ?, 'Submitted', 1, '', ?)
  `).run(rfiCode, package_code, layer, start_m, end_m, now);

  db.prepare(`
    INSERT INTO audit_log (rfi_id, actor, action, old_val, new_val, created_at)
    VALUES (?, ?, 'CREATE_RFI', null, ?, ?)
  `).run(info.lastInsertRowid, actor, `${layer} ${start_m}-${end_m}`, now);

  return db.prepare("SELECT * FROM rfis WHERE id = ?").get(info.lastInsertRowid);
}

export function decideRfi({ id, approve_end_m, reject_reason = "", expected_version, actor = "engineer_1" }) {
  const tx = db.transaction(() => {
    const rfi = db.prepare("SELECT * FROM rfis WHERE id = ?").get(id);
    if (!rfi) throw { status: 404, message: "RFI not found" };
    if (expected_version !== undefined && Number(expected_version) !== rfi.version) {
      throw { status: 409, message: "Conflict: another engineer already updated this RFI. Refresh and retry." };
    }
    if (!["Submitted", "Scheduled", "Inspected"].includes(rfi.status)) {
      throw { status: 409, message: `Invalid state transition from ${rfi.status}` };
    }

    const now = new Date().toISOString();
    const approveEnd = approve_end_m === null || approve_end_m === undefined || approve_end_m === ""
      ? rfi.end_m
      : Number(approve_end_m);

    if (approveEnd <= rfi.start_m) {
      db.prepare(`
        UPDATE rfis SET status = 'Rejected', version = version + 1, notes = ?, updated_at = ? WHERE id = ?
      `).run(reject_reason || "Rejected", now, id);
      db.prepare(`
        INSERT INTO audit_log (rfi_id, actor, action, old_val, new_val, created_at)
        VALUES (?, ?, 'REJECT_RFI', ?, 'Rejected', ?)
      `).run(id, actor, rfi.status, now);
      return db.prepare("SELECT * FROM rfis WHERE id = ?").get(id);
    }

    const clampedEnd = Math.min(approveEnd, rfi.end_m);
    db.prepare(`
      INSERT INTO approved_stretches (package_code, layer, start_m, end_m, rfi_id)
      VALUES (?, ?, ?, ?, ?)
    `).run(rfi.package_code, rfi.layer, rfi.start_m, clampedEnd, id);

    if (clampedEnd === rfi.end_m) {
      db.prepare(`
        UPDATE rfis SET status = 'Approved', version = version + 1, updated_at = ? WHERE id = ?
      `).run(now, id);
      db.prepare(`
        INSERT INTO audit_log (rfi_id, actor, action, old_val, new_val, created_at)
        VALUES (?, ?, 'APPROVE_RFI', ?, 'Approved', ?)
      `).run(id, actor, rfi.status, now);
      return { main: db.prepare("SELECT * FROM rfis WHERE id = ?").get(id) };
    }

    // Partial approval: approve [start_m, clampedEnd] and split [clampedEnd, end_m] into a new revision
    db.prepare(`
      UPDATE rfis SET end_m = ?, status = 'Partly approved', version = version + 1, updated_at = ? WHERE id = ?
    `).run(clampedEnd, now, id);

    const revCode = `${rfi.rfi_code}/R${rfi.version}`;
    const revInfo = db.prepare(`
      INSERT INTO rfis (rfi_code, package_code, layer, start_m, end_m, status, version, notes, updated_at)
      VALUES (?, ?, ?, ?, ?, 'Submitted', 1, ?, ?)
    `).run(revCode, rfi.package_code, rfi.layer, clampedEnd, rfi.end_m, `Split remainder: ${reject_reason || "Needs rework"}`, now);

    db.prepare(`
      INSERT INTO audit_log (rfi_id, actor, action, old_val, new_val, created_at)
      VALUES (?, ?, 'PARTIAL_APPROVE_SPLIT', ?, ?, ?)
    `).run(id, actor, `${rfi.start_m}-${rfi.end_m}`, `Approved ${rfi.start_m}-${clampedEnd}, split ${clampedEnd}-${rfi.end_m} -> ${revCode}`, now);

    return {
      main: db.prepare("SELECT * FROM rfis WHERE id = ?").get(id),
      splitRevision: db.prepare("SELECT * FROM rfis WHERE id = ?").get(revInfo.lastInsertRowid)
    };
  });

  return tx();
}

app.get("/api/rfis", (req, res) => {
  const rfis = db.prepare("SELECT * FROM rfis ORDER BY id DESC").all();
  res.json(rfis);
});

app.post("/api/rfis", (req, res) => {
  try {
    const created = createRfi(req.body);
    res.status(201).json(created);
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message || "Bad request" });
  }
});

app.post("/api/rfis/:id/decide", (req, res) => {
  try {
    const result = decideRfi({ id: Number(req.params.id), ...req.body });
    res.json(result);
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message || "Decision failed" });
  }
});

app.get("/api/progress", (req, res) => {
  const pkg = req.query.package || "PKG-1";
  const summary = LAYERS.map((layer) => {
    const rows = db.prepare(`
      SELECT start_m, end_m FROM approved_stretches WHERE package_code = ? AND layer = ?
    `).all(pkg, layer).map((r) => [r.start_m, r.end_m]);
    const merged = mergeIntervals(rows);
    const meters = merged.reduce((acc, [s, e]) => acc + (e - s), 0);
    return {
      layer,
      kmDone: Number((meters / 1000).toFixed(3)),
      approvedIntervals: merged.map(([s, e]) => `${fmtChainage(s)}-${fmtChainage(e)}`)
    };
  });
  res.json({ package: pkg, layers: summary });
});

app.get("/api/audit", (req, res) => {
  const logs = db.prepare("SELECT * FROM audit_log ORDER BY id DESC LIMIT 50").all();
  res.json(logs);
});

app.get("/", (req, res) => {
  res.sendFile(path.resolve("public/index.html"));
});

const port = process.env.PORT || 3000;
if (process.env.NODE_ENV !== "test") {
  app.listen(port, () => console.log(`Server running on http://localhost:${port}`));
}

export default app;