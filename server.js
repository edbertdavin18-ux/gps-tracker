// Server GPS Tracker Pendaki (tanpa library tambahan, butuh Node.js 18+)
// Lokal : node server.js  ->  http://localhost:3000
// Hosting: set environment variable API_KEY (dan PORT diisi otomatis oleh hosting)
const http = require("http"), fs = require("fs"), path = require("path");

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.API_KEY || "kelompoktiga"; // harus sama dengan di ESP32
const OFFLINE_AFTER_MS = 30000;               // tanpa data 30 detik = offline
const NAMES = { "PND-001": "Budi Santoso" };  // tambah pendaki lain di sini
const hikers = {};                            // data di memori (hilang saat server restart)
const PUBLIC_DIR = path.join(__dirname, "public");

// ---- Klasifikasi jalan (OpenStreetMap / Overpass) ----
const MAJOR = new Set(["motorway", "trunk", "primary", "secondary", "tertiary",
  "motorway_link", "trunk_link", "primary_link", "secondary_link", "tertiary_link"]);
const CACHE_MS = 10 * 60 * 1000;
const roadCache = new Map();
const inflight = new Map();

function classifyRoad(lat, lng) {
  const key = lat.toFixed(4) + "," + lng.toFixed(4);
  const c = roadCache.get(key);
  if (c && Date.now() - c.t < CACHE_MS) return Promise.resolve(c.val);
  if (inflight.has(key)) return inflight.get(key);

  const q = `[out:json][timeout:8];way(around:25,${lat},${lng})["highway"];out tags;`;
  const p = fetch("https://overpass-api.de/api/interpreter", {
    method: "POST",
    body: "data=" + encodeURIComponent(q),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    signal: AbortSignal.timeout(9000),
  })
    .then(r => { if (!r.ok) throw new Error("overpass " + r.status); return r.json(); })
    .then(data => {
      let val;
      if (!data.elements.length) {
        val = { safe: false, road: "Di luar jalan", type: "none" };
      } else {
        const best = data.elements.find(e => MAJOR.has(e.tags.highway)) || data.elements[0];
        val = { safe: MAJOR.has(best.tags.highway), road: best.tags.name || best.tags.highway, type: best.tags.highway };
      }
      roadCache.set(key, { t: Date.now(), val });
      return val;
    })
    .finally(() => inflight.delete(key));
  p.catch(() => {}); // cegah unhandled rejection kalau kalah dari timeout 3 detik
  inflight.set(key, p);
  return p;
}

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon" };
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type, x-api-key",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
function send(res, code, body, headers) {
  res.writeHead(code, Object.assign({}, CORS, headers || {}));
  res.end(body);
}

http.createServer((req, res) => {
  const url = req.url.split("?")[0];

  if (req.method === "OPTIONS") return send(res, 204, "");

  // Cek server hidup (untuk hosting & tes cepat)
  if (req.method === "GET" && url === "/healthz") return send(res, 200, "OK");

  // ESP32 mengirim posisi (/api/update atau /api/location)
  if (req.method === "POST" && (url === "/api/update" || url === "/api/location")) {
    if (req.headers["x-api-key"] !== API_KEY) return send(res, 401, "Unauthorized");
    let body = "";
    req.on("data", c => { body += c; if (body.length > 10000) req.destroy(); });
    req.on("end", async () => {
      let d;
      try {
        d = JSON.parse(body);
        d.lat = Number(d.lat); d.lng = Number(d.lng); // terima angka maupun string angka
        if (!d.id || !Number.isFinite(d.lat) || !Number.isFinite(d.lng)) throw 0;
        if (Math.abs(d.lat) > 90 || Math.abs(d.lng) > 180) throw 0;
      } catch (e) { return send(res, 400, "Bad JSON"); }
      if (d.lat === 0 && d.lng === 0) return send(res, 422, "No GPS fix");

      d.id = String(d.id).trim().toUpperCase();
      const now = new Date().toISOString();
      const h = hikers[d.id] || (hikers[d.id] = { id: d.id, name: NAMES[d.id] || d.id, hist: [] });
      Object.assign(h, { lat: d.lat, lng: d.lng, sat: Number(d.sat) || 0, hdop: Number(d.hdop) || 0, last: now });
      h.hist.push({ t: now, lat: d.lat, lng: d.lng });
      if (h.hist.length > 50) h.hist.shift();

      // Cek jalan; kalau lebih dari 3 detik, balas status terakhir dulu
      let road;
      try {
        road = await Promise.race([classifyRoad(d.lat, d.lng), new Promise(r => setTimeout(() => r(null), 3000))]);
      } catch (e) {
        road = { safe: null, road: "Gagal cek jalan", type: "error" };
      }
      if (!road) road = { safe: h.safe ?? null, road: h.road || "Mengecek jalan...", type: h.type || "pending" };
      Object.assign(h, { safe: road.safe, road: road.road, type: road.type });

      console.log(now.slice(11, 19), d.id, d.lat.toFixed(6), d.lng.toFixed(6), "sat", d.sat, "|", road.road, road.safe === null ? "?" : road.safe ? "AMAN" : "TIDAK AMAN");
      send(res, 200, JSON.stringify(road), { "Content-Type": "application/json" });
    });
    return;
  }

  // Website membaca semua pendaki
  if (req.method === "GET" && url === "/api/hikers") {
    const list = Object.values(hikers).map(h => ({ ...h, online: Date.now() - new Date(h.last) < OFFLINE_AFTER_MS }));
    return send(res, 200, JSON.stringify(list), { "Content-Type": "application/json", "Cache-Control": "no-store" });
  }

  // File website (folder public)
  if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "Method not allowed");
  let f = url;
  if (f === "/") f = "/index.html";
  const full = path.join(PUBLIC_DIR, path.normalize(f));
  if (!full.startsWith(PUBLIC_DIR)) return send(res, 403, "");
  fs.readFile(full, (err, data) => {
    if (err) return send(res, 404, "Not found");
    send(res, 200, data, { "Content-Type": MIME[path.extname(full)] || "application/octet-stream" });
  });
}).listen(PORT, "0.0.0.0", () => console.log("Server jalan di port " + PORT));
