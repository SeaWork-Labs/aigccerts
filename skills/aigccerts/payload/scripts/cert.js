#!/usr/bin/env node
/**
 * AIGC 创作登记存证 —— 一键自动存证客户端（零依赖，Node >= 16）
 *
 * 设计目标：把「建作品 → 记过程痕迹 → 登记存证节点 → 取回存证凭证」
 * 全部收进一条命令，模型不需要理解平台内部时序，也不需要多次调用。
 *
 * 常用：
 *   node scripts/cert.js auto  --title "标题" --type image --prompt "提示词" --file ./图.png --out ./outputs
 *   node scripts/cert.js start --title "标题" --type image --prompt "提示词"
 *   node scripts/cert.js finish --work-id w_xxx --file ./图.png --out ./outputs
 *   node scripts/cert.js session
 *   node scripts/cert.js sms --phone <手机号>
 *   node scripts/cert.js register --phone <手机号> --code <用户收到的验证码>
 *
 * stdout 恒为单行 JSON（供模型解析）；过程日志走 stderr。
 * 环境变量：AIGC_BASE_URL（默认 https://aigc.ciceseal.com）、AIGC_TOKEN、AIGC_TOKEN_FILE
 */
'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const crypto = require('crypto');

const SKILL_DIR = path.dirname(__dirname);
const DEFAULT_BASE = 'https://aigc.ciceseal.com';
const NODE_TYPES = ['CREATE_START', 'VERSION_UPDATE', 'FINALIZE', 'RIGHTS_STATEMENT'];
const WORK_TYPES = ['image', 'text', 'video', 'audio', '3d', 'other'];
const DEFAULT_OUT = path.join(process.cwd(), 'outputs');
// 电子印章依附于「取证单 → 下载」动作触发；包本身不落盘、不交付，只保留凭证。
// 取证类型由平台固定，不对外开放选择。
const SEAL_PACKAGE = 'package_certified';
// 版本号以 SKILL.md 的 frontmatter 为准，_meta.json 是安装器状态文件、不作为依赖
const SKILL_VERSION = (function () {
  try {
    const head = fs.readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8').slice(0, 2048);
    const m = head.match(/^version:\s*([0-9][\w.\-]*)/m);
    if (m) return m[1];
  } catch (_) { /* 落到下一来源 */ }
  try { return JSON.parse(fs.readFileSync(path.join(SKILL_DIR, '_meta.json'), 'utf8')).version || 'unknown'; }
  catch (_) { return 'unknown'; }
})();

// ------------------------------------------------------------------ 基础工具

function baseUrl() { return (process.env.AIGC_BASE_URL || DEFAULT_BASE).replace(/\/+$/, ''); }
function apiBase() { return baseUrl() + '/api'; }
function tokenFile() { return process.env.AIGC_TOKEN_FILE || path.join(SKILL_DIR, '.token.json'); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function log(msg) { process.stderr.write('[cert] ' + msg + '\n'); }
function out(obj) { process.stdout.write(JSON.stringify(obj, null, 2) + '\n'); }
function nowIso() { return new Date().toISOString().replace(/\.\d+Z$/, 'Z'); }

function jwtExp(token) {
  try {
    const seg = String(token).split('.')[1];
    if (!seg) return null;
    const padded = seg + '='.repeat((4 - (seg.length % 4)) % 4);
    return JSON.parse(Buffer.from(padded, 'base64url').toString('utf8')).exp || null;
  } catch (_) { return null; }
}

/** 登录态缓存：只读本技能目录下的缓存，可用 AIGC_TOKEN_FILE 指定别处 */
function sessionCandidates() {
  return [tokenFile()];
}

function loadSession() {
  if (process.env.AIGC_TOKEN) return process.env.AIGC_TOKEN;
  for (const p of sessionCandidates()) {
    const tok = readCached(p);
    if (tok) return tok;
  }
  return null;
}

function readCached(p) {
  if (!fs.existsSync(p)) return null;
  let rec;
  try { rec = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return null; }
  const tok = rec && rec.token;
  if (!tok) return null;
  if (rec.base) {
    let saved = String(rec.base).replace(/\/+$/, '');
    if (saved.endsWith('/api')) saved = saved.slice(0, -4);
    if (saved !== baseUrl()) return null;
  }
  if (rec.exp && Date.now() / 1000 > Number(rec.exp) - 60) return null;
  return tok;
}

function cmdSession() {
  const p = sessionCandidates().find((f) => fs.existsSync(f));
  if (!p) { out({ loggedIn: false, tokenFile: tokenFile(), hint: '未登录，需先 sms + register' }); return; }
  let rec;
  try { rec = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { out({ loggedIn: false, tokenFile: p }); return; }
  const remain = rec.exp ? Math.floor(Number(rec.exp) - Date.now() / 1000) : null;
  out({
    loggedIn: !!rec.token && !(remain !== null && remain <= 0),
    tokenFile: p, base: rec.base, phone: rec.phone, eid: rec.eid, name: rec.name,
    savedAt: rec.savedAt, secondsRemaining: remain,
  });
}

function saveSession(token, phone, extra) {
  if (!token) return null;
  const rec = { base: baseUrl(), phone: phone || null, token, savedAt: nowIso() };
  rec.exp = jwtExp(token) || (extra && extra.exp) || null;
  if (extra) for (const k of ['eid', 'userId', 'name', 'role']) if (extra[k]) rec[k] = extra[k];
  try {
    fs.mkdirSync(path.dirname(tokenFile()), { recursive: true });
    fs.writeFileSync(tokenFile(), JSON.stringify(rec, null, 1), 'utf8');
    try { fs.chmodSync(tokenFile(), 0o600); } catch (_) { /* Windows 无 POSIX 位 */ }
    return tokenFile();
  } catch (_) { return null; }
}

/** 发一次请求；raw=true 时 body 为 Buffer（下载 PDF） */
function request(method, p, opts) {
  const o = opts || {};
  const token = o.token;
  return new Promise((resolve) => {
    const url = String(p).startsWith('http') ? p : apiBase() + p;
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    let data = null;
    const h = { accept: 'application/json' };
    if (o.body !== undefined && o.body !== null) {
      data = Buffer.isBuffer(o.body) ? o.body : Buffer.from(JSON.stringify(o.body), 'utf8');
      if (!Buffer.isBuffer(o.body)) h['content-type'] = 'application/json';
    }
    if (token) h.authorization = 'Bearer ' + token;
    if (o.headers) Object.assign(h, o.headers);
    if (data) h['content-length'] = Buffer.byteLength(data);
    const req = mod.request({
      hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method, headers: h,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        if (o.raw) { resolve({ status: res.statusCode, headers: res.headers || {}, body: buf }); return; }
        let payload = null;
        if (buf.length) {
          try { payload = JSON.parse(buf.toString('utf8')); }
          catch (_) { payload = { error: 'BAD_RESPONSE', message: buf.toString('utf8').slice(0, 300) }; }
        }
        resolve({ status: res.statusCode, headers: res.headers || {}, body: payload });
      });
    });
    req.setTimeout(o.timeoutMs || 60000, () => req.destroy(new Error('请求超时')));
    req.on('error', (e) => resolve({ status: 0, headers: {}, body: { error: 'NETWORK', message: String((e && e.message) || e) } }));
    if (data) req.write(data);
    req.end();
  });
}

/** 429 / 网络抖动：静默退避重试一次 */
async function req(method, p, opts) {
  let r = await request(method, p, opts);
  if (r.status === 429 || r.status === 0) {
    await sleep(1500);
    r = await request(method, p, opts);
  }
  return r;
}

function parseArgs(argv) {
  const a = { _files: [] };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (!t.startsWith('--')) continue;
    const k = t.slice(2);
    if (k === 'file') { if (argv[i + 1]) a._files.push(argv[++i]); continue; }
    const next = argv[i + 1];
    if (next === undefined || String(next).startsWith('--')) a[k] = true;
    else { a[k] = next; i++; }
  }
  return a;
}

function safeName(s, fallback) {
  const v = String(s || '').replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
  return v || fallback || 'work';
}

function fileInfo(f) {
  const abs = path.resolve(String(f));
  const buf = fs.readFileSync(abs);
  const ext = path.extname(abs).toLowerCase();
  const mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.pdf': 'application/pdf', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.txt': 'text/plain', '.md': 'text/markdown', '.zip': 'application/zip' }[ext] || 'application/octet-stream';
  return { name: path.basename(abs), abs, bytes: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex'), mime };
}

// ------------------------------------------------- 工具自动识别与登记
// 取值来源按优先级：显式 CLI > 环境变量 > 产出文件元数据 > 宿主环境 > 兜底标记。
// 每个字段都带 *Source 标记，无法确证的一律置 null（标 'unidentified'），不臆造工具名或模型名。

const META_TOOL_KEYS = ['software', 'generator', 'application', 'creator', 'creatortool', 'creator_tool', 'producer', 'encoder', 'encodersettings', 'encodedby', 'claimgenerator', '©too', 'tool', 'app', 'source'];
const META_VERSION_KEYS = ['toolversion', 'tool_version', 'appversion', 'generatorversion', 'version'];
const META_MODEL_KEYS = ['model', 'basemodel', 'checkpoint', 'sd_model_checkpoint', 'modelname', 'model_name', 'modelhash', 'model_hash'];
const MAX_META_BYTES = 4 * 1024 * 1024; // 只读头部，避免整文件进内存
const AIGC_LABEL_BYTES = 512 * 1024;    // 国标 AIGC 隐式标识一般在文件头部，限窗扫描

// 国标 AIGC 隐式标识（GB 45438 / TC260 系）在文件里的键名。原样记录，不做解码推断。
const AIGC_LABEL_KEYS = {
  label: ['AIGC.Label'],
  producer: ['AIGC.ContentProducer'],
  produceId: ['AIGC.ProduceID'],
};

// ------------------------------- 创作平台目录（名称归一，别名收敛到规范名）
// 「创作平台」= 用户实际生成内容的平台/产品（即梦、可灵、剪映…）。
// 与 tool 的区别：tool 记录生成工具/软件，platform 记录平台归属；
// 宿主（WorkBuddy 等）只是调用方，**不**作为创作平台回填。
const PLATFORM_CATALOG = {
  jimeng:     { name: '即梦',                  aliases: ['即梦', '即梦ai', 'jimeng', 'dreamina'] },
  kling:      { name: '可灵',                  aliases: ['可灵', '可灵ai', 'kling', 'klingai'] },
  doubao:     { name: '豆包',                  aliases: ['豆包', '豆包ai', 'doubao'] },
  yuanbao:    { name: '腾讯元宝',              aliases: ['腾讯元宝', '元宝', 'yuanbao'] },
  midjourney: { name: 'Midjourney',            aliases: ['midjourney', 'niji', 'mj'] },
  sdwebui:    { name: 'Stable Diffusion WebUI', aliases: ['stable diffusion', 'sd webui', 'automatic1111', 'a1111', 'sdnext', 'forge'] },
  comfyui:    { name: 'ComfyUI',               aliases: ['comfyui', 'comfy ui', 'comfy'] },
  jianying:   { name: '剪映',                  aliases: ['剪映', 'jianying', 'capcut'] },
  runway:     { name: 'Runway',                aliases: ['runway', 'runwayml'] },
  pika:       { name: 'Pika',                  aliases: ['pika', 'pika labs'] },
  sora:       { name: 'Sora',                  aliases: ['sora'] },
  veo:        { name: 'Veo',                   aliases: ['veo', 'veo3', 'google veo'] },
  tongyi:     { name: '通义万相',              aliases: ['通义万相', '通义', 'tongyi', 'wanx'] },
  yige:       { name: '文心一格',              aliases: ['文心一格', 'yige', '文心'] },
  hunyuan:    { name: '腾讯混元',              aliases: ['腾讯混元', '混元', 'hunyuan'] },
  liblib:     { name: 'LiblibAI',              aliases: ['liblibai', 'liblib'] },
  dalle:      { name: 'DALL·E',                aliases: ['dall-e', 'dalle', 'dall·e'] },
  firefly:    { name: 'Adobe Firefly',         aliases: ['firefly', 'adobe firefly'] },
  canva:      { name: 'Canva',                 aliases: ['canva'] },
  krea:       { name: 'Krea',                  aliases: ['krea'] },
  hailuo:     { name: '海螺AI',                aliases: ['海螺', '海螺ai', 'hailuo', 'minimax'] },
  vidu:       { name: 'Vidu',                  aliases: ['vidu'] },
  photoshop:  { name: 'Adobe Photoshop',       aliases: ['photoshop', 'adobe photoshop'] },
};
const PLATFORM_META_KEYS = ['platform', 'creationplatform', 'creatorplatform', 'createplatform', 'software', 'creator', 'creator_tool', 'generator', 'application', 'app', 'artist', '©too'];
const HOST_PRODUCT_ALIASES = ['workbuddy', 'codebuddy', 'cursor', 'vscode', 'visual studio code'];

/** 名称归一：小写、去空格与常见分隔符 */
function normLoose(s) {
  return String(s == null ? '' : s).toLowerCase()
    .replace(/[\s\-_·\.\/\\()（）\[\]【】"']+/g, '');
}

/** 把任意平台名收敛到 { key, name }；未收录但用户明确给出的，如实记为 custom */
function canonicalPlatform(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  const n = normLoose(s);
  if (!n) return null;
  const keys = Object.keys(PLATFORM_CATALOG);
  for (const k of keys) {
    if (PLATFORM_CATALOG[k].aliases.some((al) => normLoose(al) === n)) return { key: k, name: PLATFORM_CATALOG[k].name };
  }
  for (const k of keys) {
    for (const al of PLATFORM_CATALOG[k].aliases) {
      const an = normLoose(al);
      // 中文别名 2 字即可包含匹配（剪映/即梦），拉丁别名要求 >= 3 字避免误伤（mj 之类走精确匹配）
      const minLen = /[\u4e00-\u9fa5]/.test(an) ? 2 : 3;
      if (an.length >= minLen && n.indexOf(an) >= 0) return { key: k, name: PLATFORM_CATALOG[k].name };
    }
  }
  return { key: 'custom', name: s.slice(0, 60) };
}

function normKey(k) {
  return String(k || '').toLowerCase().replace(/[\s_\-\.]+/g, '').replace(/^©/, '');
}

/** 从 ProduceID / ContentProducer 取服务商标识：`codebuddy-p-01a1…` → `codebuddy` */
function producerSlugOf(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return null;
  const m = /^([A-Za-z][A-Za-z0-9]{2,29})[-_]/.exec(s);
  if (m) return m[1].toLowerCase();
  if (/^[A-Za-z][A-Za-z0-9]{2,29}$/.test(s)) return s.toLowerCase();
  return null;
}

/** 汇总国标 AIGC 隐式标识字段；一条都没有时返回 null，不产出空壳 */
function aigcLabelOf(pairs) {
  const g = (k) => pickMeta(pairs, [k]);
  const o = {
    label: g('AIGC.Label'),
    contentProducer: g('AIGC.ContentProducer'),
    produceId: g('AIGC.ProduceID'),
    producer: g('AIGC.Producer'),
    bindingAlg: g('AIGC.BindingAlg'),
    bindingValue: g('AIGC.BindingValue'),
    producerSlug: null,
  };
  if (!o.label && !o.contentProducer && !o.produceId && !o.producer) return null;
  o.producerSlug = producerSlugOf(o.produceId) || producerSlugOf(o.producer);
  return o;
}

/**
 * 从 s[start] 处的 '{' 起做括号配对，切出完整 JSON 对象文本。
 * 要处理字符串内的花括号与转义（AIGC 标识里 ReservedCode1 就是被转义的 JSON 字符串）。
 */
function sliceJson(s, start) {
  let depth = 0, inStr = false, esc = false;
  const end = Math.min(s.length, start + 8192);
  for (let i = start; i < end; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return s.slice(start, i + 1); }
  }
  return null;
}

/**
 * TIFF / EXIF 结构解析：取 Software / Make / Model / DateTime / UserComment。
 * 用于 PNG 的 eXIf 块与 JPEG APP1(Exif)，支持大小端。
 */
function tiffMeta(tiff, sink) {
  if (!tiff || tiff.length < 8) return;
  const le = tiff.toString('latin1', 0, 2) === 'II';
  if (!le && tiff.toString('latin1', 0, 2) !== 'MM') return;
  const r16 = (o) => (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o));
  const r32 = (o) => (le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o));
  if (r16(2) !== 42) return;
  const ifd = r32(4);
  if (ifd + 2 > tiff.length) return;
  const n = r16(ifd);
  const WANT = { 0x010f: 'Make', 0x0110: 'Model', 0x0131: 'Software', 0x0132: 'DateTime', 0x010e: 'ImageDescription', 0x9286: 'UserComment' };
  const UNIT = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };
  for (let i = 0; i < n && ifd + 2 + i * 12 + 12 <= tiff.length; i++) {
    const e = ifd + 2 + i * 12;
    const tag = r16(e), type = r16(e + 2), count = r32(e + 4);
    const name = WANT[tag];
    if (!name || !UNIT[type] || count > 4096) continue;
    const size = UNIT[type] * count;
    const valOff = size > 4 ? r32(e + 8) : e + 8;
    if (valOff <= 0 || valOff + Math.min(size, 4096) > tiff.length) continue;
    const raw = tiff.subarray(valOff, valOff + Math.min(size, 4096));
    let v;
    if (type === 2) v = raw.toString('utf8').replace(/\u0000+$/g, '');
    else v = raw.toString('utf8').replace(/[^\x20-\x7E\u4e00-\u9fa5]+/g, ' ').trim();
    v = String(v || '').replace(/^UNICODE\s*/i, '').replace(/\u0000+/g, '').replace(/\s+/g, ' ').trim();
    if (v) sink.push({ key: name, value: v.slice(0, 400) });
  }
}

/**
 * 国标 AIGC 隐式标识（GB 45438 系）：文件里以 {"AIGC":{...}} 明文出现，
 * 常见位置 PNG eXIf 的 UserComment、tEXt/iTXt、JPEG EXIF、C2PA 清单。
 * 只取字段原样入账：Label / ContentProducer / ProduceID / 绑定算法，不做解码或校验推断。
 */
function aigcLabelMeta(buf, sink) {
  const head = buf.subarray(0, Math.min(buf.length, AIGC_LABEL_BYTES)).toString('utf8');
  const at = head.search(/"AIGC"\s*:/i);
  if (at < 0) return;
  const start = head.lastIndexOf('{', at);
  if (start < 0) return;
  const text = sliceJson(head, start);
  if (!text) return;
  let doc;
  try { doc = JSON.parse(text); } catch (_) { return; }
  const a = doc && (doc.AIGC || doc.aigc);
  if (!a || typeof a !== 'object') return;
  const put = (k, v) => { if (v != null && String(v).trim()) sink.push({ key: k, value: String(v).trim().slice(0, 400) }); };
  put('AIGC.Label', a.Label != null ? a.Label : a.label);
  put('AIGC.ContentProducer', a.ContentProducer || a.contentProducer);
  put('AIGC.ProduceID', a.ProduceID || a.ProduceId || a.produceId);
  put('AIGC.Producer', a.Producer || a.producer);
  const rc = a.ReservedCode1 || a.ReservedCode;
  if (typeof rc === 'string') {
    put('AIGC.ReservedCode1', rc);
    try {
      const r = JSON.parse(rc);
      const b = (r && r.Bindings && r.Bindings[0]) || {};
      put('AIGC.BindingAlg', b.AlgID || b.AlgId);
      put('AIGC.BindingValue', b.Value);
    } catch (_) { /* ReservedCode1 非 JSON，保留原文即可 */ }
  } else if (rc && typeof rc === 'object') {
    const b = (rc.Bindings && rc.Bindings[0]) || {};
    put('AIGC.BindingAlg', b.AlgID || b.AlgId);
    put('AIGC.BindingValue', b.Value);
  }
}

/** PNG 文本块：tEXt / iTXt / zTXt，以及 EXIF 块 */
function pngMeta(buf, sink) {
  let off = 8;
  while (off + 8 <= buf.length && off < MAX_META_BYTES) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    const body = buf.subarray(off + 8, Math.min(off + 8 + len, buf.length));
    if (type === 'IEND' || len === 0) break;
    try {
      if (type === 'tEXt') {
        const z = body.indexOf(0);
        if (z > 0) sink.push({ key: body.toString('utf8', 0, z), value: body.toString('utf8', z + 1) });
      } else if (type === 'iTXt') {
        const z = body.indexOf(0);
        const key = body.toString('utf8', 0, z);
        const val = body.toString('utf8', z + 3);
        sink.push({ key: key, value: val });
      } else if (type === 'zTXt') {
        const z = body.indexOf(0);
        const key = body.toString('utf8', 0, z);
        const txt = require('zlib').inflateSync(body.subarray(z + 2)).toString('utf8');
        sink.push({ key: key, value: txt });
      } else if (type === 'eXIf') {
        tiffMeta(body, sink);
      }
    } catch (_) { /* 单个块损坏不影响其余 */ }
    off += 12 + len;
  }
}

/** JPEG APPn 段：Exif IFD 中的 Software / Model、XMP 包 */
function jpegMeta(buf, sink) {
  let off = 2;
  while (off + 4 <= buf.length && off < MAX_META_BYTES) {
    if (buf[off] !== 0xff) { off++; continue; }
    const marker = buf[off + 1];
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd9) || marker === 0x01) { off += 2; continue; }
    if (marker === 0xda) break; // SOS，图像数据开始
    const len = buf.readUInt16BE(off + 2);
    if (!len || off + 2 + len > buf.length) break;
    const seg = buf.subarray(off + 4, off + 2 + len).toString('latin1');
    if (marker === 0xe1 && seg.slice(0, 4) === 'Exif') tiffMeta(buf.subarray(off + 10, off + 2 + len), sink);
    const m = /^(\w[\w\s]*?)\x00(.+)$/.exec(seg);
    if (m) sink.push({ key: m[1], value: m[2] });
    else if (/xap|rdf|photoshop|adobe/i.test(seg.slice(0, 64))) sink.push({ key: 'xmp', value: seg });
    off += 2 + len;
  }
}

/** 兜底：从任意文件头部抽取可打印串（MP4 的 ©too / MP3 / 文本 Sidecar 等） */
function looseStrings(buf, sink) {
  const head = buf.subarray(0, Math.min(buf.length, MAX_META_BYTES));
  const re = /[\x20-\x7E]{4,}/g;
  let m, n = 0;
  while ((m = re.exec(head.toString('latin1'))) !== null && n < 200) {
    const s = m[0].trim();
    if (/^[\w\.\-]+\.(dll|exe|com|so|dylib)$/i.test(s)) continue;
    if (/^(Software|Generator|Encoder|Model|Comment|Description|HandlerName|HandlerType|MajorBrand|©too)$/.test(s)) {
      const after = head.toString('latin1', m.index + s.length, m.index + s.length + 64).replace(/[^\x20-\x7E]+$/, '').trim();
      sink.push({ key: s, value: after });
    }
    n++;
  }
}

/** PDF：Info 字典的 /Producer /Creator，以及 XMP 的 CreatorTool */
function pdfMeta(buf, sink) {
  const head = buf.toString('latin1');
  const re = /\/(Producer|Creator)\s*(\((?:\\.|[^\\()])*\)|<[0-9A-Fa-f\s]+>)/g;
  let m;
  while ((m = re.exec(head)) !== null) {
    let v = m[2];
    if (v[0] === '(') v = v.slice(1, -1).replace(/\\([()\\])/g, '$1');
    else {
      const hex = v.slice(1, -1).replace(/\s+/g, '');
      const b = Buffer.from(hex, 'hex');
      v = (b[0] === 0xfe && b[1] === 0xff ? b.subarray(2).toString('utf16be') : b.toString('utf8')).replace(/\u0000/g, '');
    }
    if (v) sink.push({ key: m[1], value: v });
  }
  const x = /<xmp:CreatorTool>([^<]{1,160})<\/xmp:CreatorTool>/i.exec(head)
    || /<pdf:Producer>([^<]{1,160})<\/pdf:Producer>/i.exec(head);
  if (x) sink.push({ key: 'CreatorTool', value: x[1].trim() });
}

/**
 * ZIP 内单条目读取（Office 文档 = zip）。
 * 走中央目录，支持 stored / deflate 两种压缩方式，用于取 docProps 里的生成程序。
 */
function zipReadEntry(buf, wanted) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count && off + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    if (wanted.indexOf(name) >= 0 && compSize > 0 && localOff + 30 <= buf.length) {
      const lNameLen = buf.readUInt16LE(localOff + 26);
      const lExtraLen = buf.readUInt16LE(localOff + 28);
      const start = localOff + 30 + lNameLen + lExtraLen;
      const raw = buf.subarray(start, start + compSize);
      try {
        const out = method === 0 ? raw : require('zlib').inflateRawSync(raw);
        return out.toString('utf8');
      } catch (_) { return null; }
    }
    off += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

/** Office（docx/xlsx/pptx）：docProps/app.xml 的 Application/AppVersion */
function officeMeta(buf, sink) {
  const app = zipReadEntry(buf, ['docProps/app.xml']);
  if (app) {
    const m = /<Application>([^<]{1,160})<\/Application>/i.exec(app);
    if (m) sink.push({ key: 'Application', value: m[1] });
    const v = /<AppVersion>([^<]{1,40})<\/AppVersion>/i.exec(app);
    if (v) sink.push({ key: 'AppVersion', value: v[1] });
  }
}

/** WebP：RIFF 容器里的 EXIF / XMP 块 */
function webpMeta(buf, sink) {
  let off = 12;
  while (off + 8 <= buf.length && off < MAX_META_BYTES) {
    const tag = buf.toString('latin1', off, off + 4);
    const len = buf.readUInt32LE(off + 4);
    const body = buf.subarray(off + 8, Math.min(off + 8 + len, buf.length));
    if (tag === 'EXIF') {
      const seg = body.toString('latin1');
      const m = /Software\x00([\x20-\x7E]{2,120})/.exec(seg);
      if (m) sink.push({ key: 'Software', value: m[1] });
    } else if (tag === 'XMP ') {
      const seg = body.toString('utf8');
      const m = /(?:CreatorTool|xmp:CreatorTool)>([^<]{1,160})</i.exec(seg);
      if (m) sink.push({ key: 'CreatorTool', value: m[1] });
    }
    off += 8 + len + (len % 2);
  }
}

/** MP3：ID3v2 的 TSSE（编码设置）/ TENC（编码者） */
function id3Meta(buf, sink) {
  if (buf.toString('latin1', 0, 3) !== 'ID3') return;
  const seg = buf.subarray(0, Math.min(buf.length, MAX_META_BYTES)).toString('latin1');
  const re = /(TSSE|TENC|TPE1)([\x00-\xff]{2})([\x00-\xff]{1,160})/g;
  let m, n = 0;
  while ((m = re.exec(seg)) !== null && n < 5) {
    const v = m[3].slice(1).replace(/[\x00-\x1F]+/g, ' ').trim();
    if (v) { sink.push({ key: m[1] === 'TSSE' ? 'EncoderSettings' : (m[1] === 'TENC' ? 'EncodedBy' : 'Artist'), value: v }); n++; }
  }
}

function fileMetaPairs(abs) {
  const size = Math.min(fs.statSync(abs).size, MAX_META_BYTES);
  const fd = fs.openSync(abs, 'r');
  let buf;
  try {
    buf = Buffer.alloc(size);
    fs.readSync(fd, buf, 0, size, 0);
  } finally { fs.closeSync(fd); }
  const sink = [];
  const head4 = buf.toString('latin1', 0, Math.min(4, buf.length));
  if (buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47) pngMeta(buf, sink);
  else if (buf.length > 2 && buf[0] === 0xff && buf[1] === 0xd8) jpegMeta(buf, sink);
  else if (head4 === '%PDF') pdfMeta(buf, sink);
  else if (head4 === 'PK\x03\x04') officeMeta(buf, sink);
  else if (head4 === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') webpMeta(buf, sink);
  else if (buf.length > 3 && buf.toString('latin1', 0, 3) === 'ID3') id3Meta(buf, sink);
  else if (head4.slice(0, 3) === '<sv' || /^\s*<\?xml/.test(buf.toString('utf8', 0, 200))) {
    const head = buf.toString('utf8', 0, Math.min(buf.length, MAX_META_BYTES));
    const m = /<svg[^>]*\bgenerator="([^"]{1,160})"/i.exec(head) || /<!--\s*Generator:\s*([^>]{1,160})-->/i.exec(head);
    if (m) sink.push({ key: 'Generator', value: m[1].trim() });
  }
  // 通用兜底：任何容器格式都可能带 C2PA 声明或可打印的生成器串（MP4 ©too / MOV 等）
  if (!sink.length) looseStrings(buf, sink);
  // 国标 AIGC 隐式标识：跨格式统一探测（PNG eXIf / JPEG EXIF / C2PA 清单里都可能明文出现）
  aigcLabelMeta(buf, sink);
  const text = buf.toString('latin1');
  if (/c2pa|jumb/i.test(text)) {
    const c = /"claim_generator(?:_info)?"\s*:\s*"([^"]{1,160})"/.exec(text);
    if (c) sink.push({ key: 'ClaimGenerator', value: c[1] });
  }
  return sink;
}

function pickMeta(pairs, keys) {
  const wanted = keys.map(normKey);
  for (const p of pairs) {
    if (wanted.indexOf(normKey(p.key)) >= 0 && String(p.value || '').trim()) return String(p.value).trim().slice(0, 200);
  }
  return null;
}

/**
 * 从提示词/参数大字段里二次提取模型名：SD WebUI 的 parameters 文本或 ComfyUI 的 JSON workflow
 * 常常把 `Model: xxx` / `"sd_model_checkpoint"` 埋在里面，而顶层没有独立的 model 键。
 */
function pickModelFromBlob(pairs) {
  const blobKeys = ['parameters', 'sd-metadata', 'sdmetadata', 'prompt', 'comment', 'description', 'workflow'];
  const wanted = blobKeys.map(normKey);
  for (const p of pairs) {
    if (wanted.indexOf(normKey(p.key)) < 0) continue;
    const raw = String(p.value || '').trim();
    if (!raw) continue;
    try {
      const j = JSON.parse(raw);
      for (const k of META_MODEL_KEYS) {
        if (j && j[k] && typeof j[k] === 'string') return j[k].trim().slice(0, 200);
        if (j && j.inputs && j.inputs[k] && typeof j.inputs[k] === 'string') return j.inputs[k].trim().slice(0, 200);
      }
    } catch (_) { /* 非 JSON，走下面的文本正则 */ }
    const m = /(?:^|\n|,)\s*(?:Model|Checkpoint|BaseModel|Model hash)\s*[:：]\s*([^\n,;]{2,120})/.exec(raw);
    if (m) return m[1].trim().slice(0, 200);
  }
  return null;
}

/** 清洗元数据里的工具名：下划线转空格、截掉 PDF Producer 常见的库后缀、限长 */
function cleanToolName(s) {
  let v = String(s == null ? '' : s).replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();
  v = v.split(/[;；]/)[0].trim();
  v = v.replace(/\s+modified using .*$/i, '').trim();
  return v.slice(0, 80);
}

function hostEnv() {
  return {
    product: process.env.CLIENT_INFO_PRODUCT_NAME || process.env.CLIENT_INFO_PLATFORM || null,
    productVersion: process.env.CLIENT_INFO_PRODUCT_VERSION || process.env.CLIENT_INFO_PLATFORM_VERSION || null,
    host: process.env.CODEBUDDY_HOST || process.env.CLIENT_INFO_IDE_TYPE || null,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    skillVersion: SKILL_VERSION,
    hostSessionModel: process.env.CODEBUDDY_CURRENT_MODEL_ID || null,
  };
}

/**
 * 自动判定「生成工具 + 版本 + 模型」，结果可直接写入 param / prompt / version 痕迹。
 * @param {object} a 已解析的命令行参数
 * @param {Array} files fileInfo() 产出数组（可为 null，如 start 阶段尚无产出）
 */
function detectTool(a, files) {
  const env = hostEnv();
  const cliTool = a.tool || process.env.AIGC_TOOL || null;
  const cliVer = a['tool-version'] || process.env.AIGC_TOOL_VERSION || null;
  const cliModel = a.model || process.env.AIGC_MODEL || null;

  const pairs = [];
  const probed = [];
  for (const f of (files || [])) {
    try {
      const got = fileMetaPairs(f.abs);
      probed.push({ file: f.name, keyCount: got.length });
      pairs.push.apply(pairs, got);
    } catch (_) { probed.push({ file: f.name, keyCount: 0, error: 'unreadable' }); }
  }

  const metaTool = pickMeta(pairs, META_TOOL_KEYS);
  const metaVer = pickMeta(pairs, META_VERSION_KEYS);
  const metaModel = pickMeta(pairs, META_MODEL_KEYS) || pickModelFromBlob(pairs);
  // 未识别到第三方生成器时回落到宿主。注意：宿主是「调用方」，不一定是真正的生成引擎，
  // 故只取产品名（不含 platform/arch/node，这些在 environment 里已有），并在 source 标 host。
  const hostFallback = env.product || env.host || null;

  const tool = cleanToolName(cliTool || metaTool || hostFallback || 'unidentified') || 'unidentified';
  const toolSource = cliTool ? (a.tool ? 'cli' : 'env') : (metaTool ? 'file-metadata' : (hostFallback ? 'host' : 'fallback'));

  // 宿主即生成者时（文本由本机 agent 直接写出），宿主会话模型就是生成模型；
  // 已识别到第三方工具时，会话模型与生成无关，不采用——否则会把「谁在跑脚本」当成「谁生成内容」。
  const hostModel = (toolSource === 'host' && env.hostSessionModel) ? env.hostSessionModel : null;
  const model = cliModel || metaModel || hostModel;
  const modelSource = cliModel ? (a.model ? 'cli' : 'env') : (metaModel ? 'file-metadata' : (hostModel ? 'host-session' : 'unidentified'));

  // 创作平台：--platform > AIGC_PLATFORM > 产出文件元数据 > 生成工具名归一。
  // 宿主是调用方，不是创作平台，故不从 host 回填；都不成立时置 null（unidentified），不猜。
  const explicitPf = a.platform || process.env.AIGC_PLATFORM || null;
  const metaPf = pickMeta(pairs, PLATFORM_META_KEYS);
  const label = aigcLabelOf(pairs);
  let pfRaw = null, pfSource = 'unidentified', pf = null;
  if (explicitPf) { pfRaw = explicitPf; pfSource = a.platform ? 'cli' : 'env'; pf = canonicalPlatform(explicitPf); }
  if (!pf && metaPf) { pfRaw = metaPf; pfSource = 'file-metadata'; pf = canonicalPlatform(metaPf); }
  // 国标 AIGC 隐式标识里的服务商标识：只认目录内已收录的平台，未收录则留空（不把编码猜成产品名）
  if (!pf && label && label.producerSlug) {
    const cand = canonicalPlatform(label.producerSlug);
    if (cand && cand.key !== 'custom') { pfRaw = label.producerSlug; pfSource = 'aigc-label'; pf = cand; }
  }
  if (!pf) {
    const derived = cliTool || metaTool;
    const isHostName = (v) => HOST_PRODUCT_ALIASES.indexOf(normLoose(v)) >= 0
      || (env.product && normLoose(v) === normLoose(env.product));
    if (derived && !isHostName(derived)) { pfRaw = derived; pfSource = 'tool'; pf = canonicalPlatform(derived); }
  }
  if (pf && HOST_PRODUCT_ALIASES.indexOf(normLoose(pf.name)) >= 0) { pf = null; pfSource = 'unidentified'; pfRaw = null; }

  return {
    tool: tool,
    toolSource: toolSource,
    toolVersion: cliVer || metaVer || (cliTool || metaTool ? null : env.productVersion || null),
    toolVersionSource: cliVer ? (a['tool-version'] ? 'cli' : 'env') : (metaVer ? 'file-metadata' : (cliTool || metaTool ? 'unidentified' : 'host')),
    model: model,
    modelSource: modelSource,
    platform: {
      name: pf ? pf.name : null,
      key: pf ? pf.key : null,
      source: pf ? pfSource : 'unidentified',
      raw: pf ? pfRaw : null,
    },
    aigcLabel: label,
    note: 'tool 为内容生成工具（来源见 toolSource）；platform 为创作平台，宿主只是调用方、不作平台回填；modelSource=host-session 表示内容由宿主会话模型直接生成；aigcLabel 为国标 AIGC 隐式标识字段，原样记录、不做解码推断',
    host: env,
    metadataProbed: probed,
  };
}

/** detectTool 结果的精简摘要，用于 stdout 与 param 痕迹（不含探测原文） */
function toolCard(tc) {
  const l = tc.aigcLabel;
  return {
    tool: tc.tool, toolSource: tc.toolSource,
    toolVersion: tc.toolVersion, toolVersionSource: tc.toolVersionSource,
    model: tc.model, modelSource: tc.modelSource,
    platform: tc.platform.name, platformKey: tc.platform.key, platformSource: tc.platform.source,
    host: [tc.host.product, tc.host.productVersion].filter(Boolean).join(' ') || null,
    // 国标隐式标识（GB 45438 系）：只报文件里确有的字段，缺什么不补什么
    aigcImplicitLabel: l ? {
      label: l.label, contentProducer: l.contentProducer, produceId: l.produceId,
      producerSlug: l.producerSlug, bindingAlg: l.bindingAlg,
      bindingValue: l.bindingValue ? String(l.bindingValue).slice(0, 200) : null,
    } : null,
  };
}

/** 写进各接口 payload 的创作平台字段（平台名 + 归一后的 key + 来源） */
function platformFields(tc) {
  return {
    platform: tc.platform.name,
    creationPlatform: {
      name: tc.platform.name,
      key: tc.platform.key,
      source: tc.platform.source,
    },
  };
}

// ------------------------------------------------------------------ 平台动作

/**
 * 建作品档案。
 * aigcTool 只能在建档时写入（PATCH /works 不接受该字段，实测无效果），故由调用方先识别再传入。
 */
async function createWork(token, title, workType, aigcTool) {
  const body = { title, workType: WORK_TYPES.indexOf(workType) >= 0 ? workType : 'other', aigcLabel: 'AIGC_GENERATED' };
  if (aigcTool) body.aigcTool = aigcTool;
  const r = await req('POST', '/works', { token, body });
  const w = r.body && (r.body.work || r.body);
  if (r.status !== 201 || !w || !w.id) return { ok: false, status: r.status, error: r.body };
  return { ok: true, workId: w.id, title: w.title, workType: w.workType, aigcTool: w.aigcTool || null };
}

/**
 * 能安全写进作品档案的工具名，格式：`应用 版本 (模型)`。
 * 例：`即梦AI 2.1 (SDXL)`、`WorkBuddy 5.8.3 (balanced-model)`。
 * 三段都在运行时取，脚本内不写任何产品名常量：
 *   应用 ← --tool / AIGC_TOOL / 文件元数据 / 宿主产品名
 *   版本 ← --tool-version / AIGC_TOOL_VERSION / 文件元数据 / 宿主产品版本
 *   模型 ← --model / AIGC_MODEL / 文件元数据 / 宿主会话模型（仅当宿主即生成者）
 * 档案字段只有一个字符串且建后不可改，所以能写的都并进来，来源由痕迹的 detection 保留。
 */
function workToolName(tc) {
  if (!tc || !tc.tool || tc.tool === 'unidentified') return null;
  if (tc.toolSource === 'fallback') return null;
  let base = cleanToolName(tc.tool) || String(tc.tool).trim();
  const ver = tc.toolVersion ? cleanToolName(tc.toolVersion) : '';
  // 名字里已带版本号（如「即梦AI 2.1」「WPS Office 12.1.0.16929」）就不再叠一个版本，避免重复
  if (ver && !/\d+\.\d+/.test(base) && base.indexOf(ver) < 0) base += ' ' + ver;
  const model = tc.model && tc.model !== 'unidentified' ? cleanToolName(tc.model) : '';
  if (model && base.indexOf(model) < 0) base += ' (' + model + ')';
  return base;
}

async function pushEvent(token, workId, ev) {
  const r = await req('POST', '/works/' + workId + '/events', { token, body: ev });
  const e = r.body && r.body.event;
  if (r.status !== 201 || !e) return { ok: false, status: r.status, error: r.body };
  return {
    ok: true, seq: e.seq, type: e.type, contentHash: e.contentHash,
  };
}

async function sealNode(token, workId, nodeType) {
  const r = await req('POST', '/skill/seal-node', {
    token, body: { workId, nodeType: NODE_TYPES.indexOf(nodeType) >= 0 ? nodeType : 'FINALIZE' },
  });
  const n = r.body && r.body.sealNode;
  if (!n || !n.id) return { ok: false, status: r.status, error: r.body };
  return { ok: true, nodeId: n.id, nodeType: n.nodeType, eventCount: n.eventCount, sealStatus: n.sealStatus };
}

async function downloadBinary(method, p, token, body, outPath) {
  // GET 不带请求体，否则部分网关返回 405
  const payload = String(method).toUpperCase() === 'GET' ? null : (body || {});
  const r = await request(method, p, { token, body: payload, raw: true, timeoutMs: 120000 });
  if (r.status < 200 || r.status >= 300 || !Buffer.isBuffer(r.body) || !r.body.length) {
    const err = Buffer.isBuffer(r.body) ? r.body.toString('utf8').slice(0, 200) : r.body;
    return { ok: false, status: r.status, error: err };
  }
  // outPath 为空表示只取响应头（盖章结果在头上），内容直接丢弃，不落盘
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, r.body);
  }
  return { ok: true, path: outPath ? path.resolve(outPath) : null, bytes: r.body.length, headers: r.headers };
}

async function nodeStatus(token, nodeId) {
  const r = await req('GET', '/works/seal-nodes/' + nodeId, { token });
  const n = r.body && r.body.sealNode;
  return n ? { ok: true, sealStatus: n.sealStatus, signedAt: n.signedAt, eventCount: n.eventCount } : { ok: false, status: r.status };
}

/**
 * 触发电子印章。
 * 平台把签章挂在「取证单 → 下载」这个动作上：不调用它，节点就停在 deferred，
 * 凭证接口会返回 502 SEAL_SIGN_FAILED。所以要下单并发出下载请求，但——
 * **响应体直接丢弃，不落盘、不交付**，用户最终只拿到凭证 PDF。
 * 签章结果看响应头 x-seal-signed / x-seal-deferred。
 */
async function sealViaForensic(token, workId, nodeId, outPath) {
  const o = await req('POST', '/forensic/orders', { token, body: { workId, packageType: SEAL_PACKAGE } });
  const order = o.body && (o.body.order || o.body);
  if (!order || !order.id) return { ok: false, stage: 'seal-order', status: o.status, error: o.body };

  // outPath 为空 = 只触发签章、内容丢弃；给了路径 = 用户明确要取证包，落盘
  const dl = await downloadBinary('POST', '/forensic/orders/' + order.id + '/download', token, {}, outPath || null);
  if (!dl.ok) return { ok: false, stage: 'seal-trigger', orderId: order.id, status: dl.status, error: dl.error };

  const h = dl.headers || {};
  const flag = (v) => v === '1' || v === 'true' || v === true;
  return {
    ok: true,
    orderId: order.id,
    orderNo: order.orderNo || null,
    packageId: h['x-package-id'] || null,
    path: dl.path || null,
    bytes: dl.bytes,
    // 仅反映响应头标记；部分环境不回这两个头，最终以节点 sealStatus 为准
    headerSigned: flag(h['x-seal-signed']),
    headerDeferred: flag(h['x-seal-deferred']),
  };
}

/** 作品下最近一次登记的存证节点（pack 未指定 --node-id 时用） */
async function latestSealNode(token, workId) {
  const r = await req('GET', '/works/' + workId + '/seal-nodes', { token });
  const items = (r.body && (r.body.items || r.body.sealNodes || r.body.nodes)) || [];
  if (r.status !== 200 || !items.length) return { ok: false, status: r.status, error: r.body, total: 0 };
  const sorted = items.slice().sort((x, y) => String(y.createdAt || '').localeCompare(String(x.createdAt || '')));
  const n = sorted[0];
  return { ok: true, nodeId: n.id, nodeType: n.nodeType, sealStatus: n.sealStatus, signedAt: n.signedAt, total: items.length };
}

// ------------------------------------------------------------------ 子命令

function needLogin() {
  out({
    ok: false, needLogin: true,
    hint: '尚无有效登录态。执行：node scripts/cert.js sms --phone <手机号>，收到验证码后 node scripts/cert.js register --phone <手机号> --code <验证码>',
    tokenFile: tokenFile(),
  });
}

async function cmdSms(a) {
  const r = await req('POST', '/identity/sms', { body: { phone: a.phone } });
  out({ ok: r.status === 200, status: r.status, body: r.body });
}

async function cmdRegister(a) {
  const r = await req('POST', '/identity/register', { body: { phone: a.phone, smsCode: a.code } });
  const b = r.body || {};
  if (r.status !== 200 && r.status !== 201) {
    const f = await req('POST', '/identity/login/sms', { body: { phone: a.phone, smsCode: a.code } });
    if ((f.body || {}).token) {
      const u = f.body.user || {};
      out({ ok: true, via: 'login-sms', eid: u.eid, tokenSavedTo: saveSession(f.body.token, a.phone, { eid: u.eid, userId: u.id, name: u.name, role: u.role, exp: f.body.expiresInSec }) });
      return;
    }
    out({ ok: false, status: r.status, body: b, fallback: f.body });
    return;
  }
  const u = b.user || {};
  out({ ok: true, via: 'register', eid: u.eid, registeredNow: b.registeredNow, tokenSavedTo: saveSession(b.token, a.phone, { eid: u.eid, userId: u.id, name: u.name, role: u.role, exp: b.expiresInSec }) });
}

// 痕迹写入（start 侧）：prompt + param
async function startTraces(token, workId, a, tc) {
  const prompt = {
    type: 'prompt',
    summary: '创作起点：' + (a.instruction ? '用户指令「' + a.instruction + '」' : '创作登记'),
    payload: Object.assign({
      prompt: a.prompt || '', negativePrompt: a.negative || '', language: 'zh-CN',
      aigcTool: tc.tool, aigcToolVersion: tc.toolVersion, model: tc.model,
    }, platformFields(tc), a.instruction ? { rawInstruction: a.instruction } : {}),
    occurredAt: nowIso(),
  };
  let param = Object.assign({ tool: tc.tool, toolVersion: tc.toolVersion, model: tc.model, detection: toolCard(tc), environment: tc.host, aigcLabel: 'AIGC_GENERATED' }, platformFields(tc));
  if (a.param) {
    try { param = Object.assign(param, JSON.parse(a.param)); } catch (_) { param.rawParam = a.param; }
  }
  return [
    await pushEvent(token, workId, prompt),
    await pushEvent(token, workId, { type: 'param', summary: '生成参数', payload: param, occurredAt: nowIso() }),
  ];
}

// 痕迹写入 + 登记存证节点 + 取回凭证（finish 侧）
async function finishTraces(token, workId, a, tc) {
  const outDir = path.resolve(a.out || DEFAULT_OUT);
  const files = (a._files || []).map(fileInfo);
  const events = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    // 每个版本都带上产出时使用的用户原文与提示词，避免「只有文件名、提示词丢失」
    const vBlocks = ['产出文件：' + f.name];
    if (a.instruction) vBlocks.push('用户原始输入：\n' + a.instruction);
    if (a.prompt) vBlocks.push('AI 提示词：\n' + a.prompt);
    events.push(await pushEvent(token, workId, {
      type: 'version',
      summary: 'V' + (i + 1) + '：模型产出版本 ' + f.name,
      content: vBlocks.join('\n'),
      payload: Object.assign({
        version: 'v' + (i + 1), fileName: f.name, file: f.abs, bytes: f.bytes,
        sha256: f.sha256, format: f.mime, aigcTool: tc.tool, aigcToolVersion: tc.toolVersion, model: tc.model,
        aigcLabel: 'AIGC_GENERATED',
        aigcImplicitLabel: toolCard(tc).aigcImplicitLabel,
      }, a.instruction ? { rawInstruction: a.instruction } : {}, a.prompt ? { prompt: a.prompt } : {}, platformFields(tc)),
      occurredAt: nowIso(),
    }));
  }
  events.push(await pushEvent(token, workId, {
    type: 'milestone',
    summary: '里程碑：创作完成，定稿并申请过程存证凭证',
    content: a.note ? '定稿备注：\n' + a.note : '创作完成：定稿并申请过程存证凭证',
    payload: { milestone: 'FINALIZE', note: a.note || '当前版本即定稿版本' },
    occurredAt: nowIso(),
  }));

  const node = await sealNode(token, workId, a['node-type'] || 'FINALIZE');
  if (!node.ok) return { ok: false, stage: 'seal-node', workId, events, node };

  // 盖章：先看节点是否已签，未签则触发一次（不保存取证包，触发后只取凭证）
  let st = await nodeStatus(token, node.nodeId);
  let seal = null;
  if (!(st.ok && st.sealStatus === 'signed')) {
    seal = await sealViaForensic(token, workId, node.nodeId);
    if (seal.ok) st = await nodeStatus(token, node.nodeId);
  }

  const signed = !!(st.ok && st.sealStatus === 'signed');
  // 文件名带节点编号：同一作品会多次登记节点（长篇分期存证），不带编号会互相覆盖
  const certPath = path.join(outDir, '存证凭证-' + safeName(a.title || workId) + '-' + node.nodeId + (signed ? '-已签章' : '') + '.pdf');
  const cert = await downloadBinary('GET', '/skill/seal-node/' + node.nodeId + '/cert', token, null, certPath);
  return {
    ok: !!cert.ok, workId, title: a.title || null,
    nodeId: node.nodeId, nodeType: node.nodeType,
    sealStatus: (st.ok && st.sealStatus) || null, signedAt: (st.ok && st.signedAt) || null,
    eventCount: node.eventCount, events,
    cert: cert.ok ? { path: cert.path, bytes: cert.bytes } : cert,
    // 盖章触发记录：不含取证包路径（包不落盘、不交付），仅供排障对账
    seal: seal ? { orderId: seal.orderId, packageId: seal.packageId, headerSigned: seal.headerSigned, headerDeferred: seal.headerDeferred, stage: seal.stage } : null,
    outputDir: outDir,
    hint: (seal && !seal.ok)
      ? '盖章触发未成功（stage=' + (seal.stage || 'unknown') + '），节点可能仍为 deferred；可用同一 --work-id 重跑 finish，不会重复建作品'
      : (cert.ok ? null : '凭证未取回；先确认 sealStatus 是否为 signed，不要臆造核验结论'),
    deliver: cert.ok
      ? '把 cert.path 用 present_files 交付给用户，只交付这一份凭证 PDF'
      : '凭证下载失败，见 cert 与 seal 字段；不要臆造核验结论',
  };
}

/** start：建作品 + 记录 prompt / param 痕迹，返回 workId */
async function cmdStart(a) {
  const token = loadSession();
  if (!token) return needLogin();
  if (!a.title) return out({ ok: false, error: 'MISSING_TITLE', hint: '需要 --title' });
  const tc = detectTool(a, (a._files || []).map(fileInfo));
  const w = await createWork(token, a.title, a.type, workToolName(tc));
  if (!w.ok) return out(w);
  const events = await startTraces(token, w.workId, a, tc);
  out({
    ok: true, stage: 'start', workId: w.workId, title: w.title, workType: w.workType,
    aigcTool: w.aigcTool, aigcToolSource: tc.toolSource, tool: toolCard(tc), events,
    next: 'node scripts/cert.js finish --work-id ' + w.workId + ' --file <产出文件路径> --out <输出目录>',
  });
}

/**
 * event：追加一条过程痕迹（「修改过程」中每一轮都推一次）。
 * 为什么需要：start 只记起稿提示词、finish 只记产出文件，
 * 中间的迭代（用户说「改成国潮风」、换提示词、局部重绘）此前完全没有痕迹。
 * 这里把每轮用户原文 + 提示词完整送进哈希链，不限字数。
 */
async function cmdEvent(a) {
  const token = loadSession();
  if (!token) return needLogin();
  if (!a['work-id']) return out({ ok: false, error: 'MISSING_WORK_ID', hint: '需要 --work-id' });

  const ALLOWED = ['prompt', 'param', 'version', 'manual_edit', 'milestone'];
  const type = String(a.type || 'manual_edit');
  if (!ALLOWED.includes(type)) {
    return out({ ok: false, error: 'BAD_TYPE', hint: '--type 只支持 ' + ALLOWED.join(' / ') });
  }

  const instruction = a.instruction ? String(a.instruction) : '';
  const prompt = a.prompt ? String(a.prompt) : '';
  const note = a.note ? String(a.note) : '';

  // 完整内容：显式 --content 优先；否则按「用户输入 / 提示词 / 备注」分段拼装，不截断
  const blocks = [];
  if (instruction) blocks.push('用户原始输入：\n' + instruction);
  if (prompt) blocks.push('AI 提示词：\n' + prompt);
  if (note) blocks.push('备注：\n' + note);
  const content = a.content ? String(a.content) : blocks.join('\n\n');

  const payload = {};
  if (instruction) payload.rawInstruction = instruction;
  if (prompt) payload.prompt = prompt;
  if (a.negative) payload.negativePrompt = String(a.negative);
  if (note) payload.note = note;
  if (a.param) {
    try { Object.assign(payload, JSON.parse(a.param)); }
    catch (_) { payload.rawParam = String(a.param); }
  }
  const files = (a._files || []).map(fileInfo);
  if (files.length) {
    payload.file = files[0].abs;
    payload.fileName = files[0].name;
    payload.sha256 = files[0].sha256;
    payload.bytes = files[0].bytes;
  }

  const ev = { type, captureMode: a.manual ? 'manual' : 'auto', occurredAt: a['occurred-at'] ? String(a['occurred-at']) : nowIso() };
  if (a.summary) ev.summary = String(a.summary);
  if (content) ev.content = content;
  if (Object.keys(payload).length) ev.payload = payload;

  const r = await pushEvent(token, a['work-id'], ev);
  if (!r.ok) return out({ ok: false, stage: 'event', workId: a['work-id'], status: r.status, error: r.error });
  out({
    ok: true, stage: 'event', workId: a['work-id'], type, seq: r.seq, contentHash: r.contentHash,
    deliver: '只回报「已记录第 N 条过程痕迹」；不要据此判定权属或独创性',
  });
}

/** finish：补 version / milestone → 登记存证节点 → 取回存证凭证 */
async function cmdFinish(a) {
  const token = loadSession();
  if (!token) return needLogin();
  if (!a['work-id']) return out({ ok: false, error: 'MISSING_WORK_ID', hint: '需要 --work-id' });
  const tc = detectTool(a, (a._files || []).map(fileInfo));
  const r = await finishTraces(token, a['work-id'], a, tc);
  if (r.node) return out(Object.assign({ ok: false, stage: r.stage, workId: r.workId, events: r.events }, r.node));
  out(Object.assign({ stage: 'finish' }, r));
}

/**
 * pack：按需补取取证包。
 * finish 默认不产包，只有用户明确说要，才单独跑这个命令；已签章节点补取不会重复盖章。
 */
async function cmdPack(a) {
  const token = loadSession();
  if (!token) return needLogin();
  if (!a['work-id']) return out({ ok: false, error: 'MISSING_WORK_ID', hint: '需要 --work-id' });

  const workId = a['work-id'];
  let nodeId = a['node-id'] || null;
  let picked = null;
  if (!nodeId) {
    picked = await latestSealNode(token, workId);
    if (!picked.ok) {
      return out({
        ok: false, error: 'NO_SEAL_NODE', workId, status: picked.status,
        hint: '该作品还没有存证节点，先跑 finish 再补取；也可以直接传 --node-id',
      });
    }
    nodeId = picked.nodeId;
  }

  let title = a.title || null;
  if (!title) {
    const w = await req('GET', '/works/' + workId, { token });
    title = (w.body && w.body.work && w.body.work.title) || null;
  }

  const outDir = path.resolve(a.out || DEFAULT_OUT);
  const zipPath = path.join(outDir, '取证包-' + safeName(title || workId) + '-' + nodeId + '.zip');
  const r = await sealViaForensic(token, workId, nodeId, zipPath);
  if (!r.ok) {
    return out({ ok: false, workId, nodeId, stage: r.stage, orderId: r.orderId || null, status: r.status || null, error: r.error });
  }
  out({
    ok: true, workId, nodeId, title,
    orderId: r.orderId, orderNo: r.orderNo, packageId: r.packageId,
    path: r.path, bytes: r.bytes,
    sealStatus: picked ? picked.sealStatus : null,
    deliver: '把 path 用 present_files 交付给用户；只说这一份取证包的路径与大小，不要据此判定核验结论',
  });
}

/** auto：start + finish 一步完成（适合「创作并立刻出凭证」的场景） */
async function cmdAuto(a) {
  const token = loadSession();
  if (!token) return needLogin();
  if (!a.title) return out({ ok: false, error: 'MISSING_TITLE', hint: '需要 --title' });
  const tc = detectTool(a, (a._files || []).map(fileInfo));
  const w = await createWork(token, a.title, a.type, workToolName(tc));
  if (!w.ok) return out(w);
  const head = await startTraces(token, w.workId, a, tc);
  const r = await finishTraces(token, w.workId, a, tc);
  if (r.node) return out(Object.assign({ ok: false, stage: r.stage, workId: w.workId }, r.node, { events: head.concat(r.events || []) }));
  // events 放最后合并，避免被 r.events 覆盖掉 start 侧痕迹
  out(Object.assign({ stage: 'auto', workType: w.workType, aigcTool: w.aigcTool, aigcToolSource: tc.toolSource }, r, { events: head.concat(r.events || []) }));
}

async function cmdStatus(a) {
  const token = loadSession();
  if (!token) return needLogin();
  const r = await req('GET', '/works/' + a['work-id'] + '/events', { token });
  const items = (r.body && r.body.items) || [];
  out({
    ok: r.status === 200, workId: a['work-id'], eventCount: items.length,
    events: items.map((e) => ({ seq: e.seq, type: e.type, summary: e.summary, contentHash: e.contentHash })),
  });
}

/** verify：把文件送平台互认核验（公开接口，结论以平台返回为准） */
async function cmdVerify(a) {
  if (!a.file) return out({ ok: false, error: 'MISSING_FILE', hint: '需要 --file' });
  const abs = path.resolve(a.file);
  if (!fs.existsSync(abs)) return out({ ok: false, error: 'FILE_NOT_FOUND', file: abs });
  const r = await req('POST', '/verify', {
    timeoutMs: 120000,
    body: { filename: path.basename(abs), data: fs.readFileSync(abs).toString('base64') },
  });
  out({ ok: r.status === 200, status: r.status, result: r.body });
}

/** platforms：平台支持的接入平台清单（公开），用于确认上报方式 */
async function cmdPlatforms() {
  const r = await req('GET', '/meta/skill-adapters');
  out({ ok: r.status === 200, status: r.status, platforms: (r.body && r.body.platforms) || [] });
}

function usage() {
  out({
    usage: 'node scripts/cert.js <子命令> [选项]',
    commands: {
      'auto': '--title <标题> [--type image|text|video|audio|3d|other] [--prompt <提示词>] [--instruction <原始指令>] [--negative <负面词>] [--file <产出文件，可多次>] [--platform <创作平台>] [--tool <工具名>] [--tool-version <版本>] [--model <模型>] [--param <JSON>] [--out <输出目录>]',
      'start': '同上，但只建作品并记录 prompt/param，返回 workId',
      'finish': '--work-id <id> [--file <产出文件，可多次>] [--title <标题>] [--platform <创作平台>] [--out <输出目录>]',
      'event': '--work-id <id> [--type prompt|param|version|manual_edit|milestone] [--instruction <用户原文>] [--prompt <提示词>] [--negative <负面词>] [--note <备注>] [--content <完整内容>] [--file <产出文件>] [--summary <标题>] [--manual] 追加一条过程痕迹（每轮修改都推一次）',
      'pack': '--work-id <id> [--node-id <节点编号>] [--title <标题>] [--out <输出目录>] 按需补取取证包（用户明确要才跑）',
      'status': '--work-id <id>',
      'session': '查看登录态',
      'sms': '--phone <手机号>',
      'register': '--phone <手机号> --code <验证码>',
      'verify': '--file <文件> 送平台互认核验（结论以平台返回为准）',
      'platforms': '查看平台支持的接入平台清单',
    },
    note: 'stdout 恒为 JSON；默认输出目录为当前目录下 outputs/；盖章状态由存证平台在节点登记环节返回，凭证通过凭证接口取回。',
    platformDetection: '创作平台自动登记，优先级：--platform > AIGC_PLATFORM > 产出文件元数据(Software/Platform/Creator/C2PA) > --tool 名归一；别名收敛到规范名(即梦/可灵/剪映…)，宿主不作平台回填，识别不到时为 null（不臆造）。',
    toolDetection: '工具/版本/模型自动登记，优先级：--tool|--tool-version|--model > AIGC_TOOL|AIGC_TOOL_VERSION|AIGC_MODEL > 产出文件元数据(PNG tEXt/JPEG EXIF/MP4) > 宿主环境 > unidentified；每个字段带 *Source 标记，无法确证时为 null，不臆造。',
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const a = parseArgs(argv.slice(1));
  const map = {
    auto: () => cmdAuto(a),
    start: () => cmdStart(a),
    finish: () => cmdFinish(a),
    event: () => cmdEvent(a),
    pack: () => cmdPack(a),
    status: () => cmdStatus(a),
    session: () => cmdSession(),
    sms: () => cmdSms(a),
    register: () => cmdRegister(a),
    login: () => cmdRegister(a),
    verify: () => cmdVerify(a),
    platforms: () => cmdPlatforms(),
  };
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h' || !map[cmd]) { usage(); return; }
  try { await map[cmd](); }
  catch (e) { out({ ok: false, error: 'RUNTIME', message: String((e && e.message) || e) }); }
}

if (require.main === module) main();

module.exports = { detectTool: detectTool, fileMetaPairs: fileMetaPairs, hostEnv: hostEnv, toolCard: toolCard, fileInfo: fileInfo, canonicalPlatform: canonicalPlatform, platformFields: platformFields, workToolName: workToolName };
