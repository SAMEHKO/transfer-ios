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

async function fetchInventoryHistory(env) {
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
    const res = await ghFetch(env, b.fileName);
    if (!res.ok) return [];
    try {
      if (b.fileName.endsWith(".json.gz")) {
        const buf = await res.arrayBuffer();
        const arr = await gunzipToJson(new Uint8Array(buf));
        return Array.isArray(arr) ? arr : [];
      }
      const arr = await res.json();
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
  if (env.LOCKS) {
    if (!deviceList.length) {
      await env.LOCKS.delete(`qp_${normId}`);
    } else {
      await env.LOCKS.put(`qp_${normId}`, JSON.stringify(deviceList), { expirationTtl: 3600 });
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

const STATIC_DOCS_ASSETS = {
  "/": { path: "docs/index.html", type: "text/html; charset=utf-8" },
  "/index.html": { path: "docs/index.html", type: "text/html; charset=utf-8" },
  "/vouchers.html": { path: "docs/vouchers.html", type: "text/html; charset=utf-8" },
  "/manifest.json": { path: "docs/manifest.json", type: "application/json; charset=utf-8" },
  "/logo_watermark.png": { path: "docs/logo_watermark.png", type: "image/png" },
  "/bg_logo.png": { path: "docs/bg_logo.png", type: "image/png" },
  "/apple-touch-icon.png": { path: "docs/apple-touch-icon.png", type: "image/png" }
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
    const deviceId = request.headers.get("X-Device-Id") || url.searchParams.get("deviceId") || "";
    const clientKey = request.headers.get("X-Client-Key") || "";
    const auth = await verifyDevice(env, deviceId, clientKey);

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
      const invRes = await ghFetch(env, "inventory_fast.json.gz");
      if (!invRes.ok) {
        return new Response(JSON.stringify({ error: "تعذر تحميل المخزون" }), {
          status: invRes.status,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const buf = await invRes.arrayBuffer();
      return new Response(buf, {
        status: 200,
        headers: {
          ...corsHeaders,
          "Content-Type": "application/gzip",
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

      const [upBatchRes, upHistRes, upFastRes] = await Promise.all([
        ghPutFile(env, batchFile, gzipBase64, `Upload batch ${rawLabel} from iPhone Web`),
        ghPutFile(env, "inventory_history.json", toBase64Utf8(JSON.stringify(allBatches, null, 2)), `Update inventory history (${rawLabel})`),
        ghPutFile(env, "inventory_fast.json.gz", mergedGzB64, `Publish inventory (${totalCount} items) from iPhone Web (${auth.device.label || devId})`),
        ...oldToDelete.filter(b => b.fileName).map(b => ghDeleteFile(env, b.fileName, `Replace old batch ${b.id}`))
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
          await ghDeleteFile(env, target.fileName, `Delete inventory batch ${target.label || batchId} from iPhone Web`);
        }
        if (remaining.length === 0) {
          await Promise.all([
            ghDeleteFile(env, "inventory_history.json", `Clear inventory history from iPhone Web (${auth.device.label || devId})`),
            ghDeleteFile(env, "inventory_fast.json.gz", `Delete inventory_fast permanently from iPhone Web (${auth.device.label || devId})`),
            ghDeleteFile(env, "inventory.xlsx", `Delete inventory.xlsx permanently from iPhone Web`)
          ]);
          return new Response(JSON.stringify({ ok: true, deletedAll: true, batches: [], count: 0 }), {
            status: 200,
            headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
          });
        }
        const merged = await mergeBatchesToGzipBase64(env, remaining);
        const [histRes, fastRes] = await Promise.all([
          ghPutFile(env, "inventory_history.json", toBase64Utf8(JSON.stringify(remaining, null, 2)), `Remove batch ${batchId} from history`),
          ghPutFile(env, "inventory_fast.json.gz", merged.gzB64, `Rebuild inventory (${merged.count} items) after batch delete`)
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
        ...batches.filter(b => b.fileName).map(b => ghDeleteFile(env, b.fileName, `Delete batch ${b.id} permanently`)),
        ghDeleteFile(env, "inventory_history.json", `Delete inventory_history permanently from iPhone Web (${auth.device.label || devId})`),
        ghDeleteFile(env, "inventory_fast.json.gz", `Delete inventory_fast permanently from iPhone Web (${auth.device.label || devId})`),
        ghDeleteFile(env, "inventory.xlsx", `Delete inventory.xlsx permanently from iPhone Web`)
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
