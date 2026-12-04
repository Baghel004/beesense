// ============================================
//  BeeSense Cloud API — Cloudflare Worker + R2
//  Receives WAV uploads and sensor data from ESP32
//  Serves data to the dashboard
// ============================================

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, PUT, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    // Auth: require API key for write operations
    if (request.method === "PUT" || request.method === "POST" || request.method === "DELETE") {
      const auth = request.headers.get("Authorization");
      if (auth !== `Bearer ${env.API_KEY}`) {
        return json({ error: "Unauthorized" }, 401, corsHeaders);
      }
    }

    try {
      // PUT /api/upload/<filename> — store WAV file in R2
      if (path.startsWith("/api/upload/") && request.method === "PUT") {
        const filename = decodeURIComponent(path.replace("/api/upload/", ""));
        const deviceId = request.headers.get("X-Device-Id") || "unknown";

        await env.BUCKET.put(`wav/${deviceId}/${filename}`, request.body, {
          httpMetadata: { contentType: "audio/wav" },
          customMetadata: { deviceId, uploadedAt: new Date().toISOString() },
        });

        return json({ ok: true, file: filename, path: `wav/${deviceId}/${filename}` }, 201, corsHeaders);
      }

      // PUT /api/chunk/<filename>?offset=N&total=T — resumable chunked WAV upload.
      // The device's link stalls every few tens of KB, so whole-file PUTs rarely
      // finish. Chunks are appended to partial/<device>/<file>; once stored bytes
      // reach `total` the object is promoted to wav/<device>/<file>.
      // The SERVER's stored byte count is authoritative and returned in every
      // response ("size"), so the device can resume after drops/reboots without
      // keeping state. Status: 200 = appended, 201 = complete, 409 = wrong offset
      // (seek to "size" and resend).
      if (path.startsWith("/api/chunk/") && request.method === "PUT") {
        const filename = decodeURIComponent(path.slice("/api/chunk/".length));
        const deviceId = request.headers.get("X-Device-Id") || "unknown";
        const offset = Number(url.searchParams.get("offset"));
        const total = Number(url.searchParams.get("total"));
        if (!filename || filename.includes("/") || !Number.isInteger(offset) ||
            !Number.isInteger(total) || offset < 0 || total <= 0) {
          return json({ error: "bad filename/offset/total" }, 400, corsHeaders);
        }

        const finalKey = `wav/${deviceId}/${filename}`;
        const partKey = `partial/${deviceId}/${filename}`;
        const chunk = new Uint8Array(await request.arrayBuffer());

        let part = await env.BUCKET.head(partKey);
        // Counter-style names (rec_000002.wav) can repeat across boots: a partial
        // with a different declared total belongs to another recording.
        if (part && Number(part.customMetadata?.total) !== total) {
          if (offset !== 0) return json({ ok: false, size: 0, reason: "restart" }, 409, corsHeaders);
          await env.BUCKET.delete(partKey);
          part = null;
        }
        const stored = part ? part.size : 0;

        // Already complete (e.g. the final response was lost and the device retried)
        if (!part) {
          const fin = await env.BUCKET.head(finalKey);
          if (fin && fin.size === total) {
            return json({ ok: true, done: true, size: total, path: finalKey }, 201, corsHeaders);
          }
        }

        if (offset > stored) {
          return json({ ok: false, size: stored, reason: "gap" }, 409, corsHeaders);
        }
        if (offset + chunk.length <= stored) {
          // Duplicate of bytes we already have — acknowledge, never append twice
          return json({ ok: true, done: false, size: stored, duplicate: true }, 200, corsHeaders);
        }

        // Append only the bytes past what's stored (handles partial overlap)
        const tail = chunk.subarray(stored - offset);
        const newSize = stored + tail.length;
        if (newSize > total) {
          return json({ ok: false, size: stored, reason: "exceeds total" }, 400, corsHeaders);
        }

        const merged = new Uint8Array(newSize);
        if (stored > 0) {
          const existing = await env.BUCKET.get(partKey);
          if (!existing) return json({ ok: false, size: 0, reason: "partial vanished" }, 409, corsHeaders);
          merged.set(new Uint8Array(await existing.arrayBuffer()), 0);
        }
        merged.set(tail, stored);

        if (newSize === total) {
          await env.BUCKET.put(finalKey, merged, {
            httpMetadata: { contentType: "audio/wav" },
            customMetadata: { deviceId, uploadedAt: new Date().toISOString(), chunked: "1" },
          });
          await env.BUCKET.delete(partKey);
          return json({ ok: true, done: true, size: total, path: finalKey }, 201, corsHeaders);
        }

        await env.BUCKET.put(partKey, merged, {
          customMetadata: { total: String(total), deviceId },
        });
        return json({ ok: true, done: false, size: newSize }, 200, corsHeaders);
      }

      // POST /api/sensor-data — store sensor reading as JSON in R2
      if (path === "/api/sensor-data" && request.method === "POST") {
        const data = await request.json();
        const ts = (data.timestamp || new Date().toISOString()).replace(/[: ]/g, "_");
        const deviceId = data.device_id || "unknown";
        const key = `data/${deviceId}/${ts}.json`;

        await env.BUCKET.put(key, JSON.stringify({ ...data, stored_at: new Date().toISOString() }), {
          httpMetadata: { contentType: "application/json" },
        });

        return json({ ok: true, key }, 201, corsHeaders);
      }

      // GET /api/files?device=<id>&limit=<n> — newest WAV files first
      // R2 lists keys alphabetically, so a plain limit:100 returned the 100
      // alphabetically-first (oldest-named) files and hid new recordings.
      // List everything, sort by upload time, return the newest `limit`.
      if (path === "/api/files" && request.method === "GET") {
        const deviceId = url.searchParams.get("device") || "beesense-01";
        const limit = clampInt(url.searchParams.get("limit"), 100, 1, 1000);
        const objects = await listAll(env, `wav/${deviceId}/`);
        objects.sort((a, b) => b.uploaded - a.uploaded);
        return json(objects.slice(0, limit).map(fileInfo), 200, corsHeaders);
      }

      // GET /api/sensor-data?device=<id>&limit=<n> — newest readings, oldest first
      // Same alphabetical-listing bug as /api/files: list(limit:1000) only saw
      // the first 1000 keys, so the dashboard showed weeks-old readings and the
      // device always looked "Offline". List all, sort by upload time, fetch
      // the newest `limit` in parallel.
      if (path === "/api/sensor-data" && request.method === "GET") {
        const deviceId = url.searchParams.get("device") || "beesense-01";
        const limit = clampInt(url.searchParams.get("limit"), 50, 1, MAX_READINGS);
        const objects = await listAll(env, `data/${deviceId}/`);
        objects.sort((a, b) => a.uploaded - b.uploaded);
        const recent = objects.slice(-limit);

        const readings = [];
        for (let i = 0; i < recent.length; i += 50) {
          const batch = await Promise.all(
            recent.slice(i, i + 50).map(async (obj) => {
              const data = await env.BUCKET.get(obj.key);
              if (!data) return null;
              try {
                const r = JSON.parse(await data.text());
                if (!r.stored_at) r.stored_at = obj.uploaded.toISOString();
                return r;
              } catch {
                return null; // skip malformed entries
              }
            })
          );
          readings.push(...batch.filter(Boolean));
        }

        return json(readings, 200, corsHeaders);
      }

      // GET /api/stats?device=<id> — true totals and device heartbeat
      // The dashboard used to count files.length from /api/files (max 100).
      // lastSeen = newest of: sensor reading, WAV upload, log upload (the
      // device posts logs every 30 s, so this tracks it even between readings).
      if (path === "/api/stats" && request.method === "GET") {
        const deviceId = url.searchParams.get("device") || "beesense-01";
        const [wavs, readings, logHead] = await Promise.all([
          listAll(env, `wav/${deviceId}/`),
          listAll(env, `data/${deviceId}/`),
          env.BUCKET.head(`logs/${deviceId}/current.json`),
        ]);

        const newest = (objs) =>
          objs.reduce((max, o) => (!max || o.uploaded > max ? o.uploaded : max), null);
        const lastWavAt = newest(wavs);
        const lastReadingAt = newest(readings);
        const lastLogAt = logHead ? logHead.uploaded : null;
        const lastSeen = [lastWavAt, lastReadingAt, lastLogAt]
          .filter(Boolean)
          .reduce((max, d) => (!max || d > max ? d : max), null);

        return json({
          deviceId,
          wavCount: wavs.length,
          wavBytes: wavs.reduce((sum, o) => sum + o.size, 0),
          readingCount: readings.length,
          lastWavAt,
          lastReadingAt,
          lastLogAt,
          lastSeen,
          serverTime: new Date().toISOString(),
        }, 200, corsHeaders);
      }

      // GET /api/download/<key> — download a file from R2
      if (path.startsWith("/api/download/") && request.method === "GET") {
        const key = decodeURIComponent(path.replace("/api/download/", ""));
        const file = await env.BUCKET.get(key);
        if (!file) return json({ error: "Not found" }, 404, corsHeaders);

        return new Response(file.body, {
          headers: {
            "Content-Type": file.httpMetadata?.contentType || "application/octet-stream",
            "Content-Disposition": `attachment; filename="${key.split("/").pop()}"`,
            ...corsHeaders,
          },
        });
      }

      // GET /api/export/csv?device=<id> — export ALL sensor data as CSV
      if (path === "/api/export/csv" && request.method === "GET") {
        const deviceId = url.searchParams.get("device") || "beesense-01";
        const allReadings = await getAllSensorData(env, deviceId);

        const header = "timestamp,temperature,humidity,wav_file,sample_rate,device_id,stored_at";
        const rows = allReadings.map((r) =>
          [r.timestamp, r.temperature, r.humidity, r.wav_file, r.sample_rate, r.device_id, r.stored_at || ""].join(",")
        );
        const csv = [header, ...rows].join("\n");

        return new Response(csv, {
          status: 200,
          headers: {
            "Content-Type": "text/csv",
            "Content-Disposition": `attachment; filename="beesense_${deviceId}_data.csv"`,
            ...corsHeaders,
          },
        });
      }

      // GET /api/export/json?device=<id> — export ALL sensor data as JSON
      if (path === "/api/export/json" && request.method === "GET") {
        const deviceId = url.searchParams.get("device") || "beesense-01";
        const allReadings = await getAllSensorData(env, deviceId);

        return new Response(JSON.stringify(allReadings, null, 2), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Content-Disposition": `attachment; filename="beesense_${deviceId}_data.json"`,
            ...corsHeaders,
          },
        });
      }

      // GET /api/files/all?device=<id> — list ALL WAV files (paginated R2 listing)
      if (path === "/api/files/all" && request.method === "GET") {
        const deviceId = url.searchParams.get("device") || "beesense-01";
        const objects = await listAll(env, `wav/${deviceId}/`);
        return json(objects.map(fileInfo), 200, corsHeaders);
      }

      // POST /api/logs — store device logs
      if (path === "/api/logs" && request.method === "POST") {
        const data = await request.json();
        const deviceId = data.device_id || "unknown";
        const key = `logs/${deviceId}/current.json`;

        const existing = await env.BUCKET.get(key);
        let logs = [];
        if (existing) {
          try { logs = JSON.parse(await existing.text()); } catch {}
        }

        const newEntries = (data.lines || []).map((line) => ({
          msg: line,
          ts: new Date().toISOString(),
        }));
        logs = [...logs, ...newEntries].slice(-500);

        await env.BUCKET.put(key, JSON.stringify(logs), {
          httpMetadata: { contentType: "application/json" },
        });

        return json({ ok: true, count: logs.length }, 201, corsHeaders);
      }

      // GET /api/logs?device=<id> — get device logs
      if (path === "/api/logs" && request.method === "GET") {
        const deviceId = url.searchParams.get("device") || "beesense-01";
        const key = `logs/${deviceId}/current.json`;

        const obj = await env.BUCKET.get(key);
        if (!obj) return json([], 200, corsHeaders);

        const logs = JSON.parse(await obj.text());
        return json(logs, 200, corsHeaders);
      }

      // DELETE /api/logs?device=<id> — clear device logs
      if (path === "/api/logs" && request.method === "DELETE") {
        const deviceId = url.searchParams.get("device") || "beesense-01";
        await env.BUCKET.delete(`logs/${deviceId}/current.json`);
        return json({ ok: true, cleared: true }, 200, corsHeaders);
      }

      // GET /api/health — check if API is up (for dashboard)
      if (path === "/api/health") {
        return json({ ok: true, service: "beesense-api", time: new Date().toISOString() }, 200, corsHeaders);
      }

      // GET / — API info
      if (path === "/") {
        return json({
          service: "BeeSense Cloud API",
          endpoints: {
            "PUT /api/upload/:filename": "Upload WAV file",
            "PUT /api/chunk/:filename?offset=:n&total=:n": "Resumable chunked WAV upload",
            "POST /api/sensor-data": "Store sensor reading",
            "GET /api/files?device=:id&limit=:n": "List newest WAV files (default 100)",
            "GET /api/files/all?device=:id": "List ALL WAV files",
            "GET /api/sensor-data?device=:id&limit=:n": "Get newest sensor readings (max 500)",
            "GET /api/stats?device=:id": "Total WAV/reading counts and device last-seen time",
            "GET /api/export/csv?device=:id": "Export all sensor data as CSV",
            "GET /api/export/json?device=:id": "Export all sensor data as JSON",
            "GET /api/download/:key": "Download a file",
            "POST /api/logs": "Store device logs",
            "GET /api/logs?device=:id": "Get device logs",
            "DELETE /api/logs?device=:id": "Clear device logs",
            "GET /api/health": "Health check",
          },
        }, 200, corsHeaders);
      }

      return json({ error: "Not found" }, 404, corsHeaders);
    } catch (err) {
      return json({ error: err.message }, 500, corsHeaders);
    }
  },
};

// Max readings fetched per /api/sensor-data call: each one is an R2 get, and
// Workers cap subrequests per invocation.
const MAX_READINGS = 500;

function clampInt(value, fallback, min, max) {
  const n = parseInt(value ?? "", 10);
  return Math.min(Math.max(Number.isNaN(n) ? fallback : n, min), max);
}

// R2 list() returns at most 1000 keys per call, alphabetically. Follow the
// cursor to get every object under the prefix.
async function listAll(env, prefix) {
  const objects = [];
  let cursor;
  do {
    const opts = { prefix, limit: 1000 };
    if (cursor) opts.cursor = cursor;
    const list = await env.BUCKET.list(opts);
    objects.push(...list.objects);
    cursor = list.truncated ? list.cursor : null;
  } while (cursor);
  return objects;
}

function fileInfo(obj) {
  return {
    name: obj.key.split("/").pop(),
    key: obj.key,
    size: obj.size,
    uploaded: obj.uploaded,
  };
}

function json(data, status, corsHeaders) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders },
  });
}

async function getAllSensorData(env, deviceId) {
  const allReadings = [];
  let cursor;

  do {
    const opts = { prefix: `data/${deviceId}/`, limit: 1000 };
    if (cursor) opts.cursor = cursor;
    const list = await env.BUCKET.list(opts);

    for (const obj of list.objects) {
      const data = await env.BUCKET.get(obj.key);
      if (data) {
        try {
          allReadings.push(JSON.parse(await data.text()));
        } catch {
          // skip malformed entries
        }
      }
    }
    cursor = list.truncated ? list.cursor : null;
  } while (cursor);

  allReadings.sort((a, b) => {
    const da = new Date(a.timestamp?.replace(" ", "T") || 0);
    const db = new Date(b.timestamp?.replace(" ", "T") || 0);
    return da - db;
  });

  return allReadings;
}
