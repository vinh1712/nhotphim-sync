// Auto-sync NHẸ cho NhotPhim — chạy ngầm bằng GitHub Actions, không cần mở admin.
//
// Khác với scripts/sync.js (quét toàn bảng lúc 22h), script này chỉ:
//   1. Đọc NHIỀU TRANG (mặc định 3) danh sách "phim mới cập nhật" của 3 nguồn.
//   2. So mốc modified.time với mốc đã lưu ở bảng public.auto_sync_state.
//   3. Phim đã có trong DB -> sync 3 server RIÊNG BIỆT bằng helper của sync.js
//      (NguonC -> link, KKPhim -> link2, VodPhim -> link3; không thay thế chéo)
//      + server Thuyết minh riêng (linkDub/link2Dub/link3Dub).
//   4. Phim chưa có -> thêm tối đa MAX_ADD_PER_RUN phim mới (năm >= 2026) mỗi lượt,
//      quốc gia lấy theo AUTO_ADD_COUNTRY (mặc định "cn", có thể "kr,cn"), CHỈ lấy
//      từ KKPhim/VodPhim (NguonC bị Cloudflare chặn trên runner).
//   4b. Xoay vòng toàn bộ phim đang chiếu trong DB (MAX_STALE_MOVIES/lượt) để phim
//      đã trôi khỏi trang "mới cập nhật" vẫn được sync tập mới định kỳ.
//   5. Tự điền TMDB/IMDb (extra.tmdbId/tmdbScore/imdbId/imdbScore), Chất lượng
//      (movies.quality = 4K/HD), duration/director/trailer, sub chuẩn admin,
//      series_group/part_number và mốc episodesRevision khi sửa tập — GIỐNG
//      nút/trình soạn trong trang quản lý. Chỉ lấp field trống, không đè admin.
//
// Lần chạy đầu CHỈ ghi mốc (baseline), không import hàng loạt.
// Lịch thực tế: 30 phút/lượt (khung :00/:30) do máy nhà dispatch.
// Trạng thái lưu ở bảng riêng auto_sync_state, KHÔNG nằm trong app_settings để
// không làm trigger touch_site_version() đổi cờ và bắt web tải lại danh sách.
//
// Biến môi trường:
//   SUPABASE_URL, SUPABASE_SERVICE_KEY  (bắt buộc, lấy từ sync.js)
//   DRY_RUN=1                           chỉ log, không ghi DB
//   AUTO_ADD_MIN_YEAR                   mặc định 2026
//   AUTO_ADD_COUNTRY                    mã quốc gia cần thêm, mặc định "cn"; ghép nhiều: "kr,cn"
//   MAX_ADD_PER_RUN / MAX_ADD_DETAILS   số phim thêm / số detail tối đa mỗi lượt
//   MAX_STALE_MOVIES                    số phim đang chiếu lấy từ vòng xoay toàn DB mỗi lượt
//   SOURCE_PAGES                        số trang đọc mỗi nguồn (mặc định 3)
//   MAX_SYNC_MOVIES                     số phim sync / lượt (mặc định 24)
//   SWEEP_EVERY                         mỗi N lượt quét lại bỏ qua mốc (mặc định 4 = 2h)
//   TMDB_API_KEY                        (tùy chọn) lấy điểm TMDb khi nguồn trả 0
//   OMDB_API_KEY                        (tùy chọn, mặc định key demo "trilogy")
//   NGUONC_BASE / KKPHIM_BASE / VODPHIM_BASE  (tùy chọn, dùng khi test)

const S = require("./sync.js");
const {
  SB_URL, SB_HEADERS, DRY_RUN,
  fetchJson, fetchNcJson, resetNcDirectBlock, isNcDirectBlocked, getNcCacheAgeMs,
  dedupKey, keysMatch, isDuplicateMovie, extractEpNum, pickVietsubServerData,
  pickDubServerData, detectSeasonMarker,
  patchMovie, pushNotifs, syncFromAllSources, insertMovie,
  setNcDetailCache, getNcDetail, normalizeNcDetail, parseExtra,
  GENRE_IMPORT_MAP, COUNTRY_IMPORT_MAP, sleep,
} = S;

const NGUONC_BASE = process.env.NGUONC_BASE || "https://phim.nguonc.com/api";
const KKPHIM_BASE = process.env.KKPHIM_BASE || "https://phimapi.com";
const VODPHIM_BASE = process.env.VODPHIM_BASE || "https://api.xink.pro/api/content";

const SOURCE_PAGES = parseInt(process.env.SOURCE_PAGES) || 3;       // số trang danh sách mỗi nguồn
const MAX_SYNC_MOVIES = parseInt(process.env.MAX_SYNC_MOVIES) || 24; // phim đã có sync / lượt
const MAX_STALE_MOVIES = parseInt(process.env.MAX_STALE_MOVIES) || 16; // trong số đó, tối đa bao nhiêu phim lấy từ vòng xoay toàn DB
const MAX_ADD_PER_RUN = parseInt(process.env.MAX_ADD_PER_RUN) || 1; // phim mới / lượt
const MAX_DETAILS = parseInt(process.env.MAX_ADD_DETAILS) || 12;    // giới hạn gọi detail / lượt
const MIN_YEAR = parseInt(process.env.AUTO_ADD_MIN_YEAR) || 2026;
// AUTO_ADD_COUNTRY nhận danh sách, vd "kr,cn" — thêm phim mới của CẢ 2 quốc gia.
const AUTO_ADD_COUNTRIES = String(process.env.AUTO_ADD_COUNTRY || "cn")
  .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
const AUTO_ADD_COUNTRY = AUTO_ADD_COUNTRIES[0] || "cn"; // alias cũ cho log
const SOURCE_FAIL_LIMIT = 2; // 1 nguồn lỗi 2 lần liên tiếp -> bỏ nguồn đó trong lượt này
const SWEEP_EVERY = parseInt(process.env.SWEEP_EVERY) || 4; // mỗi 4 lượt (2h) quét lại các trang đang quét
const NC_FRESH_MS = 45 * 60 * 1000; // cache nc-cache tươi trong 45 phút
const TMDB_API_KEY = process.env.TMDB_API_KEY || "";   // v3 key hoặc Read Access Token
const OMDB_API_KEY = process.env.OMDB_API_KEY || "trilogy"; // key demo như trang admin

const SOURCES = [
  { src: "nc", url: `${NGUONC_BASE}/films/phim-moi-cap-nhat?page={page}`, referer: "https://phim.nguonc.com/" },
  { src: "kk", url: `${KKPHIM_BASE}/danh-sach/phim-moi-cap-nhat?page={page}`, referer: "https://phimapi.com/" },
  { src: "vp", url: `${VODPHIM_BASE}/phim-moi-cap-nhat?page={page}`, referer: "https://vodphim.com/" },
];

// ---------- Supabase ----------
async function sbFetch(path, opts = {}) {
  const r = await fetch(`${SB_URL}${path}`, {
    ...opts,
    headers: { ...SB_HEADERS, ...(opts.headers || {}) },
  });
  if (!r.ok) throw new Error(`Supabase ${path} lỗi ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const text = await r.text();
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

async function loadState() {
  const rows = await sbFetch("/rest/v1/auto_sync_state?select=state&id=eq.1");
  const s = rows && rows[0] && rows[0].state;
  return s && typeof s === "object" ? s : {};
}

async function saveState(state) {
  if (DRY_RUN) { console.log("[DRY_RUN] sẽ lưu state:", Object.keys(state).join(",")); return; }
  await sbFetch("/rest/v1/auto_sync_state", {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({ id: 1, state, updated_at: new Date().toISOString() }),
  });
}

// Chỉ lấy các cột cần thiết — KHÔNG select=* (episodes/extra có row rất nặng).
async function loadMoviesLite() {
  const cols = "id,title,titleen,year,type,ep,poster,backdrop,country,epstatus,currentep,totalep,ophim_slug,quality,rating,extra";
  const out = [];
  const PAGE = 500;
  for (let offset = 0; ; offset += PAGE) {
    const rows = await sbFetch(`/rest/v1/movies?select=${cols}&order=id.asc&limit=${PAGE}&offset=${offset}`);
    out.push(...rows);
    if (rows.length < PAGE) break;
  }
  return out;
}

async function loadEpisodesByIds(ids) {
  const map = new Map();
  if (!ids.length) return map;
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100).join(",");
    const rows = await sbFetch(`/rest/v1/movies?select=id,episodes&id=in.(${chunk})`);
    rows.forEach((r) => map.set(r.id, r.episodes || ""));
  }
  return map;
}

// ---------- Danh sách "phim mới cập nhật" ----------
function scalar(v) {
  return v !== null && v !== undefined && typeof v !== "object" ? String(v) : "";
}

function modTime(it) {
  const m = it && it.modified;
  // modified của NguonC là string. Không được đọc m.at khi m là string —
  // lúc đó m.at chính là String.prototype.at (một hàm), ghi vào state sẽ sai.
  if (m && typeof m === "object") {
    return scalar(m.time) || scalar(m.at)
      || (typeof m.toISOString === "function" ? m.toISOString() : "");
  }
  return scalar(m) || scalar(it && it.created);
}

function mapLatest(cfg, d) {
  const list = (d && (d.items || (d.data && d.data.items))) || [];
  return list.slice(0, 200).map((it) => ({
    src: cfg.src,
    slug: String(it.slug || ""),
    modified: modTime(it),
    name: it.name || "",
    origin: it.origin_name || it.original_name || "",
    year: it.year || "",
    country: it.country || it.country_name || [],
  })).filter((it) => it.slug && it.modified);
}

async function fetchLatest(cfg) {
  // NguonC chặn IP GitHub runner. Máy nhà fetch rồi đẩy JSON lên nhánh nc-cache,
  // workflow chỉ tải file này. Nếu cache cũ thì VẪN GIỮ detail làm fallback rồi
  // thử gọi trực tiếp; 403 thì dùng lại detail đã validate thay vì bỏ trống SV1.
  if (cfg.src === "nc") {
    let cached = null;
    if (process.env.NGUONC_LIST_FILE) {
      try {
        const fs = require("fs");
        cached = JSON.parse(fs.readFileSync(process.env.NGUONC_LIST_FILE, "utf8"));
      } catch (e) {
        console.warn(`[nc] không đọc được cache (${e.message})`);
      }
    }
    const at = cached && cached._fetched_at ? Date.parse(cached._fetched_at) : NaN;
    const ageMs = Number.isFinite(at) ? Date.now() - at : NaN;
    const fresh = cached && Number.isFinite(ageMs) && ageMs <= NC_FRESH_MS;

    if (fresh) {
      setNcDetailCache(cached.details || {}, cached.items || [], cached._fetched_at);
      console.log(`[nc] dùng cache tươi (${Math.round(ageMs / 60000)} phút trước, ${Object.keys(cached.details || {}).length} detail)`);
      return mapLatest(cfg, cached);
    }

    if (cached && Array.isArray(cached.items)) {
      // Giữ detail cũ: link các tập đã đăng trên NguonC không đổi theo thời gian,
      // chỉ cần validate tên/năm khi dùng (xem sync.js::getNCFullData).
      setNcDetailCache(cached.details || {}, cached.items || [], cached._fetched_at);
      console.warn(`[nc] cache cũ (${Number.isFinite(ageMs) ? Math.round(ageMs / 60000) + " phút" : "không rõ mốc"}) — giữ ${Object.keys(cached.details || {}).length} detail làm fallback, thử gọi trực tiếp…`);
    } else {
      setNcDetailCache({}, []);
    }

    try {
      const url = cfg.url.replace("{page}", "1");
      return mapLatest(cfg, await fetchNcJson(url, cfg.referer));
    } catch (e) {
      if (cached && Array.isArray(cached.items)) {
        console.warn(`[nc] gọi trực tiếp lỗi (${e.message}) → dùng danh sách cache cũ để sync các tập đã biết.`);
        return mapLatest(cfg, cached);
      }
      throw e;
    }
  }

  // KKPhim / VodPhim: đọc nhiều trang. Trang sau lỗi thì vẫn giữ phần đã đọc,
  // riêng trang 1 lỗi mới coi là cả nguồn lỗi (không có gì để so mốc).
  const all = [];
  for (let p = 1; p <= SOURCE_PAGES; p++) {
    try {
      const url = cfg.url.replace("{page}", String(p));
      all.push(...mapLatest(cfg, await fetchJson(url, 15000, cfg.referer)));
    } catch (e) {
      if (p === 1) throw e;
      console.warn(`[${cfg.src}] page ${p} lỗi (${e.message}) — bỏ qua, giữ các trang trước.`);
    }
  }
  const seen = new Set();
  return all.filter((it) => {
    if (seen.has(it.slug)) return false;
    seen.add(it.slug);
    return true;
  });
}

// ---------- So khớp phim đã có trong DB ----------
const asExisting = (m) => ({
  id: m.id,
  titleKey: dedupKey(m.title || ""),
  titleEnKey: dedupKey(m.titleen || ""),
  year: parseInt(m.year) || 0,
});

// Gắn slug NguonC vừa thấy ở danh sách "mới cập nhật" vào bản copy của phim
// trước khi sync — để SV1 được điền đúng dù DB chưa có ophim_slug/extra.
function withNcSlug(m, slug) {
  if (!slug) return m;
  const extra = parseExtra(m.extra);
  return {
    ...m,
    // Slug vừa thấy ở danh sách mới là nguồn đáng tin nhất — ưu tiên nó hơn
    // ophim_slug cũ trong DB (có row bị lưu sai sang phim khác).
    ophim_slug: slug || m.ophim_slug,
    extra: {
      ...extra,
      sourceSlug: { ...(extra.sourceSlug || {}), nc: slug },
    },
  };
}

function countryCodes(list) {
  const out = new Set();
  // Đa số API trả mảng, nhưng có nguồn trả string ("Hàn Quốc" / "kr") —
  // nếu không chuẩn hóa ở đây thì .forEach() sẽ throw và làm cả lượt sync chết.
  const arr = Array.isArray(list) ? list : typeof list === "string" ? list.split(",") : [];
  const KNOWN = new Set(["kr", "cn", "tw", "hk", "jp", "us", "in", "vn", "th"]);
  arr.forEach((c) => {
    if (!c) return;
    const raw = String(typeof c === "string" ? c : (c.name || c.slug || "")).toLowerCase();
    if (KNOWN.has(raw)) { out.add(raw); return; }
    const v = COUNTRY_IMPORT_MAP[raw];
    if (v) out.add(v);
  });
  return out;
}

function findMovie(item, movies) {
  // NguonC có ophim_slug được lưu sẵn ở DB — khớp slug trước cho chắc.
  if (item.src === "nc") {
    const hit = movies.find((m) => m.ophim_slug === item.slug);
    if (hit) return hit;
  }
  const candExisting = { titleKey: dedupKey(item.name), titleEnKey: dedupKey(item.origin), year: parseInt(item.year) || 0 };
  const itemCodes = countryCodes(item.country);
  for (const m of movies) {
    const e = asExisting(m);
    const yearOk = !candExisting.year || !e.year || Math.abs(candExisting.year - e.year) <= 1;
    if (!yearOk) continue;
    const nameOk = keysMatch(candExisting.titleKey, e.titleKey) || keysMatch(candExisting.titleKey, e.titleEnKey)
      || (candExisting.titleEnKey && (keysMatch(candExisting.titleEnKey, e.titleKey) || keysMatch(candExisting.titleEnKey, e.titleEnKey)));
    if (!nameOk) continue;
    const dbCodes = countryCodes(typeof m.country === "string" ? m.country.split(",") : m.country);
    if (itemCodes.size && dbCodes.size && ![...itemCodes].some((c) => dbCodes.has(c))) continue;
    return m;
  }
  return null;
}

// ---------- Detail 3 nguồn (đều trả về chuẩn: thumb_url=poster, poster_url=backdrop) ----------
async function detailNC(slug) {
  try {
    const cached = getNcDetail(slug);
    const age = getNcCacheAgeMs();
    let d = null;
    // Detail tươi thì dùng luôn; detail cũ thì thử lấy bản mới, 403 thì đợi
    // fallback ở dưới (getNCFullData/syncFromAllSources cũng dùng chung cache này).
    if (cached && Number.isFinite(age) && age <= NC_FRESH_MS) d = cached;
    if (!d && !isNcDirectBlocked()) {
      try {
        d = await fetchNcJson(`${NGUONC_BASE}/film/${encodeURIComponent(slug)}`, "https://phim.nguonc.com/");
      } catch (e) {
        if (!cached) throw e;
        console.warn(`  NC detail lỗi (${e.message}) → dùng cache cũ cho "${slug}"`);
        d = cached;
      }
    }
    if (!d) d = cached;
    if (!d) return { movie: null, episodes: [] };
    const out = normalizeNcDetail(d, slug);
    return out.movie ? out : { movie: null, episodes: [] };
  } catch (e) { console.warn(`  NC detail lỗi (${slug}): ${e.message}`); return { movie: null, episodes: [] }; }
}

async function detailKK(slug) {
  try {
    const d = await fetchJson(`${KKPHIM_BASE}/phim/${slug}`, 15000, "https://phimapi.com/");
    const m = d && d.movie;
    if (!m) return { movie: null, episodes: [] };
    const poster = m.poster_url || m.thumb_url || "";
    const backdrop = m.thumb_url || m.poster_url || "";
    return {
      movie: {
        name: m.name || "", origin_name: m.origin_name || "", content: m.content || "",
        year: m.year || "", type: m.type === "single" ? "single" : "series",
        // KKPhim để ngược 2 field ảnh nên phải đảo lại.
        thumb_url: poster, poster_url: backdrop, backdrop_url: backdrop,
        category: m.category || [], country: m.country || [], lang: m.lang || "",
        episode_current: m.episode_current || "", episode_total: parseInt(m.episode_total) || 0,
      },
      raw: m, // giữ tmdb/imdb/quality thô để tự điền như trang quản lý
      episodes: (d.episodes || []).map((sv) => ({
        server_name: sv.server_name || "KKPhim Server",
        server_data: (sv.server_data || []).map((ep) => ({ name: ep.name || "", link_embed: ep.link_embed || "", link_m3u8: ep.link_m3u8 || "" })),
      })),
    };
  } catch (e) { console.warn(`  KK detail lỗi (${slug}): ${e.message}`); return { movie: null, episodes: [] }; }
}

async function detailVP(slug) {
  try {
    const d = await fetchJson(`${VODPHIM_BASE}/phim/${encodeURIComponent(slug)}`, 15000, "https://vodphim.com/");
    const m = d && d.movie;
    if (!m) return { movie: null, episodes: [] };
    const poster = m.poster_url || m.thumb_url || "";
    const backdrop = m.thumb_url || m.poster_url || "";
    return {
      movie: {
        name: m.name || "", origin_name: m.origin_name || "", content: m.content || "",
        year: m.year || "", type: ["single", "movie", "theater"].includes(m.type) ? "single" : "series",
        // VodPhim cũng để ngược 2 field ảnh.
        thumb_url: poster, poster_url: backdrop, backdrop_url: backdrop,
        category: m.category || [], country: m.country || [], lang: m.lang || "",
        episode_current: m.episode_current || "", episode_total: parseInt(m.episode_total) || 0,
      },
      raw: m, // VodPhim là nguồn duy nhất có bản 4K thật
      episodes: (d.episodes || []).map((sv) => ({
        server_name: sv.server_name || "VodPhim Server",
        server_data: (sv.server_data || []).map((ep) => ({
          // VodPhim để tên tập ở filename — copy như sync.js/admin, không thì tên tập trống.
          name: ep.filename || ep.name || "", link_embed: ep.link_embed || "", link_m3u8: ep.link_m3u8 || "",
        })),
      })),
    };
  } catch (e) { console.warn(`  VP detail lỗi (${slug}): ${e.message}`); return { movie: null, episodes: [] }; }
}

const DETAILERS = { nc: detailNC, kk: detailKK, vp: detailVP };

// ---------- Thêm phim mới ----------
// Mặc định thêm phim Trung Quốc (cn) năm >= 2026. Có thể đổi/ghép nhiều quốc gia
// bằng env AUTO_ADD_COUNTRY=kr,cn ; so khớp cả mã lẫn tên để nguồn trả string vẫn dính.
const COUNTRY_NAMES = { cn: "trung quoc", kr: "han quoc", jp: "nhat ban", us: "au my", vn: "viet nam", th: "thai lan", tw: "dai loan", hk: "hong kong" };

// Quốc gia đầu tiên trong danh sách được cấu hình mà item/nguồn thuộc về.
function allowedCountryOf(country) {
  const arr = Array.isArray(country) ? country : typeof country === "string" ? [country] : [];
  const codes = countryCodes(arr);
  for (const code of AUTO_ADD_COUNTRIES) if (codes.has(code)) return code;
  for (const code of AUTO_ADD_COUNTRIES) {
    const wanted = S.normalizeStr(COUNTRY_NAMES[code] || code);
    if (wanted && arr.some((c) => S.normalizeStr(String(typeof c === "string" ? c : (c.name || c.slug || ""))).includes(wanted))) return code;
  }
  return "";
}
function isAllowedCountry(country) {
  return !!allowedCountryOf(country);
}
// Giữ alias cũ để không phá test/code gọi isKorean.
const isKorean = isAllowedCountry;

// ---------- Tự điền TMDB/IMDb + Chất lượng (theo đúng luồng trang quản lý) ----------
// Admin lưu 4 field trong extra.{tmdbId,tmdbScore,imdbId,imdbScore} và badge ở
// movies.quality. Ở đây lấy từ detail KKPhim/VodPhim (đã có sẵn khi sync), có
// fallback OMDb cho IMDb và (nếu có secret TMDB_API_KEY) fallback điểm TMDb.
const META_KEYS = ["tmdbId", "tmdbScore", "imdbId", "imdbScore"];

// app.js:subFromLang — phân biệt Lồng tiếng / Thuyết minh / tổ hợp, không gộp sai.
function subFromLang(raw) {
  const s = String(raw || "").toLowerCase();
  const sub = /vietsub|phụ đề|phu de|\bsub\b/.test(s);
  const tm = /thuyết minh|thuyet minh/.test(s);
  const lt = /lồng tiếng|long tieng/.test(s);
  if (tm && sub) return "Thuyết minh + Vietsub";
  if (lt && sub) return "Lồng tiếng + Vietsub";
  if (tm) return "Thuyết minh";
  if (lt) return "Lồng tiếng";
  if (sub) return "Vietsub";
  return "";
}

function slugify(s) {
  return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

// app-tail.js:durMinutes — "45 phút"/45/"1h 53m" -> số phút.
function durMinutes(v) {
  const s = String(v === null || v === undefined ? "" : v).trim();
  if (!s) return "";
  const hm = s.match(/(\d+)\s*h(?:\s*(\d+)\s*m)?/i);
  if (hm) return String(parseInt(hm[1], 10) * 60 + parseInt(hm[2] || 0, 10));
  const m = s.match(/(\d+)\s*(?:ph[uú]t|phut|minutes?|mins?|m)\b/i);
  if (m) return m[1];
  return /^\d+$/.test(s) ? s : "";
}

function normQuality(raw) {
  const s = String(raw || "").trim().toUpperCase().replace(/\s+/g, "");
  if (s.includes("4K")) return "4K";
  if (s.includes("FHD") || s.includes("FULLHD") || s === "HD") return "HD";
  return ""; // CAM/SD/... → để trống, web tự suy
}

function pickScore(obj, keys) {
  if (!obj) return "";
  for (const k of keys) {
    if (obj[k] === null || obj[k] === undefined || obj[k] === "") continue;
    const v = parseFloat(obj[k]);
    if (v > 0 && v <= 10) return v.toFixed(1);
  }
  return "";
}

function ratingsFromRaw(raw) {
  if (!raw) return {};
  const tm = raw.tmdb || {}, im = raw.imdb || {};
  const tid = String(tm.id || raw.tmdb_id || "").replace(/^(tv|movie)[-:]?/i, "");
  const iid = String(im.id || raw.imdb_id || raw.imdbId || "").trim();
  // 3 nguồn dùng tên field khác nhau: đọc cả object con lẫn field trên movie.
  const ts = pickScore(tm, ["vote_average", "voteAverage", "rating", "score"])
    || pickScore(raw, ["tmdb_score", "tmdbScore", "vote_average"]);
  const is = pickScore(im, ["vote_average", "rating", "imdbRating", "imdb_rating", "score"])
    || pickScore(raw, ["imdb_score", "imdbScore"]);
  const out = {};
  // VodPhim trả type "movie"/"theater" cho phim lẻ — chuẩn hóa trước khi chọn
  // prefix, nếu không tmdbId sẽ bị ghi thành tv123 (sai như bản admin cũ).
  const single = ["single", "movie", "theater"].includes(String(raw.type || "").toLowerCase());
  if (/^\d+$/.test(tid)) out.tmdbId = (/movie/i.test(String(tm.type)) || single ? "movie" : "tv") + tid;
  if (ts) out.tmdbScore = ts;
  if (/^tt\d+$/i.test(iid)) out.imdbId = iid;
  if (is) out.imdbScore = is;
  return out;
}

async function fetchTmdbScore(tmdbId) {
  const mm = TMDB_API_KEY && String(tmdbId || "").match(/^(tv|movie)(\d+)$/i);
  if (!mm) return ""; // không có key thì giữ điểm từ API nguồn (thường là 0)
  try {
    const url = `https://api.themoviedb.org/3/${mm[1]}/${mm[2]}?language=vi-VN${TMDB_API_KEY.length > 40 ? "" : "&api_key=" + encodeURIComponent(TMDB_API_KEY)}`;
    return pickScore(await fetchJson(url, 8000), ["vote_average"]);
  } catch (e) { return ""; }
}

// Port luồng kiểm tra OMDb của admin: tên phải KHỚP Y HỆT, không nhận tập/phụ,
// năm phải khớp (±1, chấp nhận "2019-2022"/"2021-"). Tránh gán nhầm IMDb cho
// phim tên chung (vd "Crash Season 2" trúng phim Crash 2004).
function omdbNorm(s) {
  return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
}
function omdbYearOk(omdbYear, target) {
  if (!target) return true;
  const t = parseInt(target, 10); if (!Number.isFinite(t)) return true;
  const s = String(omdbYear || "");
  const a = parseInt(s, 10); if (!Number.isFinite(a)) return true;
  const b = parseInt(s.split("-")[1] || "", 10);
  const end = Number.isFinite(b) ? b : (s.endsWith("-") ? 9999 : a);
  return t >= a - 1 && t <= end + 1;
}
function omdbNames(titleEn, title) {
  const out = [];
  const add = (s) => { s = String(s || "").trim().replace(/\s+/g, " "); if (s && out.indexOf(s) < 0) out.push(s); };
  const strip = (n) => n
    .replace(/\s*[\(（][^)）]*[\)）]\s*$/g, "")
    .replace(/\s*[-–—:.]?\s*(?:19|20)\d{2}\s*$/g, "")
    .replace(/\s*[\(（]\s*(?:season|phần|part|ss|pt)\s*\d{1,2}\s*[\)）]/ig, " ")
    .replace(/\s+(?:season|phần|part|ss|pt)\s*\d{1,2}\s*$/ig, "")
    .replace(/\s{2,}/g, " ").trim();
  add(titleEn); add(title);
  for (const n of out.slice()) {
    let c = n;
    for (let i = 0; i < 3; i++) { const d = strip(c); if (!d || d === c) break; add(d); c = d; }
  }
  return out;
}
function omdbAccept(j, cand, year) {
  if (!j || j.Response !== "True" || !j.imdbID || j.Type === "episode") return false;
  if (omdbNorm(j.Title) !== omdbNorm(cand)) return false;
  if (!/^\d+(\.\d+)?$/.test(String(j.imdbRating || ""))) return false;
  return omdbYearOk(j.Year, year);
}
async function omdbFast(titleEn, title, year) {
  const api = (q) => `https://www.omdbapi.com/?apikey=${encodeURIComponent(OMDB_API_KEY)}&${q}`;
  const names = omdbNames(titleEn, title).slice(0, 3);
  for (const name of names) {
    try {
      const q = `t=${encodeURIComponent(name)}${year ? "&y=" + encodeURIComponent(year) : ""}`;
      const d = await fetchJson(api(q), 8000);
      if (!omdbAccept(d, name, year)) continue;
      return { imdbId: d.imdbID, imdbScore: pickScore(d, ["imdbRating"]) };
    } catch (e) {
      console.warn(`  OMDb lỗi (${name}): ${e.message}`);
    }
  }
  // Tìm kiếm chỉ nhận kết quả tên y hệt — vẫn không lấy phim phụ/episode.
  if (names.length) {
    try {
      const s = await fetchJson(api(`s=${encodeURIComponent(names[0])}`), 8000);
      const cands = ((s && s.Search) || []).filter((x) => x.Type !== "episode" && omdbNorm(x.Title) === omdbNorm(names[0])).slice(0, 3);
      for (const c of cands) {
        const d = await fetchJson(api(`i=${encodeURIComponent(c.imdbID)}`), 8000);
        if (omdbAccept(d, names[0], year)) return { imdbId: d.imdbID, imdbScore: pickScore(d, ["imdbRating"]) };
      }
    } catch (e) { console.warn(`  OMDb search lỗi: ${e.message}`); }
  }
  return null;
}

// details = { kk: rawMovieKK, vp: rawMovieVP }. Dùng cho phim MỚI (có OMDb fallback).
async function metaFromDetails(details, info = {}) {
  const got = {};
  for (const src of ["kk", "vp"]) {
    const r = ratingsFromRaw(details[src]);
    for (const k of META_KEYS) if (!got[k] && r[k]) got[k] = r[k];
  }
  if (info.omdb !== false && (!got.imdbId || !got.imdbScore)) {
    const hit = await omdbFast(info.titleEn || info.title, info.title, info.year);
    if (hit) for (const k of ["imdbId", "imdbScore"]) if (!got[k] && hit[k]) got[k] = hit[k];
  }
  if (got.tmdbId && !got.tmdbScore) {
    const s = await fetchTmdbScore(got.tmdbId);
    if (s) got.tmdbScore = s;
  }
  const vpRaw = details.vp, kkRaw = details.kk;
  const extra = { ...got };
  // Các field chi tiết admin có khi bấm Lưu — auto-add trước đây để trống hết.
  const raw = vpRaw || kkRaw || {};
  const mins = durMinutes(raw.time || raw.duration || raw.thoi_luong);
  if (mins) extra.duration = `${mins} phút`;
  const director = scalar(raw.director);
  if (director) extra.director = director;
  let cast = Array.isArray(raw.cast) ? raw.cast.map(scalar).filter(Boolean) : scalar(raw.cast);
  if (Array.isArray(cast) ? cast.length : cast) extra.cast = cast;
  const trailer = scalar(raw.trailer_url || raw.trailer);
  if (trailer) extra.trailer = trailer;
  let quality = normQuality(vpRaw && vpRaw.quality) || normQuality(kkRaw && kkRaw.quality);
  // 4K chỉ xem được qua SV3; không có VodPhim thì hạ về HD như admin.
  if (quality === "4K" && !vpRaw) quality = "HD";
  return { extra, quality: quality || "", rating: got.imdbScore || got.tmdbScore || "N/A" };
}

// Dùng cho phim ĐÃ CÓ: chỉ lấp field còn trống, KHÔNG ghi đè lựa chọn của admin.
function metaPatchForMovie(m, sources, syncResult) {
  const details = {
    kk: sources && sources.kk && sources.kk.movie,
    vp: sources && sources.vp && sources.vp.movie,
    nc: sources && sources.nc && sources.nc.movie,
  };
  const extra = parseExtra(m.extra) || {};
  const next = { ...extra };
  // Lưu slug nguồn vừa khớp vào extra.sourceSlug để các lần sync sau gọi thẳng
  // detail (getKKFullData/getVPFullData ưu tiên slug này), không phải search lại
  // theo tên — tránh sót tập khi tên Việt/Anh giữa DB và nguồn lệch nhau.
  const foundSlugs = {};
  for (const src of ["nc", "kk", "vp"]) {
    const s = sources && sources[src];
    if (s && s.movie && s.slug) foundSlugs[src] = String(s.slug);
  }
  if (Object.keys(foundSlugs).length) {
    next.sourceSlug = { ...(next.sourceSlug || {}), ...foundSlugs };
  }
  for (const src of ["kk", "vp"]) {
    const r = ratingsFromRaw(details[src]);
    for (const k of META_KEYS) if (!next[k] && r[k]) next[k] = r[k];
  }
  // Chi tiết bị thiếu ở phim cũ/admin thêm thủ công — lấp từ detail đã fetch.
  const raw = details.vp || details.kk || {};
  if (!next.duration) {
    const mins = durMinutes(raw.time || raw.duration || raw.thoi_luong);
    if (mins) next.duration = `${mins} phút`;
  }
  if (!next.director) {
    const d = scalar(raw.director);
    if (d) next.director = d;
  }
  if (!next.cast) {
    const c = Array.isArray(raw.cast) ? raw.cast.map(scalar).filter(Boolean) : scalar(raw.cast);
    if (Array.isArray(c) ? c.length : c) next.cast = c;
  }
  if (!next.trailer) {
    const t = scalar(raw.trailer_url || raw.trailer);
    if (t) next.trailer = t;
  }
  // Phim lẻ: web đọc server Thuyết minh từ extra.dubEmbeds/m3u8Dub. Chỉ lấp khi
  // admin chưa tự chọn — không đè lựa chọn có sẵn.
  if (!next.dubEmbeds) {
    for (const [s, slot] of [["vp", "vp"], ["kk", "kk"], ["nc", "nc"]]) {
      const dub = (sources && sources[s] && sources[s].dubServerData || [])[0];
      const url = dub && (dub.link_embed || dub.link_m3u8);
      if (!url) continue;
      next.dubEmbeds = { nc: "", kk: "", vp: "", [slot]: dub.link_embed || "" };
      if (slot === "kk" && dub.link_m3u8) next.m3u8Dub = ["", dub.link_m3u8, ""];
      break;
    }
  }
  // Ảnh: detail đã chuẩn hóa ở cả 3 nguồn đều là thumb_url = poster (dọc),
  // poster_url/backdrop_url = thumb (ngang). Sửa các row đời cũ bị lưu ngược.
  // Không đụng poster/backdrop admin đã chọn khác hẳn với ảnh nguồn.
  const imageFields = {};
  const norm = details.vp || details.kk || details.nc;
  if (norm) {
    const goodPoster = norm.thumb_url || "";
    const goodBackdrop = norm.poster_url || norm.backdrop_url || "";
    const curPoster = m.poster || "", curBackdrop = m.backdrop || "";
    if (goodPoster && goodBackdrop && goodPoster !== goodBackdrop) {
      if (curPoster && curPoster === goodBackdrop) imageFields.poster = goodPoster;
      if (curBackdrop && curBackdrop === goodPoster) imageFields.backdrop = goodBackdrop;
      // Backdrop trùng hẳn poster là dấu hiệu chắc chắn bị gán nhầm ảnh dọc.
      if (curPoster && curPoster === curBackdrop && curPoster !== goodPoster) imageFields.backdrop = goodBackdrop;
    }
  }
  // Admin ghi mốc này mỗi lần Lưu để web reload danh sách tập. auto-sync cũng
  // phải ghi khi sửa link/số tập, nếu không thẻ vẫn hiện số tập cũ dù DB đổi.
  if (syncResult && (syncResult.linksChanged || syncResult.hasNewEp)) {
    next.episodesRevision = Date.now();
  }
  const fields = { ...imageFields };
  if (JSON.stringify(next) !== JSON.stringify(extra)) fields.extra = next;
  if (!m.quality) {
    let q = normQuality(details.vp && details.vp.quality) || normQuality(details.kk && details.kk.quality);
    if (q === "4K" && !details.vp) q = "HD";
    if (q) fields.quality = q;
  }
  if ((!m.rating || m.rating === "N/A") && (next.imdbScore || next.tmdbScore)) {
    fields.rating = next.imdbScore || next.tmdbScore;
  }
  return fields;
}

function buildNewPayload(movie, episodes, src, slug, meta, fallbackCountry) {
  const isSingle = movie.type === "single";
  const serverData = pickVietsubServerData(episodes);
  // Admin lưu server Thuyết minh riêng — chỉ lấy server ghi rõ dub, không chèn link Vietsub.
  const dubData = pickDubServerData(episodes);
  const dubByNum = new Map(dubData.map((ep, i) => [extractEpNum(ep.name) || i + 1, ep]));
  const dubFirst = dubData[0] || {};
  const dubExtra = dubFirst.link_embed || dubFirst.link_m3u8 ? {
    dubEmbeds: { nc: "", kk: "", vp: "", [src]: dubFirst.link_embed || "" },
    m3u8Dub: ["", "", ""],
    ...(src === "kk" && dubFirst.link_m3u8 ? { m3u8Dub: ["", dubFirst.link_m3u8, ""] } : {}),
  } : {};
  // Nhận diện "[Mùa 2]"/"Phần 2" y hệt luồng import của admin.
  const season = detectSeasonMarker(movie.origin_name || "") || detectSeasonMarker(movie.name || "");
  const genres = (movie.category || []).map((g) => GENRE_IMPORT_MAP[String((g && g.name) || "").toLowerCase()]).filter(Boolean).join(",");
  const countryName = String((movie.country && movie.country[0] && movie.country[0].name) || "").toLowerCase();
  const countrySlug = String((movie.country && movie.country[0] && movie.country[0].slug) || "").toLowerCase();
  const countryVal = COUNTRY_IMPORT_MAP[countryName] || COUNTRY_IMPORT_MAP[countrySlug] || fallbackCountry || "kr";
  const sub = subFromLang(movie.lang) || "Vietsub"; // giống app.js:subFromLang
  const slot = src === "nc" ? "link" : src === "kk" ? "link2" : "link3";
  const first = serverData[0] || {};

  const payload = {
    title: movie.name || "", titleen: movie.origin_name || "", year: movie.year || "",
    genre: genres, country: countryVal, type: isSingle ? "movie" : "series",
    rating: (meta && meta.rating) || "N/A", quality: (meta && meta.quality) || null, sub,
    poster: movie.thumb_url || "", backdrop: movie.poster_url || movie.backdrop_url || null,
    description: String(movie.content || "").replace(/<[^>]*>/g, ""),
    videosource: isSingle ? "dual" : null, // admin cũng ghi "dual" cho phim lẻ
    embedurl: src === "nc" ? (first.link_embed || null) : null,
    embedurl2: src === "kk" ? (first.link_embed || null) : null,
    embedurl3: src === "vp" ? (first.link_embed || null) : null,
    ophim_slug: src === "nc" ? slug : null,
    series_group: season ? season.baseTitle : null,
    part_number: season ? season.partNum : null,
    // Giữ slug từng nguồn để các lần sync tập sau không phải search lại.
    // 4 field ratings + formats + dub đi cùng giống như bấm Lưu trong trang quản lý.
    extra: {
      // Admin lưu extra.slug (web fallback về slug tiêu đề nếu thiếu).
      slug: slug || slugify(movie.name),
      sourceSlug: { [src]: slug },
      ...((meta && meta.extra) || {}),
      ...(meta && meta.quality ? { formats: [meta.quality] } : {}),
      ...dubExtra,
    },
  };

  if (isSingle) {
    payload.ep = "Full"; payload.episodes = null;
    payload.totalep = null; payload.currentep = null; payload.epstatus = null;
  } else {
    const eps = serverData.map((ep, i) => {
      const num = extractEpNum(ep.name) || i + 1;
      const dub = dubByNum.get(num) || {};
      return {
        name: ep.name || `Tập ${i + 1}`, link: "", link2: "", link3: "", [slot]: ep.link_embed || "",
        // Đúng slot của từng nguồn: NC->linkDub, KK->link2Dub (m3u8), VP->link3Dub.
        ...(src === "nc" && dub.link_embed ? { linkDub: dub.link_embed } : {}),
        ...(src === "kk" && (dub.link_m3u8 || dub.link_embed) ? { link2Dub: dub.link_m3u8 || dub.link_embed } : {}),
        ...(src === "vp" && dub.link_embed ? { link3Dub: dub.link_embed } : {}),
      };
    });
    const cur = extractEpNum(movie.episode_current) || eps.length;
    const total = parseInt(movie.episode_total) || eps.length;
    const done = /hoàn|full/i.test(movie.episode_current || "");
    payload.episodes = JSON.stringify(eps);
    payload.currentep = cur || null;
    payload.totalep = total || null;
    payload.epstatus = done ? "Hoàn thành" : "Đang chiếu";
    payload.ep = done ? `Full ${total || ""} tập` : `Tập ${cur}${total ? "/" + total : ""}`;
  }
  return payload;
}

// NguonC bị Cloudflare chặn trên runner → chỉ dùng để sync tập (SV1), KHÔNG dùng
// để thêm phim mới. Ứng viên mới chỉ lấy từ KKPhim (SV2) và VodPhim (SV3).
const ADD_SOURCES = ["kk", "vp"];

async function addNewMovies(candidates, state, movies) {
  if (!candidates.length) return 0;
  const pool = candidates.filter((it) => {
    if (!ADD_SOURCES.includes(it.src)) return false;
    if ((parseInt(it.year) || 0) < MIN_YEAR) return false;
    // Lọc sớm theo country có sẵn ở danh sách để không tốn quota detail cho
    // quốc gia không cấu hình (trước đây phải gọi detail mới biết).
    const listCountry = Array.isArray(it.country) ? it.country : [];
    if (listCountry.length && !isAllowedCountry(listCountry)) return false;
    return true;
  });
  if (!pool.length) return 0;

  const cur = ADD_SOURCES.indexOf(state.lastSrc);
  const pref = ADD_SOURCES[(cur + 1) % ADD_SOURCES.length];
  // DRY_RUN không ghi DB nên không được làm xoay nguồn trong state.
  if (!DRY_RUN) state.lastSrc = pref;

  const seen = new Set();
  const bySrc = { kk: [], vp: [] };
  pool.forEach((it) => {
    if (!it.slug) return;
    const key = `${it.src}:${it.slug}`;
    if (seen.has(key)) return;
    seen.add(key);
    bySrc[it.src].push(it);
  });
  // Đan xen 2 nguồn (ưu tiên nguồn đang tới lượt) để KK không chiếm hết quota
  // MAX_DETAILS trước khi VodPhim được xét.
  const other = ADD_SOURCES.find((s) => s !== pref);
  const ordered = [];
  for (let i = 0; ; i++) {
    const a = bySrc[pref][i], b = bySrc[other][i];
    if (!a && !b) break;
    if (a) ordered.push(a);
    if (b) ordered.push(b);
  }

  // Đan xen theo QUỐC GIA nữa: khi cấu hình "kr,cn", lấy lần lượt mỗi nước 1
  // phim để phim Hàn không bị phim Trung (thường đông hơn) chiếm hết quota.
  if (AUTO_ADD_COUNTRIES.length > 1) {
    const groups = new Map();
    ordered.forEach((it) => {
      const key = allowedCountryOf(it.country) || "?";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(it);
    });
    const mixed = [];
    const maxLen = Math.max(...[...groups.values()].map((a) => a.length));
    for (let i = 0; i < maxLen; i++) {
      for (const arr of groups.values()) if (arr[i]) mixed.push(arr[i]);
    }
    ordered.length = 0;
    ordered.push(...mixed);
  }

  const existing = movies.map(asExisting);
  let added = 0, checked = 0;
  const failures = { kk: 0, vp: 0 };

  for (const it of ordered) {
    if (added >= MAX_ADD_PER_RUN || checked >= MAX_DETAILS) break;
    // Một nguồn lỗi 2 lần liên tiếp thì bỏ các ứng viên còn lại của nguồn đó
    // trong lượt này, chuyển sang nguồn kia — không để quota cháy trước khi tới VP.
    if (failures[it.src] >= SOURCE_FAIL_LIMIT) continue;
    checked++;
    try {
      const { movie, episodes, raw } = await DETAILERS[it.src](it.slug);
      if (!movie || !movie.name) { failures[it.src]++; continue; }
      if ((parseInt(movie.year) || 0) < MIN_YEAR) continue;
      const detectedCountry = allowedCountryOf(movie.country) || allowedCountryOf(it.country);
      if (!detectedCountry) {
        console.log(`  = Bỏ qua (không phải ${AUTO_ADD_COUNTRIES.join("/")}): ${movie.name}`);
        continue;
      }
      if (isDuplicateMovie(movie.name, movie.origin_name, movie.year, existing)) {
        console.log(`  = Bỏ qua (đã có trong DB): ${movie.name}`);
        continue;
      }
      const meta = await metaFromDetails({ [it.src]: raw }, {
        title: movie.name, titleEn: movie.origin_name, year: movie.year,
      });
      const payload = buildNewPayload(movie, episodes, it.src, it.slug, meta, detectedCountry);
      if (!payload.title) continue;
      if (await insertMovie(payload)) {
        added++;
        const tags = [
          ...META_KEYS.filter((k) => meta.extra[k]).map((k) => k.replace("Score", "")),
          meta.quality ? `CL:${meta.quality}` : "",
        ].filter(Boolean);
        console.log(`  ${DRY_RUN ? "[DRY_RUN] sẽ thêm" : "+"} Phim mới [${it.src}]: ${payload.title} (${payload.year})${tags.length ? " | tự điền: " + tags.join(", ") : ""}`);
      }
    } catch (e) {
      failures[it.src]++;
      console.warn(`  Lỗi thêm phim [${it.src}/${it.slug}]: ${e.message}`);
    }
  }
  if (failures.kk || failures.vp) {
    console.log(`  Lượt thêm phim: bỏ qua ${failures.kk} ứng viên KK, ${failures.vp} ứng viên VP do lỗi/detail rỗng.`);
  }
  return added;
}

// ---------- main ----------
// Chọn các phim đang chiếu LÂU NHẤT chưa được sync để xoay vòng toàn bộ DB. Nhờ
// vậy phim đã trôi khỏi trang "mới cập nhật" vẫn được kiểm tra tập mới định kỳ,
// không phụ thuộc việc nó có nằm trong 3 trang đầu của nguồn hay không.
function pickStaleTargets(movies, marks, limit, exclude) {
  if (limit <= 0) return [];
  return movies
    .filter((m) => m.id && m.type !== "movie" && m.epstatus !== "Hoàn thành" && !exclude.has(m.id))
    .sort((a, b) => (parseInt(marks[a.id]) || 0) - (parseInt(marks[b.id]) || 0) || a.id - b.id)
    .slice(0, limit);
}

async function main() {
  console.log(`Auto-sync ngắn bắt đầu ${new Date().toISOString()}${DRY_RUN ? " (DRY RUN)" : ""}`);
  // Mỗi lượt được phép thử lại NguonC từ đầu; trong lượt thì 403 chỉ báo 1 lần.
  resetNcDirectBlock();
  const state = await loadState();
  state.__runs = (parseInt(state.__runs) || 0) + 1;
  // Mốc "lần chạy cuối" của từng phim (theo id) cho vòng xoay toàn DB.
  const syncMarks = state.__sync && typeof state.__sync === "object" ? state.__sync : (state.__sync = {});
  const sweep = process.env.FORCE_SWEEP === "1" || state.__runs % SWEEP_EVERY === 0;
  if (sweep) console.log(`Lượt ${state.__runs}: quét lại các trang đang quét (bỏ qua mốc modified) để không sót tập mới.`);
  const changed = [];
  const prevMarks = new Map(); // slug -> mốc CŨ, để hoàn tác nếu lượt này không kịp xử lý
  // Phải nằm ở scope main(): finally ở cuối lượt đọc set này ngay cả khi try
  // dừng sớm do lỗi. Để trong try sẽ gây ReferenceError khi có mốc pending.
  const syncedKeys = new Set();
  const latestBySrc = {};

  const results = await Promise.allSettled(SOURCES.map(fetchLatest));
  results.forEach((res, i) => {
    const src = SOURCES[i].src;
    if (res.status !== "fulfilled") {
      console.warn(`[${src}] bỏ qua lượt này: ${res.reason && res.reason.message || res.reason}`);
      return;
    }
    latestBySrc[src] = res.value;
    const bucket = state[src] || (state[src] = {});
    const firstRun = !bucket.__init;
    if (firstRun) bucket.__init = 1;
    res.value.forEach((it) => {
      const prev = bucket[it.slug];
      bucket[it.slug] = it.modified;
      // Lần đầu chỉ ghi mốc — không import cả danh sách "mới cập nhật".
      // Lần sau: mốc ĐỔI hoặc SLUG MỚI xuất hiện trên các trang đang quét đều đưa vào xét.
      // Trước đây chỉ xét khi có `prev`, nên phim mới lần đầu bị bỏ qua và
      // không bao giờ được thêm nếu nó không đổi mốc lần nữa.
      if (!firstRun && (!prev || prev !== it.modified)) {
        changed.push(it);
        prevMarks.set(`${src}:${it.slug}`, prev);
      }
    });
  });

  // Định kỳ (mặc định 2h/lần) quét lại các trang đang quét kể cả khi mốc không đổi — đề phòng
  // nguồn cập nhật tập nhưng quên đổi modified, hoặc lượt trước bị lỗi mạng.
  if (sweep) {
    const seen = new Set(changed.map((it) => `${it.src}:${it.slug}`));
    for (const src of SOURCES.map((s) => s.src)) {
      for (const it of (latestBySrc[src] || []).slice(0, MAX_SYNC_MOVIES)) {
        const key = `${it.src}:${it.slug}`;
        if (seen.has(key)) continue;
        seen.add(key);
        changed.push(it);
      }
    }
  }

  // KHÔNG return sớm ở đây: dù không có mốc modified đổi, vẫn phải xét toàn bộ
  // các trang đang quét của KK/VodPhim để thêm phim mới (phim mới chỉ xuất hiện 1 lần trên
  // các trang đang quét rồi trôi đi, nên phụ thuộc vào mốc đổi là không bao giờ thêm được).
  if (!changed.length) console.log("Không có mốc đổi — vẫn xét ứng viên phim mới KK/VP…");

  try {
    const movies = await loadMoviesLite();
    const targets = [], seen = new Set();
    const ncSlugByMovieId = new Map();
    const itemKeysByMovieId = new Map();
    changed.forEach((it) => {
      const m = findMovie(it, movies);
      if (!m) return;
      // Nhớ slug NguonC của item vừa đổi để truyền vào sync (điền đúng SV1).
      if (it.src === "nc" && it.slug) ncSlugByMovieId.set(m.id, it.slug);
      if (!itemKeysByMovieId.has(m.id)) itemKeysByMovieId.set(m.id, new Set());
      itemKeysByMovieId.get(m.id).add(`${it.src}:${it.slug}`);
      if (seen.has(m.id)) return;
      seen.add(m.id);
      targets.push(m);
    });

    // Xoay vòng toàn bộ phim đang chiếu: lấy thêm N phim lâu nhất chưa được sync.
    // Đây là lưới an toàn cho các phim đã rơi khỏi trang "mới cập nhật" trước khi
    // kịp sync (nguồn đổi tên, lượt trước lỗi, quá giới hạn MAX_SYNC_MOVIES...).
    // Luôn GIỮ ĐỦ slot cho vòng xoay, không để danh sách "mới cập nhật" chiếm hết
    // (nếu không, các phim cũ sẽ không bao giờ được kiểm tra lại).
    const staleTargets = pickStaleTargets(movies, syncMarks, Math.min(MAX_STALE_MOVIES, MAX_SYNC_MOVIES), seen);
    if (staleTargets.length) {
      const changedSlots = Math.max(0, MAX_SYNC_MOVIES - staleTargets.length);
      if (targets.length > changedSlots) targets.length = changedSlots;
      staleTargets.forEach((m) => { seen.add(m.id); targets.push(m); });
      console.log(`+ Xoay vòng ${staleTargets.length} phim đang chiếu lâu chưa sync (DB có ${movies.length} phim) — kế hoạch sync ${targets.length} phim.`);
    }

    // Thêm phim MỚI: xét TOÀN BỘ các trang đang quét của KK/VodPhim, không phụ thuộc vào
    // mốc modified (mốc chỉ dùng để quyết định sync tập cho phim đã có).
    // Loại các slug đã lưu trong extra.sourceSlug để khỏi gọi detail lại mãi.
    const known = { kk: new Set(), vp: new Set() };
    movies.forEach((m) => {
      const slugs = (parseExtra(m.extra) || {}).sourceSlug || {};
      if (slugs.kk) known.kk.add(String(slugs.kk));
      if (slugs.vp) known.vp.add(String(slugs.vp));
    });
    const newCandidates = [];
    const candSeen = new Set();
    for (const src of ADD_SOURCES) {
      for (const it of (latestBySrc[src] || [])) {
        if (!it.slug || known[src].has(it.slug)) continue;
        // Lọc sơ bằng tên/năm có sẵn từ danh sách: DB thường không lưu sourceSlug,
        // nếu không lọc thì 12 lượt gọi detail bị tiêu vào phim đã có trong DB.
        if (findMovie(it, movies)) continue;
        const key = `${src}:${it.slug}`;
        if (candSeen.has(key)) continue;
        candSeen.add(key);
        newCandidates.push(it);
      }
    }
    // Phòng trường hợp item đổi mốc nhưng không còn nằm trong các trang đang quét lúc đọc.
    changed.forEach((it) => {
      if (!ADD_SOURCES.includes(it.src) || !it.slug || known[it.src].has(it.slug)) return;
      const key = `${it.src}:${it.slug}`;
      if (candSeen.has(key)) return;
      candSeen.add(key);
      newCandidates.push(it);
    });
    console.log(`Đổi ${changed.length} mốc → ${targets.length} phim có trong DB; ${newCandidates.length} ứng viên mới KK/VP chưa có slug trong DB.`);

    const notifs = [];
    let synced = 0;
    if (targets.length) {
      const epsMap = await loadEpisodesByIds(targets.map((m) => m.id));
      for (const m of targets.slice(0, MAX_SYNC_MOVIES)) {
        try {
          const full = withNcSlug(
            { ...m, episodes: epsMap.get(m.id) || "" },
            ncSlugByMovieId.get(m.id)
          );
          const result = await syncFromAllSources(full);
          if (!result) continue;
          // Metadata lấy luôn từ detail đã fetch ở syncFromAllSources — không gọi
          // API thêm. Chỉ lấp chỗ trống, không đè giá trị admin đã chọn.
          const metaPatch = metaPatchForMovie(m, result.sources, result);
          if (await patchMovie(m.id, result.fields)) {
            synced++;
            for (const key of (itemKeysByMovieId.get(m.id) || [])) syncedKeys.add(key);
            if (result.hasNewEp) {
              console.log(`  ✓ Tập mới: ${m.title} ${m.currentep || 0} → ${result.curNum}`);
              notifs.push({ title: m.title, ep: result.ep, poster: m.poster || "", created_at: new Date().toISOString() });
            } else if (result.linksChanged) {
              console.log(`  ~ Chỉ đổi link (số tập giữ nguyên): ${m.title}`);
            }
          }
          if (Object.keys(metaPatch).length && await patchMovie(m.id, metaPatch)) {
            console.log(`  + Tự điền TMDB/IMDb/CL cho ${m.title}: ${Object.keys(metaPatch).join(", ")}`);
          }
        } catch (e) {
          console.warn(`  Lỗi sync ${m.title}: ${e.message}`);
        } finally {
          // Ghi mốc xoay vòng kể cả khi phim không tìm được nguồn/lỗi — lần sau vòng
          // xoay sẽ chuyển sang phim khác, không kẹt mãi ở cùng một danh sách.
          syncMarks[m.id] = state.__runs;
        }
        await sleep(300);
      }
      await pushNotifs(notifs);
    }

    const added = await addNewMovies(newCandidates, state, movies);
    console.log(`Xong! Đã sync ${synced}/${Math.min(targets.length, MAX_SYNC_MOVIES)} phim, ${notifs.length} tập mới, ${DRY_RUN ? "sẽ thêm" : "thêm"} ${added} phim mới.`);
  } finally {
    // Chỉ "đánh dấu đã xử lý" cho item thực sự sync/xử lý thành công. Các item
    // bị bỏ lại do MAX_SYNC_MOVIES hoặc lỗi sẽ GIỮ NGUYÊN mốc cũ để lượt sau
    // tự xử lý tiếp (không phải đợi chu kỳ sweep).
    let pending = 0;
    for (const [key, prev] of prevMarks) {
      if (syncedKeys.has(key)) continue;
      const idx = key.indexOf(":");
      const src = key.slice(0, idx), slug = key.slice(idx + 1);
      const bucket = state[src];
      if (!bucket) continue;
      if (prev === undefined) delete bucket[slug];
      else bucket[slug] = prev;
      pending++;
    }
    if (pending) console.log(`Giữ lại ${pending} mốc chưa xử lý cho lượt sau.`);
    await saveState(state);
  }
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = {
  modTime, findMovie, buildNewPayload, isKorean, isAllowedCountry, countryCodes,
  allowedCountryOf, pickStaleTargets,
  fetchLatest, withNcSlug, SOURCES, addNewMovies,
  normQuality, ratingsFromRaw, metaFromDetails, metaPatchForMovie,
};
