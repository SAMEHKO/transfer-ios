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

async function readTransferSheetsList(env, normId) {
  if (!env.LOCKS) return [];
  const raw = await env.LOCKS.get(`ts_${normId}`);
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch (_) {
    return [];
  }
}

async function writeTransferSheetsList(env, normId, list) {
  if (!env.LOCKS) return false;
  if (!list.length) {
    await env.LOCKS.delete(`ts_${normId}`);
  } else {
    await env.LOCKS.put(`ts_${normId}`, JSON.stringify(list), { expirationTtl: 14 * 24 * 60 * 60 });
  }
  return true;
}

async function readQuickPrintList(env, normId) {
  if (env.LOCKS) {
    const raw = await env.LOCKS.get(`qp_${normId}`);
    if (!raw) return [];
    try {
      const arr = JSON.parse(raw);
      return Array.isArray(arr) ? arr : [];
    } catch (_) {
      return [];
    }
  }
  const res = await ghFetch(env, "quick_print_queue.json");
  if (!res.ok) return [];
  try {
    const all = await res.json();
    return Array.isArray(all) ? all.filter(x => (x.deviceId || "").trim().toUpperCase() === normId) : [];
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

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    const url = new URL(request.url);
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
        return new Response(JSON.stringify({ vouchers: Array.isArray(list) ? list : [] }), {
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

    if (url.pathname === "/quick-print") {
      const devId = (auth.device.deviceId || "").trim().toUpperCase();
      if (!auth.device.allowBranchVouchers && !devId.startsWith("ADM-")) {
        return new Response(JSON.stringify({ error: "ليست لديك صلاحية الطباعة السريعة" }), {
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
        const body = await request.json();
        const dataBase64 = String(body.dataBase64 || "");
        const mimeType = String(body.mimeType || "image/jpeg");
        const fileName = String(body.fileName || "ورقة");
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
          createdAt: Number(body.createdAt || Date.now())
        };
        const updated = [newItem, ...current].slice(0, 10);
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
      if (!gzipBase64) {
        return new Response(JSON.stringify({ error: "بيانات المخزون فارغة" }), {
          status: 400,
          headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
        });
      }
      const upRes = await ghPutFile(
        env,
        "inventory_fast.json.gz",
        gzipBase64,
        `Upload inventory (${count} items) from iPhone Web (${auth.device.label || devId})`
      );
      return new Response(JSON.stringify({ ok: upRes.ok, count }), {
        status: upRes.ok ? 200 : 500,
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
      const cs = new CompressionStream("gzip");
      const writer = cs.writable.getWriter();
      await writer.write(new TextEncoder().encode("[]"));
      await writer.close();
      const gzBuf = await new Response(cs.readable).arrayBuffer();
      const bytes = new Uint8Array(gzBuf);
      let bin = "";
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      const emptyGzB64 = btoa(bin);
      const delRes = await ghPutFile(
        env,
        "inventory_fast.json.gz",
        emptyGzB64,
        `Clear inventory from iPhone Web (${auth.device.label || devId})`
      );
      return new Response(JSON.stringify({ ok: delRes.ok }), {
        status: delRes.ok ? 200 : 500,
        headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
      });
    }

    return new Response(JSON.stringify({ error: "Not found" }), { status: 404, headers: corsHeaders });
  }
};
