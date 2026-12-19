const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Device-Id, X-Client-Key, X-Inv-Admin-Pass, X-Admin-Token, X-Admin-Session, X-Pc-Hw-Code, X-Pc-Hw-Secret, X-Sync-Upload-Key",
  "Access-Control-Expose-Headers": "ETag, X-Inventory-Seq",
};

async function ghFetch(env, path, accept = "application/vnd.github.raw") {
  const url = `https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/${path}?t=${Date.now()}`;
  return fetch(url, {
    headers: {
      "Authorization": `Bearer ${env.GITHUB_TOKEN}`,
      "Accept": accept,
      "User-Agent": "TransferApp-iPhone-Worker"
    }
  });
}

async function ghPutFile(env, path, base64Content, message) {
  const metaRes = await ghFetch(env, path, "application/vnd.github+json");
  let sha = "";
  if (metaRes.ok) {
    const meta = await metaRes.json();
    sha = meta.sha || "";
  }
  return fetch(`https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/${path}`, {
    method: "PUT",
    headers: {
      "Authorization": `Bearer ${env.GITHUB_TOKEN}`,
      "Accept": "application/vnd.github+json",
      "Content-Type": "application/json; charset=utf-8",
      "User-Agent": "TransferApp-iPhone-Worker"
    },
    body: JSON.stringify({
      message,
      content: base64Content,
      ...(sha ? { sha } : {})
    })
  });
}

function toBase64Utf8(str) {
  const newBytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < newBytes.length; i++) bin += String.fromCharCode(newBytes[i]);
  return btoa(bin);
}

async function ghDeleteFile(env, path, message) {
  const metaRes = await ghFetch(env, path, "application/vnd.github+json");
  if (metaRes.status === 404) return { ok: true, status: 404 };
  if (!metaRes.ok) return { ok: false, status: metaRes.status };
  const meta = await metaRes.json().catch(() => ({}));
  const sha = meta.sha || "";
  if (!sha) return { ok: true, status: 200 };
  const delRes = await fetch(`https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/${path}`, {
    method: "DELETE",
    headers: {
      "Authorization": `Bearer ${env.GITHUB_TOKEN}`,
      "Accept": "application/vnd.github+json",
      "Content-Type": "application/json; charset=utf-8",
      "User-Agent": "TransferApp-iPhone-Worker"
    },
    body: JSON.stringify({ message, sha })
  });
  return { ok: delRes.ok || delRes.status === 404, status: delRes.status };
}

function bytesToBase64(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function gunzipToJson(bufOrBytes) {
  const ds = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  await writer.write(bufOrBytes);
  await writer.close();
  const txt = await new Response(ds.readable).text();
  return JSON.parse(txt);
}

async function gzipJsonToBase64(obj) {
  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter();
  await writer.write(new TextEncoder().encode(JSON.stringify(obj)));
  await writer.close();
  const buf = await new Response(cs.readable).arrayBuffer();
  return bytesToBase64(new Uint8Array(buf));
}

function hasR2(env) {
  return !!(env && env.R2);
}

async function r2OrGhGetBuffer(env, key) {
  if (hasR2(env)) {
    try {
      const obj = await env.R2.get(key);
      if (obj) return { ok: true, buffer: await obj.arrayBuffer(), source: "r2" };
    } catch (_) {}
  }
  const ghRes = await ghFetch(env, key);
  if (ghRes.ok) {
    return { ok: true, buffer: await ghRes.arrayBuffer(), source: "gh" };
  }
  return { ok: false, status: ghRes.status || 404 };
}

async function putStorageBytes(env, key, bytesOrText, base64ForGh, ghCommitMsg, contentType = "application/octet-stream") {
  if (hasR2(env)) {
    await env.R2.put(key, bytesOrText, { httpMetadata: { contentType } });
    return { ok: true, source: "r2" };
  }
  return await ghPutFile(env, key, base64ForGh, ghCommitMsg);
}

async function deleteStorageKey(env, key, ghCommitMsg) {
  const tasks = [];
  if (hasR2(env)) {
    tasks.push(env.R2.delete(key).catch(() => {}));
  }
  tasks.push(ghDeleteFile(env, key, ghCommitMsg).catch(() => ({ ok: false })));
  await Promise.all(tasks);
  return { ok: true };
}

async function fetchInventoryHistory(env) {
  if (hasR2(env)) {
    try {
      const obj = await env.R2.get("inventory_history.json");
      if (obj) {
        const arr = await obj.json();
        if (Array.isArray(arr)) return arr;
      }
    } catch (_) {}
  }
  const res = await ghFetch(env, "inventory_history.json");
  if (!res.ok) return [];
  try {
    const arr = await res.json();
    return Array.isArray(arr) ? arr : [];
  } catch (_) {
    return [];
  }
}

async function mergeBatchesToGzipBase64(env, batches, preloadedMap = {}) {
  const ordered = [...batches].sort((a, b) => (a.uploadedAt || 0) - (b.uploadedAt || 0));
  const fetched = await Promise.all(ordered.map(async (b) => {
    if (preloadedMap[b.id]) return preloadedMap[b.id];
    if (!b.fileName) return [];
    const res = await r2OrGhGetBuffer(env, b.fileName);
    if (!res.ok) return [];
    try {
      if (b.fileName.endsWith(".json.gz")) {
        const arr = await gunzipToJson(new Uint8Array(res.buffer));
        return Array.isArray(arr) ? arr : [];
      }
      const txt = new TextDecoder().decode(res.buffer);
      const arr = JSON.parse(txt);
      return Array.isArray(arr) ? arr : [];
    } catch (_) {
      return [];
    }
  }));
  const mergedMap = new Map();
  for (const rows of fetched) {
    for (const r of rows) {
      if (!Array.isArray(r)) continue;
      const mod = String(r[1] || "").trim().toLowerCase();
      const bar = String(r[0] || "").trim();
      const key = mod || bar;
      if (key) mergedMap.set(key, r);
    }
  }
  const mergedList = Array.from(mergedMap.values());
  const gzB64 = await gzipJsonToBase64(mergedList);
  return { gzB64, count: mergedList.length };
}


const DELTA_MANIFEST_KEY = "_system/inventory_deltas.json";
const MAX_DELTA_CHUNKS = 10;
const DELTA_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

async function readDeltaManifest(env) {
  if (!hasR2(env)) return { latestSeq: 0, minSeq: 0, baseSeq: 0, chunks: [] };
  try {
    const obj = await env.R2.get(DELTA_MANIFEST_KEY);
    if (!obj) return { latestSeq: 0, minSeq: 0, baseSeq: 0, chunks: [] };
    const data = await obj.json();
    const chunks = Array.isArray(data?.chunks) ? data.chunks : [];
    return {
      latestSeq: Number(data?.latestSeq || 0),
      minSeq: Number(data?.minSeq || 0),
      baseSeq: Number(data?.baseSeq || 0),
      chunks
    };
  } catch (_) {
    return { latestSeq: 0, minSeq: 0, baseSeq: 0, chunks: [] };
  }
}

async function writeDeltaManifest(env, manifest) {
  if (!hasR2(env)) return false;
  await env.R2.put(DELTA_MANIFEST_KEY, JSON.stringify(manifest), {
    httpMetadata: { contentType: "application/json; charset=utf-8" }
  });
  return true;
}

async function resetDeltaManifest(env, seq) {
  if (!hasR2(env)) return;
  const old = await readDeltaManifest(env);
  for (const c of (old.chunks || [])) {
    if (c && c.fileName) await env.R2.delete(c.fileName).catch(() => {});
  }
  await writeDeltaManifest(env, { latestSeq: seq, minSeq: seq, baseSeq: seq, chunks: [] });
}

async function readDeletedItems(env) {
  if (!hasR2(env)) return [];
  try {
    const obj = await env.R2.get("_system/deleted_items.json");
    if (obj) {
      const arr = await obj.json();
      if (Array.isArray(arr)) return arr;
    }
    const manifest = await readDeltaManifest(env);
    const chunks = (manifest.chunks || []).slice().sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0));
    if (!chunks.length) return [];
    const activeMap = new Map();
    for (const c of chunks.slice(-30)) {
      try {
        const cObj = await env.R2.get(c.fileName);
        if (!cObj) continue;
        const rows = await gunzipToJson(new Uint8Array(await cObj.arrayBuffer()));
        if (!Array.isArray(rows)) continue;
        for (const r of rows) {
          if (!Array.isArray(r)) continue;
          if (r[0] === "__DELETE__") {
            const rec = { itemNumber: String(r[1] || "").trim(), targetBarcode: String(r[2] || "").trim(), deleteMode: String(r[3] || "item").trim(), ts: Number(c.ts || Date.now()) };
            const k = `${rec.itemNumber.toLowerCase()}|${rec.targetBarcode.toLowerCase()}|${rec.deleteMode}`;
            activeMap.set(k, rec);
          } else {
            const itemNo = String(r[1] || "").trim().toLowerCase();
            const bcs = String(r[0] || "").split(/[,;\s]+/).map(x => x.trim().toLowerCase()).filter(Boolean);
            for (const [k, d] of Array.from(activeMap.entries())) {
              const di = String(d.itemNumber || "").trim().toLowerCase();
              const db = String(d.targetBarcode || "").trim().toLowerCase();
              if (d.deleteMode === "barcode") {
                if (db && bcs.includes(db)) activeMap.delete(k);
              } else if (di && itemNo && di === itemNo) {
                activeMap.delete(k);
              }
            }
          }
        }
      } catch (_) {}
    }
    const found = Array.from(activeMap.values());
    await writeDeletedItems(env, found);
    return found;
  } catch (_) {
    return [];
  }
}

async function writeDeletedItems(env, list) {
  if (!hasR2(env)) return;
  try {
    await env.R2.put("_system/deleted_items.json", JSON.stringify(Array.isArray(list) ? list : []), {
      httpMetadata: { contentType: "application/json; charset=utf-8" }
    });
  } catch (_) {}
}

async function clearDeletedItemsForRows(env, rows) {
  if (!hasR2(env) || !Array.isArray(rows) || rows.length === 0) return;
  const cur = await readDeletedItems(env);
  if (!cur.length) return;
  const uploadedItems = new Set();
  const uploadedBarcodes = new Set();
  for (const r of rows) {
    const norm = normalizeDeltaRow(r);
    if (!Array.isArray(norm) || norm[0] === "__DELETE__") continue;
    const itemNo = String(norm[1] || "").trim().toLowerCase();
    if (itemNo) uploadedItems.add(itemNo);
    String(norm[0] || "").split(/[,;\s]+/).forEach(b => {
      const bl = b.trim().toLowerCase();
      if (bl) uploadedBarcodes.add(bl);
    });
  }
  if (!uploadedItems.size && !uploadedBarcodes.size) return;
  const kept = cur.filter(d => {
    const di = String(d.itemNumber || "").trim().toLowerCase();
    const db = String(d.targetBarcode || "").trim().toLowerCase();
    const dm = String(d.deleteMode || "item").trim();
    if (dm === "barcode") return !(db && uploadedBarcodes.has(db));
    if (di) return !uploadedItems.has(di);
    if (db && uploadedBarcodes.has(db)) return false;
    return true;
  });
  if (kept.length !== cur.length) {
    await writeDeletedItems(env, kept);
  }
}

function normalizeDeltaRow(r) {
  if (Array.isArray(r)) return r;
  if (!r || typeof r !== "object") return null;
  const branches = Array.isArray(r.branches)
    ? r.branches.map(b => Array.isArray(b) ? b : [String(b?.branchName || b?.name || ""), String(b?.balance ?? "0"), String(b?.received ?? "")])
    : [];
  return [
    String(r.barcode || "").trim(),
    String(r.itemNumber || "").trim(),
    String(r.name || "").trim(),
    String(r.supplier || "").trim(),
    String(r.unit || "").trim(),
    String(r.packSize || r.pack || "").trim(),
    String(r.cost ?? "").trim(),
    String(r.sellingPrice ?? r.price ?? "").trim(),
    String(r.totalBalance ?? r.balance ?? "").trim(),
    String(r.totalReceived ?? r.received ?? "").trim(),
    String(r.lastPurchaseDate || r.lastBuy || "").trim(),
    String(r.lastSaleDate || r.lastSale || "").trim(),
    branches,
    String(r.supplierCode || "").trim()
  ];
}

async function appendDeltaChunk(env, rawRows, label = "تحديث تفاضلي") {
  if (!hasR2(env) || !Array.isArray(rawRows) || rawRows.length === 0) return 0;
  const rows = rawRows.map(normalizeDeltaRow).filter(r => Array.isArray(r) && (String(r[1] || "").trim() || String(r[0] || "").trim()));
  if (!rows.length) return 0;
  const manifest = await readDeltaManifest(env);
  const now = Date.now();
  const seq = Math.max(now, (manifest.latestSeq || 0) + 1);
  const fileName = `inventory_deltas/delta_${seq}.json.gz`;
  const gzB64 = await gzipJsonToBase64(rows);
  await env.R2.put(fileName, base64ToBytes(gzB64), {
    httpMetadata: { contentType: "application/gzip" }
  });
  const cutoff = now - DELTA_RETENTION_MS;
  const kept = [];
  const toDelete = [];
  for (const c of (manifest.chunks || [])) {
    if (Number(c.ts || 0) >= cutoff) kept.push(c);
    else if (c.fileName) toDelete.push(c.fileName);
  }
  kept.push({ seq, ts: now, count: rows.length, fileName, label });
  while (kept.length > MAX_DELTA_CHUNKS) {
    const removed = kept.shift();
    if (removed?.fileName) toDelete.push(removed.fileName);
  }
  for (const fn of toDelete) {
    await env.R2.delete(fn).catch(() => {});
  }
  const minSeq = kept.length > 0 ? Math.max(manifest.minSeq || 0, kept[0].seq - 1) : seq;
  const baseSeq = Number(manifest.baseSeq || 0);
  await writeDeltaManifest(env, { latestSeq: seq, minSeq, baseSeq, chunks: kept });
  return seq;
}

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

function pruneOlderThan7Days(list) {
  if (!Array.isArray(list)) return [];
  const cutoff = Date.now() - SEVEN_DAYS_MS;
  return list.filter(x => {
    const ts = Number(x && (x.createdAt || x.updatedAt || 0));
    return !ts || ts >= cutoff;
  });
}

async function readTransferSheetsList(env, normId) {
  if (!env.LOCKS) return [];
  const raw = await env.LOCKS.get(`ts_${normId}`);
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return pruneOlderThan7Days(arr);
  } catch (_) {
    return [];
  }
}

async function writeTransferSheetsList(env, normId, list) {
  if (!env.LOCKS) return false;
  const pruned = pruneOlderThan7Days(list);
  if (!pruned.length) {
    await env.LOCKS.delete(`ts_${normId}`);
  } else {
    await env.LOCKS.put(`ts_${normId}`, JSON.stringify(pruned), { expirationTtl: 7 * 24 * 60 * 60 });
  }
  return true;
}

async function ensureVouchersMigratedToR2(env) {
  if (!hasR2(env)) return;
  try {
    const flag = await env.R2.get("_system/vouchers_migrated_v1.json");
    if (flag) return;
    const ghRes = await ghFetch(env, "branch_vouchers.json");
    if (ghRes.ok) {
      const parsed = await ghRes.json().catch(() => []);
      if (Array.isArray(parsed) && parsed.length > 0) {
        const prunedAll = parsed;
        const byDev = new Map();
        for (const v of prunedAll) {
          const d = String(v?.deviceId || "LEGACY").trim().toUpperCase() || "LEGACY";
          if (!byDev.has(d)) byDev.set(d, []);
          byDev.get(d).push(v);
        }
        await Promise.all(
          Array.from(byDev.entries()).map(([d, items]) =>
            env.R2.put(`vouchers/${d}.json`, JSON.stringify(items), {
              httpMetadata: { contentType: "application/json; charset=utf-8" }
            })
          )
        );
      }
    }
    await env.R2.put("_system/vouchers_migrated_v1.json", JSON.stringify({ migratedAt: Date.now() }), {
      httpMetadata: { contentType: "application/json; charset=utf-8" }
    });
  } catch (_) {}
}

async function readDeviceVouchersR2(env, devId) {
  await ensureVouchersMigratedToR2(env);
  const normId = String(devId || "").trim().toUpperCase();
  const obj = await env.R2.get(`vouchers/${normId}.json`);
  if (!obj) return [];
  try {
    const parsed = await obj.json();
    const raw = Array.isArray(parsed) ? parsed : [];
    return raw;
  } catch (_) {
    return [];
  }
}

async function writeDeviceVouchersR2(env, devId, items) {
  const normId = String(devId || "").trim().toUpperCase();
  const pruned = Array.isArray(items) ? items : [];
  if (pruned.length === 0) {
    await env.R2.delete(`vouchers/${normId}.json`).catch(() => {});
  } else {
    await env.R2.put(`vouchers/${normId}.json`, JSON.stringify(pruned), {
      httpMetadata: { contentType: "application/json; charset=utf-8" }
    });
  }
  return pruned;
}

async function readAllVouchersR2(env) {
  await ensureVouchersMigratedToR2(env);
  const all = [];
  let cursor = undefined;
  do {
    const listed = await env.R2.list({ prefix: "vouchers/", cursor });
    const objs = Array.isArray(listed?.objects) ? listed.objects : [];
    const contents = await Promise.all(
      objs.map(async (o) => {
        try {
          const item = await env.R2.get(o.key);
          if (!item) return [];
          const arr = await item.json();
          return Array.isArray(arr) ? arr : [];
        } catch (_) {
          return [];
        }
      })
    );
    for (const arr of contents) all.push(...arr);
    cursor = listed?.truncated ? listed.cursor : undefined;
  } while (cursor);
  return all.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
}

async function readQuickPrintList(env, normId) {
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  if (hasR2(env)) {
    try {
      const obj = await env.R2.get(`qp/${normId}.json`);
      if (obj) {
        const arr = await obj.json();
        return Array.isArray(arr) ? arr.filter(x => Number(x && x.createdAt ? x.createdAt : Date.now()) >= cutoff) : [];
      }
    } catch (_) {}
  }
  if (env.LOCKS) {
    const raw = await env.LOCKS.get(`qp_${normId}`);
    if (!raw) return [];
    try {
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr.filter(x => Number(x && x.createdAt ? x.createdAt : Date.now()) >= cutoff) : [];
    } catch (_) {
      return [];
    }
  }
  const res = await ghFetch(env, "quick_print_queue.json");
  if (!res.ok) return [];
  try {
    const all = await res.json();
    return Array.isArray(all) ? all.filter(x => (x.deviceId || "").trim().toUpperCase() === normId && Number(x && x.createdAt ? x.createdAt : Date.now()) >= cutoff) : [];
  } catch (_) {
    return [];
  }
}

async function writeQuickPrintList(env, normId, deviceList, msg) {
  if (hasR2(env)) {
    if (!deviceList.length) {
      await env.R2.delete(`qp/${normId}.json`).catch(() => {});
    } else {
      await env.R2.put(`qp/${normId}.json`, JSON.stringify(deviceList), { httpMetadata: { contentType: "application/json" } });
    }
    return true;
  }
  if (env.LOCKS) {
    if (!deviceList.length) {
      await env.LOCKS.delete(`qp_${normId}`);
    } else {
      await env.LOCKS.put(`qp_${normId}`, JSON.stringify(deviceList), { expirationTtl: 7 * 24 * 60 * 60 });
    }
    return true;
  }
  const res = await ghFetch(env, "quick_print_queue.json");
  let all = [];
  if (res.ok) {
    try {
      const parsed = await res.json();
      if (Array.isArray(parsed)) all = parsed;
    } catch (_) {}
  }
  const others = all.filter(x => (x.deviceId || "").trim().toUpperCase() !== normId);
  const merged = [...deviceList, ...others];
  const putRes = await ghPutFile(env, "quick_print_queue.json", toBase64Utf8(JSON.stringify(merged)), msg);
  return putRes.ok;
}

async function verifyDevice(env, deviceId, clientKey) {
  if (!deviceId) return { ok: false, reason: "كود الموظف مطلوب" };
  const normId = deviceId.trim().toUpperCase();
  const res = await ghFetch(env, "devices.json");
  if (!res.ok) return { ok: false, reason: "تعذر التحقق من الصلاحيات" };
  const devices = await res.json();
  const found = Array.isArray(devices)
    ? devices.find(d => (d.deviceId || "").trim().toUpperCase() === normId)
    : null;
  if (!found) return { ok: false, reason: "كود الموظف غير مفعّل — تواصل مع الإدارة" };
  if (found.isFrozen) return { ok: false, reason: "تم إيقاف صلاحية هذا الحساب من الإدارة" };

  if (env.LOCKS && clientKey !== "android_app") {
    if (!clientKey) return { ok: false, reason: "معرّف الجلسة مطلوب" };
    const savedKey = await env.LOCKS.get(normId);
    if (!savedKey) {
      await env.LOCKS.put(normId, clientKey);
    } else if (savedKey !== clientKey) {
      return { ok: false, reason: "هذا الكود مرتبط بجهاز آخر — تواصل مع الإدارة" };
    }
  }
  return { ok: true, device: found };
}


async function sha256Hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("");
}

async function hmacSign(secret, payload) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, "0")).join("");
}

function getAdminSigningSecret(env) {
  return String(env.ADMIN_SECRET || env.GITHUB_TOKEN || "transfer-admin-fallback-key");
}

async function readActivePcSessions(env) {
  let list = [];
  let loaded = false;
  if (env.R2) {
    try {
      const obj = await env.R2.get("_system/pc_sessions_active.json");
      if (obj) {
        const parsed = JSON.parse(await obj.text());
        if (Array.isArray(parsed)) { list = parsed; loaded = true; }
      } else {
        loaded = true;
      }
    } catch (_) {}
  }
  if (!loaded && env.LOCKS) {
    try {
      const idxRaw = await env.LOCKS.get("pc_sessions_index");
      if (idxRaw) {
        const parsed = JSON.parse(idxRaw);
        if (Array.isArray(parsed)) list = parsed;
      }
    } catch (_) {}
  }
  const now = Date.now();
  return list.filter(x => x && x.sid && Number(x.exp || 0) > now);
}

async function writeActivePcSessions(env, list) {
  const clean = (Array.isArray(list) ? list : []).filter(x => x && x.sid && Number(x.exp || 0) > Date.now()).slice(-30);
  const raw = JSON.stringify(clean);
  if (env.R2) {
    try { await env.R2.put("_system/pc_sessions_active.json", raw, { httpMetadata: { contentType: "application/json" } }); } catch (_) {}
  }
  if (env.LOCKS) {
    try { await env.LOCKS.put("pc_sessions_index", raw, { expirationTtl: 86400 }); } catch (_) {}
  }
  return clean;
}

async function revokeAccountPcSessions(env, role, ownerId, targetSid = "") {
  const list = await readActivePcSessions(env);
  const safeRole = role === "accountant" ? "accountant" : "admin";
  const safeOwner = String(ownerId || "").trim().toUpperCase();
  const cleanSid = String(targetSid || "").trim();
  const kept = [];
  for (const item of list) {
    const matchSid = cleanSid && item.sid === cleanSid;
    const matchAcct = !cleanSid && (safeRole === "admin"
      ? (item.role === "admin")
      : (item.role === "accountant" && String(item.ownerId || "").toUpperCase() === safeOwner));
    if (matchSid || matchAcct) {
      if (env.LOCKS) {
        try { await env.LOCKS.delete(`pc_sess_${item.sid}`); } catch (_) {}
      }
    } else {
      kept.push(item);
    }
  }
  if (cleanSid && env.LOCKS) {
    try { await env.LOCKS.delete(`pc_sess_${cleanSid}`); } catch (_) {}
  }
  await writeActivePcSessions(env, kept);
}

const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;

function generateCryptoOtp(digits = 7) {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  const min = Math.pow(10, digits - 1);
  const span = Math.pow(10, digits) - min;
  return String(min + (arr[0] % span));
}

async function readAppMail(env) {
  let list = [];
  if (env.R2) {
    try {
      const obj = await env.R2.get("_system/app_mail.json");
      if (obj) {
        const parsed = JSON.parse(await obj.text());
        if (Array.isArray(parsed)) list = parsed;
      }
    } catch (_) {}
  }
  const now = Date.now();
  const cutoff = now - ONE_WEEK_MS;
  const fresh = list.filter(x => {
    if (!x || !x.id) return false;
    const created = Number(x.createdAt || 0);
    if (created && created < cutoff) return false;
    if (x.exp && Number(x.exp) <= now) return false;
    return true;
  });
  // Auto-prune expired or >7-day messages from R2 to save cloud storage
  if (fresh.length !== list.length && env.R2) {
    try {
      await env.R2.put("_system/app_mail.json", JSON.stringify(fresh.slice(-100)), {
        httpMetadata: { contentType: "application/json; charset=utf-8" }
      });
    } catch (_) {}
  }
  return fresh;
}

async function pushAppMail(env, item) {
  const list = await readAppMail(env);
  const now = Date.now();
  const maxExp = now + ONE_WEEK_MS;
  const reqExp = Number(item.exp || maxExp);
  const entry = {
    id: (crypto.randomUUID ? crypto.randomUUID() : (now.toString(36) + Math.random().toString(36).slice(2, 8))).replace(/[^a-zA-Z0-9_-]/g, ""),
    target: String(item.target || "ALL").trim().toUpperCase(),
    type: item.type || "note",
    title: String(item.title || "إشعار").slice(0, 120),
    otp: item.otp ? String(item.otp) : "",
    body: String(item.body || "").slice(0, 1000),
    sender: String(item.sender || "المشرف الرئيسي").slice(0, 80),
    createdAt: now,
    exp: Math.min(reqExp, maxExp),
    ...(item.fileId ? { fileId: String(item.fileId) } : {}),
    ...(item.fileName ? { fileName: String(item.fileName) } : {}),
    ...(item.fileSize ? { fileSize: Number(item.fileSize) } : {}),
    ...(item.expiresAt ? { expiresAt: Number(item.expiresAt) } : {})
  };
  list.push(entry);
  const clean = list.slice(-100);
  if (env.R2) {
    try { await env.R2.put("_system/app_mail.json", JSON.stringify(clean), { httpMetadata: { contentType: "application/json; charset=utf-8" } }); } catch (_) {}
  }
  return entry;
}

async function issuePcLoginOtp(env, targetCode, label) {
  const code = generateCryptoOtp(7); // 7-digit cryptographically random one-time password
  const targetKey = String(targetCode || "ALL_ADMIN").trim().toUpperCase();
  const exp = Date.now() + 3 * 60 * 1000;
  const payload = JSON.stringify({ code, targetKey, exp, attempts: 0 });
  if (env.R2) {
    try { await env.R2.put(`_system/pc_otp_${targetKey}.json`, payload, { httpMetadata: { contentType: "application/json" } }); } catch (_) {}
  }
  if (env.LOCKS) {
    try { await env.LOCKS.put(`pc_otp_${targetKey}`, payload, { expirationTtl: 180 }); } catch (_) {}
  }
  // Remove any previous unused OTP mail for this same account so only the newest one-time code remains
  const existingMail = await readAppMail(env);
  const pruned = existingMail.filter(m => !(m.type === "otp" && String(m.target || "").toUpperCase() === targetKey));
  if (pruned.length !== existingMail.length && env.R2) {
    try { await env.R2.put("_system/app_mail.json", JSON.stringify(pruned), { httpMetadata: { contentType: "application/json; charset=utf-8" } }); } catch (_) {}
  }
  await pushAppMail(env, {
    target: targetKey,
    type: "otp",
    title: "🔐 كلمة مرور لمرة واحدة لدخول الكمبيوتر",
    otp: code,
    body: `كلمة المرور لمرة واحدة لحساب (${label || targetKey}): ${code} — صالحة لمرة واحدة فقط خلال 3 دقائق.`,
    sender: "نظام الأمان",
    exp
  });
  return code;
}

async function verifyPcLoginOtp(env, targetCode, enteredCode) {
  const targetKey = String(targetCode || "ALL_ADMIN").trim().toUpperCase();
  const cleanEntered = String(enteredCode || "").trim();
  if (!cleanEntered) return false;
  let raw = null;
  if (env.R2) {
    try {
      const obj = await env.R2.get(`_system/pc_otp_${targetKey}.json`);
      if (obj) raw = await obj.text();
    } catch (_) {}
  }
  if (!raw && env.LOCKS) {
    try { raw = await env.LOCKS.get(`pc_otp_${targetKey}`); } catch (_) {}
  }
  if (!raw) return false;
  const burnOtp = async () => {
    if (env.R2) { try { await env.R2.delete(`_system/pc_otp_${targetKey}.json`); } catch (_) {} }
    if (env.LOCKS) { try { await env.LOCKS.delete(`pc_otp_${targetKey}`); } catch (_) {} }
    // Also remove the used OTP message from app_mail.json immediately
    const list = await readAppMail(env);
    const kept = list.filter(m => !(m.type === "otp" && String(m.target || "").toUpperCase() === targetKey));
    if (kept.length !== list.length && env.R2) {
      try { await env.R2.put("_system/app_mail.json", JSON.stringify(kept), { httpMetadata: { contentType: "application/json; charset=utf-8" } }); } catch (_) {}
    }
  };
  try {
    const parsed = JSON.parse(raw);
    if (Date.now() > Number(parsed.exp || 0)) {
      await burnOtp();
      return false;
    }
    if (String(parsed.code) !== cleanEntered) {
      const nextAttempts = Number(parsed.attempts || 0) + 1;
      if (nextAttempts >= 5) {
        await burnOtp();
      } else {
        const upd = JSON.stringify({ ...parsed, attempts: nextAttempts });
        if (env.R2) { try { await env.R2.put(`_system/pc_otp_${targetKey}.json`, upd, { httpMetadata: { contentType: "application/json" } }); } catch (_) {} }
        if (env.LOCKS) { try { await env.LOCKS.put(`pc_otp_${targetKey}`, upd, { expirationTtl: 180 }); } catch (_) {} }
      }
      return false;
    }
    // Single-use: burn immediately on success
    await burnOtp();
    return true;
  } catch (_) {
    return false;
  }
}

async function checkSinglePcConflict(env, role, ownerId, pcId) {
  // Allow up to 2 simultaneous linked sessions per account (e.g. PC Admin + Printer/Vouchers)
  return null;
}

async function createPcSession(env, role, ownerId, ttlMinutes = 525600, label = "PC", ua = "", deviceObj = null, pcId = "", lockCfg = null) {
  const mins = Math.max(5, Math.min(525600, Number(ttlMinutes) || 525600));
  const exp = Date.now() + mins * 60 * 1000;
  const sid = (crypto.randomUUID ? crypto.randomUUID() : (Date.now().toString(36) + Math.random().toString(36).slice(2, 10))).replace(/[^a-zA-Z0-9_-]/g, "");
  const safeRole = role === "accountant" ? "accountant" : "admin";
  const safeOwner = String(ownerId || (safeRole === "admin" ? "ADM-PC" : "ACC-PC")).trim().toUpperCase();
  const cleanPcId = String(pcId || "").trim().slice(0, 64);
  const payload = `${exp}.${sid}.${safeRole}`;
  const sig = await hmacSign(getAdminSigningSecret(env), payload);
  const ownerName = String((deviceObj && deviceObj.label) || (safeRole === "admin" ? "المشرف الرئيسي" : safeOwner)).trim().slice(0, 60);
  const existingList = await readActivePcSessions(env);
  // Allow up to 10 concurrent PC/browser sessions per account (secured by PC hardware auth gate). Revoke duplicate same pcId or oldest excess.
  const MAX_SESSIONS_PER_ACCOUNT = 10;
  const sameAcc = existingList.filter(item => item.role === safeRole && String(item.ownerId || "").toUpperCase() === safeOwner);
  const others = existingList.filter(item => !(item.role === safeRole && String(item.ownerId || "").toUpperCase() === safeOwner));
  const nonDup = cleanPcId ? sameAcc.filter(item => String(item.pcId || "") !== cleanPcId) : sameAcc;
  const dupToRevoke = cleanPcId ? sameAcc.filter(item => String(item.pcId || "") === cleanPcId) : [];
  nonDup.sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
  const toRevoke = [...dupToRevoke];
  while (nonDup.length >= MAX_SESSIONS_PER_ACCOUNT) {
    toRevoke.push(nonDup.shift());
  }
  if (env.LOCKS) {
    for (const oldItem of toRevoke) {
      if (oldItem && oldItem.sid) {
        try { await env.LOCKS.delete(`pc_sess_${oldItem.sid}`); } catch (_) {}
      }
    }
    const sessData = {
      sid, role: safeRole, ownerId: safeOwner, ownerName, pcId: cleanPcId, label: String(label || "PC").slice(0, 60),
      ua: String(ua || "").slice(0, 120), createdAt: Date.now(), exp,
      device: deviceObj || null
    };
    await env.LOCKS.put(`pc_sess_${sid}`, JSON.stringify(sessData), { expirationTtl: mins * 60 });
  }
  const newEntry = { sid, role: safeRole, ownerId: safeOwner, ownerName, pcId: cleanPcId, label: String(label || "PC").slice(0, 60), createdAt: Date.now(), exp, lockSalt: (lockCfg && lockCfg.lockSalt) || "", lockHash: (lockCfg && lockCfg.lockHash) || "" };
  await writeActivePcSessions(env, [...others, ...nonDup, newEntry]);
  return { token: `${payload}.${sig}`, sid, role: safeRole, ownerId: safeOwner, exp, hasLockPass: Boolean(lockCfg && lockCfg.lockHash) };
}

async function verifyPcSession(env, token) {
  if (!token || typeof token !== "string") return null;
  const parts = token.trim().split(".");
  if (parts.length !== 4) return null;
  const [expStr, sid, role, sig] = parts;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || Date.now() > exp) return null;
  const expected = await hmacSign(getAdminSigningSecret(env), `${expStr}.${sid}.${role}`);
  if (sig !== expected) return null;
  if (env.LOCKS) {
    const raw = await env.LOCKS.get(`pc_sess_${sid}`);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      return { ok: true, sid, role: parsed.role || role, ownerId: parsed.ownerId || "", device: parsed.device || null };
    } catch (_) {
      return null;
    }
  }
  return { ok: true, sid, role, ownerId: "", device: null };
}

const ADMIN_PC_DEVICE = {
  deviceId: "ADM-PC",
  label: "المشرف (ويندوز)",
  deviceRole: "admin",
  allowInventory: true,
  allowInventoryUpload: true,
  allowInventoryDelete: true,
  allowBranchVouchers: true,
  allowWhatsAppShare: true,
  allowTransferTab: true,
  allowShowItemImages: true,
  allowCost: true,
  allowSupplier: true
};

const STATIC_DOCS_ASSETS = {
  "/": { path: "docs/index.html", type: "text/html; charset=utf-8" },
  "/index.html": { path: "docs/index.html", type: "text/html; charset=utf-8" },
  "/vouchers.html": { path: "docs/vouchers.html", type: "text/html; charset=utf-8" },
  "/manifest.json": { path: "docs/manifest.json", type: "application/json; charset=utf-8" },
  "/logo_watermark.png": { path: "docs/logo_watermark.png", type: "image/png" },
  "/bg_logo.png": { path: "docs/bg_logo.png", type: "image/png" },
  "/apple-touch-icon.png": { path: "docs/apple-touch-icon.png", type: "image/png" },
  "/admin.html": { path: "docs/admin.html", type: "text/html; charset=utf-8" },
  "/manifest-admin.json": { path: "docs/manifest-admin.json", type: "application/json; charset=utf-8" },
  "/admin-icon.png": { path: "docs/admin-icon.png", type: "image/png" },
  "/wallboard.html": { path: "docs/wallboard.html", type: "text/html; charset=utf-8" }
};


// --- Branch Final Voucher Reports (Admin-only view, smart dedup/update on reprint) ---
const BVR_KEY = "_system/branch_voucher_reports.json";
async function readBranchVoucherReportsR2(env) {
  if (!hasR2(env)) return [];
  try {
    const obj = await env.R2.get(BVR_KEY);
    if (!obj) return [];
    const data = await obj.json().catch(() => []);
    return Array.isArray(data) ? data : [];
  } catch (_) {
    return [];
  }
}
async function writeBranchVoucherReportsR2(env, list) {
  if (!hasR2(env)) return;
  const trimmed = (Array.isArray(list) ? list : []).slice(0, 500);
  await env.R2.put(BVR_KEY, JSON.stringify(trimmed), {
    httpMetadata: { contentType: "application/json; charset=utf-8" }
  });
}
async function sha256HexBvr(str) {
  const bytes = new TextEncoder().encode(String(str || ""));
  const buf = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("");
}
function sortBvrList(list) {
  return [...(Array.isArray(list) ? list : [])].sort((a, b) => {
    const dCmp = String(b.dateKey || "").localeCompare(String(a.dateKey || ""));
    if (dCmp !== 0) return dCmp;
    const brCmp = String(a.branch || "").localeCompare(String(b.branch || ""), "ar");
    if (brCmp !== 0) return brCmp;
    return Number(b.updatedAt || 0) - Number(a.updatedAt || 0);
  });
}


// --- PC Hardware Authorization Gate (Admin-controlled from BOTH PC & Android) ---
const PC_HW_KEY = "_system/pc_hw_auth.json";
async function readPcHwAuthR2(env) {
  const def = { strictEnabled: false, approved: [], pending: [] };
  if (!hasR2(env)) return def;
  try {
    const obj = await env.R2.get(PC_HW_KEY);
    if (!obj) return def;
    const data = await obj.json().catch(() => null);
    if (!data || typeof data !== "object") return def;
    return {
      strictEnabled: Boolean(data.strictEnabled),
      approved: Array.isArray(data.approved) ? data.approved : [],
      pending: Array.isArray(data.pending) ? data.pending : []
    };
  } catch (_) {
    return def;
  }
}
async function writePcHwAuthR2(env, cfg) {
  if (!hasR2(env)) return;
  const clean = {
    strictEnabled: Boolean(cfg && cfg.strictEnabled),
    approved: Array.isArray(cfg?.approved) ? cfg.approved.slice(0, 100) : [],
    pending: Array.isArray(cfg?.pending) ? cfg.pending.slice(0, 40) : []
  };
  await env.R2.put(PC_HW_KEY, JSON.stringify(clean), {
    httpMetadata: { contentType: "application/json; charset=utf-8" }
  });
}
function isPcHwGateActive(cfg) {
  return Boolean(cfg && (cfg.strictEnabled || (Array.isArray(cfg.approved) && cfg.approved.length > 0)));
}
function normPcHwCode(raw) {
  return String(raw || "").trim().toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 24);
}
async function checkPcHwCredentials(env, request) {
  const cfg = await readPcHwAuthR2(env);
  if (!isPcHwGateActive(cfg)) return { allowed: true, strict: false, bootstrap: true, label: "" };
  const code = normPcHwCode(request.headers.get("X-Pc-Hw-Code") || "");
  const secret = String(request.headers.get("X-Pc-Hw-Secret") || "").trim();
  if (!code || !secret || secret.length < 12) {
    return { allowed: false, strict: true, bootstrap: false, reason: "missing" };
  }
  const secretHash = await sha256HexBvr(secret);
  const idx = cfg.approved.findIndex(x => x && normPcHwCode(x.code) === code);
  if (idx < 0) {
    return { allowed: false, strict: true, bootstrap: false, reason: "not_approved" };
  }
  const entry = cfg.approved[idx];
  // If pre-approved manually without secretHash, bind to the first PC presenting this code
  if (!entry.secretHash) {
    entry.secretHash = secretHash;
    entry.lastSeenAt = Date.now();
    await writePcHwAuthR2(env, cfg);
    return { allowed: true, strict: true, bootstrap: false, label: entry.label || code, code };
  }
  if (entry.secretHash !== secretHash) {
    return { allowed: false, strict: true, bootstrap: false, reason: "secret_mismatch" };
  }
  return { allowed: true, strict: true, bootstrap: false, label: entry.label || code, code };
}
function sanitizePcHwListForClient(cfg) {
  return {
    strictEnabled: Boolean(cfg.strictEnabled),
    active: isPcHwGateActive(cfg),
    approved: (cfg.approved || []).map(x => ({
      code: x.code,
      label: x.label || x.code,
      approvedAt: x.approvedAt || 0,
      approvedBy: x.approvedBy || "",
      lastSeenAt: x.lastSeenAt || 0,
      ua: x.ua || "",
      bound: Boolean(x.secretHash)
    })),
    pending: (cfg.pending || []).map(x => ({
      code: x.code,
      ua: x.ua || "",
      requestedAt: x.requestedAt || 0
    }))
  };
}


// Auto-compact & deduplicate delta chunks so only the latest row per item is kept (prevents R2 bloat)
async function maybeCompactDeltaChunks(env, kept, toDelete, seq, now, rawLabel) {
  if (!hasR2(env) || !Array.isArray(kept) || kept.length < 8) {
    return { kept, toDelete, didCompact: false };
  }
  const estTotal = kept.reduce((acc, c) => acc + Number(c?.count || 0), 0);
  if (estTotal > 30000) {
    return { kept, toDelete, didCompact: false };
  }
  try {
    const mergedMap = new Map();
    for (const c of kept) {
      if (!c || !c.fileName) continue;
      const obj = await env.R2.get(c.fileName).catch(() => null);
      if (!obj) continue;
      const arr = await gunzipToJson(new Uint8Array(await obj.arrayBuffer())).catch(() => []);
      if (!Array.isArray(arr)) continue;
      for (const row of arr) {
        if (!Array.isArray(row)) continue;
        const itemNo = String(row[1] || "").trim().toLowerCase();
        const firstBc = String(row[0] || "").split(/[,;\s]+/)[0].trim().toLowerCase();
        const key = itemNo || firstBc;
        if (!key) continue;
        mergedMap.set(key, row); // latest chunk overwrites older version of same item
      }
    }
    if (mergedMap.size === 0) return { kept, toDelete, didCompact: false };
    const compactedRows = Array.from(mergedMap.values());
    const gzB64 = await gzipJsonToBase64(compactedRows);
    const compactFile = `inventory_deltas/delta_compact_${seq}.json.gz`;
    await env.R2.put(compactFile, base64ToBytes(gzB64), {
      httpMetadata: { contentType: "application/gzip" }
    });
    for (const c of kept) {
      if (c && c.fileName && c.fileName !== compactFile) toDelete.push(c.fileName);
    }
    return {
      kept: [{ seq, ts: now, count: compactedRows.length, fileName: compactFile, label: `مدمج تفاضلي • ${rawLabel}` }],
      toDelete,
      didCompact: true
    };
  } catch (_) {
    return { kept, toDelete, didCompact: false };
  }
}


// === Inventory Sync Status & Last-3 Backups (v286) ===
const INV_BACKUPS_KEY = "_system/inventory_backups.json";
const INV_SYNC_STATUS_KEY = "_system/sync_status.json";
const MAX_INV_BACKUPS = 3;

async function readJsonFromR2(env, key, fallback) {
  if (!hasR2(env)) return fallback;
  try {
    const obj = await env.R2.get(key);
    if (!obj) return fallback;
    return JSON.parse(await obj.text());
  } catch (_) {
    return fallback;
  }
}

async function writeJsonToR2(env, key, data) {
  if (!hasR2(env)) return;
  try {
    await env.R2.put(key, JSON.stringify(data), {
      httpMetadata: { contentType: "application/json; charset=utf-8" }
    });
  } catch (_) {}
}

async function snapshotInventoryBeforeReplace(env, now) {
  if (!hasR2(env)) return;
  try {
    const curObj = await env.R2.get("inventory_fast.json.gz");
    if (!curObj) return;
    const prevBytes = new Uint8Array(await curObj.arrayBuffer());
    if (!prevBytes.byteLength) return;
    const prevStatus = await readJsonFromR2(env, INV_SYNC_STATUS_KEY, {});
    const backupId = `bkp_${now}`;
    const backupFile = `inventory_backups/${backupId}.json.gz`;
    await env.R2.put(backupFile, prevBytes, {
      httpMetadata: { contentType: "application/gzip" }
    });
    const list = await readJsonFromR2(env, INV_BACKUPS_KEY, []);
    const arr = Array.isArray(list) ? list : [];
    arr.unshift({
      id: backupId,
      ts: now,
      fileName: backupFile,
      sizeBytes: prevBytes.byteLength,
      count: Number(prevStatus.totalItems || 0),
      label: String(prevStatus.lastUploadLabel || "نسخة سابقة")
    });
    const keep = arr.slice(0, MAX_INV_BACKUPS);
    const drop = arr.slice(MAX_INV_BACKUPS);
    for (const d of drop) {
      if (d?.fileName) await env.R2.delete(d.fileName).catch(() => {});
    }
    await writeJsonToR2(env, INV_BACKUPS_KEY, keep);
  } catch (_) {}
}

async function updateInvSyncStatus(env, now, totalCount, rawLabel) {
  if (!hasR2(env)) return;
  try {
    const prev = await readJsonFromR2(env, INV_SYNC_STATUS_KEY, {});
    const lbl = String(rawLabel || "");
    const next = {
      lastUploadAt: now,
      lastUploadLabel: lbl,
      totalItems: Number(totalCount || prev.totalItems || 0),
      lastBarcodesAt: prev.lastBarcodesAt || 0,
      lastItemsAt: prev.lastItemsAt || 0
    };
    if (lbl.includes("باركود") || lbl.includes("بركود")) next.lastBarcodesAt = now;
    if (lbl.includes("حركة") || lbl.includes("أصناف") || lbl.includes("اصناف")) next.lastItemsAt = now;
    if (!next.lastBarcodesAt && !next.lastItemsAt) next.lastItemsAt = now;
    await writeJsonToR2(env, INV_SYNC_STATUS_KEY, next);
  } catch (_) {}
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    const url = new URL(request.url);
    if (request.method === "GET") {
      const cleanPath = url.pathname.replace(/^\/docs\//, "/");
      const asset = STATIC_DOCS_ASSETS[cleanPath];
      if (asset) {
        const webOwner = env.GITHUB_OWNER || "SAMEHKO";
        const webUrl = `https://api.github.com/repos/${webOwner}/transfer-ios/contents/${asset.path}?t=${Date.now()}`;
        const ghRes = await fetch(webUrl, {
          headers: {
            "Authorization": `Bearer ${env.GITHUB_TOKEN}`,
            "Accept": "application/vnd.github.raw",
            "User-Agent": "TransferApp-iPhone-Worker"
          }
        });
        if (!ghRes.ok) {
          return new Response(`Not found (${ghRes.status})`, { status: ghRes.status, headers: corsHeaders });
        }
        return new Response(ghRes.body, {
          status: 200,
          headers: {
            "Content-Type": asset.type,
            "Cache-Control": "no-store, no-cache, must-revalidate"
          }
        });
      }
    }
    const adminSessionHdr = (request.headers.get("X-Admin-Session") || "").trim();
    const pcSession = await verifyPcSession(env, adminSessionHdr);
    const isAdminSessionValid = Boolean(pcSession && pcSession.role === "admin");
    const isAnyPcSessionValid = Boolean(pcSession);
    const clientIp = (request.headers.get("CF-Connecting-IP") || "pc").trim();

    // === SEND 3-MINUTE ONE-TIME PASSWORD TO IN-APP MAILBOX ===
    if (url.pathname === "/pc-hw-check" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const code = normPcHwCode(body.code || request.headers.get("X-Pc-Hw-Code") || "");
      const secret = String(body.secret || request.headers.get("X-Pc-Hw-Secret") || "").trim();
      const ua = String(body.ua || request.headers.get("User-Agent") || "Windows PC").slice(0, 120);
      if (!code || !secret || secret.length < 12) {
        return new Response(JSON.stringify({ ok: false, approved: false, error: "بيانات الجهاز غير صالحة" }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
        });
      }
      const cfg = await readPcHwAuthR2(env);
      const secretHash = await sha256HexBvr(secret);
      const active = isPcHwGateActive(cfg);

      const appIdx = cfg.approved.findIndex(x => x && normPcHwCode(x.code) === code);
      if (appIdx >= 0) {
        const entry = cfg.approved[appIdx];
        if (!entry.secretHash) {
          entry.secretHash = secretHash;
          entry.ua = ua;
          entry.lastSeenAt = Date.now();
          await writePcHwAuthR2(env, cfg);
          return new Response(JSON.stringify({ ok: true, approved: true, strict: true, bootstrap: false, code, label: entry.label || code }), {
            status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
          });
        }
        if (entry.secretHash === secretHash) {
          const now = Date.now();
          if (now - Number(entry.lastSeenAt || 0) > 5 * 60 * 1000) {
            entry.lastSeenAt = now;
            if (ua) entry.ua = ua;
            await writePcHwAuthR2(env, cfg);
          }
          return new Response(JSON.stringify({ ok: true, approved: true, strict: true, bootstrap: false, code, label: entry.label || code }), {
            status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
          });
        }
        return new Response(JSON.stringify({ ok: true, approved: false, strict: true, bootstrap: false, code, error: "الكود مستخدم لجهاز آخر بالفعل" }), {
          status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
        });
      }

      // Queue as pending for easy 1-tap approval on Mobile or PC Admin
      const pIdx = cfg.pending.findIndex(x => x && normPcHwCode(x.code) === code);
      if (pIdx >= 0) {
        cfg.pending[pIdx].secretHash = secretHash;
        cfg.pending[pIdx].ua = ua;
        cfg.pending[pIdx].requestedAt = Date.now();
      } else {
        cfg.pending.unshift({ code, secretHash, ua, requestedAt: Date.now() });
      }
      await writePcHwAuthR2(env, cfg);
      return new Response(JSON.stringify({ ok: true, approved: false, strict: active, bootstrap: !active, code }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
      });
    }

    if (url.pathname === "/pc-hw-bootstrap" && request.method === "POST") {
      const cfg = await readPcHwAuthR2(env);
      if (isPcHwGateActive(cfg)) {
        return new Response(JSON.stringify({ ok: false, error: "البوابة مفعلة بالفعل — اعتمد الجهاز الجديد من الجوال أو من حاسوب مصرح" }), {
          status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
        });
      }
      const body = await request.json().catch(() => ({}));
      const code = normPcHwCode(body.code || request.headers.get("X-Pc-Hw-Code") || "");
      const secret = String(body.secret || request.headers.get("X-Pc-Hw-Secret") || "").trim();
      const label = String(body.label || "الحاسوب الرئيسي الأول").trim().slice(0, 80);
      const ua = String(body.ua || request.headers.get("User-Agent") || "Windows PC").slice(0, 120);
      if (!code || !secret || secret.length < 12) {
        return new Response(JSON.stringify({ ok: false, error: "بيانات الجهاز غير صالحة" }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const secretHash = await sha256HexBvr(secret);
      const now = Date.now();
      cfg.strictEnabled = true;
      cfg.approved = [{ code, secretHash, label, approvedAt: now, approvedBy: "BOOTSTRAP", lastSeenAt: now, ua }];
      cfg.pending = (cfg.pending || []).filter(x => x && normPcHwCode(x.code) !== code);
      await writePcHwAuthR2(env, cfg);
      return new Response(JSON.stringify({ ok: true, approved: true, strict: true, code, label }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
      });
    }

    if (url.pathname === "/admin-pc-hw-list" || url.pathname === "/admin-pc-hw-manage") {
      // Allow EITHER PC Admin session OR Android Admin device header auth
      let pcHwAdminActor = "";
      if (isAdminSessionValid) {
        pcHwAdminActor = (pcSession && pcSession.ownerId) ? String(pcSession.ownerId) : "PC-ADMIN";
      } else {
        const hdrDev = (request.headers.get("X-Device-Id") || "").trim().toUpperCase();
        const hdrKey = (request.headers.get("X-Client-Key") || "android_app").trim();
        if (hdrDev) {
          if (hdrDev === "DEV-A3E6DF49") {
            pcHwAdminActor = hdrDev;
          } else {
            const chk = await verifyDevice(env, hdrDev, hdrKey).catch(() => ({ ok: false }));
            if (chk && chk.ok && chk.device && (hdrDev.startsWith("ADM-") || chk.device.deviceRole === "admin")) {
              pcHwAdminActor = hdrDev;
            }
          }
        }
      }
      if (!pcHwAdminActor) {
        return new Response(JSON.stringify({ error: "غير مصرح — إدارة تصريح أجهزة الحاسوب للمشرف الرئيسي فقط" }), {
          status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
        });
      }
      if (url.pathname === "/admin-pc-hw-list" && request.method === "GET") {
        const cfg = await readPcHwAuthR2(env);
        return new Response(JSON.stringify({ ok: true, ...sanitizePcHwListForClient(cfg) }), {
          status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
        });
      }
      if (url.pathname === "/admin-pc-hw-manage" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const action = String(body.action || "").trim();
        const code = normPcHwCode(body.code || "");
        const label = String(body.label || "").trim().slice(0, 80);
        const cfg = await readPcHwAuthR2(env);
        const now = Date.now();

        if (action === "approve" || action === "approve_manual") {
          if (!code || code.length < 4) {
            return new Response(JSON.stringify({ ok: false, error: "أدخل كود جهاز صالح (مثل PC-XXXXXX)" }), {
              status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
            });
          }
          const pendIdx = cfg.pending.findIndex(x => x && normPcHwCode(x.code) === code);
          const pendItem = pendIdx >= 0 ? cfg.pending[pendIdx] : null;
          const appIdx = cfg.approved.findIndex(x => x && normPcHwCode(x.code) === code);
          const rec = {
            code,
            secretHash: pendItem ? pendItem.secretHash : (appIdx >= 0 ? cfg.approved[appIdx].secretHash : ""),
            label: label || (appIdx >= 0 ? cfg.approved[appIdx].label : code),
            approvedAt: now,
            approvedBy: pcHwAdminActor,
            lastSeenAt: appIdx >= 0 ? cfg.approved[appIdx].lastSeenAt : 0,
            ua: pendItem ? pendItem.ua : (appIdx >= 0 ? cfg.approved[appIdx].ua : "")
          };
          if (appIdx >= 0) cfg.approved[appIdx] = rec;
          else cfg.approved.unshift(rec);
          if (pendIdx >= 0) cfg.pending.splice(pendIdx, 1);
          cfg.strictEnabled = true;
          await writePcHwAuthR2(env, cfg);
          return new Response(JSON.stringify({ ok: true, action: "approved", ...sanitizePcHwListForClient(cfg) }), {
            status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
          });
        }
        if (action === "revoke") {
          if (cfg.approved.length <= 1 && isAdminSessionValid) {
            return new Response(JSON.stringify({ ok: false, error: "لا يمكن سحب تصريح آخر حاسوب من داخل الحاسوب — نفّذها من الجوال لتجنب قفل النظام" }), {
              status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
            });
          }
          cfg.approved = cfg.approved.filter(x => x && normPcHwCode(x.code) !== code);
          await writePcHwAuthR2(env, cfg);
          return new Response(JSON.stringify({ ok: true, action: "revoked", ...sanitizePcHwListForClient(cfg) }), {
            status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
          });
        }
        if (action === "dismiss_pending") {
          cfg.pending = cfg.pending.filter(x => x && normPcHwCode(x.code) !== code);
          await writePcHwAuthR2(env, cfg);
          return new Response(JSON.stringify({ ok: true, action: "dismissed", ...sanitizePcHwListForClient(cfg) }), {
            status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
          });
        }
        if (action === "set_strict") {
          cfg.strictEnabled = Boolean(body.enabled);
          await writePcHwAuthR2(env, cfg);
          return new Response(JSON.stringify({ ok: true, ...sanitizePcHwListForClient(cfg) }), {
            status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
          });
        }
        return new Response(JSON.stringify({ ok: false, error: "أمر غير معروف" }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
    }

    if (url.pathname === "/pc-otp-send" && request.method === "POST") {
      const _pcHwGate = await checkPcHwCredentials(env, request);
      if (!_pcHwGate.allowed) {
        return new Response(JSON.stringify({ error: "هذا الجهاز غير مصرح له بفتح صفحة الحاسوب — يلزم تصريح المشرف", needsPcHwApproval: true }), {
          status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
        });
      }

      const body = await request.json().catch(() => ({}));
      const rawCode = String(body.code || "").trim();
      const upperCode = rawCode.toUpperCase();
      if (!rawCode) {
        return new Response(JSON.stringify({ error: "❌ أدخل رمز الحساب (ADM-... أو ACC-... أو DEV-...) أولاً — لا يتم إرسال رموز تلقائية للمشرف" }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      let targetKey = "";
      let label = "";
      if (upperCode.startsWith("ACC-")) {
        const chk = await verifyDevice(env, upperCode, "android_app");
        if (!chk.ok) {
          return new Response(JSON.stringify({ error: chk.reason || "حساب المحاسب غير مفعّل أو موقوف" }), {
            status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
        targetKey = upperCode;
        label = chk.device.label || upperCode;
      } else if (upperCode.startsWith("ADM-") || upperCode.startsWith("DEV-")) {
        const chk = await verifyDevice(env, upperCode, "android_app").catch(() => ({ ok: false }));
        if (chk && chk.device && chk.device.isFrozen) {
          return new Response(JSON.stringify({ error: "تم إيقاف صلاحية هذا الحساب" }), {
            status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
        if (upperCode.startsWith("DEV-") && upperCode !== "DEV-A3E6DF49" && (!chk || !chk.ok)) {
          return new Response(JSON.stringify({ error: `❌ الرمز (${upperCode}) غير مسجل — تأكد من الأحرف والأرقام (أو اترك الخانة فارغة للمشرف الرئيسي)` }), {
            status: 404, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
        targetKey = upperCode;
        label = (chk && chk.ok && chk.device && chk.device.label) ? chk.device.label : (upperCode === "DEV-A3E6DF49" ? "المشرف الرئيسي" : ("المشرف " + upperCode));
      } else if (env.GITHUB_TOKEN && rawCode === String(env.GITHUB_TOKEN).trim()) {
        targetKey = "ALL_ADMIN";
        label = "المشرف الرئيسي";
      } else {
        return new Response(JSON.stringify({ error: "❌ أدخل رمز جهاز صحيح (يبدأ بـ ADM- أو ACC-)" }), {
          status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      let existingRaw = null;
      if (env.R2) {
        try {
          const eo = await env.R2.get(`_system/pc_otp_${targetKey}.json`);
          if (eo) existingRaw = await eo.text();
        } catch (_) {}
      }
      if (!existingRaw && env.LOCKS) {
        try { existingRaw = await env.LOCKS.get(`pc_otp_${targetKey}`); } catch (_) {}
      }
      if (existingRaw) {
        try {
          const ep = JSON.parse(existingRaw);
          const remainingMs = Number(ep.exp || 0) - Date.now();
          if (remainingMs > 135 * 1000) {
            return new Response(JSON.stringify({ error: "⏳ تم إرسال رمز قبل قليل — انتظر 45 ثانية قبل طلب رمز جديد" }), {
              status: 429, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
            });
          }
        } catch (_) {}
      }
      await issuePcLoginOtp(env, targetKey, label);
      return new Response(JSON.stringify({
        ok: true,
        target: targetKey,
        expiresIn: 180,
        message: `📩 تم إرسال الرمز المؤقت إلى بريد (${label}) — صالح لمدة 3 دقائق`
      }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
    }

    // === IN-APP MAILBOX & OTP ENDPOINTS ===
    if (url.pathname === "/app-mail" && request.method === "GET") {
      const devId = (url.searchParams.get("deviceId") || "").trim().toUpperCase();
      const ghToken = (request.headers.get("X-Admin-Token") || url.searchParams.get("ghToken") || "").trim();
      const isAdminApp = url.searchParams.get("isAdminApp") === "1";
      const isAdminCaller = Boolean(isAdminSessionValid) || (isAdminApp && Boolean(env.GITHUB_TOKEN && ghToken === String(env.GITHUB_TOKEN).trim())) || devId.startsWith("ADM-");
      const PC_PDF_TTL_MS = 2 * 24 * 60 * 60 * 1000;
      const nowMs = Date.now();
      let list = await readAppMail(env);
      const expiredPdfs = list.filter(item => item.type === "pdf" && nowMs > Number(item.expiresAt || ((item.createdAt || 0) + PC_PDF_TTL_MS)));
      if (expiredPdfs.length > 0 && env.R2) {
        list = list.filter(item => !(item.type === "pdf" && nowMs > Number(item.expiresAt || ((item.createdAt || 0) + PC_PDF_TTL_MS))));
        for (const ep of expiredPdfs) {
          if (ep.fileId) { try { await env.R2.delete(`pc_mail_pdfs/${ep.fileId}.bin`); await env.R2.delete(`pc_mail_pdfs/${ep.fileId}.pdf`); } catch (_) {} }
        }
        try { await env.R2.put("_system/app_mail.json", JSON.stringify(list), { httpMetadata: { contentType: "application/json; charset=utf-8" } }); } catch (_) {}
      }
      const filtered = list.filter(item => {
        const t = String(item.target || "").toUpperCase();
        if (item.type === "pdf") {
          // Strict isolation: printer/PC files only go to their exact linked account
          if (devId && t === devId) return true;
          if (isAdminCaller && (t === "ALL_ADMIN" || t.startsWith("ADM-"))) return true;
          return false;
        }
        if (t === "ALL") return true;
        if (devId && t === devId) return true;
        if (isAdminCaller && (t === "ALL_ADMIN" || t.startsWith("ADM-") || t.startsWith("DEV-"))) return true;
        return false;
      }).reverse();
      return new Response(JSON.stringify({ messages: filtered }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
      });
    }

    if (url.pathname === "/app-mail-send" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const ghToken = String(body.ghToken || request.headers.get("X-Admin-Token") || "").trim();
      const isAdminApp = Boolean(body.isAdminApp);
      const isAdminCaller = Boolean(isAdminSessionValid) || (isAdminApp && Boolean(env.GITHUB_TOKEN && ghToken === String(env.GITHUB_TOKEN).trim()));
      if (!isAdminCaller) {
        return new Response(JSON.stringify({ error: "غير مصرح — للمشرف فقط" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      }
      const target = String(body.target || "ALL").trim().toUpperCase();
      const title = String(body.title || "ملاحظة من المشرف").trim();
      const msgBody = String(body.body || "").trim();
      if (!msgBody) {
        return new Response(JSON.stringify({ error: "اكتب نص الملاحظة أولاً" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      }
      const entry = await pushAppMail(env, { target, type: "note", title, body: msgBody, sender: "المشرف الرئيسي" });
      return new Response(JSON.stringify({ ok: true, item: entry }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
      });
    }

    if (url.pathname === "/app-mail-delete" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const id = String(body.id || "").trim();
      if (id && env.R2) {
        const list = await readAppMail(env);
        const kept = list.filter(x => x.id !== id);
        try { await env.R2.put("_system/app_mail.json", JSON.stringify(kept), { httpMetadata: { contentType: "application/json; charset=utf-8" } }); } catch (_) {}
        try { await env.R2.delete(`pc_mail_pdfs/${id}.bin`); await env.R2.delete(`pc_mail_pdfs/${id}.pdf`); } catch (_) {}
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
      });
    }

    if (url.pathname === "/app-mail-delete-all" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const devId = String(body.deviceId || request.headers.get("X-Device-Id") || "").trim().toUpperCase();
      const ghToken = String(body.ghToken || request.headers.get("X-Admin-Token") || "").trim();
      const isAdminApp = Boolean(body.isAdminApp);
      const isAdminCaller = Boolean(isAdminSessionValid) || (isAdminApp && Boolean(env.GITHUB_TOKEN && ghToken === String(env.GITHUB_TOKEN).trim())) || devId.startsWith("ADM-");
      let deletedCount = 0;
      if (env.R2) {
        const list = await readAppMail(env);
        const isMine = (item) => {
          const t = String(item.target || "").toUpperCase();
          if (item.type === "pdf") {
            if (devId && t === devId) return true;
            if (isAdminCaller && (t === "ALL_ADMIN" || t.startsWith("ADM-"))) return true;
            return false;
          }
          if (t === "ALL") return true;
          if (devId && t === devId) return true;
          if (isAdminCaller && (t === "ALL_ADMIN" || t.startsWith("ADM-") || t.startsWith("DEV-"))) return true;
          return false;
        };
        const toDelete = list.filter(isMine);
        const kept = list.filter(item => !isMine(item));
        deletedCount = toDelete.length;
        for (const item of toDelete) {
          if (item.fileId) {
            try {
              await env.R2.delete(`pc_mail_pdfs/${item.fileId}.bin`);
              await env.R2.delete(`pc_mail_pdfs/${item.fileId}.pdf`);
            } catch (_) {}
          }
        }
        try {
          await env.R2.put("_system/app_mail.json", JSON.stringify(kept), { httpMetadata: { contentType: "application/json; charset=utf-8" } });
        } catch (_) {}
      }
      return new Response(JSON.stringify({ ok: true, deletedCount }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
      });
    }

    if (url.pathname === "/pc-pdf-send" && request.method === "POST") {
      try {
        const hdrDev = (request.headers.get("X-Device-Id") || "").trim();
        const hdrKey = (request.headers.get("X-Client-Key") || "").trim();
        const devAuth = (!isAnyPcSessionValid && hdrDev) ? await verifyDevice(env, hdrDev, hdrKey) : null;
        const hasValidDevice = Boolean(devAuth && devAuth.ok && devAuth.device);
        if (!isAnyPcSessionValid && !hasValidDevice) {
          return new Response(JSON.stringify({ error: "غير مصرح — سجل الدخول أولاً من بوابة الحاسوب" }), {
            status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
        if (!env.R2) {
          return new Response(JSON.stringify({ error: "R2 غير مربوط" }), {
            status: 500, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
        const body = await request.json().catch(() => ({}));
        const reqTarget = String(body.target || "").trim().toUpperCase();
        let target = "";
        if (pcSession) {
          const sessionOwner = String(pcSession.ownerId || "").trim().toUpperCase();
          if (pcSession.role === "admin") {
            target = (reqTarget && reqTarget !== "ALL") ? reqTarget : (sessionOwner || "ALL_ADMIN");
          } else {
            // Non-admin (accountant / branch): STRICTLY only its own linked account!
            target = sessionOwner || hdrDev.toUpperCase();
          }
        } else {
          target = (reqTarget && reqTarget !== "ALL") ? reqTarget : hdrDev.toUpperCase();
        }
        if (!target) {
          return new Response(JSON.stringify({ error: "تعذر تحديد الحساب المرتبط بالطابعة" }), {
            status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
        const rawName = String(body.fileName || "document.pdf").trim();
        const safeName = rawName.replace(/[\\/:*?"<>|]/g, "_").slice(0, 120) || "document.pdf";
        const lowerName = safeName.toLowerCase();
        const inferMime = (n, reqMime) => {
          if (reqMime && String(reqMime).includes("/")) return String(reqMime).trim();
          if (n.endsWith(".pdf")) return "application/pdf";
          if (n.endsWith(".jpg") || n.endsWith(".jpeg")) return "image/jpeg";
          if (n.endsWith(".png")) return "image/png";
          if (n.endsWith(".webp")) return "image/webp";
          if (n.endsWith(".xlsx")) return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
          if (n.endsWith(".xls")) return "application/vnd.ms-excel";
          if (n.endsWith(".csv")) return "text/csv";
          if (n.endsWith(".apk")) return "application/vnd.android.package-archive";
          if (n.endsWith(".zip")) return "application/zip";
          return "application/octet-stream";
        };
        const mimeType = inferMime(lowerName, body.mimeType);
        const note = String(body.note || "").trim();
        let b64 = String(body.pdfBase64 || body.fileBase64 || "").trim();
        const commaIdx = b64.indexOf(",");
        if (commaIdx !== -1 && b64.slice(0, commaIdx).includes("base64")) b64 = b64.slice(commaIdx + 1);
        if (!b64) {
          return new Response(JSON.stringify({ error: "الملف فارغ" }), {
            status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
        const binStr = atob(b64);
        if (binStr.length > 18 * 1024 * 1024) {
          return new Response(JSON.stringify({ error: "حجم الملف يتجاوز 18 ميجابايت" }), {
            status: 413, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
        const bytes = new Uint8Array(binStr.length);
        for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
        const id = `pdf_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        await env.R2.put(`pc_mail_pdfs/${id}.bin`, bytes, {
          httpMetadata: { contentType: mimeType }
        });
        const senderName = (pcSession && (pcSession.ownerName || pcSession.label || pcSession.ownerId))
          || (devAuth && devAuth.device && (devAuth.device.label || devAuth.device.deviceId))
          || "طابعة الحاسوب";
        const PC_PDF_TTL_MS = 2 * 24 * 60 * 60 * 1000;
        const icon = lowerName.endsWith(".pdf") ? "📄" : (lowerName.endsWith(".apk") ? "📲" : (lowerName.endsWith(".xlsx") || lowerName.endsWith(".xls") || lowerName.endsWith(".csv") ? "📊" : (lowerName.match(/\.(jpg|jpeg|png|webp)$/) ? "🖼️" : "📁")));
        const entry = await pushAppMail(env, {
          id,
          target,
          type: "pdf",
          title: `${icon} ${safeName}`,
          body: note || `ملف مرسل من الحاسوب (${safeName})`,
          sender: senderName,
          fileId: id,
          fileName: safeName,
          fileSize: bytes.length,
          expiresAt: Date.now() + PC_PDF_TTL_MS
        });
        return new Response(JSON.stringify({ ok: true, id, fileName: safeName, item: entry }), {
          status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      } catch (e) {
        return new Response(JSON.stringify({ error: "خطأ في السيرفر: " + (e && e.message ? e.message : String(e)) }), {
          status: 500, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
    }

    if (url.pathname === "/pc-pdf-download" && request.method === "GET") {
      if (!env.R2) return new Response("R2 missing", { status: 500, headers: corsHeaders });
      const id = (url.searchParams.get("id") || "").trim().replace(/[^a-zA-Z0-9_-]/g, "");
      if (!id) return new Response("Missing id", { status: 400, headers: corsHeaders });
      let obj = await env.R2.get(`pc_mail_pdfs/${id}.bin`);
      let objKey = `pc_mail_pdfs/${id}.bin`;
      if (!obj) {
        obj = await env.R2.get(`pc_mail_pdfs/${id}.pdf`);
        objKey = `pc_mail_pdfs/${id}.pdf`;
      }
      if (!obj) return new Response("Not found", { status: 404, headers: corsHeaders });
      const uploadedMs = obj.uploaded ? new Date(obj.uploaded).getTime() : 0;
      if (uploadedMs > 0 && (Date.now() - uploadedMs) > (2 * 24 * 60 * 60 * 1000)) {
        try { await env.R2.delete(objKey); } catch (_) {}
        return new Response("انتهت مهلة الملف (يومين) وتم حذفه لتوفير المساحة", { status: 410, headers: corsHeaders });
      }
      const cType = (obj.httpMetadata && obj.httpMetadata.contentType) ? obj.httpMetadata.contentType : "application/octet-stream";
      return new Response(obj.body, {
        status: 200,
        headers: {
          ...corsHeaders,
          "Content-Type": cType,
          "Cache-Control": "no-store"
        }
      });
    }

    // === DISABLED PUBLIC SESSION DISCLOSURE & FORCE LOGOUT (PRIVACY HARDENING) ===
    if (url.pathname === "/pc-active-summary" && request.method === "GET") {
      return new Response(JSON.stringify({ active: [] }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
      });
    }

    if (url.pathname === "/pc-force-logout" && request.method === "POST") {
      return new Response(JSON.stringify({ error: "غير مصرح — إلغاء الجلسات متاح من التطبيق الرئيسي فقط" }), {
        status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
      });
    }

    // === PC QR LOGIN & REMOTE SESSION MANAGEMENT (WHATSAPP-WEB STYLE) ===
    if (url.pathname === "/pc-qr-new" && request.method === "GET") {
      const _pcHwGate = await checkPcHwCredentials(env, request);
      if (!_pcHwGate.allowed) {
        return new Response(JSON.stringify({ error: "هذا الجهاز غير مصرح له بفتح صفحة الحاسوب — يلزم تصريح المشرف", needsPcHwApproval: true }), {
          status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
        });
      }

      if (!env.LOCKS) return new Response(JSON.stringify({ error: "KV LOCKS غير مربوط" }), { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      const pcId = (url.searchParams.get("pcId") || "").trim().slice(0, 64);
      const challengeId = (crypto.randomUUID ? crypto.randomUUID() : (Date.now().toString(36) + Math.random().toString(36).slice(2, 10))).replace(/[^a-zA-Z0-9_-]/g, "");
      await env.LOCKS.put(`pc_qr_${challengeId}`, JSON.stringify({
        status: "pending",
        pcId,
        ua: (request.headers.get("User-Agent") || "Windows PC").slice(0, 120),
        createdAt: Date.now()
      }), { expirationTtl: 90 });
      return new Response(JSON.stringify({ challengeId, qrText: `CPCQR:${challengeId}`, expiresIn: 60 }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
      });
    }

    if (url.pathname === "/pc-qr-poll" && request.method === "GET") {
      if (!env.LOCKS) return new Response(JSON.stringify({ status: "expired" }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      const cid = (url.searchParams.get("id") || "").trim();
      if (!cid) return new Response(JSON.stringify({ status: "expired" }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      const raw = await env.LOCKS.get(`pc_qr_${cid}`);
      if (!raw) return new Response(JSON.stringify({ status: "expired" }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
      const obj = JSON.parse(raw);
      if (obj.status === "approved" && obj.token) {
        await env.LOCKS.delete(`pc_qr_${cid}`);
        return new Response(JSON.stringify({
          status: "approved", token: obj.token, role: obj.role, ownerId: obj.ownerId, permissions: obj.permissions || null, exp: obj.exp
        }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
      }
      return new Response(JSON.stringify({ status: "pending" }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
    }

    if (url.pathname === "/pc-qr-approve" && request.method === "POST") {
      if (!env.LOCKS) return new Response(JSON.stringify({ error: "KV LOCKS غير مربوط" }), { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      const body = await request.json().catch(() => ({}));
      const rawQr = String(body.challengeId || "").trim();
      const cid = rawQr.replace(/^CPCQR:/i, "").trim();
      const devId = String(body.deviceId || "").trim().toUpperCase();
      const devLabel = String(body.deviceLabel || devId || "جوال").trim();
      const ghToken = String(body.ghToken || request.headers.get("X-Admin-Token") || "").trim();
      const isAdminApp = Boolean(body.isAdminApp);

      if (!cid) return new Response(JSON.stringify({ error: "رمز الباركود غير صالح" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      const qrRaw = await env.LOCKS.get(`pc_qr_${cid}`);
      if (!qrRaw) return new Response(JSON.stringify({ error: "انتهت صلاحية الباركود — حدّث الباركود على الكمبيوتر" }), { status: 410, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      const qrObj = JSON.parse(qrRaw);

      let role = "";
      let permissions = null;
      if (isAdminApp && env.GITHUB_TOKEN && ghToken === String(env.GITHUB_TOKEN).trim()) {
        role = "admin";
        permissions = ADMIN_PC_DEVICE;
      } else if (devId.startsWith("ADM-") || (isAdminApp && devId.startsWith("DEV-"))) {
        const chk = await verifyDevice(env, devId, "android_app");
        if (chk.ok) { role = "admin"; permissions = ADMIN_PC_DEVICE; }
      } else if (devId.startsWith("ACC-")) {
        const chk = await verifyDevice(env, devId, "android_app");
        if (!chk.ok) return new Response(JSON.stringify({ error: chk.reason || "حساب المحاسب غير مفعّل أو موقوف" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
        role = "accountant";
        permissions = chk.device;
      }

      if (!role) {
        return new Response(JSON.stringify({ error: "ربط الكمبيوتر متاح فقط لتطبيق المشرف أو المحاسب المفعّل" }), {
          status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }

      const conflict = await checkSinglePcConflict(env, role, devId || "ADM-ANDROID", qrObj.pcId || "");
      if (conflict) {
        return new Response(JSON.stringify({ error: "🔒 يوجد جهاز كمبيوتر مرتبط حالياً — قم بتسجيل الخروج منه أو إلغاء ربطه من القائمة بالأسفل أولاً" }), {
          status: 409, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const sess = await createPcSession(env, role, devId || "ADM-ANDROID", 525600, `كمبيوتر (${devLabel})`, qrObj.ua || "", permissions, qrObj.pcId || "");
      await env.LOCKS.put(`pc_qr_${cid}`, JSON.stringify({
        status: "approved", token: sess.token, role, ownerId: sess.ownerId, permissions, exp: sess.exp
      }), { expirationTtl: 90 });

      return new Response(JSON.stringify({ ok: true, role, sid: sess.sid, ownerId: sess.ownerId }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
      });
    }

    if (url.pathname === "/pc-logout" && request.method === "POST") {
      if (pcSession && pcSession.sid) {
        await revokeAccountPcSessions(env, pcSession.role, pcSession.ownerId, pcSession.sid);
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
      });
    }

    if (url.pathname === "/pc-session-check" && request.method === "GET") {
      if (!pcSession) return new Response(JSON.stringify({ ok: false, error: "تم إنهاء الجلسة" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      const activeList = await readActivePcSessions(env);
      const stillActive = activeList.some(x => x.sid === pcSession.sid);
      if (!stillActive) {
        return new Response(JSON.stringify({ ok: false, error: "تم إنهاء الجلسة أو ربط جهاز آخر" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
      }
      return new Response(JSON.stringify({ ok: true, role: pcSession.role, ownerId: pcSession.ownerId, sid: pcSession.sid }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
      });
    }

    if (url.pathname === "/pc-set-lock-pass" && request.method === "POST") {
      if (!pcSession || !pcSession.sid) {
        return new Response(JSON.stringify({ error: "انتهت الجلسة" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      }
      const body = await request.json().catch(() => ({}));
      const lockPassword = String(body.lockPassword || "").trim();
      const oldLockPassword = String(body.oldLockPassword || "").trim();
      if (lockPassword.length < 4) {
        return new Response(JSON.stringify({ error: "كلمة مرور القفل المؤقت يجب أن تكون 4 أحرف/أرقام على الأقل" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      }
      const list = await readActivePcSessions(env);
      const idx = list.findIndex(x => x.sid === pcSession.sid);
      if (idx !== -1 && list[idx].lockHash) {
        if (!oldLockPassword) {
          return new Response(JSON.stringify({ error: "❌ أدخل كلمة مرور القفل الحالية أولاً" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
        }
        const calcOld = await sha256Hex(`${list[idx].lockSalt}:${oldLockPassword}`);
        if (calcOld !== list[idx].lockHash) {
          return new Response(JSON.stringify({ error: "❌ كلمة مرور القفل الحالية غير صحيحة" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
        }
      }
      const lockSalt = Math.random().toString(36).slice(2) + Date.now().toString(36);
      const lockHash = await sha256Hex(`${lockSalt}:${lockPassword}`);
      if (idx !== -1) {
        list[idx].lockSalt = lockSalt;
        list[idx].lockHash = lockHash;
        await writeActivePcSessions(env, list);
      }
      return new Response(JSON.stringify({ ok: true, hasLockPass: true }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
      });
    }

    if (url.pathname === "/pc-sessions" && request.method === "GET") {
      const devId = (url.searchParams.get("deviceId") || "").trim().toUpperCase();
      const ghToken = (request.headers.get("X-Admin-Token") || url.searchParams.get("ghToken") || "").trim();
      const isAdminApp = url.searchParams.get("isAdminApp") === "1";
      const isAdminCaller = Boolean(isAdminSessionValid) || Boolean(env.GITHUB_TOKEN && ghToken === String(env.GITHUB_TOKEN).trim()) || devId.startsWith("ADM-") || (isAdminApp && devId.startsWith("DEV-"));
      const isAccCaller = devId.startsWith("ACC-");
      if (!isAdminCaller && !isAccCaller) {
        return new Response(JSON.stringify({ error: "غير مصرح" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      }
      const list = await readActivePcSessions(env);
      const active = list.filter(item => isAdminCaller || item.ownerId === devId);
      return new Response(JSON.stringify({ sessions: active.reverse() }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
      });
    }

    if (url.pathname === "/pc-revoke" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const sid = String(body.sid || "").trim();
      const devId = String(body.deviceId || "").trim().toUpperCase();
      const ghToken = String(body.ghToken || request.headers.get("X-Admin-Token") || "").trim();
      const isAdminApp = Boolean(body.isAdminApp);
      const isAdminCaller = Boolean(isAdminSessionValid) || Boolean(env.GITHUB_TOKEN && ghToken === String(env.GITHUB_TOKEN).trim()) || devId.startsWith("ADM-") || (isAdminApp && devId.startsWith("DEV-"));
      if (!sid) return new Response(JSON.stringify({ error: "sid مطلوب" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      const list = await readActivePcSessions(env);
      const target = list.find(x => x.sid === sid);
      if (target && !isAdminCaller && target.ownerId !== devId) {
        return new Response(JSON.stringify({ error: "غير مصرح" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      }
      await revokeAccountPcSessions(env, "admin", "", sid);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
      });
    }

    const readAdminPassCfg = async () => {
      if (env.LOCKS) {
        const kvVal = await env.LOCKS.get("admin_pass_cfg");
        if (kvVal) return kvVal;
      }
      if (env.R2) {
        try {
          const obj = await env.R2.get("_system/admin_pass_cfg.json");
          if (obj) {
            const r2Val = await obj.text();
            if (r2Val && env.LOCKS) {
              try { await env.LOCKS.put("admin_pass_cfg", r2Val); } catch (_) {}
            }
            return r2Val;
          }
        } catch (_) {}
      }
      return null;
    };
    const writeAdminPassCfg = async (cfgObj) => {
      const raw = JSON.stringify(cfgObj);
      if (env.LOCKS) await env.LOCKS.put("admin_pass_cfg", raw);
      if (env.R2) {
        await env.R2.put("_system/admin_pass_cfg.json", raw, {
          httpMetadata: { contentType: "application/json; charset=utf-8" }
        });
      }
    };

    if (url.pathname === "/admin-status" && request.method === "GET") {
      let initialized = Boolean(env.ADMIN_PASSWORD && String(env.ADMIN_PASSWORD).trim());
      let lockedMinutesLeft = 0;
      const cfgRaw = await readAdminPassCfg();
      if (cfgRaw) initialized = true;
      if (env.LOCKS) {
        const failRaw = await env.LOCKS.get(`admin_fail_${clientIp}`);
        if (failRaw) {
          try {
            const fObj = JSON.parse(failRaw);
            if (fObj.lockedUntil && Date.now() < fObj.lockedUntil) {
              lockedMinutesLeft = Math.ceil((fObj.lockedUntil - Date.now()) / 60000);
            }
          } catch (_) {}
        }
      }
      const accCodeQ = (url.searchParams.get("accCode") || "").trim().toUpperCase();
      let accInitialized = false;
      if (accCodeQ.startsWith("ACC-")) {
        const accKey = `acc_pass_cfg_${accCodeQ}`;
        if (env.LOCKS && await env.LOCKS.get(accKey)) accInitialized = true;
        else if (env.R2) {
          try { if (await env.R2.get(`_system/${accKey}.json`)) accInitialized = true; } catch (_) {}
        }
      }
      return new Response(JSON.stringify({ initialized, accInitialized, lockedMinutesLeft }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
      });
    }

    if (url.pathname === "/admin-login" && request.method === "POST") {
      const _pcHwGate = await checkPcHwCredentials(env, request);
      if (!_pcHwGate.allowed) {
        return new Response(JSON.stringify({ error: "هذا الجهاز غير مصرح له بفتح صفحة الحاسوب — يلزم تصريح المشرف", needsPcHwApproval: true }), {
          status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
        });
      }

      if (!env.LOCKS) {
        return new Response(JSON.stringify({ error: "KV LOCKS غير مربوط" }), { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      }
      const failKey = `admin_fail_${clientIp}`;
      const failRaw = await env.LOCKS.get(failKey);
      let failObj = { count: 0, lockedUntil: 0 };
      if (failRaw) {
        try { failObj = JSON.parse(failRaw); } catch (_) {}
      }
      if (failObj.lockedUntil && Date.now() < failObj.lockedUntil) {
        const mins = Math.ceil((failObj.lockedUntil - Date.now()) / 60000);
        return new Response(JSON.stringify({ error: `🔒 تم حظر المحاولات مؤقتاً لمدة ${mins} دقيقة لحماية حساب المشرف` }), {
          status: 429,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }

      const body = await request.json().catch(() => ({}));
      const unifiedCode = String(body.code || body.accCode || body.admCode || "").trim();
      let upperCode = unifiedCode.toUpperCase();
      const password = String(body.password || "").trim();
      const reqPcId = String(body.pcId || "").trim().slice(0, 64);
      const ttlMinutes = Number(body.ttlMinutes || 525600);

      const activeList = await readActivePcSessions(env);
      const existingSamePc = reqPcId ? activeList.find(x => x && x.pcId && x.pcId === reqPcId) : null;
      if (!unifiedCode) {
        if (!existingSamePc) {
          return new Response(JSON.stringify({
            error: "🔒 تم إلغاء الارتباط — أدخل رمز الجهاز (DEV-... أو ACC-...) مع كلمة المرور، أو امسح باركود QR من الجوال للربط"
          }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
        }
        if (existingSamePc.lockHash) {
          if (!password) {
            return new Response(JSON.stringify({ error: "❌ أدخل كلمة مرور القفل المؤقت الخاصة بهذا الجهاز" }), {
              status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
            });
          }
          const calcLock = await sha256Hex(`${existingSamePc.lockSalt}:${password}`);
          if (calcLock !== existingSamePc.lockHash) {
            return new Response(JSON.stringify({ error: "❌ كلمة مرور القفل المؤقت غير صحيحة" }), {
              status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
            });
          }
          await env.LOCKS.delete(failKey);
          const lockCfg = { lockSalt: existingSamePc.lockSalt, lockHash: existingSamePc.lockHash };
          if (existingSamePc.role === "accountant") {
            const chk = await verifyDevice(env, existingSamePc.ownerId, "android_app");
            if (!chk.ok) return new Response(JSON.stringify({ error: chk.reason || "تم إيقاف الحساب" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
            const sess = await createPcSession(env, "accountant", existingSamePc.ownerId, ttlMinutes, existingSamePc.label || "محاسب", request.headers.get("User-Agent") || "", chk.device, reqPcId, lockCfg);
            return new Response(JSON.stringify({ ok: true, token: sess.token, role: "accountant", ownerId: existingSamePc.ownerId, permissions: chk.device, exp: sess.exp, hasLockPass: true }), {
              status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
            });
          } else {
            const sess = await createPcSession(env, "admin", existingSamePc.ownerId || "ADM-PC", ttlMinutes, existingSamePc.label || "المشرف", request.headers.get("User-Agent") || "", ADMIN_PC_DEVICE, reqPcId, lockCfg);
            return new Response(JSON.stringify({ ok: true, ...sess, hasLockPass: true }), {
              status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
            });
          }
        }
        if (existingSamePc.role === "accountant" && existingSamePc.ownerId) {
          upperCode = String(existingSamePc.ownerId).toUpperCase();
        }
      }

      // === OTP-ONLY LOGIN (QR OR 7-DIGIT APP MAIL CODE, NO STATIC PASSWORD) ===
      const reqOtpCode = String(body.otpCode || "").trim();
      const isOtpOnlyLogin = Boolean(body.otpOnly) || (Boolean(reqOtpCode) && !password);
      if (isOtpOnlyLogin) {
        if (!upperCode) {
          return new Response(JSON.stringify({ error: "❌ أدخل رمز الحساب (DEV-... أو ACC-...) أولاً" }), {
            status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
        if (!reqOtpCode) {
          return new Response(JSON.stringify({ error: "❌ أدخل الرمز المؤقت (7 أرقام) المرسل في بريد التطبيق" }), {
            status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
        const pcIdOtp = String(body.pcId || "").trim().slice(0, 64);
        if (upperCode.startsWith("ACC-")) {
          const chk = await verifyDevice(env, upperCode, "android_app");
          if (!chk.ok) {
            return new Response(JSON.stringify({ error: chk.reason || "حساب المحاسب غير مفعّل أو موقوف" }), {
              status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
            });
          }
          const otpOk = await verifyPcLoginOtp(env, upperCode, reqOtpCode);
          if (!otpOk) {
            return new Response(JSON.stringify({ error: "❌ رمز التحقق غير صحيح أو منتهي الصلاحية" }), {
              status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
            });
          }
          await env.LOCKS.delete(failKey);
          const sess = await createPcSession(env, "accountant", upperCode, ttlMinutes, `محاسب (${chk.device.label || upperCode})`, request.headers.get("User-Agent") || "", chk.device, pcIdOtp);
          return new Response(JSON.stringify({ ok: true, token: sess.token, role: "accountant", ownerId: upperCode, permissions: chk.device, exp: sess.exp, hasLockPass: false }), {
            status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        } else if (upperCode.startsWith("ADM-") || upperCode.startsWith("DEV-")) {
          const chk = await verifyDevice(env, upperCode, "android_app").catch(() => ({ ok: false }));
          if (chk && chk.device && chk.device.isFrozen) {
            return new Response(JSON.stringify({ error: "تم إيقاف صلاحية هذا الحساب" }), {
              status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
            });
          }
          if (upperCode.startsWith("DEV-") && upperCode !== "DEV-A3E6DF49" && (!chk || !chk.ok)) {
            return new Response(JSON.stringify({ error: `❌ الرمز (${upperCode}) غير مسجل` }), {
              status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
            });
          }
          const otpOk = await verifyPcLoginOtp(env, upperCode, reqOtpCode);
          if (!otpOk) {
            return new Response(JSON.stringify({ error: "❌ رمز التحقق غير صحيح أو منتهي الصلاحية" }), {
              status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
            });
          }
          await env.LOCKS.delete(failKey);
          const sess = await createPcSession(env, "admin", upperCode, ttlMinutes, "المشرف (رمز تحقق)", request.headers.get("User-Agent") || "", ADMIN_PC_DEVICE, pcIdOtp);
          return new Response(JSON.stringify({ ok: true, token: sess.token, role: "admin", ownerId: upperCode, permissions: ADMIN_PC_DEVICE, exp: sess.exp, hasLockPass: false }), {
            status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        } else {
          return new Response(JSON.stringify({ error: "❌ أدخل رمز حساب صحيح (يبدأ بـ DEV- أو ADM- أو ACC-)" }), {
            status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
      }

      const loginRole = upperCode.startsWith("ACC-") ? "accountant" : (String(body.role || "admin").trim().toLowerCase() === "accountant" ? "accountant" : "admin");
      const admCode = upperCode;
      const accCode = upperCode;

      if (loginRole === "accountant") {
        if (!accCode.startsWith("ACC-")) {
          return new Response(JSON.stringify({ error: "أدخل كود المحاسب الصحيح (يبدأ بـ ACC-)" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
        }
        if (password.length < 6) {
          return new Response(JSON.stringify({ error: "كلمة مرور المحاسب يجب أن تكون 6 أحرف/أرقام على الأقل" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
        }
        const chk = await verifyDevice(env, accCode, "android_app");
        if (!chk.ok) {
          return new Response(JSON.stringify({ error: chk.reason || "حساب المحاسب غير مفعّل أو موقوف" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
        }
        const accKey = `acc_pass_cfg_${accCode}`;
        let accCfgRaw = env.LOCKS ? await env.LOCKS.get(accKey) : null;
        if (!accCfgRaw && env.R2) {
          try {
            const obj = await env.R2.get(`_system/${accKey}.json`);
            if (obj) {
              accCfgRaw = await obj.text();
              if (accCfgRaw && env.LOCKS) await env.LOCKS.put(accKey, accCfgRaw);
            }
          } catch (_) {}
        }
        if (!accCfgRaw) {
          const salt = Math.random().toString(36).slice(2) + Date.now().toString(36);
          const hash = await sha256Hex(`${salt}:${password}`);
          const raw = JSON.stringify({ salt, hash });
          if (env.LOCKS) await env.LOCKS.put(accKey, raw);
          if (env.R2) await env.R2.put(`_system/${accKey}.json`, raw, { httpMetadata: { contentType: "application/json; charset=utf-8" } });
        } else {
          const cfg = JSON.parse(accCfgRaw);
          const calc = await sha256Hex(`${cfg.salt}:${password}`);
          if (calc !== cfg.hash) {
            const nextCount = (failObj.count || 0) + 1;
            const lockedUntil = nextCount >= 5 ? (Date.now() + 15 * 60 * 1000) : 0;
            await env.LOCKS.put(failKey, JSON.stringify({ count: nextCount, lockedUntil }), { expirationTtl: 1800 });
            const msg = lockedUntil ? "🔒 5 محاولات خاطئة! تم الحظر لمدة 15 دقيقة." : `❌ كلمة مرور المحاسب غير صحيحة (متبقي ${5 - nextCount} محاولات)`;
            return new Response(JSON.stringify({ error: msg }), { status: lockedUntil ? 429 : 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
          }
        }
        await env.LOCKS.delete(failKey);
        const pcId = String(body.pcId || "").trim().slice(0, 64);
        const accConflict = await checkSinglePcConflict(env, "accountant", accCode, pcId);
        if (accConflict) {
          return new Response(JSON.stringify({ error: "🔒 يوجد جهاز كمبيوتر آخر مرتبط حالياً — سجّل الخروج منه أو ألغِ ربطه من الجوال أولاً" }), {
            status: 409, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
        if (!existingSamePc) {
          const otpCode = String(body.otpCode || "").trim();
          if (!otpCode) {
            await issuePcLoginOtp(env, accCode, chk.device.label || accCode);
            return new Response(JSON.stringify({
              requiresOtp: true,
              target: accCode,
              expiresIn: 180, message: "📩 تم إرسال الرمز المؤقت داخل تطبيق المحاسب (خانة البريد)"
            }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
          }
          const otpOk = await verifyPcLoginOtp(env, accCode, otpCode);
          if (!otpOk) {
            return new Response(JSON.stringify({ error: "❌ رمز التحقق من التطبيق غير صحيح أو منتهي الصلاحية" }), {
              status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
            });
          }
        }
        const sess = await createPcSession(env, "accountant", accCode, ttlMinutes, `محاسب (${chk.device.label || accCode})`, request.headers.get("User-Agent") || "", chk.device, pcId);
        return new Response(JSON.stringify({ ok: true, token: sess.token, role: "accountant", ownerId: accCode, permissions: chk.device, exp: sess.exp }), {
          status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }

      if (password.length < 8) {
        return new Response(JSON.stringify({ error: "كلمة مرور المشرف يجب أن تكون 8 أحرف/أرقام على الأقل" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }

      const cfgRaw = await readAdminPassCfg();
      if (!cfgRaw && !(env.ADMIN_PASSWORD && String(env.ADMIN_PASSWORD).trim())) {
        const rawCode = String(body.code || body.admCode || "").trim();
        const isTokenMatch = Boolean(env.GITHUB_TOKEN && rawCode === String(env.GITHUB_TOKEN).trim());
        let isAdmDev = false;
        if (!isTokenMatch && admCode.startsWith("ADM-")) {
          const devCheck = await verifyDevice(env, admCode, "android_app");
          isAdmDev = devCheck.ok;
        }
        if (!isTokenMatch && !isAdmDev) {
          return new Response(JSON.stringify({ error: "أدخل كود المشرف المفعّل (ADM-...) أو توكن GitHub لتعيين كلمة المرور لأول مرة" }), {
            status: 403,
            headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
        const salt = Math.random().toString(36).slice(2) + Date.now().toString(36);
        const hash = await sha256Hex(`${salt}:${password}`);
        await writeAdminPassCfg({ salt, hash });
        await env.LOCKS.delete(failKey);
        const pcId = String(body.pcId || "").trim().slice(0, 64);
      const admConflict = await checkSinglePcConflict(env, "admin", "ADM-PC", pcId);
      if (admConflict) {
        return new Response(JSON.stringify({ error: "🔒 يوجد جهاز كمبيوتر آخر مرتبط حالياً — سجّل الخروج منه أو ألغِ ربطه من الجوال أولاً" }), {
          status: 409, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const sess = await createPcSession(env, "admin", "ADM-PC", ttlMinutes, "المشرف (كلمة مرور)", request.headers.get("User-Agent") || "", ADMIN_PC_DEVICE, pcId);
        return new Response(JSON.stringify({ ok: true, setup: true, ...sess }), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }

      let valid = false;
      if (cfgRaw) {
        const cfg = JSON.parse(cfgRaw);
        const calc = await sha256Hex(`${cfg.salt}:${password}`);
        valid = (calc === cfg.hash);
      } else if (env.ADMIN_PASSWORD && String(env.ADMIN_PASSWORD).trim()) {
        valid = (password === String(env.ADMIN_PASSWORD).trim());
      }

      if (valid && unifiedCode && !upperCode.startsWith("ACC-")) {
        const isTokenMatch = Boolean(env.GITHUB_TOKEN && unifiedCode === String(env.GITHUB_TOKEN).trim());
        let isAdmDev = false;
        if (!isTokenMatch && (upperCode.startsWith("ADM-") || upperCode.startsWith("DEV-"))) {
          const devCheck = await verifyDevice(env, upperCode, "android_app").catch(() => ({ ok: false }));
          if (devCheck && devCheck.device && devCheck.device.isFrozen) {
            return new Response(JSON.stringify({ error: "تم إيقاف صلاحية هذا الحساب" }), {
              status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
            });
          }
          isAdmDev = true;
        }
        if (!isTokenMatch && !isAdmDev) {
          return new Response(JSON.stringify({ error: "❌ رمز الجهاز غير مفعّل أو غير صحيح — تأكد من رمز DEV-... أو ADM-... أو امسح الباركود QR" }), {
            status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
      }
      if (!valid) {
        const nextCount = (failObj.count || 0) + 1;
        const lockedUntil = nextCount >= 5 ? (Date.now() + 15 * 60 * 1000) : 0;
        await env.LOCKS.put(failKey, JSON.stringify({ count: nextCount, lockedUntil }), { expirationTtl: 1800 });
        const msg = lockedUntil
          ? "🔒 5 محاولات خاطئة! تم حظر الدخول لمدة 15 دقيقة."
          : `❌ كلمة المرور غير صحيحة (متبقي ${5 - nextCount} محاولات)`;
        return new Response(JSON.stringify({ error: msg }), {
          status: lockedUntil ? 429 : 403,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }

      await env.LOCKS.delete(failKey);
      const pcId = String(body.pcId || "").trim().slice(0, 64);
      const admConflict = await checkSinglePcConflict(env, "admin", "ADM-PC", pcId);
      if (admConflict) {
        return new Response(JSON.stringify({ error: "🔒 يوجد جهاز كمبيوتر آخر مرتبط حالياً — سجّل الخروج منه أو ألغِ ربطه من الجوال أولاً" }), {
          status: 409, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      if (!existingSamePc) {
        const otpTarget = (upperCode.startsWith("ADM-") || upperCode.startsWith("DEV-")) ? upperCode : "ALL_ADMIN";
        const otpCode = String(body.otpCode || "").trim();
        if (!otpCode) {
          await issuePcLoginOtp(env, otpTarget, otpTarget === "ALL_ADMIN" ? "المشرف الرئيسي" : otpTarget);
          return new Response(JSON.stringify({
            requiresOtp: true,
            target: otpTarget,
            expiresIn: 180, message: "📩 تم إرسال الرمز المؤقت داخل تطبيق المشرف (خانة البريد)"
          }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
        }
        const otpOk = await verifyPcLoginOtp(env, otpTarget, otpCode);
        if (!otpOk) {
          return new Response(JSON.stringify({ error: "❌ رمز التحقق من التطبيق غير صحيح أو منتهي الصلاحية" }), {
            status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
      }
      const sess = await createPcSession(env, "admin", (upperCode.startsWith("ADM-") || upperCode.startsWith("DEV-")) ? upperCode : "ADM-PC", ttlMinutes, "المشرف (كلمة مرور)", request.headers.get("User-Agent") || "", ADMIN_PC_DEVICE, pcId);
      return new Response(JSON.stringify({ ok: true, ...sess }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
      });
    }

    if (url.pathname === "/admin-verify-pass" && request.method === "POST") {
      if (!isAdminSessionValid) {
        return new Response(JSON.stringify({ error: "انتهت جلسة المشرف" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      }
      const body = await request.json().catch(() => ({}));
      const pass = String(body.password || "").trim();
      const cfgRaw = await readAdminPassCfg();
      let valid = false;
      if (cfgRaw) {
        const cfg = JSON.parse(cfgRaw);
        valid = (await sha256Hex(`${cfg.salt}:${pass}`)) === cfg.hash;
      } else if (env.ADMIN_PASSWORD && String(env.ADMIN_PASSWORD).trim()) {
        valid = (pass === String(env.ADMIN_PASSWORD).trim());
      }
      if (!valid) {
        return new Response(JSON.stringify({ error: "❌ كلمة مرور المشرف الحالية غير صحيحة" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
    }

    if (url.pathname === "/admin-change-pass" && request.method === "POST") {
      if (!isAdminSessionValid) {
        return new Response(JSON.stringify({ error: "انتهت جلسة المشرف — أعد تسجيل الدخول" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      }
      const body = await request.json().catch(() => ({}));
      const oldPass = String(body.oldPassword || "").trim();
      const newPass = String(body.newPassword || "").trim();
      if (!oldPass) {
        return new Response(JSON.stringify({ error: "❌ أدخل كلمة المرور الحالية أولاً" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      }
      const cfgRaw = await readAdminPassCfg();
      let oldValid = false;
      if (cfgRaw) {
        const cfg = JSON.parse(cfgRaw);
        oldValid = (await sha256Hex(`${cfg.salt}:${oldPass}`)) === cfg.hash;
      } else if (env.ADMIN_PASSWORD && String(env.ADMIN_PASSWORD).trim()) {
        oldValid = (oldPass === String(env.ADMIN_PASSWORD).trim());
      }
      if (!oldValid) {
        return new Response(JSON.stringify({ error: "❌ كلمة المرور الحالية غير صحيحة" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      }
      if (newPass.length < 8) {
        return new Response(JSON.stringify({ error: "كلمة المرور الجديدة يجب أن تكون 8 أحرف/أرقام على الأقل" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      }
      const salt = Math.random().toString(36).slice(2) + Date.now().toString(36);
      const hash = await sha256Hex(`${salt}:${newPass}`);
      await writeAdminPassCfg({ salt, hash });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
    }

    if (url.pathname === "/account-delete-status" && request.method === "GET") {
      const devId = (url.searchParams.get("deviceId") || "").trim().toUpperCase();
      let deleted = false;
      if (devId) {
        if (env.R2) {
          try {
            const obj = await env.R2.get("_system/deleted_accounts.json");
            if (obj) {
              const arr = JSON.parse(await obj.text());
              if (Array.isArray(arr) && arr.includes(devId)) deleted = true;
            }
          } catch (_) {}
        }
        if (!deleted && env.LOCKS) {
          try { if (await env.LOCKS.get(`deleted_${devId}`)) deleted = true; } catch (_) {}
        }
      }
      return new Response(JSON.stringify({ deleted }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
      });
    }

    if (url.pathname === "/admin-delete-account" && request.method === "POST") {
      if (!isAdminSessionValid) {
        return new Response(JSON.stringify({ error: "انتهت جلسة المشرف — أعد تسجيل الدخول" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      }
      const body = await request.json().catch(() => ({}));
      const targetId = String(body.deviceId || "").trim().toUpperCase();
      if (!targetId) {
        return new Response(JSON.stringify({ error: "معرّف الحساب مطلوب" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      }
      // 1. Remove from devices.json on GitHub
      const res = await ghFetch(env, "devices.json");
      if (res.ok) {
        const devices = await res.json().catch(() => []);
        if (Array.isArray(devices)) {
          const remaining = devices.filter(d => String(d.deviceId || "").trim().toUpperCase() !== targetId);
          await ghPutFile(env, "devices.json", toBase64Utf8(JSON.stringify(remaining, null, 2)), `Permanently delete account ${targetId}`);
        }
      }
      // 2. Revoke PC sessions for this account
      await revokeAccountPcSessions(env, targetId.startsWith("ACC-") ? "accountant" : "admin", targetId);
      // 3. Delete credentials, OTPs, KV device lock, and mail
      if (env.LOCKS) {
        try { await env.LOCKS.delete(targetId); } catch (_) {}
        try { await env.LOCKS.delete(`acc_pass_cfg_${targetId}`); } catch (_) {}
        try { await env.LOCKS.delete(`pc_otp_${targetId}`); } catch (_) {}
        try { await env.LOCKS.put(`deleted_${targetId}`, "1", { expirationTtl: 30 * 86400 }); } catch (_) {}
      }
      if (env.R2) {
        try { await env.R2.delete(`_system/acc_pass_cfg_${targetId}.json`); } catch (_) {}
        try { await env.R2.delete(`_system/pc_otp_${targetId}.json`); } catch (_) {}
        try {
          const mail = await readAppMail(env);
          const keptMail = mail.filter(m => String(m.target || "").toUpperCase() !== targetId);
          await env.R2.put("_system/app_mail.json", JSON.stringify(keptMail), { httpMetadata: { contentType: "application/json; charset=utf-8" } });
        } catch (_) {}
        try {
          let delList = [];
          const dObj = await env.R2.get("_system/deleted_accounts.json");
          if (dObj) {
            const parsed = JSON.parse(await dObj.text());
            if (Array.isArray(parsed)) delList = parsed;
          }
          if (!delList.includes(targetId)) delList.push(targetId);
          await env.R2.put("_system/deleted_accounts.json", JSON.stringify(delList.slice(-200)), { httpMetadata: { contentType: "application/json" } });
        } catch (_) {}
      }
      return new Response(JSON.stringify({ ok: true, deleted: targetId }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
      });
    }

    // === PER-DEVICE ADMIN VAULT PASSWORD + DEVICES MANAGE ACCESS (v272) ===
    const vaultSha256 = async (plain) => {
      const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("cpc_vault_v1:" + String(plain || "")));
      return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("");
    };
    const readVaultLock = async () => {
      const vr = await ghFetch(env, "vault_lock.json");
      if (!vr.ok) return { hash: "", updatedAt: 0 };
      const vj = await vr.json().catch(() => ({}));
      return { hash: String(vj.hash || ""), updatedAt: Number(vj.updatedAt || 0) };
    };
    const readDevicesList = async () => {
      const dr = await ghFetch(env, "devices.json");
      if (!dr.ok) return [];
      const arr = await dr.json().catch(() => []);
      return Array.isArray(arr) ? arr : [];
    };
    const getCurrentPcDeviceRecord = async () => {
      const curOwner = String((pcSession && pcSession.ownerId) || "").trim().toUpperCase();
      if (!curOwner) return null;
      const list = await readDevicesList();
      return list.find(d => d && String(d.deviceId || "").trim().toUpperCase() === curOwner) || null;
    };

    if (url.pathname === "/admin-vault-status" && request.method === "GET") {
      if (!isAnyPcSessionValid) {
        return new Response(JSON.stringify({ error: "انتهت الجلسة — أعد تسجيل الدخول" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      }
      if (isAdminSessionValid) {
        const vLock = await readVaultLock();
        return new Response(JSON.stringify({ ok: true, hasPassword: Boolean(vLock.hash), updatedAt: vLock.updatedAt, mode: "admin" }), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
        });
      }
      const me = await getCurrentPcDeviceRecord();
      const myPass = String((me && me.invAdminPassword) || "").trim();
      return new Response(JSON.stringify({ ok: true, hasPassword: myPass.length >= 4, mode: "per_device" }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
      });
    }

    if (url.pathname === "/admin-vault-set" && request.method === "POST") {
      if (!isAdminSessionValid) {
        return new Response(JSON.stringify({ error: "تعيين أو تغيير كلمة سر الصلاحيات للمشرف فقط" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      }
      const body = await request.json().catch(() => ({}));
      const newPass = String(body.password || "").trim();
      const oldPass = String(body.oldPassword || "").trim();
      if (newPass.length < 4) {
        return new Response(JSON.stringify({ error: "كلمة سر الصلاحيات يجب أن تكون 4 أحرف/أرقام على الأقل" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      }
      const vLock = await readVaultLock();
      if (vLock.hash) {
        if (!oldPass) {
          return new Response(JSON.stringify({ error: "أدخل كلمة سر الصلاحيات الحالية أولاً" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
        }
        const oldHash = await vaultSha256(oldPass);
        if (oldHash !== vLock.hash) {
          return new Response(JSON.stringify({ error: "كلمة سر الصلاحيات الحالية غير صحيحة" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
        }
      }
      const newHash = await vaultSha256(newPass);
      const savedObj = { hash: newHash, updatedAt: Date.now() };
      const putV = await ghPutFile(env, "vault_lock.json", toBase64Utf8(JSON.stringify(savedObj, null, 2)), "Update admin permission vault password");
      return new Response(JSON.stringify({ ok: putV.ok, hasPassword: putV.ok, updatedAt: savedObj.updatedAt }), {
        status: putV.ok ? 200 : 500,
        headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
      });
    }

    if (url.pathname === "/admin-vault-verify" && request.method === "POST") {
      if (!isAnyPcSessionValid) {
        return new Response(JSON.stringify({ error: "انتهت الجلسة — أعد تسجيل الدخول" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      }
      const body = await request.json().catch(() => ({}));
      const pass = String(body.password || "").trim();
      if (isAdminSessionValid) {
        const vLock = await readVaultLock();
        if (!vLock.hash) {
          return new Response(JSON.stringify({ ok: false, needsAdminSetup: true, error: "لم يقم المشرف بتعيين كلمة سر صلاحيات المخزون والموظفين بعد" }), {
            status: 423, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
          });
        }
        const h = await vaultSha256(pass);
        if (h !== vLock.hash) {
          const meAdm = await getCurrentPcDeviceRecord();
          const admDevPass = String((meAdm && meAdm.invAdminPassword) || "").trim();
          if (!admDevPass || pass !== admDevPass) {
            return new Response(JSON.stringify({ ok: false, error: "كلمة سر الصلاحيات غير صحيحة" }), {
              status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
            });
          }
        }
        return new Response(JSON.stringify({ ok: true, verified: true }), {
          status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
        });
      }
      // Per-device individual password check for Accountant / Web accounts
      const me = await getCurrentPcDeviceRecord();
      const myPass = String((me && me.invAdminPassword) || "").trim();
      if (myPass.length < 4) {
        return new Response(JSON.stringify({ ok: false, needsAdminSetup: true, error: "لم يقم المشرف بتعيين رمز خاص لهذا الحساب بعد — راجع المشرف" }), {
          status: 423, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
        });
      }
      if (pass !== myPass) {
        return new Response(JSON.stringify({ ok: false, error: "كلمة السر الخاصة بهذا الحساب غير صحيحة" }), {
          status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
        });
      }
      return new Response(JSON.stringify({ ok: true, verified: true }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
      });
    }

    if (url.pathname === "/admin-vouchers-archive") {
      if (!isAdminSessionValid) {
        return new Response(JSON.stringify({ error: "غير مصرح — أرشيف سندات الفروع للمشرف الرئيسي فقط" }), {
          status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
        });
      }
      if (request.method === "GET") {
        const vouchers = hasR2(env) ? await readAllVouchersR2(env) : [];
        return new Response(JSON.stringify({ ok: true, vouchers }), {
          status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
        });
      }
      if (request.method === "DELETE") {
        const body = await request.json().catch(() => ({}));
        const fromDate = String(body.fromDate || "").trim();
        const toDate = String(body.toDate || "").trim();
        const branchFilter = String(body.branch || "").trim();
        if (!fromDate || !toDate) {
          return new Response(JSON.stringify({ error: "يرجى تحديد تاريخ البداية وتاريخ النهاية" }), {
            status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
        const toKsaDate = (ts) => {
          const n = Number(ts || 0);
          if (!n) return "";
          return new Date(n + 3 * 3600 * 1000).toISOString().slice(0, 10);
        };
        const shouldRemove = (v) => {
          const br = String(v?.fromBranch || v?.branch || "").trim();
          if (branchFilter && br !== branchFilter) return false;
          const d = toKsaDate(v?.createdAt || v?.updatedAt);
          if (!d) return false;
          return d >= fromDate && d <= toDate;
        };
        let removed = 0;
        if (hasR2(env)) {
          let cursor = undefined;
          do {
            const listed = await env.R2.list({ prefix: "vouchers/", cursor });
            await Promise.all((listed?.objects || []).map(async (o) => {
              const rawArr = await env.R2.get(o.key).then(r => r ? r.json().catch(() => []) : []).catch(() => []);
              if (!Array.isArray(rawArr) || rawArr.length === 0) return;
              const kept = rawArr.filter(x => !shouldRemove(x));
              const diff = rawArr.length - kept.length;
              if (diff > 0) {
                removed += diff;
                const ownerId = o.key.replace(/^vouchers\//, "").replace(/\.json$/, "");
                await writeDeviceVouchersR2(env, ownerId, kept);
              }
            }));
            cursor = listed?.truncated ? listed.cursor : undefined;
          } while (cursor);
        }
        const vouchers = hasR2(env) ? await readAllVouchersR2(env) : [];
        return new Response(JSON.stringify({ ok: true, removed, vouchers }), {
          status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
        });
      }
      return new Response(JSON.stringify({ error: "Method not allowed" }), {
        status: 405, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
      });
    }

    if (url.pathname === "/admin-branch-voucher-reports") {
      if (!isAdminSessionValid) {
        return new Response(JSON.stringify({ error: "غير مصرح — تقارير سندات تحويلات الفروع للمشرف الرئيسي فقط" }), {
          status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
        });
      }
      if (request.method === "GET") {
        let reports = await readBranchVoucherReportsR2(env);
        const brFlt = (url.searchParams.get("branch") || "").trim();
        const dtFlt = (url.searchParams.get("date") || "").trim();
        if (brFlt) reports = reports.filter(r => String(r.branch || "").trim() === brFlt);
        if (dtFlt) reports = reports.filter(r => String(r.dateKey || "").trim() === dtFlt);
        return new Response(JSON.stringify({ ok: true, reports: sortBvrList(reports) }), {
          status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
        });
      }
      if (request.method === "DELETE") {
        const body = await request.json().catch(() => ({}));
        const id = String(body.id || url.searchParams.get("id") || "").trim();
        if (!id) {
          return new Response(JSON.stringify({ error: "معرّف التقرير مفقود" }), {
            status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
        const list = await readBranchVoucherReportsR2(env);
        const kept = list.filter(r => String(r.id || "") !== id);
        await writeBranchVoucherReportsR2(env, kept);
        return new Response(JSON.stringify({ ok: true, removed: list.length - kept.length, reports: sortBvrList(kept) }), {
          status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
        });
      }
    }

    if (url.pathname === "/admin-devices") {
      let allowedDevicesAccess = isAdminSessionValid;
      if (!allowedDevicesAccess && isAnyPcSessionValid) {
        const me = await getCurrentPcDeviceRecord();
        if (me && Boolean(me.allowDevicesManage)) allowedDevicesAccess = true;
      }
      if (!allowedDevicesAccess) {
        return new Response(JSON.stringify({ error: "غير مصرح — يتطلب صلاحية إدارة الأجهزة والموظفين" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      }
      if (request.method === "GET") {
        const devices = await readDevicesList();
        return new Response(JSON.stringify({ devices }), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
        });
      }
      if (request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const devices = Array.isArray(body.devices) ? body.devices : null;
        if (!devices) return new Response(JSON.stringify({ error: "بيانات الأجهزة غير صالحة" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
        const missingPassDev = devices.find(d => d && !String(d.deviceId || "").startsWith("ADM-") && (Boolean(d.allowInventoryUpload) || Boolean(d.allowInventoryDelete) || Boolean(d.allowDevicesManage)) && String(d.invAdminPassword || "").trim().length < 4);
        if (missingPassDev) {
          return new Response(JSON.stringify({
            ok: false,
            needsPerDevicePass: true,
            error: `يجب تعيين رمز منفرد (4 أحرف/أرقام على الأقل) للحساب "${missingPassDev.label || missingPassDev.deviceId}" قبل منحه صلاحية المخزون أو الحذف أو الأجهزة`
          }), { status: 423, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
        }
        const putRes = await ghPutFile(env, "devices.json", toBase64Utf8(JSON.stringify(devices, null, 2)), "Update devices & permissions from Windows Admin");
        return new Response(JSON.stringify({ ok: putRes.ok }), {
          status: putRes.ok ? 200 : 500,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
    }

    if (url.pathname === "/broadcast") {
      const r2Key = "_system/admin_json/broadcast_msg.json";
      if (request.method === "GET") {
        let data = null;
        if (hasR2(env)) {
          try {
            const obj = await env.R2.get(r2Key);
            if (obj) data = await obj.json().catch(() => null);
          } catch (_) {}
        }
        if (!data) {
          try {
            const res = await ghFetch(env, "broadcast_msg.json");
            if (res.ok) data = await res.json().catch(() => null);
          } catch (_) {}
        }
        const msg = String((data && data.message) || "").trim();
        const active = Boolean(msg && (!data || data.active !== false));
        const updatedAt = Number((data && data.updatedAt) || 0);
        return new Response(JSON.stringify({ ok: true, active, message: active ? msg : "", updatedAt }), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
        });
      }
      if (request.method === "POST") {
        let canWrite = Boolean(isAdminSessionValid);
        if (!canWrite) {
          const hdrDev = (request.headers.get("X-Device-Id") || "").trim().toUpperCase();
          const hdrKey = (request.headers.get("X-Client-Key") || "android_app").trim();
          if (hdrDev === "DEV-A3E6DF49") {
            canWrite = true;
          } else if (hdrDev) {
            const chk = await verifyDevice(env, hdrDev, hdrKey).catch(() => ({ ok: false }));
            if (chk && chk.ok && chk.device && (hdrDev.startsWith("ADM-") || chk.device.deviceRole === "admin")) {
              canWrite = true;
            }
          }
        }
        if (!canWrite) {
          return new Response(JSON.stringify({ error: "غير مصرح — نشر ومسح التعميم للمشرف فقط" }), {
            status: 403,
            headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
        const body = await request.json().catch(() => ({}));
        const msg = String(body.message || "").trim().slice(0, 600);
        const active = Boolean(msg && body.active !== false);
        const payload = { active, message: active ? msg : "", updatedAt: Date.now() };
        if (hasR2(env)) {
          await env.R2.put(r2Key, JSON.stringify(payload), {
            httpMetadata: { contentType: "application/json; charset=utf-8" }
          });
        }
        return new Response(JSON.stringify({ ok: true, ...payload }), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
        });
      }
    }

    if (url.pathname === "/admin-json") {
      if (!isAnyPcSessionValid) {
        return new Response(JSON.stringify({ error: "انتهت الجلسة — أعد تسجيل الدخول" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      }
      const allowed = new Set(["inbox_sheets.json", "reports.json", "help_messages.json", "item_images_index.json", "broadcast_msg.json", "audit_log.json"]);
      const file = (url.searchParams.get("file") || "").trim();
      if (!allowed.has(file)) {
        return new Response(JSON.stringify({ error: "ملف غير مسموح" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      }
      const r2Key = `_system/admin_json/${file}`;
      if (request.method === "GET") {
        if (hasR2(env)) {
          try {
            const obj = await env.R2.get(r2Key);
            if (obj) {
              const data = await obj.json().catch(() => null);
              return new Response(JSON.stringify({ data }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
            }
          } catch (_) {}
        }
        const res = await ghFetch(env, file);
        if (!res.ok) return new Response(JSON.stringify({ data: null }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
        const data = await res.json().catch(() => null);
        if (hasR2(env) && data !== null) {
          try {
            await env.R2.put(r2Key, JSON.stringify(data), { httpMetadata: { contentType: "application/json; charset=utf-8" } });
          } catch (_) {}
        }
        return new Response(JSON.stringify({ data }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
      }
      if (request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const serialized = JSON.stringify(body.data);
        if (hasR2(env)) {
          try {
            await env.R2.put(r2Key, serialized, { httpMetadata: { contentType: "application/json; charset=utf-8" } });
            return new Response(JSON.stringify({ ok: true, storage: "r2" }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
          } catch (_) {}
        }
        const putRes = await ghPutFile(env, file, toBase64Utf8(JSON.stringify(body.data, null, 2)), `Update ${file} from Windows Admin`);
        return new Response(JSON.stringify({ ok: putRes.ok }), { status: putRes.ok ? 200 : 500, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      }
    }

    const deviceId = request.headers.get("X-Device-Id") || url.searchParams.get("deviceId") || "";
    const clientKey = request.headers.get("X-Client-Key") || "";
    const _expectedSyncKey = String(env.INFOSOFT_SYNC_KEY || "tsync_up_4_ECKhViTnxoYHJdHEaI9Z6sjHgw8cWS").trim();
    const _givenSyncKey = String(request.headers.get("X-Sync-Upload-Key") || "").trim();
    const syncUploadKeyValid = (url.pathname === "/upload-inventory" && request.method === "POST" && Boolean(_expectedSyncKey) && _givenSyncKey === _expectedSyncKey);
    const auth = syncUploadKeyValid
      ? { ok: true, device: { deviceId: "SYNC-UPLOAD-ONLY", label: "InfoSoft Auto Sync", deviceRole: "uploader", allowInventory: false, allowInventoryUpload: true, allowInventoryDelete: false, allowDevicesManage: false } }
      : (pcSession
        ? { ok: true, device: pcSession.role === "admin" ? ADMIN_PC_DEVICE : (pcSession.device || { deviceId: pcSession.ownerId, deviceRole: "accountant", allowInventory: true, allowCost: true, allowSupplier: true, allowInventoryUpload: false, allowInventoryDelete: false }) }
        : await verifyDevice(env, deviceId, clientKey));

    if (url.pathname === "/transfer-sheets") {
      let devId = (auth.ok && auth.device ? (auth.device.deviceId || "") : "").trim().toUpperCase();
      let isAdmin = auth.ok && (devId.startsWith("ADM-") || auth.device.deviceRole === "admin");
      if (!auth.ok) {
        const adminTok = String(request.headers.get("X-Admin-Token") || "").trim();
        if (adminTok) {
          if (env.GITHUB_TOKEN && adminTok === String(env.GITHUB_TOKEN).trim()) {
            isAdmin = true;
            devId = "ADMIN_SHARED";
          } else {
            try {
              const ghCheck = await fetch(`https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}`, {
                headers: { "Authorization": `Bearer ${adminTok}`, "Accept": "application/vnd.github+json", "User-Agent": "TransferApp-iPhone-Worker" }
              });
              if (ghCheck.ok) {
                const repoInfo = await ghCheck.json();
                if (repoInfo && repoInfo.permissions && repoInfo.permissions.push) {
                  isAdmin = true;
                  devId = "ADMIN_SHARED";
                }
              }
            } catch (_) {}
          }
        }
      }
      if (!auth.ok && !isAdmin) {
        return new Response(JSON.stringify({ error: auth.reason || "غير مصرح" }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      if (request.method === "GET") {
        let items = await readTransferSheetsList(env, devId);
        if (isAdmin && devId !== "ADMIN_SHARED") {
          const shared = await readTransferSheetsList(env, "ADMIN_SHARED");
          const seen = new Set(items.map(x => x.id));
          for (const s of shared) {
            if (!seen.has(s.id)) items.push(s);
          }
          items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
        }
        return new Response(JSON.stringify({ items }), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
        });
      }
      if (request.method === "POST") {
        const body = await request.json();
        const dataBase64 = String(body.dataBase64 || "");
        const fileName = String(body.fileName || "ورقة تحويل");
        const branchName = String(body.branchName || "");
        const itemCount = Number(body.itemCount || 0);
        const id = String(body.id || (Date.now() + "_" + Math.random().toString(36).slice(2, 8)));
        if (!dataBase64) {
          return new Response(JSON.stringify({ error: "بيانات الملف فارغة" }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
        const targetKey = isAdmin ? "ADMIN_SHARED" : devId;
        const current = await readTransferSheetsList(env, targetKey);
        const newItem = {
          id,
          deviceId: devId,
          fileName,
          branchName,
          itemCount,
          dataBase64,
          createdAt: Number(body.createdAt || Date.now())
        };
        const updated = [newItem, ...current.filter(x => x.id !== id)].slice(0, 25);
        const ok = await writeTransferSheetsList(env, targetKey, updated);
        return new Response(JSON.stringify({ ok, id }), {
          status: ok ? 200 : 500,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      if (request.method === "DELETE") {
        const id = (url.searchParams.get("id") || "").trim();
        const current = await readTransferSheetsList(env, devId);
        const updated = id === "all" ? [] : current.filter(x => x.id !== id);
        await writeTransferSheetsList(env, devId, updated);
        if (isAdmin && devId !== "ADMIN_SHARED") {
          const shared = await readTransferSheetsList(env, "ADMIN_SHARED");
          const updatedShared = id === "all" ? [] : shared.filter(x => x.id !== id);
          await writeTransferSheetsList(env, "ADMIN_SHARED", updatedShared);
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
    }

    if (url.pathname === "/auth") {
      const safeAuth = auth.ok && auth.device ? {
        ...auth,
        device: (() => {
          const { invAdminPassword, ...rest } = auth.device;
          return { ...rest, requireInvAdminPass: !!(invAdminPassword && String(invAdminPassword).trim()) };
        })()
      } : auth;
      return new Response(JSON.stringify(safeAuth), {
        status: auth.ok ? 200 : 403,
        headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
      });
    }

    if (url.pathname === "/unlock-device" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const adminTok = String(body.adminToken || "").trim();
      const devId = (auth.ok && auth.device ? (auth.device.deviceId || "") : "").trim().toUpperCase();
      let isAdmin = auth.ok && (devId.startsWith("ADM-") || auth.device.deviceRole === "admin");
      if (!isAdmin && adminTok) {
        if (env.GITHUB_TOKEN && adminTok === String(env.GITHUB_TOKEN).trim()) {
          isAdmin = true;
        } else {
          try {
            const ghCheck = await fetch(`https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}`, {
              headers: { "Authorization": `Bearer ${adminTok}`, "Accept": "application/vnd.github+json", "User-Agent": "TransferApp-iPhone-Worker" }
            });
            if (ghCheck.ok) {
              const repoInfo = await ghCheck.json();
              if (repoInfo && repoInfo.permissions && repoInfo.permissions.push) isAdmin = true;
            }
          } catch (_) {}
        }
      }
      if (!isAdmin) {
        return new Response(JSON.stringify({ error: "صلاحية فك الربط للمشرف فقط" }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const targetId = String(body.targetDeviceId || "").trim().toUpperCase();
      if (!targetId) {
        return new Response(JSON.stringify({ error: "كود الجهاز المستهدف مطلوب" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      if (env.LOCKS) {
        await env.LOCKS.delete(targetId);
      }
      return new Response(JSON.stringify({ ok: true, targetDeviceId: targetId }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
      });
    }

    if (!auth.ok) {
      return new Response(JSON.stringify({ error: auth.reason }), {
        status: 403,
        headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
      });
    }

    if (url.pathname === "/inventory-version" && request.method === "GET") {
      let etag = "";
      let updatedAt = 0;
      let size = 0;
      let latestSeq = 0;
      if (hasR2(env)) {
        try {
          const [head, manifest] = await Promise.all([
            env.R2.head("inventory_fast.json.gz"),
            readDeltaManifest(env)
          ]);
          if (head) {
            etag = head.httpEtag || (`"${head.etag || ""}"`);
            updatedAt = head.uploaded ? head.uploaded.getTime() : 0;
            size = head.size || 0;
          }
          latestSeq = manifest.latestSeq || 0;
        } catch (_) {}
      }
      return new Response(JSON.stringify({ etag, updatedAt, size, latestSeq }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
      });
    }

    if (url.pathname === "/inventory-delta" && request.method === "GET") {
      if (auth.device.allowInventory === false) {
        return new Response(JSON.stringify({ error: "صلاحية المخزون موقوفة من الإدارة" }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const since = Number(url.searchParams.get("since") || 0);
      const hasLocal = url.searchParams.get("hasLocal") === "1";
      const manifest = await readDeltaManifest(env);
      const latestSeq = manifest.latestSeq || 0;
      const deletedItems = await readDeletedItems(env);
      if (latestSeq === 0 || (since > 0 && since >= latestSeq)) {
        return new Response(JSON.stringify({ ok: true, upToDate: true, fullSyncRequired: false, latestSeq, count: 0, items: [], deletedItems }), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
        });
      }
      const allChunks = (manifest.chunks || []).slice().sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0));
      const needed = (since <= 0 && hasLocal)
        ? allChunks
        : allChunks.filter(c => Number(c.seq || 0) > since);
      if ((!hasLocal && since <= 0) || (!hasLocal && manifest.minSeq > 0 && since < manifest.minSeq) || needed.length === 0) {
        if (hasLocal && allChunks.length > 0 && (since <= 0 || (manifest.minSeq > 0 && since < manifest.minSeq))) {
          // fall through using allChunks
        } else {
          return new Response(JSON.stringify({ ok: true, upToDate: false, fullSyncRequired: true, latestSeq, count: 0, items: [], deletedItems }), {
            status: 200,
            headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
          });
        }
      }
      const fetched = await Promise.all(needed.map(async (c) => {
        try {
          const obj = await env.R2.get(c.fileName);
          if (!obj) return null;
          const buf = await obj.arrayBuffer();
          const arr = await gunzipToJson(new Uint8Array(buf));
          return Array.isArray(arr) ? arr : [];
        } catch (_) {
          return null;
        }
      }));
      if (fetched.some(x => x === null)) {
        return new Response(JSON.stringify({ ok: true, upToDate: false, fullSyncRequired: true, latestSeq, count: 0, items: [], deletedItems }), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
        });
      }
      const mergeBc = (a, b) => {
        const seen = new Set(), out = [];
        const add = (s) => String(s || "").split(/[,;\s]+/).forEach(x => {
          const t = x.trim(); if (!t) return; const l = t.toLowerCase();
          if (!seen.has(l)) { seen.add(l); out.push(t); }
        });
        add(a); add(b); return out.join(", ");
      };
      const mergeBr = (a, b) => {
        const m = new Map(), ord = [];
        const put = (x) => {
          if (!Array.isArray(x)) return;
          const n = String(x[0] || "").trim(); if (!n) return;
          const l = n.toLowerCase(); if (!m.has(l)) ord.push(l);
          m.set(l, [n, String(x[1] ?? "0").trim(), String(x[2] ?? "").trim()]);
        };
        (Array.isArray(a) ? a : []).forEach(put); (Array.isArray(b) ? b : []).forEach(put);
        return ord.map(k => m.get(k));
      };
      const mergedMap = new Map();
      for (const rows of fetched) {
        for (const r of rows) {
          if (!Array.isArray(r)) continue;
          if (r[0] === "__DELETE__") {
            const delItem = String(r[1] || "").trim().toLowerCase();
            const delBc = String(r[2] || "").trim().toLowerCase();
            const delMode = String(r[3] || "item").trim();
            if (delMode === "item" && delItem) mergedMap.delete(delItem);
            mergedMap.set(`__DEL__:${delItem}:${delBc}:${delMode}`, r);
            continue;
          }
          const key = String(r[1] || "").trim().toLowerCase() || String(r[0] || "").trim();
          if (!key) continue;
          for (const mk of Array.from(mergedMap.keys())) {
            if (mk.startsWith(`__DEL__:${key}:`) && mk.endsWith(":item")) {
              mergedMap.delete(mk);
            }
          }
          String(r[0] || "").split(/[,;\s]+/).forEach(b => {
            const bl = b.trim().toLowerCase();
            if (bl) {
              mergedMap.delete(`__DEL__:${key}:${bl}:barcode`);
              mergedMap.delete(`__DEL__::${bl}:barcode`);
            }
          });
          const prev = mergedMap.get(key);
          if (!prev) { mergedMap.set(key, r); continue; }
          const out = [...prev];
          out[0] = mergeBc(prev[0], r[0]);
          for (let i = 1; i < 14; i++) {
            if (i === 12) out[12] = mergeBr(prev[12], r[12]);
            else if (String(r[i] ?? "").trim() !== "") out[i] = String(r[i]).trim();
          }
          mergedMap.set(key, out);
        }
      }
      const liveItemKeys = new Set();
      const liveBarcodes = new Set();
      for (const [mk, mv] of mergedMap.entries()) {
        if (mk.startsWith("__DEL__:") || !Array.isArray(mv) || mv[0] === "__DELETE__") continue;
        const itemK = String(mv[1] || "").trim().toLowerCase();
        if (itemK) liveItemKeys.add(itemK);
        String(mv[0] || "").split(/[,;\s]+/).forEach(b => {
          const bl = b.trim().toLowerCase();
          if (bl) liveBarcodes.add(bl);
        });
      }
      const filteredDeletedItems = (Array.isArray(deletedItems) ? deletedItems : []).filter(d => {
        const di = String(d?.itemNumber || "").trim().toLowerCase();
        const db = String(d?.targetBarcode || "").trim().toLowerCase();
        const dm = String(d?.deleteMode || "item").trim();
        if (dm === "barcode") return !(db && liveBarcodes.has(db));
        if (di && liveItemKeys.has(di)) return false;
        return true;
      });
      const items = Array.from(mergedMap.values());
      return new Response(JSON.stringify({ ok: true, upToDate: false, fullSyncRequired: false, latestSeq, count: items.length, items, deletedItems: filteredDeletedItems }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
      });
    }

    if (url.pathname === "/deleted-inventory-items" && request.method === "GET") {
      if (auth.device.allowInventory === false) {
        return new Response(JSON.stringify({ error: "صلاحية المخزون موقوفة من الإدارة" }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const [items, manifest] = await Promise.all([readDeletedItems(env), readDeltaManifest(env)]);
      return new Response(JSON.stringify({ ok: true, latestSeq: manifest.latestSeq || 0, items }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
      });
    }

    if (url.pathname === "/suppliers-index") {
      if (auth.device.allowInventory === false) {
        return new Response(JSON.stringify({ error: "صلاحية المخزون موقوفة من الإدارة" }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const forceRefresh = url.searchParams.get("refresh") === "1";
      const ifNoneMatch = (request.headers.get("If-None-Match") || "").trim();
      if (!forceRefresh && hasR2(env)) {
        try {
          const cached = await env.R2.get("suppliers_index.json");
          if (cached) {
            const etag = cached.httpEtag || (`"${cached.etag || ""}"`);
            if (ifNoneMatch && etag && ifNoneMatch === etag) {
              return new Response(null, { status: 304, headers: { ...corsHeaders, "ETag": etag } });
            }
            return new Response(cached.body, {
              status: 200,
              headers: {
                ...corsHeaders,
                "Content-Type": "application/json; charset=utf-8",
                ...(etag ? { "ETag": etag } : {}),
                "Cache-Control": "no-store"
              }
            });
          }
        } catch (_) {}
      }

      let gzBytes = null;
      if (hasR2(env)) {
        try {
          const obj = await env.R2.get("inventory_fast.json.gz");
          if (obj) gzBytes = new Uint8Array(await obj.arrayBuffer());
        } catch (_) {}
      }
      if (!gzBytes) {
        const invRes = await ghFetch(env, "inventory_fast.json.gz");
        if (!invRes.ok) {
          return new Response(JSON.stringify({ error: "تعذر تحميل المخزون", suppliers: [] }), {
            status: invRes.status || 404,
            headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
        gzBytes = new Uint8Array(await invRes.arrayBuffer());
      }

      const parsed = await gunzipToJson(gzBytes);
      const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.compact) ? parsed.compact : []);
      const sMap = new Map();
      for (const r of list) {
        const rawCode = Array.isArray(r) ? (r[13] ?? "") : (r?.supplierCode ?? "");
        const code = String(rawCode).trim().replace(/\.0+$/, "");
        const name = String(Array.isArray(r) ? (r[3] ?? "") : (r?.supplier ?? "")).trim();
        if (code && name && !sMap.has(code)) sMap.set(code, name);
      }
      const suppliers = Array.from(sMap.entries()).map(([code, name]) => ({ code, name }));
      const payloadStr = JSON.stringify({ updatedAt: Date.now(), count: suppliers.length, suppliers });
      if (hasR2(env)) {
        try {
          await env.R2.put("suppliers_index.json", payloadStr, {
            httpMetadata: { contentType: "application/json; charset=utf-8" }
          });
        } catch (_) {}
      }
      return new Response(payloadStr, {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
      });
    }

    if (url.pathname === "/inventory") {
      if (auth.device.allowInventory === false) {
        return new Response(JSON.stringify({ error: "صلاحية المخزون موقوفة من الإدارة" }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const ifNoneMatch = (request.headers.get("If-None-Match") || "").trim();
      if (hasR2(env)) {
        try {
          const obj = await env.R2.get("inventory_fast.json.gz");
          if (obj) {
            const etag = obj.httpEtag || (`"${obj.etag || obj.uploaded?.getTime?.() || ""}"`);
            if (ifNoneMatch && etag && ifNoneMatch === etag) {
              return new Response(null, { status: 304, headers: { ...corsHeaders, "ETag": etag } });
            }
            const deltaManifest = await readDeltaManifest(env);
            return new Response(obj.body, {
              status: 200,
              headers: {
                ...corsHeaders,
                "Content-Type": "application/gzip",
                ...(etag ? { "ETag": etag } : {}),
                "X-Inventory-Seq": String(deltaManifest.baseSeq || 0),
                "Cache-Control": "no-store"
              }
            });
          }
        } catch (_) {}
      }
      const invRes = await ghFetch(env, "inventory_fast.json.gz");
      if (!invRes.ok) {
        return new Response(JSON.stringify({ error: "تعذر تحميل المخزون" }), {
          status: invRes.status || 404,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const etag = invRes.headers.get("ETag") || "";
      if (ifNoneMatch && etag && ifNoneMatch === etag) {
        return new Response(null, { status: 304, headers: { ...corsHeaders, "ETag": etag } });
      }
      const buf = await invRes.arrayBuffer();
      return new Response(buf, {
        status: 200,
        headers: {
          ...corsHeaders,
          "Content-Type": "application/gzip",
          ...(etag ? { "ETag": etag } : {}),
          "Cache-Control": "no-store"
        }
      });
    }

    if (url.pathname === "/item-image") {
      if (auth.device.allowShowItemImages === false) {
        return new Response(JSON.stringify({ error: "ليست لديك صلاحية عرض الصور" }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const key = (url.searchParams.get("key") || "").trim();
      if (!key) return new Response(null, { status: 404, headers: corsHeaders });
      if (hasR2(env)) {
        try {
          const r2Img = await env.R2.get(`item_images/${key}.jpg`);
          if (r2Img) {
            return new Response(await r2Img.arrayBuffer(), {
              status: 200,
              headers: {
                ...corsHeaders,
                "Content-Type": "image/jpeg",
                "Cache-Control": "private, max-age=3600"
              }
            });
          }
        } catch (_) {}
      }
      const idxRes = await ghFetch(env, "item_images_index.json");
      if (!idxRes.ok) return new Response(null, { status: 404, headers: corsHeaders });
      const idx = await idxRes.json();
      const path = idx[key];
      if (!path) return new Response(null, { status: 404, headers: corsHeaders });
      const imgRes = await ghFetch(env, path);
      if (!imgRes.ok) return new Response(null, { status: 404, headers: corsHeaders });
      const buf = await imgRes.arrayBuffer();
      return new Response(buf, {
        status: 200,
        headers: {
          ...corsHeaders,
          "Content-Type": "image/jpeg",
          "Cache-Control": "private, max-age=3600"
        }
      });
    }

    if (url.pathname === "/upload-image" && request.method === "POST") {
      if (!auth.device.allowPhotoUpload) {
        return new Response(JSON.stringify({ error: "ليست لديك صلاحية إضافة صور" }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const { key, imageBase64 } = await request.json();
      if (!key || !imageBase64) {
        return new Response(JSON.stringify({ error: "بيانات الصورة غير مكتملة" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const remotePath = `item_images/${key}.jpg`;
      if (hasR2(env)) {
        await env.R2.put(remotePath, base64ToBytes(imageBase64), { httpMetadata: { contentType: "image/jpeg" } });
        return new Response(JSON.stringify({ ok: true, path: remotePath, storage: "r2" }), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const upImg = await ghPutFile(env, remotePath, imageBase64, `Upload item image ${key} from iPhone`);
      if (!upImg.ok) {
        return new Response(JSON.stringify({ error: "تأكد أن التوكن يملك صلاحية الكتابة (Read & write)" }), {
          status: 500,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      let idx = {};
      const idxRes = await ghFetch(env, "item_images_index.json");
      if (idxRes.ok) {
        try { idx = await idxRes.json(); } catch (_) { idx = {}; }
      }
      idx[key] = remotePath;
      const upIdx = await ghPutFile(env, "item_images_index.json", toBase64Utf8(JSON.stringify(idx, null, 2)), `Update item_images_index for ${key}`);
      return new Response(JSON.stringify({ ok: upIdx.ok, path: remotePath }), {
        status: upIdx.ok ? 200 : 500,
        headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
      });
    }

    if (url.pathname === "/transfer" && request.method === "POST") {
      if (!auth.device.allowTransferTab || !auth.device.allowSubmissions) {
        return new Response(JSON.stringify({ error: "ليست لديك صلاحية إرسال الترحيل" }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const submission = await request.json();
      const getMeta = await ghFetch(env, "inbox_sheets.json", "application/vnd.github+json");
      let existing = [];
      let sha = "";
      if (getMeta.ok) {
        const meta = await getMeta.json();
        sha = meta.sha || "";
        const rawText = atob((meta.content || "").replace(/\n/g, ""));
        const bytes = Uint8Array.from(rawText, c => c.charCodeAt(0));
        existing = JSON.parse(new TextDecoder().decode(bytes));
      }
      if (!Array.isArray(existing)) existing = [];
      existing.unshift(submission);

      const putRes = await fetch(`https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/inbox_sheets.json`, {
        method: "PUT",
        headers: {
          "Authorization": `Bearer ${env.GITHUB_TOKEN}`,
          "Accept": "application/vnd.github+json",
          "Content-Type": "application/json; charset=utf-8",
          "User-Agent": "TransferApp-iPhone-Worker"
        },
        body: JSON.stringify({
          message: `iPhone transfer from ${auth.device.label || auth.device.deviceId}`,
          content: toBase64Utf8(JSON.stringify(existing, null, 2)),
          ...(sha ? { sha } : {})
        })
      });
      return new Response(JSON.stringify({ ok: putRes.ok }), {
        status: putRes.ok ? 200 : 500,
        headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
      });
    }

    if (url.pathname === "/vouchers") {
      const devId = (auth.device.deviceId || "").trim().toUpperCase();
      const isAdm = devId.startsWith("ADM-") || auth.device.deviceRole === "admin";
      if (!auth.device.allowBranchVouchers && !isAdm) {
        return new Response(JSON.stringify({ error: "ليست لديك صلاحية سندات إنفوسوفت" }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }

      if (hasR2(env)) {
        if (request.method === "GET") {
          const vouchers = isAdm ? await readAllVouchersR2(env) : await readDeviceVouchersR2(env, devId);
          return new Response(JSON.stringify({ vouchers }), {
            status: 200,
            headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
          });
        }
        if (request.method === "POST") {
          const body = await request.json();
          const action = String(body.action || "");
          if (action === "add" && body.voucher) {
            const v = body.voucher;
            const list = await readDeviceVouchersR2(env, devId);
            const newItem = {
              id: String(v.id || (Date.now() + "_" + Math.random().toString(36).slice(2, 8))),
              voucherNo: String(v.voucherNo || "").trim(),
              fromBranch: String(v.fromBranch || "").trim(),
              toDestination: String(v.toDestination || "").trim(),
              merchantName: String(v.merchantName || "").trim(),
              cartons: Number(v.cartons || 0),
              bags: Number(v.bags || 0),
              parcels: Number(v.parcels || 0),
              notes: String(v.notes || "").trim(),
              createdAt: Number(v.createdAt || Date.now()),
              createdBy: String(auth.device.label || devId),
              deviceId: devId,
              archived: false,
              deleted: false
            };
            const updated = await writeDeviceVouchersR2(env, devId, [newItem, ...list]);
            const respList = isAdm ? await readAllVouchersR2(env) : updated;
            return new Response(JSON.stringify({ ok: true, vouchers: respList }), {
              status: 200,
              headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
            });
          } else if ((action === "edit" && body.id && body.voucher) || (action === "delete" && body.id) || (action === "restore" && body.id)) {
            const applyItemOp = (arr) => {
              if (action === "edit") {
                const v = body.voucher;
                return arr.map(x => x.id === body.id ? {
                  ...x,
                  voucherNo: String(v.voucherNo || x.voucherNo || "").trim(),
                  fromBranch: String(v.fromBranch || x.fromBranch || "").trim(),
                  toDestination: String(v.toDestination || x.toDestination || "").trim(),
                  merchantName: String(v.merchantName !== undefined ? v.merchantName : (x.merchantName || "")).trim(),
                  cartons: Number(v.cartons || 0),
                  bags: Number(v.bags || 0),
                  parcels: Number(v.parcels || 0),
                  notes: String(v.notes !== undefined ? v.notes : (x.notes || "")).trim()
                } : x);
              }
              if (action === "delete") return arr.filter(x => x.id !== body.id);
              return arr.map(x => x.id === body.id ? { ...x, deleted: false, archived: false } : x);
            };
            let list = await readDeviceVouchersR2(env, devId);
            if (list.some(x => x.id === body.id)) {
              await writeDeviceVouchersR2(env, devId, applyItemOp(list));
            } else if (isAdm) {
              let cursor = undefined;
              let found = false;
              do {
                const listed = await env.R2.list({ prefix: "vouchers/", cursor });
                for (const o of (listed?.objects || [])) {
                  const rawArr = await env.R2.get(o.key).then(r => r ? r.json().catch(() => []) : []).catch(() => []);
                  if (Array.isArray(rawArr) && rawArr.some(x => x.id === body.id)) {
                    const ownerId = o.key.replace(/^vouchers\//, "").replace(/\.json$/, "");
                    await writeDeviceVouchersR2(env, ownerId, applyItemOp(rawArr));
                    found = true;
                    break;
                  }
                }
                cursor = !found && listed?.truncated ? listed.cursor : undefined;
              } while (cursor);
            }
            const respList = isAdm ? await readAllVouchersR2(env) : await readDeviceVouchersR2(env, devId);
            return new Response(JSON.stringify({ ok: true, vouchers: respList }), {
              status: 200,
              headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
            });
          } else if (action === "archive_all" || action === "bulk_delete_archive") {
            if (action === "bulk_delete_archive" && !isAdm) {
              return new Response(JSON.stringify({ error: "حذف الأرشيف نهائياً من صلاحية المشرف فقط" }), {
                status: 403,
                headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
              });
            }
            const targetIds = new Set(Array.isArray(body.ids) ? body.ids.map(String) : []);
            const applyBulkOp = (arr) => {
              if (action === "archive_all") {
                return arr.map(x => (!x.deleted && !x.archived) ? { ...x, archived: true } : x);
              }
              return arr.filter(x => {
                if (targetIds.size > 0) return !targetIds.has(String(x.id));
                return !(x.archived || x.deleted);
              });
            };
            if (isAdm) {
              let cursor = undefined;
              do {
                const listed = await env.R2.list({ prefix: "vouchers/", cursor });
                await Promise.all((listed?.objects || []).map(async (o) => {
                  const rawArr = await env.R2.get(o.key).then(r => r ? r.json().catch(() => []) : []).catch(() => []);
                  if (Array.isArray(rawArr) && rawArr.length > 0) {
                    const ownerId = o.key.replace(/^vouchers\//, "").replace(/\.json$/, "");
                    await writeDeviceVouchersR2(env, ownerId, applyBulkOp(rawArr));
                  }
                }));
                cursor = listed?.truncated ? listed.cursor : undefined;
              } while (cursor);
            } else {
              const list = await readDeviceVouchersR2(env, devId);
              await writeDeviceVouchersR2(env, devId, applyBulkOp(list));
            }
            const respList = isAdm ? await readAllVouchersR2(env) : await readDeviceVouchersR2(env, devId);
            return new Response(JSON.stringify({ ok: true, vouchers: respList }), {
              status: 200,
              headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
            });
          } else {
            return new Response(JSON.stringify({ error: "إجراء غير صالح" }), {
              status: 400,
              headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
            });
          }
        }
      }

      if (request.method === "GET") {
        const vRes = await ghFetch(env, "branch_vouchers.json");
        if (vRes.status === 404) {
          return new Response(JSON.stringify({ vouchers: [] }), {
            status: 200,
            headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
          });
        }
        if (!vRes.ok) {
          return new Response(JSON.stringify({ error: "تعذر جلب السندات" }), {
            status: vRes.status,
            headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
        let list = [];
        try { list = await vRes.json(); } catch (_) { list = []; }
        const rawList = Array.isArray(list) ? list : [];
        return new Response(JSON.stringify({ vouchers: rawList }), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
        });
      }
      if (request.method === "POST") {
        const body = await request.json();
        const action = String(body.action || "");
        const vRes = await ghFetch(env, "branch_vouchers.json");
        let list = [];
        if (vRes.ok) {
          try {
            const parsed = await vRes.json();
            if (Array.isArray(parsed)) list = parsed;
          } catch (_) {}
        }
        if (action === "add" && body.voucher) {
          const v = body.voucher;
          const newItem = {
            id: String(v.id || (Date.now() + "_" + Math.random().toString(36).slice(2, 8))),
            voucherNo: String(v.voucherNo || "").trim(),
            fromBranch: String(v.fromBranch || "").trim(),
            toDestination: String(v.toDestination || "").trim(),
            merchantName: String(v.merchantName || "").trim(),
            cartons: Number(v.cartons || 0),
            bags: Number(v.bags || 0),
            parcels: Number(v.parcels || 0),
            notes: String(v.notes || "").trim(),
            createdAt: Number(v.createdAt || Date.now()),
            createdBy: String(auth.device.label || devId),
            deviceId: devId,
            archived: false,
            deleted: false
          };
          list = [newItem, ...list];
        } else if (action === "edit" && body.id && body.voucher) {
          const v = body.voucher;
          list = list.map(x => x.id === body.id ? {
            ...x,
            voucherNo: String(v.voucherNo || x.voucherNo || "").trim(),
            fromBranch: String(v.fromBranch || x.fromBranch || "").trim(),
            toDestination: String(v.toDestination || x.toDestination || "").trim(),
            merchantName: String(v.merchantName !== undefined ? v.merchantName : (x.merchantName || "")).trim(),
            cartons: Number(v.cartons || 0),
            bags: Number(v.bags || 0),
            parcels: Number(v.parcels || 0),
            notes: String(v.notes !== undefined ? v.notes : (x.notes || "")).trim()
          } : x);
        } else if (action === "delete" && body.id) {
          list = list.filter(x => x.id !== body.id);
        } else if (action === "restore" && body.id) {
          list = list.map(x => x.id === body.id ? { ...x, deleted: false, archived: false } : x);
        } else if (action === "archive_all") {
          list = list.map(x => {
            if (!x.deleted && !x.archived && (isAdm || (x.deviceId || "").trim().toUpperCase() === devId)) {
              return { ...x, archived: true };
            }
            return x;
          });
        } else if (action === "bulk_delete_archive") {
          const targetIds = new Set(Array.isArray(body.ids) ? body.ids.map(String) : []);
          list = list.filter(x => {
            const belongs = isAdm || (x.deviceId || "").trim().toUpperCase() === devId;
            if (!belongs) return true;
            if (targetIds.size > 0) return !targetIds.has(String(x.id));
            return !(x.archived || x.deleted);
          });
        } else {
          return new Response(JSON.stringify({ error: "إجراء غير صالح" }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
        const putRes = await ghPutFile(env, "branch_vouchers.json", toBase64Utf8(JSON.stringify(list)), `Web voucher ${action} by ${devId}`);
        if (!putRes.ok) {
          const errTxt = await putRes.text().catch(() => "");
          return new Response(JSON.stringify({ error: `تعذر حفظ السند في السحابة (HTTP ${putRes.status}) ${errTxt.slice(0, 120)}` }), {
            status: 500,
            headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
        return new Response(JSON.stringify({ ok: true, vouchers: list }), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
    }

    if (url.pathname === "/branch-voucher-reports" && request.method === "POST") {
      const devId = (auth.device.deviceId || "").trim().toUpperCase();
      const isAdm = devId.startsWith("ADM-") || auth.device.deviceRole === "admin";
      if (!auth.device.allowBranchVouchers && !isAdm) {
        return new Response(JSON.stringify({ error: "ليست لديك صلاحية سندات إنفوسوفت" }), {
          status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      if (!hasR2(env)) {
        return new Response(JSON.stringify({ error: "التخزين السحابي غير متاح" }), {
          status: 500, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const body = await request.json().catch(() => ({}));
      const branch = String(body.branch || "غير محدد").trim().slice(0, 120);
      const now = Date.now();
      const fallbackDate = new Date(now + 3 * 3600 * 1000).toISOString().slice(0, 10);
      const dateKey = String(body.dateKey || fallbackDate).trim().slice(0, 10);
      const dateLabel = String(body.dateLabel || dateKey).trim().slice(0, 60);
      const rangeLabel = String(body.rangeLabel || "").trim().slice(0, 120);
      const printedBy = String(body.printedBy || auth.device.label || devId).trim().slice(0, 100);
      const rawRows = Array.isArray(body.rows) ? body.rows : [];
      if (!rawRows.length) {
        return new Response(JSON.stringify({ error: "التقرير فارغ" }), {
          status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const rows = rawRows.slice(0, 500).map(r => ({
        voucherNo: String(r.voucherNo || "").trim(),
        merchantName: String(r.merchantName || "—").trim(),
        qty: String(r.qty || "").trim(),
        cartons: Number(r.cartons || 0),
        bags: Number(r.bags || 0),
        parcels: Number(r.parcels || 0),
        reason: String(r.reason || "").trim(),
        notes: String(r.notes || "").trim(),
        fromBranch: String(r.fromBranch || "").trim(),
        toDestination: String(r.toDestination || "").trim(),
        createdBy: String(r.createdBy || "").trim()
      }));
      const totals = {
        count: rows.length,
        cartons: rows.reduce((s, r) => s + r.cartons, 0),
        bags: rows.reduce((s, r) => s + r.bags, 0),
        parcels: rows.reduce((s, r) => s + r.parcels, 0)
      };
      const normKey = s => String(s || "").trim().replace(/\s+/g, " ").toLowerCase();
      const reportKey = `${normKey(branch)}__${dateKey}__${normKey(rangeLabel || "daily")}`;
      const canonicalRows = [...rows].sort((a, b) =>
        (a.voucherNo + "|" + a.merchantName + "|" + a.qty + "|" + a.reason + "|" + a.notes)
          .localeCompare(b.voucherNo + "|" + b.merchantName + "|" + b.qty + "|" + b.reason + "|" + b.notes)
      );
      const contentHash = await sha256HexBvr(JSON.stringify({ branch: normKey(branch), dateKey, rangeLabel: normKey(rangeLabel), totals, rows: canonicalRows }));

      const list = await readBranchVoucherReportsR2(env);
      const existingIdx = list.findIndex(item => item && item.reportKey === reportKey);
      if (existingIdx >= 0) {
        const ex = list[existingIdx];
        if (ex.contentHash === contentHash) {
          return new Response(JSON.stringify({ ok: true, action: "unchanged", id: ex.id, revision: ex.revision || 1 }), {
            status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
          });
        }
        const updated = {
          ...ex,
          branch,
          dateKey,
          dateLabel,
          rangeLabel,
          printedBy,
          deviceId: devId,
          rows,
          totals,
          contentHash,
          previousUpdatedAt: ex.updatedAt || ex.firstSavedAt || now,
          updatedAt: now,
          revision: Number(ex.revision || 1) + 1
        };
        list[existingIdx] = updated;
        await writeBranchVoucherReportsR2(env, sortBvrList(list));
        return new Response(JSON.stringify({ ok: true, action: "updated", id: updated.id, revision: updated.revision }), {
          status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
        });
      }
      const created = {
        id: `bvr_${now}_${Math.random().toString(36).slice(2, 7)}`,
        reportKey,
        branch,
        dateKey,
        dateLabel,
        rangeLabel,
        printedBy,
        deviceId: devId,
        rows,
        totals,
        contentHash,
        firstSavedAt: now,
        updatedAt: now,
        revision: 1
      };
      list.unshift(created);
      await writeBranchVoucherReportsR2(env, sortBvrList(list));
      return new Response(JSON.stringify({ ok: true, action: "created", id: created.id, revision: 1 }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
      });
    }

    if (url.pathname === "/quick-print") {
      const devId = (auth.device.deviceId || "").trim().toUpperCase();
      const allowWa = devId.startsWith("ADM-") || (auth.device.allowWhatsAppShare !== false && (auth.device.allowWhatsAppShare === true || auth.device.allowBranchVouchers === true || devId.startsWith("ACC-")));
      if (!allowWa && !auth.device.allowBranchVouchers) {
        return new Response(JSON.stringify({ error: "صلاحية إرسال فواتير الواتساب والطباعة ملغية لهذا الجهاز من قبل المشرف" }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      if (request.method === "GET") {
        const items = await readQuickPrintList(env, devId);
        return new Response(JSON.stringify({ items }), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
        });
      }
      if (request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        if (body.action === "mark_opened") {
          const targetId = String(body.id || "").trim();
          const current = await readQuickPrintList(env, devId);
          const now = Date.now();
          const updated = current.map(x => x && x.id === targetId ? { ...x, opened: true, openedAt: x.openedAt || now } : x);
          const ok = await writeQuickPrintList(env, devId, updated, `Quick print mark opened ${targetId}`);
          return new Response(JSON.stringify({ ok }), {
            status: ok ? 200 : 500,
            headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
        if (!allowWa) {
          return new Response(JSON.stringify({ error: "صلاحية الإرسال للحاسوب ملغية لهذا الجهاز من قبل المشرف" }), {
            status: 403,
            headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
        const dataBase64 = String(body.dataBase64 || "");
        const mimeType = String(body.mimeType || "application/octet-stream");
        const fileName = String(body.fileName || "ملف");
        const note = String(body.note || "").trim();
        const source = String(body.source || "").trim();
        const id = String(body.id || (Date.now() + "_" + Math.random().toString(36).slice(2, 8)));
        if (!dataBase64) {
          return new Response(JSON.stringify({ error: "بيانات الملف فارغة" }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
        const current = await readQuickPrintList(env, devId);
        const newItem = {
          id,
          deviceId: devId,
          fileName,
          mimeType,
          dataBase64,
          note,
          source,
          opened: false,
          openedAt: 0,
          createdAt: Number(body.createdAt || Date.now())
        };
        const updated = [newItem, ...current].slice(0, 35);
        const ok = await writeQuickPrintList(env, devId, updated, `Quick print add ${fileName}`);
        return new Response(JSON.stringify({ ok, id }), {
          status: ok ? 200 : 500,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      if (request.method === "DELETE") {
        const id = (url.searchParams.get("id") || "").trim();
        const body = await request.json().catch(() => ({}));
        const ids = Array.isArray(body.ids) ? body.ids.map(x => String(x || "").trim()).filter(Boolean) : [];
        const current = await readQuickPrintList(env, devId);
        let updated = current;
        if (id === "all") updated = [];
        else if (ids.length > 0) {
          const idSet = new Set(ids);
          updated = current.filter(x => !idSet.has(x.id));
        } else if (id) {
          updated = current.filter(x => x.id !== id);
        }
        const ok = await writeQuickPrintList(env, devId, updated, `Quick print delete ${id || ids.length}`);
        return new Response(JSON.stringify({ ok }), {
          status: ok ? 200 : 500,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
    }

    if (url.pathname === "/delete-inventory-item" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const devId = (auth.device.deviceId || "").trim().toUpperCase();
      const isAdminCaller = Boolean(isAdminSessionValid) ||
        devId.startsWith("ADM-") ||
        auth.device.deviceRole === "admin" ||
        (Boolean(body.isAdminApp) && devId.startsWith("DEV-"));
      if (!isAdminCaller && !auth.device.allowInventoryDelete) {
        return new Response(JSON.stringify({ error: "ليست لديك صلاحية حذف الأصناف أو الباركود" }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const itemNumber = String(body.itemNumber || "").trim();
      const targetBarcode = String(body.targetBarcode || body.barcode || "").trim();
      const deleteMode = String(body.deleteMode || "item").trim() === "barcode" ? "barcode" : "item";
      if (!itemNumber && !targetBarcode) {
        return new Response(JSON.stringify({ error: "رقم الصنف أو الباركود مطلوب" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const tombstone = ["__DELETE__", itemNumber, targetBarcode, deleteMode];
      if (hasR2(env)) {
        const curDel = await readDeletedItems(env);
        const keyOf = (d) => `${String(d.itemNumber || "").trim().toLowerCase()}|${String(d.targetBarcode || "").trim().toLowerCase()}|${String(d.deleteMode || "item").trim()}`;
        const newRec = { itemNumber, targetBarcode, deleteMode, ts: Date.now() };
        const nk = keyOf(newRec);
        const filteredDel = curDel.filter(d => keyOf(d) !== nk);
        filteredDel.push(newRec);
        await writeDeletedItems(env, filteredDel);
      }
      const latestSeq = await appendDeltaChunk(env, [tombstone], `حذف ${deleteMode === "barcode" ? "باركود" : "صنف"}: ${targetBarcode || itemNumber}`);
      let totalCount = null;
      if (hasR2(env)) {
        try {
          const fastObj = await env.R2.get("inventory_fast.json.gz");
          if (fastObj) {
            const arr = await gunzipToJson(new Uint8Array(await fastObj.arrayBuffer()));
            if (Array.isArray(arr)) {
              const itemLow = itemNumber.toLowerCase();
              const bcLow = targetBarcode.toLowerCase();
              const nextArr = [];
              let changedFast = false;
              for (const r of arr) {
                if (!Array.isArray(r)) continue;
                const rItem = String(r[1] || "").trim().toLowerCase();
                const rBc = String(r[0] || "");
                const rBcParts = rBc.split(/[,;\s]+/).map(x => x.trim()).filter(Boolean);
                const matchesItem = itemLow && rItem === itemLow;
                const matchesBc = bcLow && rBcParts.some(x => x.toLowerCase() === bcLow);
                if (deleteMode === "barcode" && bcLow && (matchesItem || matchesBc)) {
                  const rem = rBcParts.filter(x => x.toLowerCase() !== bcLow);
                  if (rem.length !== rBcParts.length) {
                    const copy = [...r];
                    copy[0] = rem.join(", ");
                    nextArr.push(copy);
                    changedFast = true;
                  } else {
                    nextArr.push(r);
                  }
                } else if (deleteMode !== "barcode" && ((itemLow && matchesItem) || (!itemLow && matchesBc))) {
                  changedFast = true;
                } else {
                  nextArr.push(r);
                }
              }
              totalCount = nextArr.length;
              if (changedFast) {
                const gzB64 = await gzipJsonToBase64(nextArr);
                await putStorageBytes(
                  env,
                  "inventory_fast.json.gz",
                  base64ToBytes(gzB64),
                  gzB64,
                  `Remove deleted ${deleteMode}: ${targetBarcode || itemNumber}`,
                  "application/gzip"
                );
              }
            }
          }
        } catch (_) {}
      }
      return new Response(JSON.stringify({ ok: true, latestSeq, totalCount, deleteMode, itemNumber, targetBarcode }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
      });
    }

    if (url.pathname === "/inventory-batches" && request.method === "GET") {
      const devId = (auth.device.deviceId || "").trim().toUpperCase();
      if (!auth.device.allowInventoryDelete && !auth.device.allowInventoryUpload && !devId.startsWith("ADM-")) {
        return new Response(JSON.stringify({ error: "ليست لديك صلاحية إدارة المخزون" }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const batches = await fetchInventoryHistory(env);
      const sorted = [...batches].sort((a, b) => (b.uploadedAt || 0) - (a.uploadedAt || 0));
      return new Response(JSON.stringify({ batches: sorted }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
      });
    }

    if (url.pathname === "/upload-inventory" && request.method === "POST") {
      const devId = (auth.device.deviceId || "").trim().toUpperCase();
      const body = await request.json().catch(() => ({}));
      const isAdminCaller = Boolean(isAdminSessionValid) ||
        devId.startsWith("ADM-") ||
        devId === "DEV-A3E6DF49" ||
        auth.device.deviceRole === "admin" ||
        (Boolean(body.isAdminApp) && devId.startsWith("DEV-"));
      if (!isAdminCaller && !auth.device.allowInventoryUpload) {
        return new Response(JSON.stringify({ error: "ليست لديك صلاحية رفع المخزون" }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const reqInvPass = String(auth.device.invAdminPassword || "").trim();
      if (reqInvPass && !isAdminCaller && !syncUploadKeyValid) {
        const givenPass = String(request.headers.get("X-Inv-Admin-Pass") || "").trim();
        if (givenPass !== reqInvPass) {
          return new Response(JSON.stringify({ error: "🔐 كلمة مرور المشرف غير صحيحة — يلزم إذن المشرف للرفع" }), {
            status: 403,
            headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
      }
      const gzipBase64 = String(body.gzipBase64 || "").trim();
      const count = Number(body.count || 0);
      const rawLabel = String(body.label || "").trim() || "مخزون آيفون";
      const mergeMode = String(body.mergeMode || "merge").trim();
      if (!gzipBase64) {
        return new Response(JSON.stringify({ error: "بيانات المخزون فارغة" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const now = Date.now();
      const batchId = `inv_${now}`;
      const batchFile = `inventory_batches/${batchId}.json.gz`;
      const existing = mergeMode === "replace" ? [] : await fetchInventoryHistory(env);
      const oldToDelete = mergeMode === "replace" ? await fetchInventoryHistory(env) : [];
      const newBatch = {
        id: batchId,
        uploadedAt: now,
        itemCount: count,
        fileName: batchFile,
        label: rawLabel
      };
      const allBatches = [...existing, newBatch];

      let mergedGzB64 = gzipBase64;
      let totalCount = count;
      if (existing.length > 0) {
        try {
          const parsedNew = await gunzipToJson(base64ToBytes(gzipBase64));
          const mergedRes = await mergeBatchesToGzipBase64(env, allBatches, { [batchId]: Array.isArray(parsedNew) ? parsedNew : [] });
          mergedGzB64 = mergedRes.gzB64;
          totalCount = mergedRes.count;
        } catch (_) {}
      }

      if (mergeMode === "replace" && hasR2(env)) {
        await snapshotInventoryBeforeReplace(env, now);
      }
      const histJsonStr = JSON.stringify(allBatches, null, 2);
      const [upBatchRes, upHistRes, upFastRes] = await Promise.all([
        putStorageBytes(env, batchFile, base64ToBytes(gzipBase64), gzipBase64, `Upload batch ${rawLabel} from iPhone Web`, "application/gzip"),
        putStorageBytes(env, "inventory_history.json", histJsonStr, toBase64Utf8(histJsonStr), `Update inventory history (${rawLabel})`, "application/json"),
        putStorageBytes(env, "inventory_fast.json.gz", base64ToBytes(mergedGzB64), mergedGzB64, `Publish inventory (${totalCount} items) from iPhone Web (${auth.device.label || devId})`, "application/gzip"),
        ...oldToDelete.filter(b => b.fileName).map(b => deleteStorageKey(env, b.fileName, `Replace old batch ${b.id}`))
      ]);

      const ok = upBatchRes.ok && upHistRes.ok && upFastRes.ok;
      let latestSeq = 0;
      if (ok && hasR2(env)) {
        await env.R2.delete("suppliers_index.json").catch(() => {});
        await updateInvSyncStatus(env, now, totalCount, rawLabel);
        try {
          if (mergeMode === "replace") {
            await resetDeltaManifest(env, now);
            await writeDeletedItems(env, []);
            latestSeq = now;
          } else {
            const parsedForDelta = await gunzipToJson(base64ToBytes(gzipBase64)).catch(() => []);
            if (Array.isArray(parsedForDelta) && parsedForDelta.length > 0) {
              await clearDeletedItemsForRows(env, parsedForDelta);
              if (parsedForDelta.length > 20000) {
                await resetDeltaManifest(env, now);
                latestSeq = now;
              } else {
                latestSeq = await appendDeltaChunk(env, parsedForDelta, rawLabel);
              }
            }
          }
        } catch (_) {}
      }
      return new Response(JSON.stringify({
        ok,
        count: totalCount,
        latestSeq,
        batch: newBatch,
        batches: [...allBatches].sort((a, b) => (b.uploadedAt || 0) - (a.uploadedAt || 0))
      }), {
        status: ok ? 200 : 500,
        headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
      });
    }


    if (url.pathname === "/admin-inv-backups" && request.method === "GET") {
      const devId = (auth.device.deviceId || "").trim().toUpperCase();
      const isAdm = Boolean(isAdminSessionValid) || devId.startsWith("ADM-") || devId === "DEV-A3E6DF49" || auth.device.deviceRole === "admin";
      if (!isAdm) {
        return new Response(JSON.stringify({ error: "للمشرف الرئيسي فقط" }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const [backups, syncStatus] = await Promise.all([
        readJsonFromR2(env, INV_BACKUPS_KEY, []),
        readJsonFromR2(env, INV_SYNC_STATUS_KEY, {})
      ]);
      return new Response(JSON.stringify({ ok: true, backups: Array.isArray(backups) ? backups : [], syncStatus: syncStatus || {} }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
      });
    }

    if (url.pathname === "/admin-inv-restore" && request.method === "POST") {
      const devId = (auth.device.deviceId || "").trim().toUpperCase();
      const isAdm = Boolean(isAdminSessionValid) || devId.startsWith("ADM-") || devId === "DEV-A3E6DF49" || auth.device.deviceRole === "admin";
      if (!isAdm) {
        return new Response(JSON.stringify({ error: "للمشرف الرئيسي فقط" }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const body = await request.json().catch(() => ({}));
      const targetId = String(body.id || "").trim();
      const backups = await readJsonFromR2(env, INV_BACKUPS_KEY, []);
      const hit = (Array.isArray(backups) ? backups : []).find(b => b && b.id === targetId);
      if (!hit || !hit.fileName) {
        return new Response(JSON.stringify({ error: "النسخة الاحتياطية غير موجودة" }), {
          status: 404,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const obj = await env.R2.get(hit.fileName);
      if (!obj) {
        return new Response(JSON.stringify({ error: "ملف النسخة الاحتياطية غير متاح في التخزين" }), {
          status: 404,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const restoreBytes = new Uint8Array(await obj.arrayBuffer());
      await env.R2.put("inventory_fast.json.gz", restoreBytes, {
        httpMetadata: { contentType: "application/gzip" }
      });
      await env.R2.delete("suppliers_index.json").catch(() => {});
      const nowR = Date.now();
      await resetDeltaManifest(env, nowR);
      await updateInvSyncStatus(env, nowR, Number(hit.count || 0), `استرجاع نسخة • ${hit.label || hit.id}`);
      return new Response(JSON.stringify({ ok: true, restored: hit }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
      });
    }

    if (url.pathname === "/upload-inventory-delta" && request.method === "POST") {
      const devId = (auth.device.deviceId || "").trim().toUpperCase();
      const body = await request.json().catch(() => ({}));
      const isAdminCaller = Boolean(isAdminSessionValid) ||
        devId.startsWith("ADM-") ||
        auth.device.deviceRole === "admin" ||
        (Boolean(body.isAdminApp) && devId.startsWith("DEV-"));
      if (!isAdminCaller && !auth.device.allowInventoryUpload) {
        return new Response(JSON.stringify({ error: "ليست لديك صلاحية رفع المخزون" }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const reqInvPass = String(auth.device.invAdminPassword || "").trim();
      if (reqInvPass && !isAdminCaller) {
        const givenPass = String(request.headers.get("X-Inv-Admin-Pass") || "").trim();
        if (givenPass !== reqInvPass) {
          return new Response(JSON.stringify({ error: "🔐 كلمة مرور المشرف غير صحيحة — يلزم إذن المشرف للرفع" }), {
            status: 403,
            headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
      }
      const rawLabel = String(body.label || "").trim() || "تحديث تفاضلي";
      const gzipB64 = String(body.gzipBase64 || "").trim();
      let latestSeq = 0;
      let updatedCount = Number(body.count || 0);

      if (gzipB64 && hasR2(env)) {
        try {
          const gzBytes = base64ToBytes(gzipB64);
          const manifest = await readDeltaManifest(env);
          const now = Date.now();
          const seq = Math.max(now, (manifest.latestSeq || 0) + 1);
          const fileName = `inventory_deltas/delta_${seq}.json.gz`;
          await env.R2.put(fileName, gzBytes, {
            httpMetadata: { contentType: "application/gzip" }
          });
          const cutoff = now - DELTA_RETENTION_MS;
          const kept = [];
          const toDelete = [];
          for (const c of (manifest.chunks || [])) {
            if (Number(c.ts || 0) >= cutoff) kept.push(c);
            else if (c.fileName) toDelete.push(c.fileName);
          }
          kept.push({ seq, ts: now, count: updatedCount || 1, fileName, label: rawLabel });
          while (kept.length > MAX_DELTA_CHUNKS) {
            const removed = kept.shift();
            if (removed?.fileName) toDelete.push(removed.fileName);
          }
          const _cmp = await maybeCompactDeltaChunks(env, kept, toDelete, seq, now, rawLabel);
          const finalKept = _cmp.kept;
          const finalToDelete = _cmp.toDelete;
          for (const fn of finalToDelete) {
            await env.R2.delete(fn).catch(() => {});
          }
          const minSeq = finalKept.length > 0 ? Math.max(manifest.minSeq || 0, finalKept[0].seq - 1) : seq;
          const baseSeq = Number(manifest.baseSeq || 0);
          await writeDeltaManifest(env, { latestSeq: seq, minSeq, baseSeq, chunks: finalKept });
          latestSeq = seq;
          if (updatedCount <= 5000) {
            try {
              const delList = await readDeletedItems(env).catch(() => []);
              if (Array.isArray(delList) && delList.length > 0) {
                const parsedDelta = await gunzipToJson(gzBytes).catch(() => []);
                await clearDeletedItemsForRows(env, parsedDelta);
              }
            } catch (_) {}
          }
        } catch (err) {
          return new Response(JSON.stringify({ error: `خطأ حفظ التحديث التفاضلي: ${String(err?.message || err).slice(0, 140)}` }), {
            status: 500,
            headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
      } else if (Array.isArray(body.items) && body.items.length > 0 && hasR2(env)) {
        await clearDeletedItemsForRows(env, body.items);
        latestSeq = await appendDeltaChunk(env, body.items, rawLabel);
        updatedCount = body.items.length;
      } else {
        return new Response(JSON.stringify({ error: "لا توجد بيانات صالحة في التحديث التفاضلي" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }

      return new Response(JSON.stringify({
        ok: true,
        updatedCount,
        latestSeq
      }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
      });
    }

    if (url.pathname === "/inventory-batches" && request.method === "GET") {
      const devId = (auth.device.deviceId || "").trim().toUpperCase();
      if (!auth.device.allowInventoryDelete && !auth.device.allowInventoryUpload && !devId.startsWith("ADM-")) {
        return new Response(JSON.stringify({ error: "ليست لديك صلاحية إدارة المخزون" }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const batches = await fetchInventoryHistory(env);
      const sorted = [...batches].sort((a, b) => (b.uploadedAt || 0) - (a.uploadedAt || 0));
      return new Response(JSON.stringify({ batches: sorted }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
      });
    }

    if (url.pathname === "/delete-inventory" && (request.method === "POST" || request.method === "DELETE")) {
      const devId = (auth.device.deviceId || "").trim().toUpperCase();
      if (!auth.device.allowInventoryDelete && !devId.startsWith("ADM-")) {
        return new Response(JSON.stringify({ error: "ليست لديك صلاحية حذف المخزون" }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const reqInvPass = String(auth.device.invAdminPassword || "").trim();
      if (reqInvPass && !devId.startsWith("ADM-")) {
        const givenPass = String(request.headers.get("X-Inv-Admin-Pass") || "").trim();
        if (givenPass !== reqInvPass) {
          return new Response(JSON.stringify({ error: "🔐 كلمة مرور المشرف غير صحيحة — يلزم إذن المشرف للحذف" }), {
            status: 403,
            headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
      }
      const body = await request.json().catch(() => ({}));
      const mode = String(body.mode || (body.batchId ? "one" : "all")).trim();
      const batchId = String(body.batchId || "").trim();
      const batches = await fetchInventoryHistory(env);

      if (mode === "one" && batchId) {
        const target = batches.find(b => b.id === batchId);
        const remaining = batches.filter(b => b.id !== batchId);
        if (target && target.fileName) {
          await deleteStorageKey(env, target.fileName, `Delete inventory batch ${target.label || batchId} from iPhone Web`);
        }
        if (remaining.length === 0) {
          await Promise.all([
            deleteStorageKey(env, "inventory_history.json", `Clear inventory history from iPhone Web (${auth.device.label || devId})`),
            deleteStorageKey(env, "inventory_fast.json.gz", `Delete inventory_fast permanently from iPhone Web (${auth.device.label || devId})`),
            deleteStorageKey(env, "inventory.xlsx", `Delete inventory.xlsx permanently from iPhone Web`),
            ...(hasR2(env) ? [env.R2.delete("suppliers_index.json").catch(() => {})] : [])
          ]);
          return new Response(JSON.stringify({ ok: true, deletedAll: true, batches: [], count: 0 }), {
            status: 200,
            headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
        const merged = await mergeBatchesToGzipBase64(env, remaining);
        const remJsonStr = JSON.stringify(remaining, null, 2);
        const [histRes, fastRes] = await Promise.all([
          putStorageBytes(env, "inventory_history.json", remJsonStr, toBase64Utf8(remJsonStr), `Remove batch ${batchId} from history`, "application/json"),
          putStorageBytes(env, "inventory_fast.json.gz", base64ToBytes(merged.gzB64), merged.gzB64, `Rebuild inventory (${merged.count} items) after batch delete`, "application/gzip"),
          ...(hasR2(env) ? [env.R2.delete("suppliers_index.json").catch(() => {})] : [])
        ]);
        const ok = histRes.ok && fastRes.ok;
        return new Response(JSON.stringify({
          ok,
          deletedAll: false,
          count: merged.count,
          batches: [...remaining].sort((a, b) => (b.uploadedAt || 0) - (a.uploadedAt || 0))
        }), {
          status: ok ? 200 : 500,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }

      const delCalls = [
        ...batches.filter(b => b.fileName).map(b => deleteStorageKey(env, b.fileName, `Delete batch ${b.id} permanently`)),
        deleteStorageKey(env, "inventory_history.json", `Delete inventory_history permanently from iPhone Web (${auth.device.label || devId})`),
        deleteStorageKey(env, "inventory_fast.json.gz", `Delete inventory_fast permanently from iPhone Web (${auth.device.label || devId})`),
        deleteStorageKey(env, "inventory.xlsx", `Delete inventory.xlsx permanently from iPhone Web`)
      ];
      await Promise.all(delCalls);
      return new Response(JSON.stringify({ ok: true, deletedAll: true, batches: [], count: 0 }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
      });
    }

    return new Response(JSON.stringify({ error: "Not found" }), {
      status: 404,
      headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
    });
  }
};
