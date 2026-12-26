// yado-ical-merger: サイトコントローラー中継マージャー (JavaScript版)
// v1.1 (2026-09): 予約サイトからの取得に失敗したとき、前回成功した分（KV: ICAL_CACHE）を使うようにしました。
// v1.1.1 (2026-09-26): 取得失敗時のログに iCal URL を丸ごと出さないようにしました（伏せ字）。
// v1.2 (2026-09-26): 前回と同じ内容なら保管庫（KV）に書き込まないようにしました（KV無料枠の書き込み回数の節約）。
//   6時間に1回は同じ内容でも書き直して「最後に取得できた時刻」を新しくします。
// v1.3 (2026-09-26): 各サイトの取得状況を、配信する yado.ics の先頭にも X-MERGER-SOURCES 行として書くようにしました（メモ帳で開くだけで確認できる。読み方は X-MERGER-NOTE 行）。
// v1.5 (2026-11): 予約サイトごとに中身を分けるようにしました（送り返しの穴をふさぐ）。
//   全サイトに同じ中身を返すと、Booking.com で手で止めた日や予約が Booking.com 自身に戻り、Booking.com はそれを
//   「よその止め」に置き換えてエクスポートから外します → 手で止めた日がその後に開き、予約は他のサイトに届かなくなります。
//   /booking.ics・/airbnb.ics・/agoda.ics は、そのサイト自身の分を抜いた中身を返します。
//   /（ほかの道も）は従来どおり全部入り（Googleカレンダーで一覧を見る用）。
//   あわせて、各サイトから取ったものを10分取っておきます（KV: sources:v1）。どの道で何度開いても、取りに行くのは10分に1回まで。
//   長さは環境変数 MERGED_CACHE_SECONDS で変えられます（0で取っておかない・上限3600秒）。どこから返したかは X-Merger-Cache に出ます。
// v1.7 (2026-12): 時間指定の予定・くり返しの予定を読めるようにし、穴をふさぎました（作者の宿だけで使った v1.6 の分も入っています）。
//   ・時間指定の予定も止めます（同じ日の中の予定は1泊ぶん。日付は宿の時刻で決めます。環境変数 TIMEZONE で変更可・既定 Asia/Tokyo）
//   ・毎日・毎週のくり返しの予定を2年先まで広げて止めます。毎月・毎年などは最初の1回だけ止めて X-MERGER-WARN 行に書きます
//   ・取り消された予定（STATUS:CANCELLED）は止めません
//   ・各サイトへの取得は10秒で見切り、前回分を使います。途中で切れた応答も使いません
//   ・予約サイト（Google 以外）が急に空のカレンダーを返したら、前回分を6時間まで使います（held。環境変数 EMPTY_HOLD_HOURS・0で使わない）
//   ・どこからも取れず前回分も無い時は、空のカレンダーを返さず、エラー（503）を返します（空を返すと、止めた日が開いてしまうため）
//   ・URLの登録が間違っている時のログにも、カレンダーURLを丸ごと出しません。前後の空白と webcal:// は自動で直します
//   ・/booking のように .ics を付け忘れても、Booking.com 向けの中身を返します
// v1.8 (2026-12): 配る前の点検で見つけた穴をふさぎました（v1.7 は作者の宿だけで使った版です）。
//   ・3年より長く続いている休業が、途中で切れて先の日が開くことがないようにしました
//   ・URLの末尾の書き間違い（/bookings.ics・空白つきなど）も、サイトの名前で始まっていればそのサイト向けとして返します。読めない時は X-MERGER-WARN に unknown-path と出ます
//   ・保管庫（KV）が付いていない時は、1つのサイトでも取れなければエラー（503）を返します（そのサイトの止めだけが抜けるのを防ぐため）
//   ・くり返しの予定の曜日の数え方を直し、追加の日（RDATE）も止めます。日付を読めない予定があれば X-MERGER-WARN に unreadable と出ます
// 結合ロジック・4つのカレンダーURL（シークレット）の登録のしかたは v1.0 と同じです。
// KV が未設定でも動きますが、取得に失敗したサイトがある間はエラー（503）を返します。KV は付けておいてください（Deploy ボタンなら自動で付きます）。

const CACHE_PREFIX = "ical:";
const STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000; // 7日より古い前回分は「stale」と記録（それでも使う）
const REWRITE_AFTER_MS = 6 * 60 * 60 * 1000; // 内容が同じでも、前回の保存から6時間たっていたら書き直す（fetchedAt を新しくするため）
const SOURCES_KEY = "sources:v1"; // v1.5: 各社から取ったものを10分取っておく（v1.4 の merged:v1 は使わない）
const DEFAULT_MERGED_TTL_MS = 10 * 60 * 1000; // 取ったものを取っておく長さ（10分）
const VERSION = "1.8";
const FETCH_TIMEOUT_MS = 10 * 1000; // v1.6: 1社あたり10秒で見切る
const DEFAULT_TZ = "Asia/Tokyo"; // v1.6: 宿の時刻（vars の TIMEZONE で変えられる）
const DEFAULT_EMPTY_HOLD_MS = 6 * 60 * 60 * 1000; // v1.6: 急に空になった時、前回分を使い続ける長さ
const HOLD_EXEMPT = ["google"]; // 手で入れたり消したりするカレンダーは、空になったらすぐ信じる
const MAX_EVENT_DAYS = 1100; // v1.6: 1つの予定で止めるのは約3年ぶんまで（v1.8: 前から続いている予定は「今日の60日前」から数える）
const RRULE_HORIZON_DAYS = 730; // v1.6: くり返しの予定を広げるのは今日から2年先まで
const PAST_KEEP_DAYS = 60; // v1.7: 時間指定・くり返しの予定は、60日より前の分を読み飛ばす（終日の予定は今までどおり全部）
const DAY_MS = 24 * 60 * 60 * 1000;
const MISSING_TTL_MS = 60 * 1000; // v1.7: 前回分も無い社がある時に、取ったものを使い回す長さ（1分）
const hasMissing = (results) => results.some((r) => r.status === "missing");
let sourcesMemo = null; // { at, key, results }（同じ Worker が続けて呼ばれた時だけ効く手元の控え）

// v1.5: 道の名前から「どの予約サイト向けか」を読む。/booking.ics → "booking"。知らない道は null（全部を返す）
// v1.8: 書き間違い（末尾の空白・/bookings.ics・//booking.ics など）も、サイトの名前で始まっていればそのサイト向けとして読む。
//   全部を返すと、そのサイトの分がそのサイト自身に戻ってしまうため。名前には数字・-・_ も使える（/booking2.ics など）
// 戻り値: { target, unknown }（unknown=true は、どのサイト向けか読めなかった道。全部を返し、WARN に unknown-path と書く）
const VIEW_NAMES = ["", "all", "yado", "google-calendar", "favicon.ico"]; // 全部入りを見るための道（WARN を出さない）
function targetFromPath(pathname, names) {
  let p = pathname || "";
  try {
    p = decodeURIComponent(p);
  } catch {
    // 読めない書き方なら、そのまま使う
  }
  p = p.normalize("NFKC").toLowerCase().replace(/\s+/g, "").replace(/^\/+|\/+$/g, "").replace(/\.(ics|ical)\.?$/, "");
  if (names.includes(p)) return { target: p, unknown: false };
  if (VIEW_NAMES.includes(p)) return { target: null, unknown: false };
  // 名前で始まり、ほかのサイトの名前が混ざっていない時だけ（google は見る用のことが多いので、書き間違いとは読まない）
  const near = names.filter((n) => !HOLD_EXEMPT.includes(n) && p.includes(n)).sort((x, y) => y.length - x.length);
  if (near.length > 0 && p.startsWith(near[0]) && near.every((n) => near[0].includes(n))) return { target: near[0], unknown: false };
  return { target: null, unknown: true };
}

function mergedTtlMs(env) {
  const v = env.MERGED_CACHE_SECONDS;
  if (v === undefined || v === null || v === "") return DEFAULT_MERGED_TTL_MS;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_MERGED_TTL_MS;
  return Math.min(n, 3600) * 1000;
}

function emptyHoldMs(env) {
  const v = env.EMPTY_HOLD_HOURS;
  if (v === undefined || v === null || v === "") return DEFAULT_EMPTY_HOLD_MS;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_EMPTY_HOLD_MS;
  return Math.min(n, 72) * 60 * 60 * 1000;
}

// v1.7: シークレットに貼られた URL の、よくある書き間違いを直す（前後の空白・webcal://）
function cleanUrl(v) {
  return typeof v === "string" ? v.trim().replace(/^webcals?:\/\//i, "https://") : "";
}

// v1.7: 登録されている URL の組の目印。URL そのものは残さない。URL を替えたら、取っておいた分を使わずに取り直すため
async function sourcesKeyOf(sources) {
  const data = new TextEncoder().encode(sources.map((s) => `${s.name} ${s.url}`).join("\n"));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return Array.from(hash.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}

// v1.7: このまま返すと、止まっているはずの日が開いて見えるか
//   ・向け先の社を除いた全社が missing（取れず、前回分も無い）
//   ・取れなかった上に KV が読めず、前回分があるのかどうかも分からない社がある
//   ・v1.8: KV が付いていないのに、取れなかった社がある（前回分を持てないので、その社の止めが丸ごと抜けてしまう）
function unsafeToServe(results, target) {
  const used = results.filter((r) => r.name !== target);
  return used.length > 0 && (used.every((r) => r.status === "missing") || used.some((r) => r.cacheError || r.noCache));
}

function unavailableResponse(results, target) {
  const noCache = results.some((r) => r.noCache) ? "前回分の保管場所（KV・ICAL_CACHE）が付いていません。付けると、一時的に取れない時も前回分を使えます。\n" : "";
  const status = results.map((r) => `${r.name}=${r.name === target ? "excluded" : r.status}`).join(", ");
  return new Response(`カレンダーを取得できませんでした。このまま返すと止めた日が開いてしまうため、何も返していません。\n取得状況: ${status}\n少し待っても直らない時は、登録したカレンダーURL（シークレット）を確かめてください。\n${noCache}`, {
    status: 503,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Retry-After": "600", "X-Merger-Sources": status, "X-Merger-For": target || "all" },
  });
}

// v1.6: 宿の時刻。知らない名前が入っていたら既定に戻す
function timeZoneOf(env) {
  const v = env.TIMEZONE;
  if (typeof v === "string" && v.length > 0 && partsInTz(0, v)) return v;
  return DEFAULT_TZ;
}

function icsResponse(out, cacheLabel, target) {
  const headers = {
    "Content-Type": "text/calendar; charset=utf-8",
    "Content-Disposition": `attachment; filename="${target ? `yado-for-${target}` : "yado"}.ics"`,
    "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
    "X-Merger-Sources": out.sources,
    "X-Merger-Cache": cacheLabel,
    "X-Merger-For": target || "all",
  };
  if (out.warn) headers["X-Merger-Warn"] = out.warn;
  return new Response(out.ics, { headers });
}

// v1.5: 取ったものから、向け先の社の分を抜いてまとめる
function buildFor(results, target, opts) {
  const blockedDates = new Set();
  const warns = [];
  for (const r of results) {
    if (!r.text || r.name === target) continue;
    const info = parseAndExtractBlockedDates(r.text, blockedDates, opts);
    if (info.unsupportedRecurring > 0) warns.push(`${r.name}=rrule-first-only(${info.unsupportedRecurring})`);
    if (info.cut > 0) warns.push(`${r.name}=long-block-cut(${info.cut})`); // v1.8
    if (info.unreadable > 0) warns.push(`${r.name}=unreadable(${info.unreadable})`); // v1.8
  }
  if (opts && opts.unknownPath) warns.push("unknown-path"); // v1.8
  const blocks = generateMergedBlocks(blockedDates);
  const sourcesHeader = results.map((r) => `${r.name}=${r.name === target ? "excluded" : r.status}`).join(", ");
  const warn = warns.join(", ");
  return { ics: buildIcsFile(blocks, sourcesHeader, target, warn), sources: sourcesHeader, warn };
}

// ログに iCal URL を丸ごと出さない（URLは「宿の鍵」）。ホスト名と末尾4文字だけ残す。
function maskUrl(url) {
  try {
    const u = new URL(String(url));
    const tail = u.pathname.length + u.search.length > 4 ? String(u.pathname + u.search).slice(-4) : "";
    return `${u.protocol}//${u.host}/…${tail}`;
  } catch {
    return "(invalid url)";
  }
}

// v1.7: 失敗の理由の文に混ざった URL も伏せる（Cloudflare の fetch は、読めない URL をそのまま理由の文に入れる）
function maskUrlsIn(message, url) {
  return String(message).split(url).join("(url)").replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "(url)");
}

export default {
  async fetch(request, env, ctx) {
    const sources = [
      { name: "airbnb", url: env.AIRBNB_ICAL_URL },
      { name: "booking", url: env.BOOKING_ICAL_URL },
      { name: "agoda", url: env.AGODA_ICAL_URL },
      { name: "google", url: env.GOOGLE_ICAL_URL },
    ].map((s) => ({ name: s.name, url: cleanUrl(s.url) })).filter((s) => s.url.length > 0);

    if (sources.length === 0) {
      return new Response("設定エラー: カレンダーURLが登録されていません。Cloudflareの環境変数(Variables)を設定してください。", { status: 400 });
    }

    // v1.5: どの予約サイト向けか（その社自身の分は返さない）
    const { target, unknown } = targetFromPath(new URL(request.url).pathname, sources.map((s) => s.name));

    const ttl = mergedTtlMs(env);
    const opts = { tz: timeZoneOf(env), holdMs: emptyHoldMs(env), unknownPath: unknown }; // v1.6
    const kv = env.ICAL_CACHE;
    const key = await sourcesKeyOf(sources); // v1.7
    if (ttl > 0) {
      // v1.4/v1.5: 10分以内に取ったものがあれば、各サイトへ取りに行かずにそれでまとめる
      const now = Date.now();
      if (sourcesMemo && sourcesMemo.key === key && now - sourcesMemo.at < (hasMissing(sourcesMemo.results) ? Math.min(ttl, MISSING_TTL_MS) : ttl)) {
        if (unsafeToServe(sourcesMemo.results, target)) return unavailableResponse(sourcesMemo.results, target);
        const out = buildFor(sourcesMemo.results, target, opts);
        return icsResponse(out, `memory(${formatAge(now - sourcesMemo.at)})`, target);
      }
      if (kv) {
        try {
          const raw = await kv.get(SOURCES_KEY);
          if (raw) {
            const rec = JSON.parse(raw);
            if (rec && rec.key === key && Array.isArray(rec.results) && now - (rec.at || 0) < ttl) {
              sourcesMemo = rec;
              const out = buildFor(rec.results, target, opts);
              return icsResponse(out, `kv(${formatAge(now - rec.at)})`, target);
            }
          }
        } catch (e) {
          console.error("[sources] KV get failed:", e); // 読めなければ、従来どおり各サイトへ取りに行く
        }
      }
    }

    try {
      const results = await Promise.all(sources.map((s) => fetchWithFallback(s, env, ctx, opts)));

      if (ttl > 0) {
        const rec = { at: Date.now(), key, results };
        sourcesMemo = rec;
        // v1.7: 1社でも missing の時は、手元に1分だけ置いて KV には書かない（すぐ取り直せるように・開かれるたびに全社へ行かないように）
        if (kv && !hasMissing(results)) {
          // KV の書き込みは10分に1回まで（1日最大144回・無料枠1,000回の内）
          const save = kv.put(SOURCES_KEY, JSON.stringify(rec)).catch((e) => console.error("[sources] KV put failed:", e));
          if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(save); else await save;
        }
      }
      if (unsafeToServe(results, target)) {
        console.error("[sources] nothing usable; returning 503 instead of a calendar with missing blocks");
        return unavailableResponse(results, target);
      }
      const out = buildFor(results, target, opts); // v1.3: 取得状況を .ics の先頭にも書く
      return icsResponse(out, "fresh", target);
    } catch (e) {
      return new Response(`サーバー内部エラー: ${e instanceof Error ? e.message : e}`, { status: 500 });
    }
  },
};

/**
 * 1社分を取得する。成功したらKVに保存し、失敗したらKVの前回成功分を返す。
 * 戻り値: { name, text, status }
 *   status: "live" | "cached(<age>)" | "stale(<age>)" | "missing" | "held(<age>)"（v1.6: 急に空になったので前回分を使用中）
 */
async function fetchWithFallback(source, env, ctx, opts) {
  const { name, url } = source;
  const kv = env.ICAL_CACHE; // 未バインド時は従来どおり（保存も復元もしない）
  const key = CACHE_PREFIX + name;

  let liveText = null;
  let failReason = "";
  try {
    // v1.6: 10秒で見切る（返事をしない社を待ち続けると、中継を読みに来た予約サイトの方が先にあきらめる）
    const init = { headers: { "User-Agent": `Yado-Cal-Merger/${VERSION}` } };
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") init.signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    const res = await fetch(url, init);
    if (!res.ok) {
      failReason = `HTTP ${res.status} ${res.statusText}`;
    } else {
      const text = await res.text();
      if (isValidIcs(text)) {
        liveText = text;
      } else {
        failReason = "response is not a complete iCalendar (BEGIN:VCALENDAR … END:VCALENDAR)";
      }
    }
  } catch (e) {
    failReason = maskUrlsIn(e instanceof Error ? e.message : String(e), url); // v1.7
  }

  if (liveText !== null) {
    // v1.6: 予約サイトが急に空のカレンダーを返した時は、すぐには信じない。
    //   前回分に先の日付の止めがあったのに、今回は1つも無い → 前回分を使い続ける（最長 holdMs・既定6時間）。
    //   空が本当なら、holdMs を過ぎた時に空を受け入れる。止めたままになる向きの安全策（開いてしまうよりよい）。
    const holdMs = opts && opts.holdMs ? opts.holdMs : 0;
    if (kv && holdMs > 0 && !HOLD_EXEMPT.includes(name) && countFutureNights(liveText, opts) === 0) {
      let rec = null;
      try {
        const raw = await kv.get(key);
        if (raw) rec = JSON.parse(raw);
      } catch (e) {
        // v1.8: 急に空になったのか、もとから空なのかを確かめられない → 空を信じず、保存もしない（前回分を上書きしない）
        console.error(`[${name}] returned an empty calendar and KV get failed:`, e);
        return { name, text: "", status: "missing", cacheError: true };
      }
      if (rec && typeof rec.text === "string" && rec.text !== liveText && countFutureNights(rec.text, opts) > 0) {
        const now = Date.now();
        const since = rec.emptySince || now;
        if (now - since < holdMs) {
          if (!rec.emptySince) {
            const mark = kv.put(key, JSON.stringify({ ...rec, emptySince: since })).catch((e) => console.error(`[${name}] KV put failed:`, e));
            if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(mark); else await mark;
          }
          console.error(`[${name}] returned an empty calendar; holding the previous copy (${formatAge(now - since)} so far, up to ${formatAge(holdMs)})`);
          return { name, text: rec.text, status: `held(${formatAge(now - since)})` };
        }
        console.error(`[${name}] still empty after ${formatAge(now - since)}; accepting the empty calendar`);
      }
    }
    if (kv) {
      // v1.2: 前回と同じ内容なら書き込まない（KV の無料枠は書き込みが1日1,000回。読み取りは10万回なので、読んで比べる分は問題にならない）。
      // ただし前回の保存から REWRITE_AFTER_MS 以上たっていたら、同じ内容でも書き直して fetchedAt を新しくする
      // （失敗時に出す cached(<age>) / stale(<age>) の年齢が、実際の「最後に取得できた時刻」から大きくずれないように）。
      const save = (async () => {
        let prevText = null, prevAt = 0, prevHeld = false;
        try {
          const prev = await kv.get(key);
          if (prev) {
            const rec = JSON.parse(prev);
            prevText = rec && typeof rec.text === "string" ? rec.text : null;
            prevAt = (rec && rec.fetchedAt) || 0;
            prevHeld = !!(rec && rec.emptySince); // v1.6: 「空になった」の印が残っていたら、書き直して消す
          }
        } catch (e) {
          // 前回分が読めなくても、保存はする
        }
        if (prevText !== null && withoutStamp(prevText) === withoutStamp(liveText) && !prevHeld && Date.now() - prevAt < REWRITE_AFTER_MS) return; // 同じ内容・保存も新しい → 書かない
        await kv.put(key, JSON.stringify({ fetchedAt: Date.now(), text: liveText }));
      })().catch((e) => console.error(`[${name}] KV put failed:`, e));
      if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(save); else await save;
    }
    return { name, text: liveText, status: "live" };
  }

  // 取得失敗 → 前回成功分を探す
  console.error(`[${name}] fetch failed (${failReason}) for ${maskUrl(url)}`);
  if (!kv) {
    console.error(`[${name}] no cache binding (ICAL_CACHE); no previous copy to use`);
    return { name, text: "", status: "missing", noCache: true }; // v1.8
  }
  try {
    const raw = await kv.get(key);
    if (raw) {
      const rec = JSON.parse(raw);
      const ageMs = Date.now() - (rec.fetchedAt || 0);
      const age = formatAge(ageMs);
      const stale = ageMs > STALE_AFTER_MS;
      console.error(`[${name}] using previous successful copy from ${age} ago${stale ? " (STALE: older than 7 days)" : ""}`);
      return { name, text: rec.text || "", status: `${stale ? "stale" : "cached"}(${age})` };
    }
  } catch (e) {
    console.error(`[${name}] KV get failed:`, e);
    return { name, text: "", status: "missing", cacheError: true }; // v1.7: 前回分があるのかどうかも分からない
  }
  console.error(`[${name}] no previous copy available; treating as empty`);
  return { name, text: "", status: "missing" };
}

// v1.8: 読むたびに変わる「作った時刻」の行を除く（中身が同じかを比べる時だけ使う。KV の書き込みの節約）
function withoutStamp(text) {
  return text.replace(/^DTSTAMP[^\r\n]*\r?\n?/gim, "");
}

function isValidIcs(text) {
  if (typeof text !== "string") return false;
  const upper = text.toUpperCase();
  return upper.includes("BEGIN:VCALENDAR") && upper.includes("END:VCALENDAR"); // v1.7: 途中で切れたものは使わない
}

function formatAge(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

// ---- 日付の道具（v1.6） ----

const tzFormatters = new Map();
// ある瞬間を、指定の時刻帯の年月日・時分秒に直す。知らない時刻帯なら null
function partsInTz(ms, tz) {
  try {
    let f = tzFormatters.get(tz);
    if (!f) {
      f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
      tzFormatters.set(tz, f);
    }
    const o = {};
    for (const p of f.formatToParts(new Date(ms))) if (p.type !== "literal") o[p.type] = Number(p.value);
    return { y: o.year, mo: o.month, d: o.day, hh: o.hour % 24, mi: o.minute, ss: o.second };
  } catch {
    return null;
  }
}

// ある時刻帯での年月日・時分秒を、瞬間（UTC のミリ秒）に直す。知らない時刻帯なら null
function zonedToUtcMs(y, mo, d, hh, mi, ss, tz) {
  const guess = Date.UTC(y, mo - 1, d, hh, mi, ss);
  const p1 = partsInTz(guess, tz);
  if (!p1) return null;
  let utc = guess - (Date.UTC(p1.y, p1.mo - 1, p1.d, p1.hh, p1.mi, p1.ss) - guess);
  const p2 = partsInTz(utc, tz);
  if (p2) {
    const off2 = Date.UTC(p2.y, p2.mo - 1, p2.d, p2.hh, p2.mi, p2.ss) - utc;
    utc = guess - off2; // 夏時間の切り替わりをまたぐ時のための2回目
  }
  return utc;
}

const dayNum = (y, mo, d) => Math.floor(Date.UTC(y, mo - 1, d) / DAY_MS); // 1970-01-01 からの日数
const dayStrings = new Map(); // v1.7: 同じ日付の文字を何度も作らない
function dayToStr(day) {
  let v = dayStrings.get(day);
  if (v === undefined) {
    if (dayStrings.size > 20000) dayStrings.clear();
    v = new Date(day * DAY_MS).toISOString().split("T")[0];
    dayStrings.set(day, v);
  }
  return v;
}
const dowOf = (day) => (((day + 4) % 7) + 7) % 7; // 0=日 … 6=土
const DOW_CODES = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

function todayDayNum(tz) {
  const p = partsInTz(Date.now(), tz) || partsInTz(Date.now(), DEFAULT_TZ);
  return dayNum(p.y, p.mo, p.d);
}

// v1.8: 名前と中身を分ける「:」の場所。引用符の中の「:」（TZID="(UTC+09:00) …"）は数えない
function colonOf(line) {
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') quoted = !quoted;
    else if (c === ":" && !quoted) return i;
  }
  return line.indexOf(":");
}

function valueOfLine(line) {
  const i = colonOf(line);
  return i === -1 ? "" : line.substring(i + 1).trim();
}

// 「20261120」「20261120T150000」「20261120T060000Z」を、宿の時刻での日付に直す。
// 戻り値: { day, own, timed, min }（day は宿の日付の日数・own は書かれているままの日付の日数・timed は時刻つきか・min はその日の0時からの分）。読めなければ null
function parseDtValue(value, params, tz) {
  const m = /^(\d{4})-?(\d{2})-?(\d{2})(?:T(\d{2}):?(\d{2}):?(\d{2})?(Z)?)?/i.exec(value.trim());
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const own = dayNum(y, mo, d);
  if (m[4] === undefined) return { day: own, own, timed: false, min: 0 };
  const hh = +m[4], mi = +m[5], ss = +(m[6] || 0);
  let utcMs = null;
  if (m[7]) {
    utcMs = Date.UTC(y, mo - 1, d, hh, mi, ss);
  } else {
    const tzm = /TZID=(?:"([^"]+)"|([^";:]+))/i.exec(params || "");
    const name = tzm ? tzm[1] || tzm[2] : "";
    if (name && name !== tz) utcMs = zonedToUtcMs(y, mo, d, hh, mi, ss, name);
  }
  if (utcMs === null) return { day: own, own, timed: true, min: hh * 60 + mi }; // 宿の時刻で書かれている（または時刻帯が分からない）→ そのままの日付
  const p = partsInTz(utcMs, tz);
  if (!p) return { day: Math.floor(utcMs / DAY_MS), own, timed: true, min: hh * 60 + mi };
  return { day: dayNum(p.y, p.mo, p.d), own, timed: true, min: p.hh * 60 + p.mi };
}

function parseDtLine(line, tz) {
  const i = colonOf(line);
  if (i === -1) return null;
  return parseDtValue(line.substring(i + 1), line.substring(0, i), tz);
}

// EXDATE・RDATE の、「,」で並んだ日付
function parseDtList(line, tz) {
  const i = colonOf(line);
  if (i === -1) return [];
  return line.substring(i + 1).split(",").map((v) => parseDtValue(v, line.substring(0, i), tz)).filter((x) => x !== null);
}

// DURATION（P2D・P1W・PT44H など）を分に
function parseDurationMinutes(line) {
  const m = /^\+?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:\d+S)?)?/i.exec(valueOfLine(line));
  if (!m) return 0;
  return (+(m[1] || 0) * 7 + +(m[2] || 0)) * 1440 + +(m[3] || 0) * 60 + +(m[4] || 0);
}

// 1つの予定が止める夜。[from, to) の日数で返す
//   終日・泊まり: 始まりの日から、終わりの日の前の夜まで（チェックアウトの日は空く）
//   同じ日の中の予定・終わりの無い予定: その日を1泊ぶん
function eventSpan(ev) {
  const from = ev.start.day;
  let to = ev.end ? ev.end.day : from + Math.floor((ev.start.min + ev.durMin) / 1440);
  if (to <= from) to = from + 1;
  return [from, to];
}

// v1.8: 約3年より長い止めを切る。前から続いているものは、過ぎた側を落としてから数える（始まりから数えると、続いている休業の先の日が開いてしまう）
function limitSpan(from, to, keepFrom) {
  if (to - from <= MAX_EVENT_DAYS) return { from, to, cut: false };
  const f = Math.min(Math.max(from, keepFrom), to - 1);
  const t = Math.min(to, f + MAX_EVENT_DAYS);
  return { from: f, to: t, cut: t < to };
}

// 毎日・毎週のくり返しを、始まりの日の一覧に広げる。扱えない形なら null（呼ぶ側は最初の1回だけ止める）
// v1.8: 曜日は、予定に書かれているままの日付（own）で数えてから、宿の日付に直す（20時UTCの火曜は、日本では水曜の朝）
function expandRule(rule, startDt, horizonHouse, tz, keepFromHouse) {
  const shift = startDt.day - startDt.own;
  const start = { day: startDt.own }, horizonDay = horizonHouse - shift, keepFrom = keepFromHouse - shift;
  const parts = {};
  for (const kv of rule.split(";")) {
    const i = kv.indexOf("=");
    if (i > 0) parts[kv.slice(0, i).trim().toUpperCase()] = kv.slice(i + 1).trim().toUpperCase();
  }
  for (const k of Object.keys(parts)) {
    if (!["FREQ", "INTERVAL", "COUNT", "UNTIL", "WKST", "BYDAY"].includes(k)) return null;
  }
  const interval = parts.INTERVAL ? parseInt(parts.INTERVAL, 10) : 1;
  if (!Number.isFinite(interval) || interval < 1) return null;
  const count = parts.COUNT ? parseInt(parts.COUNT, 10) : Infinity;
  if (parts.COUNT && (!Number.isFinite(count) || count < 1)) return null;
  let until = Infinity;
  if (parts.UNTIL) {
    const u = parseDtValue(parts.UNTIL, "", tz);
    if (!u) return null;
    // 終わりの日に Z（世界標準時）が付いていない時は、書かれたままの日付で比べる（時差を引くと、最後の1回が抜ける）
    until = !u.timed ? u.day : parts.UNTIL.endsWith("Z") ? u.day - shift : u.own;
  }
  // 広げるのは今日から2年先まで。始まりがそれより先の予定は、最初の1回だけ
  const last = Math.min(until, Math.max(horizonDay, start.day));
  // v1.7: 過ぎた回は数えるだけで、返さない。回数の決まりが無ければ、始まりから数えずに近くまで飛ばす（12年より前に始まった予定も広げられる）
  const jump = parts.COUNT ? start.day : Math.max(start.day, keepFrom);
  const out = [];
  if (parts.FREQ === "DAILY") {
    if (parts.BYDAY) return null;
    for (let d = start.day + Math.ceil((jump - start.day) / interval) * interval, n = 0; d <= last && n < count; d += interval, n++) if (d >= keepFrom) out.push(d + shift);
    return out;
  }
  if (parts.FREQ === "WEEKLY") {
    let days = [dowOf(start.day)];
    if (parts.BYDAY) {
      days = [];
      for (const c of parts.BYDAY.split(",")) {
        const idx = DOW_CODES.indexOf(c.trim());
        if (idx === -1) return null;
        days.push(idx);
      }
    }
    const wkst = parts.WKST ? DOW_CODES.indexOf(parts.WKST) : 1;
    if (wkst === -1) return null;
    const weekStart = (d) => d - ((dowOf(d) - wkst + 7) % 7);
    const w0 = weekStart(start.day);
    for (let d = jump, n = 0; d <= last && n < count; d++) {
      if (!days.includes(dowOf(d))) continue;
      if (((weekStart(d) - w0) / 7) % interval !== 0) continue;
      if (d >= keepFrom) out.push(d + shift);
      n++;
    }
    return out;
  }
  return null;
}

function addSpan(set, from, to) {
  for (let d = from; d < to; d++) set.add(dayToStr(d));
}

// v1.7: 時刻つきの行の日付が、keepFrom より2日以上前か（時差で日付がずれる分の余裕を2日とる）
function isLongPast(line, keepFrom) {
  const m = /:\s*(\d{4})(\d{2})(\d{2})T/i.exec(line);
  return !!m && dayNum(+m[1], +m[2], +m[3]) < keepFrom - 2;
}

// .ics を読んで、止まっている夜を set に足す。戻り値: { unsupportedRecurring, cut, unreadable }（広げられなかったくり返し・約3年で切った止め・日付を読めなかった予定の数）
function parseAndExtractBlockedDates(icsText, set, opts) {
  const tz = (opts && opts.tz) || DEFAULT_TZ;
  const lines = icsText.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const unfoldedLines = [];
  for (const line of lines) {
    if (line.startsWith(" ") || line.startsWith("\t")) {
      if (unfoldedLines.length > 0) {
        unfoldedLines[unfoldedLines.length - 1] += line.slice(1);
      }
    } else {
      unfoldedLines.push(line);
    }
  }
  const today = todayDayNum(tz);
  const keepFrom = today - PAST_KEEP_DAYS;
  const events = [];
  let unreadable = 0; // v1.8
  let ev = null;
  let inner = 0; // v1.7: 予定の中の通知（VALARM など）の中にいるか
  for (const line of unfoldedLines) {
    const upperLine = line.toUpperCase();
    if (upperLine.startsWith("BEGIN:VEVENT")) {
      ev = { start: null, end: null, durMin: 0, rrule: "", ex: [], rdates: [], recId: null, uid: "", cancelled: false, startLine: "", endLine: "" };
      inner = 0;
    } else if (upperLine.startsWith("END:VEVENT")) {
      // v1.7: とっくに過ぎた時間指定の予定は、時刻の計算をせずに読み飛ばす（くり返しと、くり返しの中の1回は除く）
      if (ev && ev.startLine && !(ev.endLine && !ev.rrule && !ev.recId && isLongPast(ev.startLine, keepFrom) && isLongPast(ev.endLine, keepFrom))) {
        ev.start = parseDtLine(ev.startLine, tz);
        if (ev.endLine) ev.end = parseDtLine(ev.endLine, tz);
        if (ev.start) events.push(ev);
        if (!ev.cancelled && (!ev.start || (ev.endLine && !ev.end))) unreadable++; // v1.8
      } else if (ev && !ev.startLine && !ev.cancelled) unreadable++;
      ev = null;
    } else if (ev && upperLine.startsWith("BEGIN:")) {
      inner++;
    } else if (ev && upperLine.startsWith("END:")) {
      if (inner > 0) inner--;
    } else if (ev && inner === 0) {
      if (upperLine.startsWith("DTSTART")) ev.startLine = line;
      else if (upperLine.startsWith("DTEND")) ev.endLine = line;
      else if (upperLine.startsWith("DURATION")) ev.durMin = parseDurationMinutes(line);
      else if (upperLine.startsWith("STATUS")) ev.cancelled = valueOfLine(line).toUpperCase() === "CANCELLED";
      else if (upperLine.startsWith("RRULE")) ev.rrule = valueOfLine(line);
      else if (upperLine.startsWith("EXDATE")) {
        for (const x of parseDtList(line, tz)) ev.ex.push(x.day);
      } else if (upperLine.startsWith("RDATE")) {
        for (const x of parseDtList(line, tz)) ev.rdates.push(x.day); // v1.8: 追加の日
      } else if (upperLine.startsWith("RECURRENCE-ID")) ev.recId = parseDtLine(line, tz);
      else if (upperLine.startsWith("UID")) ev.uid = valueOfLine(line);
    }
  }
  // くり返しの中で、動かした回・消した回（RECURRENCE-ID つきの予定）は、元の日を止めない
  const moved = new Map();
  for (const e of events) {
    if (e.recId && e.uid) {
      if (!moved.has(e.uid)) moved.set(e.uid, new Set());
      moved.get(e.uid).add(e.recId.day);
    }
  }
  let unsupportedRecurring = 0, cut = 0;
  const horizon = today + RRULE_HORIZON_DAYS;
  for (const e of events) {
    if (e.cancelled) continue; // v1.7: 取り消された予定は止めない（くり返しの1回だけの取り消しは、上の moved で元の日から外してある）
    const [from, to] = eventSpan(e);
    const main = limitSpan(from, to, keepFrom);
    if (main.cut) cut++;
    if (e.recId || (!e.rrule && e.rdates.length === 0)) {
      addSpan(set, main.from, main.to);
      continue;
    }
    const len = Math.min(to - from, MAX_EVENT_DAYS);
    const oldest = keepFrom - len;
    let starts = [];
    if (e.rrule) {
      starts = expandRule(e.rrule, e.start, horizon, tz, oldest);
      if (!starts) {
        unsupportedRecurring++;
        starts = [];
        addSpan(set, main.from, main.to);
      }
    }
    // v1.8: 初回はいつも止める（始まりの日の曜日が BYDAY に無い時も）・RDATE の日も止める
    const all = new Set([from, ...starts, ...e.rdates]);
    for (const d of e.ex) all.delete(d);
    for (const d of moved.get(e.uid) || []) all.delete(d);
    for (const d of all) if (d >= oldest) addSpan(set, d, d + len);
  }
  return { unsupportedRecurring, cut, unreadable };
}

// v1.6: 今日（の前の日）から先に、止まっている夜がいくつあるか
function countFutureNights(icsText, opts) {
  const set = new Set();
  parseAndExtractBlockedDates(icsText, set, opts);
  const from = dayToStr(todayDayNum((opts && opts.tz) || DEFAULT_TZ) - 1);
  let n = 0;
  for (const d of set) if (d >= from) n++;
  return n;
}

// ---- 以下は従来のロジックそのまま（変更なし） ----

function parseFormattedDate(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function formatDate(date) {
  return date.toISOString().split("T")[0];
}

function generateMergedBlocks(datesSet) {
  const sortedDates = Array.from(datesSet).sort();
  if (sortedDates.length === 0) return [];
  const blocks = [];
  let blockStart = parseFormattedDate(sortedDates[0]);
  let currentBlockEnd = parseFormattedDate(sortedDates[0]);
  for (let i = 1; i < sortedDates.length; i++) {
    const nextDate = parseFormattedDate(sortedDates[i]);
    const expectedNext = new Date(currentBlockEnd.getTime());
    expectedNext.setUTCDate(expectedNext.getUTCDate() + 1);
    if (formatDate(nextDate) === formatDate(expectedNext)) {
      currentBlockEnd = nextDate;
    } else {
      const checkoutDate2 = new Date(currentBlockEnd.getTime());
      checkoutDate2.setUTCDate(checkoutDate2.getUTCDate() + 1);
      blocks.push({
        start: formatDate(blockStart).replace(/-/g, ""),
        end: formatDate(checkoutDate2).replace(/-/g, ""),
      });
      blockStart = nextDate;
      currentBlockEnd = nextDate;
    }
  }
  const checkoutDate = new Date(currentBlockEnd.getTime());
  checkoutDate.setUTCDate(checkoutDate.getUTCDate() + 1);
  blocks.push({
    start: formatDate(blockStart).replace(/-/g, ""),
    end: formatDate(checkoutDate).replace(/-/g, ""),
  });
  return blocks;
}

// iCalendar の1行は75オクテット以内という決まりなので、長い行は「改行＋先頭スペース」で折り返す
// （読む側は折り返しを元に戻して読む）。日本語の文字の途中で切らない。
function foldLine(line) {
  const enc = new TextEncoder();
  const out = [];
  let cur = "";
  let curBytes = 0;
  for (const ch of line) {
    const b = enc.encode(ch).length;
    const limit = out.length === 0 ? 75 : 74; // 折り返し行は先頭スペース1つぶん短い
    if (curBytes + b > limit) {
      out.push(cur);
      cur = "";
      curBytes = 0;
    }
    cur += ch;
    curBytes += b;
  }
  if (cur.length) out.push(cur);
  return out.map((s, i) => (i === 0 ? s : " " + s));
}

function buildIcsFile(blocks, sourcesHeader, target, warn) {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Yado//Site Controller Merger//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
  ];
  // v1.3: 各サイトの取得状況を .ics の先頭にも書く（メモ帳で開くだけで確認できる）。
  // 「X-」で始まる行は iCalendar の独自項目で、予約サイトやカレンダーアプリは読み飛ばす決まり。
  lines.push(`X-MERGER-VERSION:${VERSION}`);
  lines.push(`X-MERGER-FOR:${target || "all"}`); // v1.5: どの予約サイト向けか（all=全部・見る用）
  lines.push(...foldLine(`X-MERGER-SOURCES:${sourcesHeader || ""}`));
  if (warn) lines.push(...foldLine(`X-MERGER-WARN:${warn}`)); // v1.6: 気をつけること（ある時だけ）
  lines.push(...foldLine("X-MERGER-NOTE:各サイトの取得状況です。live=いま取得できた／cached(3h)=3時間前の前回分を使用中（そのサイトが一時的に返事をしていない）／stale(9d)=9日前の前回分を使用中（7日以上取れていない。URLが古くなったかも）／missing=前回分もない／excluded=この予約サイト向けなので、その社自身の分は入れていない／held(2h)=そのサイトが急に空のカレンダーを返したので、2時間前から前回分を使って様子を見ている（6時間続いたら空を受け入れる）。X-MERGER-WARN の rrule-first-only(1)=広げられない形のくり返しの予定が1件あり、最初の1回だけ止めている（毎日・毎週のくり返しは広げて止める）／long-block-cut(1)=約3年より先まで続く止めが1件あり、約3年先までで切っている（日がたつと、その先も順に止まる）／unreadable(1)=日付を読めない予定が1件あり、止められていないかもしれない／unknown-path=URLの末尾がどの予約サイトの名前でもないので、全部入りを返している（予約サイトに登録するURLなら、末尾を確かめる）"));
  const nowStr = new Date().toISOString().replace(/[-:]/g, "").split(".")[0] + "Z";
  blocks.forEach((block, index) => {
    lines.push("BEGIN:VEVENT");
    lines.push(`DTSTAMP:${nowStr}`);
    lines.push(`UID:yado-block-${block.start}-${block.end}-${index}@yado.site`);
    lines.push(`DTSTART;VALUE=DATE:${block.start}`);
    lines.push(`DTEND;VALUE=DATE:${block.end}`);
    lines.push("SUMMARY:Reserved (Yado Hub)");
    lines.push("END:VEVENT");
  });
  lines.push("END:VCALENDAR");
  return lines.join("\r\n") + "\r\n"; // v1.7: 最後の行も改行で終える（iCalendar の決まり）
}
