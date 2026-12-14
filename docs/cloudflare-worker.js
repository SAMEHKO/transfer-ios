const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Device-Id, X-Client-Key, X-Inv-Admin-Pass, X-Admin-Token"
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

async function checkSinglePcConflict(env, role, ownerId, pcId) {
  if (!env.LOCKS) return null;
  const idxRaw = await env.LOCKS.get("pc_sessions_index");
  if (!idxRaw) return null;
  let list = [];
  try { list = JSON.parse(idxRaw); } catch (_) { return null; }
  if (!Array.isArray(list)) return null;
  const safeRole = role === "accountant" ? "accountant" : "admin";
  const safeOwner = String(ownerId || "").trim().toUpperCase();
  const cleanPcId = String(pcId || "").trim();
  const activeKept = [];
  let conflict = null;
  for (const item of list) {
    if (!item || !item.sid || item.exp <= Date.now()) continue;
    const rawSess = await env.LOCKS.get(`pc_sess_${item.sid}`);
    if (!rawSess) continue;
    const sameAccount = safeRole === "admin"
      ? (item.role === "admin")
      : (item.role === "accountant" && String(item.ownerId || "").toUpperCase() === safeOwner);
    if (sameAccount) {
      if (cleanPcId && item.pcId && item.pcId === cleanPcId) {
        // Same PC re-authenticating: replace previous sid cleanly
        await env.LOCKS.delete(`pc_sess_${item.sid}`);
        continue;
      }
      conflict = item;
    }
    activeKept.push(item);
  }
  if (activeKept.length !== list.length) {
    await env.LOCKS.put("pc_sessions_index", JSON.stringify(activeKept), { expirationTtl: 86400 });
  }
  return conflict;
}

async function createPcSession(env, role, ownerId, ttlMinutes = 720, label = "PC", ua = "", deviceObj = null, pcId = "") {
  const mins = Math.max(5, Math.min(1440, Number(ttlMinutes) || 720));
  const exp = Date.now() + mins * 60 * 1000;
  const sid = (crypto.randomUUID ? crypto.randomUUID() : (Date.now().toString(36) + Math.random().toString(36).slice(2, 10))).replace(/[^a-zA-Z0-9_-]/g, "");
  const safeRole = role === "accountant" ? "accountant" : "admin";
  const safeOwner = String(ownerId || (safeRole === "admin" ? "ADM-PC" : "ACC-PC")).trim().toUpperCase();
  const cleanPcId = String(pcId || "").trim().slice(0, 64);
  const payload = `${exp}.${sid}.${safeRole}`;
  const sig = await hmacSign(getAdminSigningSecret(env), payload);
  if (env.LOCKS) {
    const sessData = {
      sid, role: safeRole, ownerId: safeOwner, pcId: cleanPcId, label: String(label || "PC").slice(0, 60),
      ua: String(ua || "").slice(0, 120), createdAt: Date.now(), exp,
      device: deviceObj || null
    };
    await env.LOCKS.put(`pc_sess_${sid}`, JSON.stringify(sessData), { expirationTtl: mins * 60 });
    try {
      const idxRaw = await env.LOCKS.get("pc_sessions_index");
      let list = idxRaw ? JSON.parse(idxRaw) : [];
      if (!Array.isArray(list)) list = [];
      list = list.filter(item => item && item.sid !== sid && item.exp > Date.now()).slice(-29);
      const ownerName = String((deviceObj && deviceObj.label) || (safeRole === "admin" ? "المشرف الرئيسي" : safeOwner)).trim().slice(0, 60);
      list.push({ sid, role: safeRole, ownerId: safeOwner, ownerName, pcId: cleanPcId, label: sessData.label, createdAt: sessData.createdAt, exp });
      await env.LOCKS.put("pc_sessions_index", JSON.stringify(list), { expirationTtl: 86400 });
    } catch (_) {}
  }
  return { token: `${payload}.${sig}`, sid, role: safeRole, ownerId: safeOwner, exp };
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
  "/admin-icon.png": { path: "docs/admin-icon.png", type: "image/png" }
};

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

    // === PUBLIC ACTIVE PC SESSION SUMMARY & FORCE LOGOUT FOR NEW PC LINK ===
    if (url.pathname === "/pc-active-summary" && request.method === "GET") {
      if (!env.LOCKS) return new Response(JSON.stringify({ active: [] }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      const idxRaw = await env.LOCKS.get("pc_sessions_index");
      let list = [];
      try { list = idxRaw ? JSON.parse(idxRaw) : []; } catch (_) {}
      if (!Array.isArray(list)) list = [];
      const active = [];
      const kept = [];
      for (const item of list) {
        if (!item || !item.sid || item.exp <= Date.now()) continue;
        const rawSess = await env.LOCKS.get(`pc_sess_${item.sid}`);
        if (!rawSess) continue;
        let ownerName = item.ownerName || "";
        if (!ownerName) {
          try {
            const parsed = JSON.parse(rawSess);
            ownerName = (parsed.device && parsed.device.label) || (parsed.role === "admin" ? "المشرف الرئيسي" : parsed.ownerId) || "صاحب الحساب";
          } catch (_) {
            ownerName = item.role === "admin" ? "المشرف الرئيسي" : (item.ownerId || "صاحب الحساب");
          }
        }
        kept.push({ ...item, ownerName });
        active.push({
          sid: item.sid,
          ownerName,
          label: item.label || "كمبيوتر",
          createdAt: item.createdAt || 0,
          exp: item.exp || 0
        });
      }
      if (kept.length !== list.length) {
        await env.LOCKS.put("pc_sessions_index", JSON.stringify(kept), { expirationTtl: 86400 });
      }
      return new Response(JSON.stringify({ active }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
      });
    }

    if (url.pathname === "/pc-force-logout" && request.method === "POST") {
      if (!env.LOCKS) return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      const body = await request.json().catch(() => ({}));
      const targetSid = String(body.sid || "").trim();
      const idxRaw = await env.LOCKS.get("pc_sessions_index");
      let list = [];
      try { list = idxRaw ? JSON.parse(idxRaw) : []; } catch (_) {}
      if (!Array.isArray(list)) list = [];
      const kept = [];
      for (const item of list) {
        if (!item || !item.sid) continue;
        if (!targetSid || item.sid === targetSid) {
          await env.LOCKS.delete(`pc_sess_${item.sid}`);
        } else {
          kept.push(item);
        }
      }
      if (targetSid) await env.LOCKS.delete(`pc_sess_${targetSid}`);
      await env.LOCKS.put("pc_sessions_index", JSON.stringify(kept), { expirationTtl: 86400 });
      return new Response(JSON.stringify({ ok: true }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
      });
    }

    // === PC QR LOGIN & REMOTE SESSION MANAGEMENT (WHATSAPP-WEB STYLE) ===
    if (url.pathname === "/pc-qr-new" && request.method === "GET") {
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
      } else if (devId.startsWith("ADM-")) {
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
      const sess = await createPcSession(env, role, devId || "ADM-ANDROID", 720, `كمبيوتر (${devLabel})`, qrObj.ua || "", permissions, qrObj.pcId || "");
      await env.LOCKS.put(`pc_qr_${cid}`, JSON.stringify({
        status: "approved", token: sess.token, role, ownerId: sess.ownerId, permissions, exp: sess.exp
      }), { expirationTtl: 90 });

      return new Response(JSON.stringify({ ok: true, role, sid: sess.sid, ownerId: sess.ownerId }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
      });
    }

    if (url.pathname === "/pc-logout" && request.method === "POST") {
      if (pcSession && pcSession.sid && env.LOCKS) {
        await env.LOCKS.delete(`pc_sess_${pcSession.sid}`);
        const idxRaw = await env.LOCKS.get("pc_sessions_index");
        if (idxRaw) {
          try {
            const filtered = JSON.parse(idxRaw).filter(x => x && x.sid !== pcSession.sid);
            await env.LOCKS.put("pc_sessions_index", JSON.stringify(filtered), { expirationTtl: 86400 });
          } catch (_) {}
        }
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
      });
    }

    if (url.pathname === "/pc-session-check" && request.method === "GET") {
      if (!pcSession) return new Response(JSON.stringify({ ok: false, error: "تم إنهاء الجلسة" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      return new Response(JSON.stringify({ ok: true, role: pcSession.role, ownerId: pcSession.ownerId, sid: pcSession.sid }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
      });
    }

    if (url.pathname === "/pc-sessions" && request.method === "GET") {
      if (!env.LOCKS) return new Response(JSON.stringify({ sessions: [] }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      const devId = (url.searchParams.get("deviceId") || "").trim().toUpperCase();
      const ghToken = (request.headers.get("X-Admin-Token") || url.searchParams.get("ghToken") || "").trim();
      const isAdminCaller = Boolean(env.GITHUB_TOKEN && ghToken === String(env.GITHUB_TOKEN).trim()) || devId.startsWith("ADM-");
      const isAccCaller = devId.startsWith("ACC-");
      if (!isAdminCaller && !isAccCaller) {
        return new Response(JSON.stringify({ error: "غير مصرح" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      }
      const idxRaw = await env.LOCKS.get("pc_sessions_index");
      let list = idxRaw ? JSON.parse(idxRaw) : [];
      if (!Array.isArray(list)) list = [];
      const active = [];
      for (const item of list) {
        if (!item || !item.sid || item.exp <= Date.now()) continue;
        if (!isAdminCaller && item.ownerId !== devId) continue;
        const alive = await env.LOCKS.get(`pc_sess_${item.sid}`);
        if (alive) active.push(item);
      }
      return new Response(JSON.stringify({ sessions: active.reverse() }), {
        status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
      });
    }

    if (url.pathname === "/pc-revoke" && request.method === "POST") {
      if (!env.LOCKS) return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      const body = await request.json().catch(() => ({}));
      const sid = String(body.sid || "").trim();
      const devId = String(body.deviceId || "").trim().toUpperCase();
      const ghToken = String(body.ghToken || request.headers.get("X-Admin-Token") || "").trim();
      const isAdminCaller = Boolean(env.GITHUB_TOKEN && ghToken === String(env.GITHUB_TOKEN).trim()) || devId.startsWith("ADM-");
      if (!sid) return new Response(JSON.stringify({ error: "sid مطلوب" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      const raw = await env.LOCKS.get(`pc_sess_${sid}`);
      if (raw) {
        const sObj = JSON.parse(raw);
        if (!isAdminCaller && sObj.ownerId !== devId) {
          return new Response(JSON.stringify({ error: "غير مصرح" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
        }
        await env.LOCKS.delete(`pc_sess_${sid}`);
      }
      const idxRaw = await env.LOCKS.get("pc_sessions_index");
      if (idxRaw) {
        try {
          const filtered = JSON.parse(idxRaw).filter(x => x && x.sid !== sid);
          await env.LOCKS.put("pc_sessions_index", JSON.stringify(filtered), { expirationTtl: 86400 });
        } catch (_) {}
      }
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
      const upperCode = unifiedCode.toUpperCase();
      const loginRole = upperCode.startsWith("ACC-") ? "accountant" : (String(body.role || "admin").trim().toLowerCase() === "accountant" ? "accountant" : "admin");
      const password = String(body.password || "").trim();
      const admCode = upperCode;
      const accCode = upperCode;
      const ttlMinutes = Number(body.ttlMinutes || 720);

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
      const sess = await createPcSession(env, "admin", "ADM-PC", ttlMinutes, "المشرف (كلمة مرور)", request.headers.get("User-Agent") || "", ADMIN_PC_DEVICE, pcId);
      return new Response(JSON.stringify({ ok: true, ...sess }), {
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
      });
    }

    if (url.pathname === "/admin-change-pass" && request.method === "POST") {
      if (!isAdminSessionValid) {
        return new Response(JSON.stringify({ error: "انتهت جلسة المشرف — أعد تسجيل الدخول" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      }
      const body = await request.json().catch(() => ({}));
      const newPass = String(body.newPassword || "").trim();
      if (newPass.length < 8) {
        return new Response(JSON.stringify({ error: "كلمة المرور الجديدة يجب أن تكون 8 أحرف/أرقام على الأقل" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      }
      const salt = Math.random().toString(36).slice(2) + Date.now().toString(36);
      const hash = await sha256Hex(`${salt}:${newPass}`);
      await writeAdminPassCfg({ salt, hash });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
    }

    if (url.pathname === "/admin-devices") {
      if (!isAdminSessionValid) {
        return new Response(JSON.stringify({ error: "انتهت جلسة المشرف — أعد تسجيل الدخول" }), { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      }
      if (request.method === "GET") {
        const res = await ghFetch(env, "devices.json");
        if (!res.ok) return new Response(JSON.stringify({ devices: [] }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
        const devices = await res.json().catch(() => []);
        return new Response(JSON.stringify({ devices: Array.isArray(devices) ? devices : [] }), {
          status: 200,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
        });
      }
      if (request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const devices = Array.isArray(body.devices) ? body.devices : null;
        if (!devices) return new Response(JSON.stringify({ error: "بيانات الأجهزة غير صالحة" }), { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
        const putRes = await ghPutFile(env, "devices.json", toBase64Utf8(JSON.stringify(devices, null, 2)), "Update devices & permissions from Windows Admin");
        return new Response(JSON.stringify({ ok: putRes.ok }), {
          status: putRes.ok ? 200 : 500,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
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
      if (request.method === "GET") {
        const res = await ghFetch(env, file);
        if (!res.ok) return new Response(JSON.stringify({ data: null }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
        const data = await res.json().catch(() => null);
        return new Response(JSON.stringify({ data }), { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
      }
      if (request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const putRes = await ghPutFile(env, file, toBase64Utf8(JSON.stringify(body.data, null, 2)), `Update ${file} from Windows Admin`);
        return new Response(JSON.stringify({ ok: putRes.ok }), { status: putRes.ok ? 200 : 500, headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" } });
      }
    }

    const deviceId = request.headers.get("X-Device-Id") || url.searchParams.get("deviceId") || "";
    const clientKey = request.headers.get("X-Client-Key") || "";
    const auth = pcSession
      ? { ok: true, device: pcSession.role === "admin" ? ADMIN_PC_DEVICE : (pcSession.device || { deviceId: pcSession.ownerId, deviceRole: "accountant", allowInventory: true, allowCost: true, allowSupplier: true, allowInventoryUpload: false, allowInventoryDelete: false }) }
      : await verifyDevice(env, deviceId, clientKey);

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
            return new Response(obj.body, {
              status: 200,
              headers: {
                ...corsHeaders,
                "Content-Type": "application/gzip",
                ...(etag ? { "ETag": etag } : {}),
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
      if (!auth.device.allowBranchVouchers && !devId.startsWith("ADM-")) {
        return new Response(JSON.stringify({ error: "ليست لديك صلاحية سندات إنفوسوفت" }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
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
        const pruned = pruneOlderThan7Days(rawList);
        if (pruned.length < rawList.length) {
          await ghPutFile(env, "branch_vouchers.json", toBase64Utf8(JSON.stringify(pruned)), "Auto-purge vouchers older than 7 days").catch(() => {});
        }
        return new Response(JSON.stringify({ vouchers: pruned }), {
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
          list = list.map(x => x.id === body.id ? { ...x, deleted: true } : x);
        } else if (action === "restore" && body.id) {
          list = list.map(x => x.id === body.id ? { ...x, deleted: false, archived: false } : x);
        } else if (action === "archive_all") {
          const isAdm = devId.startsWith("ADM-") || auth.device.deviceRole === "admin";
          list = list.map(x => {
            if (!x.deleted && !x.archived && (isAdm || (x.deviceId || "").trim().toUpperCase() === devId)) {
              return { ...x, archived: true };
            }
            return x;
          });
        } else if (action === "bulk_delete_archive") {
          const isAdm = devId.startsWith("ADM-") || auth.device.deviceRole === "admin";
          const targetIds = new Set(Array.isArray(body.ids) ? body.ids.map(String) : []);
          list = list.filter(x => {
            const belongs = isAdm || (x.deviceId || "").trim().toUpperCase() === devId;
            if (!belongs) return true;
            if (targetIds.size > 0) return !targetIds.has(String(x.id));
            return !(x.archived && !x.deleted);
          });
        } else {
          return new Response(JSON.stringify({ error: "إجراء غير صالح" }), {
            status: 400,
            headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
        list = pruneOlderThan7Days(list);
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
        if (!allowWa) {
          return new Response(JSON.stringify({ error: "صلاحية إرسال فواتير الواتساب للطباعة ملغية لهذا الجهاز من قبل المشرف" }), {
            status: 403,
            headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
        const body = await request.json();
        const dataBase64 = String(body.dataBase64 || "");
        const mimeType = String(body.mimeType || "image/jpeg");
        const fileName = String(body.fileName || "فاتورة");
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
          createdAt: Number(body.createdAt || Date.now())
        };
        const updated = [newItem, ...current].slice(0, 25);
        const ok = await writeQuickPrintList(env, devId, updated, `Quick print add ${fileName}`);
        return new Response(JSON.stringify({ ok, id }), {
          status: ok ? 200 : 500,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      if (request.method === "DELETE") {
        const id = (url.searchParams.get("id") || "").trim();
        const current = await readQuickPrintList(env, devId);
        const updated = id === "all" ? [] : current.filter(x => x.id !== id);
        const ok = await writeQuickPrintList(env, devId, updated, `Quick print delete ${id}`);
        return new Response(JSON.stringify({ ok }), {
          status: ok ? 200 : 500,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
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
      if (!auth.device.allowInventoryUpload && !devId.startsWith("ADM-")) {
        return new Response(JSON.stringify({ error: "ليست لديك صلاحية رفع المخزون" }), {
          status: 403,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const reqInvPass = String(auth.device.invAdminPassword || "").trim();
      if (reqInvPass && !devId.startsWith("ADM-")) {
        const givenPass = String(request.headers.get("X-Inv-Admin-Pass") || "").trim();
        if (givenPass !== reqInvPass) {
          return new Response(JSON.stringify({ error: "🔐 كلمة مرور المشرف غير صحيحة — يلزم إذن المشرف للرفع" }), {
            status: 403,
            headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
      }
      const body = await request.json().catch(() => ({}));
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

      const histJsonStr = JSON.stringify(allBatches, null, 2);
      const [upBatchRes, upHistRes, upFastRes] = await Promise.all([
        putStorageBytes(env, batchFile, base64ToBytes(gzipBase64), gzipBase64, `Upload batch ${rawLabel} from iPhone Web`, "application/gzip"),
        putStorageBytes(env, "inventory_history.json", histJsonStr, toBase64Utf8(histJsonStr), `Update inventory history (${rawLabel})`, "application/json"),
        putStorageBytes(env, "inventory_fast.json.gz", base64ToBytes(mergedGzB64), mergedGzB64, `Publish inventory (${totalCount} items) from iPhone Web (${auth.device.label || devId})`, "application/gzip"),
        ...oldToDelete.filter(b => b.fileName).map(b => deleteStorageKey(env, b.fileName, `Replace old batch ${b.id}`))
      ]);

      const ok = upBatchRes.ok && upHistRes.ok && upFastRes.ok;
      return new Response(JSON.stringify({
        ok,
        count: totalCount,
        batch: newBatch,
        batches: [...allBatches].sort((a, b) => (b.uploadedAt || 0) - (a.uploadedAt || 0))
      }), {
        status: ok ? 200 : 500,
        headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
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
            deleteStorageKey(env, "inventory.xlsx", `Delete inventory.xlsx permanently from iPhone Web`)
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
          putStorageBytes(env, "inventory_fast.json.gz", base64ToBytes(merged.gzB64), merged.gzB64, `Rebuild inventory (${merged.count} items) after batch delete`, "application/gzip")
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
