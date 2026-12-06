function jsonResponse(value, init = {}) {
  return new Response(JSON.stringify(value), {
    ...init,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...(init.headers || {}),
    },
  });
}

const FILE_STORAGE_LIMIT = 1_000_000_000;
const FILE_UPLOAD_PART_SIZE = 8 * 1024 * 1024;

function fileError(message, status = 400) {
  return jsonResponse({ error: message }, { status });
}

async function ensureFileStorage(env) {
  return Boolean(env.DB && env.FILES);
}

function cleanFileName(value) {
  if (typeof value !== "string") return "";
  return Array.from(value.normalize("NFC").replace(/[\\/\u0000-\u001f\u007f]/g, " ").trim()).slice(0, 200).join("");
}

function cleanContentType(value) {
  return typeof value === "string" && /^[\w.+-]+\/[\w.+-]+$/.test(value)
    ? value
    : "application/octet-stream";
}

async function releaseIncompleteUpload(env, file) {
  const removed = await env.DB.prepare("DELETE FROM stored_files WHERE id = ?1 AND status = 'uploading' RETURNING size_bytes").bind(file.id).first();
  if (!removed) return;
  if (file.upload_id) {
    try { await env.FILES.resumeMultipartUpload(file.object_key, file.upload_id).abort(); } catch { /* The multipart upload may already be gone. */ }
  }
  try { await env.FILES.delete(file.object_key); } catch { /* No completed object may exist. */ }
  await env.DB.prepare("UPDATE file_storage_usage SET used_bytes = MAX(0, used_bytes - ?1) WHERE id = 1").bind(removed.size_bytes).run();
}

async function cleanupStaleUploads(env) {
  const stale = await env.DB.prepare(
    "SELECT id, object_key, upload_id, size_bytes FROM stored_files WHERE status = 'uploading' AND created_at < datetime('now', '-1 day') LIMIT 100",
  ).all();
  for (const file of stale.results || []) {
    await releaseIncompleteUpload(env, file);
  }
}

async function handleFilesRequest(request, env, url) {
  if (!(await ensureFileStorage(env))) return fileError("File storage is not configured", 503);

  if (url.pathname === "/storage-api/files" && request.method === "GET") {
    await cleanupStaleUploads(env);
    const [files, usage] = await Promise.all([
      env.DB.prepare("SELECT id, file_name AS name, content_type AS contentType, size_bytes AS size, created_at AS createdAt FROM stored_files WHERE status = 'ready' ORDER BY created_at DESC, file_name COLLATE NOCASE").all(),
      env.DB.prepare("SELECT used_bytes AS usedBytes FROM file_storage_usage WHERE id = 1").first(),
    ]);
    return jsonResponse({ files: files.results || [], usedBytes: usage?.usedBytes || 0, limitBytes: FILE_STORAGE_LIMIT });
  }

  const createMatch = url.pathname === "/storage-api/files/upload" && request.method === "POST";
  if (createMatch) {
    let body;
    try { body = await request.json(); } catch { return fileError("Invalid JSON"); }
    const name = cleanFileName(body?.name);
    const size = Number(body?.size);
    if (!name || !Number.isSafeInteger(size) || size < 1 || size > FILE_STORAGE_LIMIT) {
      return fileError("Choose a file between 1 byte and 1 GB.", 400);
    }
    const id = crypto.randomUUID();
    const key = `files/${id}`;
    const contentType = cleanContentType(body?.contentType);
    const reservation = await env.DB.prepare(
      "UPDATE file_storage_usage SET used_bytes = used_bytes + ?1 WHERE id = 1 AND used_bytes + ?1 <= ?2 RETURNING used_bytes",
    ).bind(size, FILE_STORAGE_LIMIT).first();
    if (!reservation) return fileError("The 1 GB storage limit is full. Ask the storage manager to make space.", 413);

    try {
      await env.DB.prepare(
        "INSERT INTO stored_files (id, object_key, file_name, content_type, size_bytes, status, parts_json) VALUES (?1, ?2, ?3, ?4, ?5, 'uploading', '[]')",
      ).bind(id, key, name, contentType, size).run();
      const upload = await env.FILES.createMultipartUpload(key, { httpMetadata: { contentType } });
      await env.DB.prepare("UPDATE stored_files SET upload_id = ?1 WHERE id = ?2").bind(upload.uploadId, id).run();
      return jsonResponse({ id, uploadId: upload.uploadId, partSize: FILE_UPLOAD_PART_SIZE });
    } catch (error) {
      const pending = await env.DB.prepare("SELECT id, object_key, upload_id FROM stored_files WHERE id = ?1").bind(id).first();
      if (pending) await releaseIncompleteUpload(env, pending);
      await env.DB.batch([
        env.DB.prepare("DELETE FROM stored_files WHERE id = ?1").bind(id),
        env.DB.prepare("UPDATE file_storage_usage SET used_bytes = MAX(0, used_bytes - ?1) WHERE id = 1").bind(pending ? 0 : size),
      ]);
      console.error(JSON.stringify({ message: "file upload initialization failed", error: String(error) }));
      return fileError("Could not start the upload.", 500);
    }
  }

  const partMatch = url.pathname.match(/^\/storage-api\/files\/upload\/([\w-]+)\/part\/(\d+)$/);
  if (partMatch && request.method === "PUT") {
    const [, id, partText] = partMatch;
    const file = await env.DB.prepare("SELECT * FROM stored_files WHERE id = ?1 AND status = 'uploading'").bind(id).first();
    if (!file?.upload_id) return fileError("Upload session not found.", 404);
    const partNumber = Number(partText);
    const partCount = Math.ceil(file.size_bytes / FILE_UPLOAD_PART_SIZE);
    const expectedSize = Math.min(FILE_UPLOAD_PART_SIZE, file.size_bytes - ((partNumber - 1) * FILE_UPLOAD_PART_SIZE));
    const contentLengthHeader = request.headers.get("content-length");
    const contentLength = contentLengthHeader === null ? null : Number(contentLengthHeader);
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > partCount ||
        (contentLength !== null && contentLength !== expectedSize) || !request.body) return fileError("Invalid upload part.");
    let parts;
    try { parts = JSON.parse(file.parts_json); } catch { parts = []; }
    if (!Array.isArray(parts) || partNumber !== parts.length + 1) return fileError("Upload parts must be sent in order.", 409);
    try {
      const fixedLengthPart = new FixedLengthStream(expectedSize);
      const uploadPromise = env.FILES.resumeMultipartUpload(file.object_key, file.upload_id)
        .uploadPart(partNumber, fixedLengthPart.readable);
      const bodyPromise = request.body.pipeTo(fixedLengthPart.writable);
      const [uploadedPart] = await Promise.all([uploadPromise, bodyPromise.then(() => null)]);
      parts.push({ partNumber: uploadedPart.partNumber, etag: uploadedPart.etag });
      const update = await env.DB.prepare(
        "UPDATE stored_files SET parts_json = ?1 WHERE id = ?2 AND status = 'uploading' AND parts_json = ?3",
      ).bind(JSON.stringify(parts), id, file.parts_json).run();
      if (!update.meta?.changes) return fileError("Upload changed; retry this file.", 409);
      return jsonResponse({ partNumber: uploadedPart.partNumber });
    } catch (error) {
      await releaseIncompleteUpload(env, file);
      console.error(JSON.stringify({ message: "file upload part failed", id, partNumber, error: String(error) }));
      return fileError("Could not upload this part.", 500);
    }
  }

  const finishMatch = url.pathname.match(/^\/storage-api\/files\/upload\/([\w-]+)\/complete$/);
  if (finishMatch && request.method === "POST") {
    const id = finishMatch[1];
    const file = await env.DB.prepare("SELECT * FROM stored_files WHERE id = ?1 AND status = 'uploading'").bind(id).first();
    if (!file?.upload_id) return fileError("Upload session not found.", 404);
    let parts;
    try { parts = JSON.parse(file.parts_json); } catch { parts = []; }
    if (!Array.isArray(parts) || parts.length !== Math.ceil(file.size_bytes / FILE_UPLOAD_PART_SIZE)) {
      return fileError("The file is not fully uploaded yet.", 409);
    }
    try {
      const object = await env.FILES.resumeMultipartUpload(file.object_key, file.upload_id).complete(parts);
      if (object.size !== file.size_bytes) throw new Error("Uploaded size did not match the reserved size");
      const ready = await env.DB.prepare("UPDATE stored_files SET status = 'ready', upload_id = NULL, parts_json = '[]' WHERE id = ?1 AND status = 'uploading'").bind(id).run();
      if (!ready.meta?.changes) throw new Error("Upload session was already closed");
      return jsonResponse({ ok: true, size: object.size });
    } catch (error) {
      await releaseIncompleteUpload(env, file);
      console.error(JSON.stringify({ message: "file upload completion failed", id, error: String(error) }));
      return fileError("Could not finish the upload. Please retry or choose the file again.", 500);
    }
  }

  const fileMatch = url.pathname.match(/^\/storage-api\/files\/([\w-]+)$/);
  if (fileMatch && request.method === "DELETE") {
    const file = await env.DB.prepare("SELECT object_key, size_bytes FROM stored_files WHERE id = ?1 AND status = 'ready'").bind(fileMatch[1]).first();
    if (!file) return fileError("File not found.", 404);
    try {
      await env.FILES.delete(file.object_key);
      await env.DB.batch([
        env.DB.prepare(
          "UPDATE file_storage_usage SET used_bytes = MAX(0, used_bytes - COALESCE((SELECT size_bytes FROM stored_files WHERE id = ?1 AND status = 'ready'), 0)) WHERE id = 1",
        ).bind(fileMatch[1]),
        env.DB.prepare("DELETE FROM stored_files WHERE id = ?1 AND status = 'ready'").bind(fileMatch[1]),
      ]);
      return jsonResponse({ ok: true });
    } catch (error) {
      console.error(JSON.stringify({ message: "stored file deletion failed", id: fileMatch[1], error: String(error) }));
      return fileError("Could not delete this file. Please retry.", 500);
    }
  }

  if (fileMatch && request.method === "GET") {
    const file = await env.DB.prepare("SELECT object_key, file_name, content_type FROM stored_files WHERE id = ?1 AND status = 'ready'").bind(fileMatch[1]).first();
    if (!file) return fileError("File not found.", 404);
    const object = await env.FILES.get(file.object_key);
    if (!object) return fileError("File not found.", 404);
    const encodedName = encodeURIComponent(file.file_name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
    return new Response(object.body, { headers: {
      "content-type": file.content_type,
      "content-length": String(object.size),
      "content-disposition": `attachment; filename="download"; filename*=UTF-8''${encodedName}`,
      "cache-control": "private, no-store, max-age=0",
      "x-content-type-options": "nosniff",
    } });
  }

  return fileError("Not found.", 404);
}

async function handleDataRequest(request, env) {
  if (!env.DB) return jsonResponse({ error: "Missing D1 database binding" }, { status: 500 });

  if (request.method === "GET") {
    const row = await env.DB.prepare("SELECT payload FROM user_data WHERE user_id = 'public'").first();
    return new Response(row?.payload || "null", {
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }

  if (request.method === "POST") {
    const body = await request.text();
    if (new TextEncoder().encode(body).byteLength > 1_000_000) {
      return jsonResponse({ error: "Data is too large" }, { status: 413 });
    }

    try {
      const parsed = JSON.parse(body);
      if (!parsed || !Array.isArray(parsed.inspectors) || !parsed.global || typeof parsed.global !== "object") {
        return jsonResponse({ error: "Invalid data shape" }, { status: 400 });
      }
    } catch {
      return jsonResponse({ error: "Invalid JSON" }, { status: 400 });
    }

    await env.DB.prepare(
      `INSERT INTO user_data (user_id, payload, updated_at)
       VALUES ('public', ?1, CURRENT_TIMESTAMP)
       ON CONFLICT(user_id) DO UPDATE SET
         payload = excluded.payload,
         updated_at = CURRENT_TIMESTAMP`,
    )
      .bind(body)
      .run();
    return jsonResponse({ ok: true });
  }

  return jsonResponse({ error: "Method not allowed" }, { status: 405 });
}

function parseReportPeriod(url) {
  const activityYear = Number(url.searchParams.get("year"));
  const activityMonth = Number(url.searchParams.get("month"));
  if (!Number.isInteger(activityYear) || activityYear < 2000 || activityYear > 2100 ||
      !Number.isInteger(activityMonth) || activityMonth < 1 || activityMonth > 12) return null;
  return { activityYear, activityMonth };
}

function parseReportAction(body) {
  const inspectorId = Number(body?.inspectorId);
  const activityYear = Number(body?.year);
  const activityMonth = Number(body?.month);
  if (!Number.isSafeInteger(inspectorId) || inspectorId < 1 ||
      !Number.isInteger(activityYear) || activityYear < 2000 || activityYear > 2100 ||
      !Number.isInteger(activityMonth) || activityMonth < 1 || activityMonth > 12) return null;
  return { inspectorId, activityYear, activityMonth };
}

async function handleReportStatusRequest(request, env, url) {
  if (!env.DB) return jsonResponse({ error: "Missing D1 database binding" }, { status: 500 });

  if (request.method === "GET") {
    const period = parseReportPeriod(url);
    if (!period) return jsonResponse({ error: "Invalid report period" }, { status: 400 });
    const result = await env.DB.prepare(
      "SELECT inspector_id AS inspectorId, sent_at AS sentAt, printed_at AS printedAt FROM report_status WHERE activity_year = ?1 AND activity_month = ?2 AND (printed_at IS NULL OR printed_at > datetime('now', '-7 days'))",
    ).bind(period.activityYear, period.activityMonth).all();
    return jsonResponse({ reports: result.results || [] });
  }

  if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, { status: 405 });

  let action;
  try {
    action = parseReportAction(await request.json());
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, { status: 400 });
  }
  if (!action) return jsonResponse({ error: "Invalid report status request" }, { status: 400 });

  if (url.pathname === "/api/report-status/send") {
    await env.DB.prepare(
      `INSERT INTO report_status (inspector_id, activity_year, activity_month, sent_at)
       VALUES (?1, ?2, ?3, CURRENT_TIMESTAMP)
       ON CONFLICT(inspector_id, activity_year, activity_month) DO UPDATE SET sent_at = CURRENT_TIMESTAMP`,
    ).bind(action.inspectorId, action.activityYear, action.activityMonth).run();
    return jsonResponse({ ok: true });
  }

  if (url.pathname === "/api/report-status/printed") {
    await env.DB.prepare(
      "UPDATE report_status SET printed_at = CURRENT_TIMESTAMP WHERE inspector_id = ?1 AND activity_year = ?2 AND activity_month = ?3",
    ).bind(action.inspectorId, action.activityYear, action.activityMonth).run();
    return jsonResponse({ ok: true });
  }

  return jsonResponse({ error: "Not found" }, { status: 404 });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/storage-api/files" || url.pathname.startsWith("/storage-api/files/")) {
      return handleFilesRequest(request, env, url);
    }
    if (url.pathname === "/boss") {
      if (!env.ASSETS) return new Response("Not found", { status: 404 });
      return env.ASSETS.fetch(new Request(new URL("/", url), request));
    }
    if (url.pathname === "/api/report-status" || url.pathname.startsWith("/api/report-status/")) {
      return handleReportStatusRequest(request, env, url);
    }
    if (url.pathname === "/api/data") {
      if (request.method === "GET" && url.searchParams.has("intent")) {
        const intent = url.searchParams.get("intent") === "save" ? "save" : "load";
        return Response.redirect(`${url.origin}/?cloud=${intent}`, 302);
      }
      return handleDataRequest(request, env);
    }

    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("Not found", { status: 404 });
  },
};
