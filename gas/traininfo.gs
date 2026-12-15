/**
 * 乗り換えアプリ（norikae）用：JR東日本 関東エリアの運行情報を読み取って返す Apps Script
 *
 * - アプリから {action:'traininfo', pass} が POST されると、パスワードを家計簿のサーバーで確かめてから、
 *   JR東日本の運行情報ページを読み、関係する路線の状況だけを JSON で返します。
 * - ページを読むのは誰かがアプリを開いたときだけで、3分間は前回の結果を使い回します（JRのサーバーに負担をかけないため）。
 * - 取得した文面は本人のアプリに表示するだけで、どこにも保存・公開しません。
 */
const SRC_URL  = 'https://traininfo.jreast.co.jp/train_info/kanto.aspx';
const AUTH_URL = 'https://script.google.com/macros/s/AKfycbxun63HIuJEJAHTD-oKqFPUeA3V8JOKW_i60QUrsazt00p09N9lTzRxSiqHvYXJLqgDGA/exec'; // 家計簿のサーバー
const CACHE_SEC = 180;

// アプリ側のキー → ページ上の路線名（表記ゆれも並べる）
const LINES = {
  utsunomiya: ['宇都宮線'],
  uenotokyo:  ['上野東京ライン'],
  shonan:     ['湘南新宿ライン'],
  chuo:       ['中央線快速電車', '中央線快速'],
  yamanote:   ['山手線'],
  keihin:     ['京浜東北線', '京浜東北・根岸線'],
  sobu:       ['中央・総武各駅停車', '総武線各駅停車', '中央・総武線各駅停車'],
};
const STATUS = ['運転見合わせ', '運転再開', '一部運休', '運休', '直通運転中止', '列車遅延', '遅延', '平常運転', 'お知らせ', 'その他'];

function doPost(e) {
  let req = {};
  try { req = JSON.parse(e.postData.contents || '{}'); } catch (err) {}
  return json_(handle_(req));
}
function doGet(e) { return json_({ ok: false, error: 'POST で呼んでください' }); }

function handle_(req) {
  if (req.action !== 'traininfo') return { ok: false, error: 'unknown action' };
  if (!checkPass_(String(req.pass || ''))) return { ok: false, error: 'パスワードが違います' };
  const cache = CacheService.getScriptCache();
  const hit = cache.get('traininfo');
  if (hit) return JSON.parse(hit);
  let out;
  try {
    const res = UrlFetchApp.fetch(SRC_URL, { muteHttpExceptions: true, followRedirects: true,
      headers: { 'User-Agent': 'Mozilla/5.0 (personal norikae app; Google Apps Script)' } });
    if (res.getResponseCode() !== 200) throw new Error('HTTP ' + res.getResponseCode());
    out = parse_(res.getContentText('UTF-8'));
    out.ok = Object.keys(out.lines).length > 0;
    if (!out.ok) out.error = 'ページの形が変わったようです';
  } catch (err) {
    out = { ok: false, error: '運行情報を読めませんでした（' + err.message + '）', lines: {} };
  }
  out.fetchedAt = new Date().toISOString();
  cache.put('traininfo', JSON.stringify(out), out.ok ? CACHE_SEC : 60);
  return out;
}

// 家計簿のサーバーに ping してパスワードを確かめる。合っていれば6時間覚えておく
function checkPass_(pass) {
  if (!pass) return false;
  const key = 'pw_' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, pass));
  const cache = CacheService.getScriptCache();
  if (cache.get(key)) return true;
  try {
    const res = UrlFetchApp.fetch(AUTH_URL, { method: 'post', contentType: 'text/plain;charset=utf-8',
      payload: JSON.stringify({ action: 'ping', pass: pass }), muteHttpExceptions: true, followRedirects: true });
    const j = JSON.parse(res.getContentText());
    if (j.ok) { cache.put(key, '1', 21600); return true; }
  } catch (err) {}
  return false;
}

// HTML を文字の並びにして、「路線名 → すぐ後の状況語 → 続く説明文」を拾う
function parse_(html) {
  const text = html
    .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(p|div|li|ul|dl|dt|dd|tr|td|th|h\d|section|article|span|a|img)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#(\d+);/g, (m, n) => String.fromCharCode(+n));
  const tok = text.split('\n').map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const isStatus = s => STATUS.find(w => s === w || (s.length <= 12 && s.indexOf(w) === 0));
  const allNames = [].concat.apply([], Object.keys(LINES).map(k => LINES[k]));
  const lines = {};
  for (const key in LINES) {
    for (let i = 0; i < tok.length && !lines[key]; i++) {
      if (LINES[key].indexOf(tok[i]) < 0) continue;
      for (let j = i + 1; j <= i + 3 && j < tok.length; j++) {
        const st = isStatus(tok[j]);
        if (!st) continue;
        const detail = [];
        for (let k = j + 1; k < tok.length && k <= j + 6; k++) {
          const t = tok[k];
          if (isStatus(t) || allNames.indexOf(t) >= 0 || /線$|ライン$|電車$/.test(t)) break;
          if (/。/.test(t) && t.length >= 10) detail.push(t);
        }
        lines[key] = { name: tok[i], status: tok[j], word: st, normal: st === '平常運転', detail: detail.join(' ').slice(0, 400) };
        break;
      }
    }
  }
  const m = text.match(/(\d{4})年(\d{1,2})月(\d{1,2})日\s*(\d{1,2})時(\d{1,2})分\s*現在/);
  return { lines: lines, asOf: m ? (m[4] + ':' + ('0' + m[5]).slice(-2)) : '' };
}

function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

// エディタで実行して動作確認する用（パスワード確認なしでページを読むだけ）
function testParse() {
  const html = UrlFetchApp.fetch(SRC_URL).getContentText('UTF-8');
  Logger.log(JSON.stringify(parse_(html), null, 1));
}
