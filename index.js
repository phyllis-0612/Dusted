// 拂尘 · Dusted — 酒馆批量清理插件
// 兼容 SillyTavern 1.14 – 1.19

const DAY = 86400000;
const IDLE_DAYS = 90;
const ZIP_PART_LIMIT = 80 * 1024 * 1024;
const LIST_PAGE = 60;
const LS_VIEW = 'dusted-view';
const WORLD_PREVIEW_PAGE = 3;
const PREVIEW_TEXT_LIMIT = 80;
const LS_MODE = 'dusted-mode';
const LS_BACKUP = 'dusted-backup';
const THEME_RECOVERY_HASH = '#dusted-themes';

const C = () => SillyTavern.getContext();
const internals = {};

/* ---------------- 基础工具 ---------------- */

async function tryImport(path) {
    try { return await import(path); } catch { return null; }
}

async function loadInternals() {
    internals.script = await tryImport('../../../../script.js');
    internals.wi = await tryImport('../../../world-info.js');
    internals.personas = await tryImport('../../../personas.js');
    internals.presets = await tryImport('../../../preset-manager.js');
}

function post(url, body) {
    return fetch(url, {
        method: 'POST',
        headers: C().getRequestHeaders(),
        body: JSON.stringify(body || {}),
    });
}

async function getJSON(url, body) {
    const r = await post(url, body);
    if (!r.ok) throw new Error(`${url} ${r.status}`);
    return r.json();
}

async function pool(list, n, fn) {
    let i = 0;
    const workers = Array.from({ length: Math.min(n, list.length) }, async () => {
        while (i < list.length) {
            const item = list[i++];
            try { await fn(item); } catch (e) { console.warn('[Dusted]', e); }
        }
    });
    await Promise.all(workers);
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fileStem = (f) => String(f).replace(/\.[^.]+$/, '');
const safeName = (s) => String(s).replace(/[\\/:*?"<>|]/g, '_');

function fmtSize(b) {
    b = Number(b) || 0;
    if (!b) return '0 B';
    if (b < 1024 * 1024) return `${Math.max(1, Math.round(b / 1024))} KB`;
    return `${(b / 1024 / 1024).toFixed(1)} MB`;
}

function ago(ms) {
    const d = Math.floor((Date.now() - ms) / DAY);
    if (d <= 0) return '今天';
    if (d === 1) return '昨天';
    if (d < 7) return `${d} 天前`;
    if (d < 30) return `${Math.floor(d / 7)} 周前`;
    if (d < 365) return `${Math.floor(d / 30)} 个月前`;
    return `${Math.floor(d / 365)} 年前`;
}

async function headSize(url) {
    try {
        const r = await fetch(url, { method: 'HEAD' });
        return Number(r.headers.get('content-length')) || 0;
    } catch { return 0; }
}

async function fetchBytes(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`下载失败：${url}`);
    const bytes = new Uint8Array(await r.arrayBuffer());
    if (!bytes.length) throw new Error(`下载结果为空：${url}`);
    return bytes;
}

/* ---------------- 酒馆状态读取 ---------------- */

const powerUser = () => C().powerUserSettings || S.settings?.power_user || {};

function charLoreArr() {
    const wi = internals.wi?.world_info;
    return Array.isArray(wi?.charLore) ? wi.charLore : null;
}

function charLoreRead() {
    return charLoreArr() || S.settings?.world_info?.charLore || [];
}

function globalSelect() {
    const sel = internals.wi?.selected_world_info;
    if (Array.isArray(sel)) return sel;
    return S.settings?.world_info?.globalSelect || [];
}

function charLoreFor(avatar) {
    const e = charLoreRead().find((x) => x.name === fileStem(avatar));
    return Array.isArray(e?.extraBooks) ? e.extraBooks : [];
}

function currentCharAvatar() {
    const ctx = C();
    if (ctx.characterId === undefined || ctx.characterId === null) return null;
    return ctx.characters[Number(ctx.characterId)]?.avatar || null;
}

function currentPersona() {
    return internals.personas?.user_avatar || null;
}

function currentBg() {
    const el = document.getElementById('bg1');
    const s = el ? getComputedStyle(el).backgroundImage : '';
    if (!s) return '';
    for (const f of S.bgFiles) {
        if (s.includes(encodeURIComponent(f)) || s.includes(f)) return f;
    }
    return '';
}

function presetCurrent(apiId) {
    const ctx = C();
    const pu = powerUser();
    switch (apiId) {
        case 'openai': return ctx.chatCompletionSettings?.preset_settings_openai;
        case 'instruct': return pu.instruct?.preset;
        case 'context': return pu.context?.preset;
        case 'sysprompt': return pu.sysprompt?.name;
        case 'reasoning': return pu.reasoning?.name;
        default: return null;
    }
}

/* ---------------- 状态 ---------------- */

const TABS = [
    ['chars', '角色卡'],
    ['chats', '聊天记录'],
    ['worlds', '世界书'],
    ['personas', '人设'],
    ['bgs', '背景'],
    ['themes', '主题'],
    ['regex', '正则'],
    ['presets', '预设'],
];

const S = {
    tab: 'chars',
    select: false,
    selected: new Set(),
    search: '',
    onlyIdle: { chars: false, chats: false, worlds: false, personas: false },
    chatAvatar: null,
    chatLists: new Map(),
    chatLoads: new Map(),
    chatErrors: new Map(),
    chatEpoch: 0,
    chatBatch: 0,
    counting: false,
    limit: LIST_PAGE,
    listView: false,
    sortSize: false,
    settings: null,
    worldNames: [],
    avatars: [],
    avatarError: false,
    bgFiles: [],
    bgError: false,
    themes: [],
    presets: [],
    regexPresets: [],
    regexScope: '',
    regexRefreshing: false,
    regexRefreshError: '',
    full: new Map(),
    cardLoads: new Map(),
    scanErrors: new Set(),
    worldCounts: new Map(),
    worldLoads: new Map(),
    scanning: false,
    scanDone: 0,
    scanTotal: 0,
    items: [],
    busy: false,
};

async function loadData() {
    const epoch = S.chatEpoch;
    const [res, avatars, bgs] = await Promise.all([
        getJSON('/api/settings/get'),
        getJSON('/api/avatars/get').catch(() => null),
        getJSON('/api/backgrounds/all').catch(() => null),
    ]);
    if (epoch !== S.chatEpoch) return;
    try { S.settings = JSON.parse(res.settings); } catch { S.settings = {}; }
    S.worldNames = Array.isArray(res.world_names) ? res.world_names : [];
    S.themes = Array.isArray(res.themes) ? res.themes.filter((t) => t?.name) : [];
    S.presets = collectPresets(res);
    S.regexPresets = collectRegexPresets(res);

    S.avatarError = !Array.isArray(avatars);
    S.bgError = !Array.isArray(bgs) && !Array.isArray(bgs?.images);
    S.avatars = S.avatarError ? [] : avatars;
    const bgList = S.bgError ? [] : (Array.isArray(bgs) ? bgs : bgs.images);
    S.bgFiles = bgList.map((x) => (typeof x === 'string' ? x : (x?.filename || x?.name))).filter(Boolean);
}

function collectPresets(res) {
    const out = [];
    const pairs = [
        ['openai', '对话补全', res.openai_setting_names, res.openai_settings],
        ['textgenerationwebui', '文本补全', res.textgenerationwebui_preset_names, res.textgenerationwebui_presets],
    ];
    for (const [apiId, label, names, datas] of pairs) {
        if (!Array.isArray(names)) continue;
        names.forEach((name, i) => out.push({ apiId, label, name, data: Array.isArray(datas) ? datas[i] : null }));
    }
    const objs = [
        ['instruct', '指令模板', res.instruct],
        ['context', '上下文模板', res.context],
        ['sysprompt', '系统提示词', res.sysprompt],
        ['reasoning', '推理格式', res.reasoning],
    ];
    for (const [apiId, label, arr] of objs) {
        if (!Array.isArray(arr)) continue;
        arr.filter((x) => x?.name).forEach((x) => out.push({ apiId, label, name: x.name, data: x }));
    }
    return out;
}

const regexList = (value) => Array.isArray(value) ? value : [];
const REGEX_SCOPES = { global: '全局', character: '角色卡局部', preset: '预设内置' };

function collectRegexPresets(res) {
    const extra = [
        ['novel', 'NovelAI', res.novelai_setting_names, res.novelai_settings],
        ['kobold', 'KoboldAI', res.koboldai_setting_names, res.koboldai_settings],
    ].flatMap(([apiId, label, names, data]) =>
        regexList(names).map((name, i) => ({ apiId, label, name, data: data?.[i] })));
    return [...collectPresets(res), ...extra].flatMap((p) => {
        try {
            const data = typeof p.data === 'string' ? JSON.parse(p.data) : p.data;
            return typeof p.name === 'string' && data && typeof data === 'object'
                ? [{ ...p, data, rules: regexList(data.extensions?.regex_scripts) }] : [];
        } catch { return []; }
    });
}

function cardResources(card) {
    const ext = card?.data?.extensions || {};
    const tree = ext.tavern_helper;
    const helper = Array.isArray(tree) ? Object.fromEntries(tree.filter(e => Array.isArray(e) && e.length >= 2)) : tree;
    const count = (scripts) => regexList(scripts).reduce((n, entry) =>
        n + (entry?.type === 'folder' ? count(entry.scripts ?? entry.value) : entry && typeof entry === 'object' ? 1 : 0), 0);
    return {
        world: ext.world || '',
        rules: regexList(ext.regex_scripts),
        helperScripts: count(helper?.scripts ?? ext.TavernHelper_scripts),
    };
}

// 首屏只索引酒馆已载入的卡。缺少详情的卡留到查看、清点引用时读取。
function indexLoadedCards() {
    for (const card of C().characters) {
        if (card?.avatar && !card.shallow && card.data?.extensions) S.full.set(card.avatar, cardResources(card));
    }
}

async function readCardResources(avatar) {
    const epoch = S.chatEpoch;
    const request = S.cardLoads.get(avatar) || fetchFullCharacter(avatar);
    S.cardLoads.set(avatar, request);
    try {
        const card = await request;
        if (epoch !== S.chatEpoch) return;
        S.full.set(avatar, cardResources(card));
        S.scanErrors.delete(avatar);
    } catch {
        if (epoch === S.chatEpoch) S.scanErrors.add(avatar);
    } finally {
        if (S.cardLoads.get(avatar) === request) S.cardLoads.delete(avatar);
    }
}

async function scanCharacters(forceRead = false) {
    if (S.scanning) return;
    const epoch = S.chatEpoch;
    const chars = C().characters.filter((c) => c?.avatar && !S.full.has(c.avatar));
    if (!chars.length) return;
    S.scanning = true;
    S.scanDone = 0;
    S.scanTotal = chars.length;
    renderHeader();
    await pool(chars, 4, async (c) => {
        if (epoch !== S.chatEpoch) return;
        if (forceRead || c.shallow || !c.data?.extensions) await readCardResources(c.avatar);
        else S.full.set(c.avatar, cardResources(c));
        if (epoch !== S.chatEpoch) return;
        S.scanDone++;
        if (S.scanDone % 12 === 0) renderHeader();
    });
    if (epoch !== S.chatEpoch) return;
    S.scanning = false;
    if (['worlds', 'regex'].includes(S.tab)) renderList();
    if (root && S.tab === 'regex') renderToolbar();
    renderHeader();
}

async function fetchFullCharacter(avatar) {
    const full = await getJSON('/api/characters/get', { avatar_url: avatar });
    if (full?.avatar !== avatar || !full.data) throw new Error(`无法读取完整角色卡「${avatar}」`);
    return full;
}

function regexItems() {
    const rows = [];
    const add = (scope, owner, rules, ownerLabel = '', apiId = '') => {
        rules.forEach((rule, index) => {
            if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return;
            const signature = JSON.stringify(rule);
            rows.push({
                id: JSON.stringify([scope, apiId, owner, index, rule.id, crc32(new TextEncoder().encode(signature)), signature.length]),
                scope, apiId, owner, ownerLabel, index, rule,
                name: String(rule.scriptName || rule.name || `未命名正则 ${index + 1}`),
                meta: [REGEX_SCOPES[scope], ownerLabel].filter(Boolean).join(' · '),
                badge: rule.disabled ? '已停用' : '', locked: '',
            });
        });
    };
    add('global', '', regexList(C().extensionSettings?.regex ?? S.settings?.extension_settings?.regex));
    for (const c of C().characters || []) {
        if (!c?.avatar) continue;
        const resources = S.full.get(c.avatar) || (!c.shallow && c.data?.extensions ? cardResources(c) : null);
        if (resources) add('character', c.avatar, resources.rules, `${c.name || c.avatar}（${c.avatar}）`);
    }
    for (const p of S.regexPresets) add('preset', p.name, p.rules, `${p.name} · ${p.label}`, p.apiId);
    return rows;
}

async function scanWorldCounts() {
    if (S.counting) return;
    const epoch = S.chatEpoch;
    S.counting = true;
    const todo = S.worldNames.filter(n => !S.worldCounts.has(n));
    renderToolbar();
    await pool(todo, 2, async name => {
        if (epoch === S.chatEpoch && S.tab === 'worlds') await readWorldEntries(name, true);
    });
    if (epoch !== S.chatEpoch) return;
    S.counting = false;
    if (S.tab === 'worlds') {
        renderList();
        renderHeader();
        renderToolbar();
        const missing = todo.filter(n => !S.worldCounts.has(n)).length;
        if (missing) toast(`有 ${missing} 本未统计，可再次点击重试`);
    }
}

async function readWorldEntries(name, countOnly = false) {
    const epoch = S.chatEpoch;
    let request = S.worldLoads.get(name);
    if (!request) {
        request = getJSON('/api/worldinfo/get', { name });
        S.worldLoads.set(name, request);
    }
    try {
        const data = await request;
        if (!data || data.error || !data.entries || typeof data.entries !== 'object') throw new Error('未获得世界书条目');
        if (countOnly) {
            const count = Object.values(data.entries).filter(e => e && typeof e === 'object').length;
            if (epoch === S.chatEpoch) S.worldCounts.set(name, count);
            return count;
        }
        const entries = Object.entries(data.entries)
            .filter(([, entry]) => entry && typeof entry === 'object')
            .map(([id, entry], index) => ({ id, entry, index }))
            .sort((a, b) => {
                const order = (item) => Number.isFinite(item.entry.displayIndex) ? item.entry.displayIndex : item.index;
                return order(a) - order(b) || a.index - b.index;
            });
        if (epoch === S.chatEpoch) S.worldCounts.set(name, entries.length);
        return entries;
    } finally {
        if (S.worldLoads.get(name) === request) S.worldLoads.delete(name);
    }
}

function worldRefs(excludeAvatars = new Set()) {
    const refs = new Map();
    const add = (w, t) => {
        if (!w) return;
        if (!refs.has(w)) refs.set(w, []);
        refs.get(w).push(t);
    };
    const chars = C().characters.filter((c) => c?.avatar);
    for (const c of chars) {
        if (excludeAvatars.has(c.avatar)) continue;
        const f = S.full.get(c.avatar);
        if (f?.world) add(f.world, `角色卡「${c.name}」`);
    }
    const byStem = new Map(chars.map((c) => [fileStem(c.avatar), c]));
    for (const e of charLoreRead()) {
        const c = byStem.get(e.name);
        if (!c || excludeAvatars.has(c.avatar)) continue;
        for (const b of e.extraBooks || []) add(b, `角色卡「${c.name}」的附加世界书`);
    }
    for (const w of globalSelect()) add(w, '全局启用');
    const pu = powerUser();
    for (const [av, d] of Object.entries(pu.persona_descriptions || {})) {
        if (d?.lorebook) add(d.lorebook, `人设「${pu.personas?.[av] || av}」`);
    }
    const chatWorld = C().chatMetadata?.world_info;
    if (chatWorld) add(chatWorld, '当前聊天');
    return refs;
}

/* ---------------- 聊天记录：只读取索引，不下载正文 ---------------- */

const chatStem = name => String(name).replace(/\.jsonl$/i, '');
const chatId = (avatar, file) => JSON.stringify([avatar, file]);

function chatSize(value) {
    if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
    const match = String(value || '').trim().match(/^(\d+(?:\.\d+)?)\s*(B|Bytes?|[KMGT]i?B)$/i);
    if (!match) return null;
    const unit = match[2].toUpperCase();
    const power = ['K', 'M', 'G', 'T'].indexOf(unit[0]) + 1;
    return Number(match[1]) * (1024 ** power);
}

function chatTime(value) {
    if (value == null || value === '') return null;
    let stamp = typeof value === 'number' || /^\d{11,}$/.test(String(value)) ? Number(value) : Date.parse(String(value));
    // 酒馆旧版 send_date：2024-1-2 @03h 04m 05s 006ms。
    if (!Number.isFinite(stamp)) {
        const m = String(value).match(/^(\d{4})-(\d{1,2})-(\d{1,2})\s*@\s*(\d{1,2})h\s*(\d{1,2})m\s*(\d{1,2})s(?:\s*(\d+)ms)?/);
        if (m) stamp = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +(m[7] || 0)).getTime();
    }
    return Number.isFinite(stamp) ? stamp : null;
}

function chatTimeText(stamp) {
    return stamp == null ? '时间未提供' : new Date(stamp).toLocaleString('zh-CN', {
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    });
}

function chatSizeText(record) {
    return record.size == null ? '大小未提供' : record.size === 0 ? '0 B' : `约 ${fmtSize(record.size)}`;
}

function chatLock(record) {
    const ctx = C();
    if (ctx.groupId != null && String(ctx.groupId) !== '') return '';
    if (record.avatar !== currentCharAvatar()) return '';
    const current = ctx.chatId ?? ctx.getCurrentChatId?.() ?? ctx.characters?.[Number(ctx.characterId)]?.chat;
    if (current == null || current === '') return '无法确认当前窗口，请先切到其他角色再清理';
    return chatStem(current) === chatStem(record.file) ? '当前正在打开的聊天，请切换窗口后再删除' : '';
}

async function readCharacterChats(avatar, simple = false) {
    const data = await getJSON('/api/characters/chats', { avatar_url: avatar, ...(simple ? { simple: true } : {}) });
    if (!data || typeof data !== 'object' || data.error) throw new Error('未能读取聊天目录，可能尚未创建聊天；请刷新重试');
    const values = Array.isArray(data) ? data : Object.values(data);
    const records = new Map();
    for (const entry of values) {
        if (!entry?.file_name) throw new Error('聊天目录内容不完整，请刷新后重试');
        const file = String(entry.file_name);
        if (!/\.jsonl$/i.test(file) || /[\\/\0]/.test(file)) throw new Error('聊天文件名异常，已停止读取');
        const record = { id: chatId(avatar, file), avatar, file, size: chatSize(entry.file_size),
            time: chatTime(entry.last_mes), count: Number.isFinite(entry.chat_items) ? entry.chat_items : null };
        records.set(record.id, record);
    }
    return [...records.values()];
}

function refreshChatUI() {
    if (root && S.tab === 'chats' && !S.busy) { renderList(); renderHeader(); }
}

async function loadChatIndex(avatar, refresh = false) {
    if (S.chatLoads.has(avatar)) return S.chatLoads.get(avatar);
    if (!refresh && S.chatLists.has(avatar)) return S.chatLists.get(avatar);
    const epoch = S.chatEpoch;
    const request = (async () => {
        try {
            const records = await readCharacterChats(avatar);
            if (epoch === S.chatEpoch) { S.chatLists.set(avatar, records); S.chatErrors.delete(avatar); }
            return records;
        } catch (error) {
            if (epoch === S.chatEpoch) { S.chatLists.delete(avatar); S.chatErrors.set(avatar, error.message); }
            throw error;
        } finally {
            if (S.chatLoads.get(avatar) === request) S.chatLoads.delete(avatar);
        }
    })();
    S.chatLoads.set(avatar, request);
    return request;
}

function chatCharacters() {
    return C().characters.filter(c => c?.avatar && (!S.chatAvatar || c.avatar === S.chatAvatar));
}

async function loadChatFilter(refresh = false) {
    const chars = chatCharacters();
    const batch = ++S.chatBatch;
    const epoch = S.chatEpoch;
    const current = () => batch === S.chatBatch && epoch === S.chatEpoch && S.tab === 'chats';
    let last = Date.now();
    const pending = pool(chars, 2, async c => {
        if (!current()) return;
        try { await loadChatIndex(c.avatar, refresh); } catch { /* 错误显示在列表上方 */ }
        if (current() && Date.now() - last > 250) { refreshChatUI(); last = Date.now(); }
    });
    refreshChatUI();
    await pending;
    if (current()) refreshChatUI();
}

function showChats(avatar = null) {
    hideSheet();
    S.tab = 'chats';
    resetList();
    if (avatar !== null) S.chatAvatar = avatar;
    else if (S.chatAvatar === null) S.chatAvatar = currentCharAvatar() || C().characters.find(c => c?.avatar)?.avatar || '';
    if (S.chatAvatar && !C().characters.some(c => c?.avatar === S.chatAvatar)) S.chatAvatar = '';
    S.select = false; S.selected.clear(); S.search = '';
    renderAll();
    void loadChatFilter();
}

function chatReadStatus() {
    const chars = chatCharacters();
    const loading = chars.filter(c => S.chatLoads.has(c.avatar)).length;
    const errors = chars.filter(c => S.chatErrors.has(c.avatar));
    return `${loading ? '<div class="d-hint" role="status">正在读取聊天索引…</div>' : ''}`
        + (errors.length ? `<div class="d-chat-notice" role="status">${errors.slice(0, 3).map(c => `${esc(c.name || c.avatar)}：${esc(S.chatErrors.get(c.avatar))}`).join('<br>')}
            ${errors.length > 3 ? `<br>另有 ${errors.length - 3} 个角色读取失败` : ''}<br>读取失败的角色不计入当前数量与大小，可点“刷新记录”重试。</div>` : '');
}

/* ---------------- 各分区条目 ---------------- */

function itemsFor(tab) {
    const pu = powerUser();
    switch (tab) {
        case 'chars': {
            const cur = currentCharAvatar();
            return C().characters.filter((c) => c?.avatar).map((c) => {
                const last = Number(c.date_last_chat) || 0;
                const idle = !last || Date.now() - last > IDLE_DAYS * DAY;
                const size = (Number(c.data_size) || 0) + (Number(c.chat_size) || 0);
                return {
                    id: c.avatar, name: c.name || c.avatar,
                    thumb: `/thumbnail?type=avatar&file=${encodeURIComponent(c.avatar)}`,
                    meta: `${fmtSize(size)} · ${last ? ago(last) : '从未聊过'}`,
                    idle, size, badge: c.avatar === cur ? '当前角色' : idle ? '闲置' : '',
                    locked: c.avatar === cur ? '正在聊天中，先切到别的角色再删' : '',
                };
            });
        }
        case 'chats': {
            const records = chatCharacters().flatMap(c => (S.chatLists.get(c.avatar) || []).map(record => ({ ...record, character: c.name || c.avatar })));
            return records.map(record => {
                const locked = chatLock(record);
                const idle = record.time != null && Date.now() - record.time > IDLE_DAYS * DAY;
                return { ...record, name: chatStem(record.file), idle, locked,
                    badge: locked ? '当前窗口' : idle ? '90 天前' : '',
                    meta: `${record.character} · ${chatTimeText(record.time)} · ${chatSizeText(record)}` };
            });
        }
        case 'worlds': {
            const refs = worldRefs();
            const incomplete = S.scanning || S.scanErrors.size > 0;
            return S.worldNames.map((n) => {
                const r = refs.get(n) || [];
                const cnt = S.worldCounts.get(n);
                let meta = r.length === 0 ? (incomplete ? '引用待核实' : '没有绑定') : r.length === 1 ? r[0] : `${r[0]} 等 ${r.length} 处`;
                if (cnt !== undefined) meta += ` · ${cnt} 条目`;
                return { id: n, name: n, meta, refs: r, idle: !incomplete && r.length === 0, badge: !incomplete && r.length === 0 ? '未绑定' : '', locked: '' };
            });
        }
        case 'personas': {
            const cur = currentPersona();
            return S.avatars.map((av) => {
                const d = pu.persona_descriptions?.[av] || {};
                const conn = Array.isArray(d.connections) ? d.connections.length : 0;
                const isDef = pu.default_persona === av;
                const used = isDef || conn > 0 || av === cur;
                return {
                    id: av, name: pu.personas?.[av] || av,
                    thumb: `/thumbnail?type=persona&file=${encodeURIComponent(av)}`,
                    meta: isDef ? '默认人设' : conn ? `关联 ${conn} 个角色` : '没有关联角色',
                    idle: !used, badge: av === cur ? '正在使用' : (!used ? '闲置' : ''),
                    locked: av === cur ? '正在使用中，先切到别的人设再删' : '',
                };
            });
        }
        case 'bgs': {
            const cur = currentBg();
            return S.bgFiles.map((f) => ({
                id: f, name: fileStem(f),
                thumb: `/thumbnail?type=bg&file=${encodeURIComponent(f)}`,
                meta: f, idle: f !== cur, badge: f === cur ? '正在使用' : '',
                locked: f === cur ? '正在使用中，先换一张背景再删' : '',
            }));
        }
        case 'themes': {
            return S.themes.map((t) => ({
                id: t.name, name: t.name,
                meta: t.name === pu.theme ? '当前主题 · 删除前会切换' : '美化主题',
                idle: t.name !== pu.theme, badge: t.name === pu.theme ? '正在使用' : '',
                locked: '',
            }));
        }
        case 'regex': {
            return regexItems().filter(r => !S.regexScope || r.scope === S.regexScope);
        }
        case 'presets': {
            return S.presets.map((p) => {
                const cur = presetCurrent(p.apiId) === p.name;
                return {
                    id: `${p.apiId}::${p.name}`, name: p.name, meta: p.label,
                    idle: !cur, badge: cur ? '正在使用' : '',
                    locked: cur ? '正在使用中，先换一个再删' : '',
                };
            });
        }
    }
    return [];
}

function visibleItems() {
    let items = itemsFor(S.tab);
    const q = S.search.trim().toLowerCase();
    if (q) items = items.filter((x) => x.name.toLowerCase().includes(q) || String(x.meta).toLowerCase().includes(q));
    if (S.onlyIdle[S.tab]) items = items.filter((x) => x.idle);
    if (['chars', 'chats'].includes(S.tab) && S.sortSize) items.sort((a, b) => (b.size ?? -1) - (a.size ?? -1));
    else if (S.tab === 'chats') items.sort((a, b) => (a.time ?? Infinity) - (b.time ?? Infinity) || a.id.localeCompare(b.id));
    return items;
}

/* ---------------- ZIP（仅存储，不压缩） ---------------- */

const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
        t[n] = c >>> 0;
    }
    return t;
})();

function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
}

class Zip {
    constructor() { this.files = []; this.size = 0; this.names = new Set(); }
    add(name, data) {
        const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
        let n = name, i = 1;
        while (this.names.has(n)) n = name.replace(/(\.[^./]+)?$/, `_${i++}$1`);
        this.names.add(n);
        this.files.push({ name: n, bytes });
        this.size += bytes.length;
    }
    build() {
        const enc = new TextEncoder();
        const d = new Date();
        const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
        const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
        const parts = [], central = [];
        let offset = 0;
        for (const f of this.files) {
            const nb = enc.encode(f.name), crc = crc32(f.bytes), sz = f.bytes.length;
            const h = new DataView(new ArrayBuffer(30));
            h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true);
            h.setUint16(8, 0, true); h.setUint16(10, time, true); h.setUint16(12, date, true);
            h.setUint32(14, crc, true); h.setUint32(18, sz, true); h.setUint32(22, sz, true);
            h.setUint16(26, nb.length, true); h.setUint16(28, 0, true);
            parts.push(h.buffer, nb, f.bytes);
            const c = new DataView(new ArrayBuffer(46));
            c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true);
            c.setUint16(8, 0x0800, true); c.setUint16(10, 0, true); c.setUint16(12, time, true);
            c.setUint16(14, date, true); c.setUint32(16, crc, true); c.setUint32(20, sz, true);
            c.setUint32(24, sz, true); c.setUint16(28, nb.length, true);
            c.setUint32(42, offset, true);
            central.push(c.buffer, nb);
            offset += 30 + nb.length + sz;
        }
        const cd = central.reduce((a, b) => a + b.byteLength, 0);
        const e = new DataView(new ArrayBuffer(22));
        e.setUint32(0, 0x06054b50, true); e.setUint16(8, this.files.length, true);
        e.setUint16(10, this.files.length, true); e.setUint32(12, cd, true); e.setUint32(16, offset, true);
        return new Blob([...parts, ...central, e.buffer], { type: 'application/zip' });
    }
}

class Backup {
    constructor() { this.zips = [new Zip()]; }
    add(name, data) {
        const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
        let z = this.zips[this.zips.length - 1];
        if (z.files.length && z.size + bytes.length > ZIP_PART_LIMIT) {
            z = new Zip();
            this.zips.push(z);
        }
        z.add(name, bytes);
    }
    async download() {
        const d = new Date();
        const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
        for (let i = 0; i < this.zips.length; i++) {
            const z = this.zips[i];
            z.add('说明.txt', '拂尘备份\n\n角色卡是 png，世界书、主题、预设是 json，聊天记录是 jsonl。\n想找回时，用酒馆自带的导入功能导入对应文件即可。\n背景图和人设头像直接重新上传。\n');
            const suffix = this.zips.length > 1 ? `-${i + 1}of${this.zips.length}` : '';
            const url = URL.createObjectURL(z.build());
            const a = document.createElement('a');
            a.href = url;
            a.download = `拂尘备份-${stamp}${suffix}.zip`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 60000);
            await new Promise((r) => setTimeout(r, 800));
        }
    }
}

/* ---------------- 删除计划 ---------------- */

async function planFor(tab, ids) {
    switch (tab) {
        case 'chars': return planChars(ids);
        case 'chats': return planChats(ids);
        case 'worlds': return planWorlds(ids);
        case 'personas': return planPersonas(ids);
        case 'bgs': return planBgs(ids);
        case 'themes': return planThemes(ids);
        case 'regex': return planRegex(ids);
        case 'presets': return planPresets(ids);
    }
}

function nameList(names, unit) {
    if (names.length === 1) return `「${names[0]}」`;
    return ` ${names.length} ${unit}`;
}

const sameRules = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const regexChanged = () => new Error('正则或所属资源已变更，请刷新正则列表后重新选择。');
const settingsSave = () => {
    const save = internals.script?.saveSettings;
    if (typeof save !== 'function') throw new Error('酒馆设置未就绪，无法安全保存。请刷新后重试。');
    return save;
};

function updateCardRules(card, rules) {
    S.full.set(card.avatar, cardResources(card));
    const ctx = C();
    const index = ctx.characters.findIndex(c => c?.avatar === card.avatar);
    const live = ctx.characters[index];
    if (!live) return;
    if (live.data?.extensions) live.data.extensions.regex_scripts = rules;
    const active = Number(ctx.characterId) === index;
    const editor = active ? document.getElementById('character_json_data') : null;
    const patchJson = (raw) => {
        const parsed = JSON.parse(raw);
        if (!parsed.data?.extensions) return card.json_data;
        parsed.data.extensions.regex_scripts = rules;
        return JSON.stringify(parsed);
    };
    if (card.json_data || live.json_data) {
        try { live.json_data = patchJson(live.json_data || card.json_data); }
        catch { live.json_data = card.json_data; }
    }
    if (editor) {
        try { editor.value = patchJson(editor.value || live.json_data) || editor.value; }
        catch { /* Preserve an unparseable draft. */ }
    }
}

async function refreshRegex() {
    if (S.regexRefreshing || S.scanning || S.busy) return;
    const epoch = S.chatEpoch;
    S.regexRefreshing = true;
    S.regexRefreshError = '';
    S.selected.clear();
    if (root && S.tab === 'regex') renderAll();
    try {
        await loadData();
        if (epoch !== S.chatEpoch) return;
        S.full.clear();
        S.scanErrors.clear();
        await scanCharacters(true);
    } catch (e) {
        if (epoch === S.chatEpoch) S.regexRefreshError = e.message;
    } finally {
        if (epoch === S.chatEpoch) {
            S.regexRefreshing = false;
            if (root && S.tab === 'regex') renderAll();
        }
    }
}

function regexReadStatus() {
    if (S.regexRefreshError) return `<div class="d-hint">刷新失败：${esc(S.regexRefreshError)}</div>`;
    if (S.scanning || S.regexRefreshing) return '<div class="d-hint">正在读取正则及角色卡，列表还未齐全…</div>';
    const failed = (C().characters || []).filter(c => S.scanErrors.has(c?.avatar));
    return failed.length ? `<div class="d-hint">有 ${failed.length} 张角色卡未能读取，点「刷新正则」重试。</div>` : '';
}

// Preserve unrelated edits to the active settings. Imported rules can share an ID across owners.
function withoutMatchingRules(rules, removed) {
    const next = [...rules];
    for (const rule of removed) {
        const matches = next.map((r, i) => sameRules(r, rule) ? i : -1).filter(i => i >= 0);
        const byId = rule.id ? next.map((r, i) => r?.id === rule.id ? i : -1).filter(i => i >= 0) : [];
        if (matches.length === 1) next.splice(matches[0], 1);
        else if (!matches.length && byId.length === 1) next.splice(byId[0], 1);
    }
    return next;
}

async function planRegex(ids) {
    const byId = new Map(regexItems().map(r => [r.id, r]));
    const rows = [...new Set(ids)].map(id => byId.get(id));
    if (!rows.length || rows.some(r => !r)) throw regexChanged();
    const groups = new Map();
    for (const r of rows) {
        const key = JSON.stringify([r.scope, r.apiId, r.owner]);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(r);
    }
    return {
        title: `删除${nameList(rows.map(r => r.name), '条正则')}？`,
        gone: rows.map(r => ({ label: r.name, meta: r.meta })),
        kept: [], size: 0,
        note: '只删除所选正则，保留角色卡、聊天记录、预设及其他同名规则。已经写进聊天正文的改变不会撤销。',
        backup: async (bk) => {
            rows.forEach((r, i) => bk.add(`正则/${REGEX_SCOPES[r.scope]}/${i + 1}-${safeName(r.name)}.json`, JSON.stringify(r.rule, null, 4)));
        },
        run: async (step) => {
            for (const group of groups.values()) {
                const [first] = group;
                const { scope, owner, apiId } = first;
                const ext = C().extensionSettings;
                const current = scope === 'global' ? regexList(ext?.regex)
                    : scope === 'character' ? cardResources(await fetchFullCharacter(owner)).rules : null;
                const data = scope === 'preset' ? await getJSON('/api/settings/get') : null;
                const preset = data && collectRegexPresets(data).find(p => p.apiId === apiId && p.name === owner);
                const rules = current ?? preset?.rules;
                if (!rules || group.some(r => !sameRules(r.rule, rules[r.index]))) throw regexChanged();
                const indexes = new Set(group.map(r => r.index));
                const next = rules.filter((_, i) => !indexes.has(i));
                step(`正在删除 ${group.length} 条${REGEX_SCOPES[scope]}正则…`);
                if (scope === 'global') {
                    const save = settingsSave();
                    const previous = ext.regex;
                    ext.regex = next;
                    try {
                        await save();
                        const saved = JSON.parse((await getJSON('/api/settings/get')).settings);
                        if (!sameRules(saved?.extension_settings?.regex, next)) throw new Error('未能确认全局正则已保存，请刷新后重试。');
                    } catch (e) {
                        if (ext.regex === next) ext.regex = previous;
                        throw e;
                    }
                } else if (scope === 'character') {
                    const response = await post('/api/characters/merge-attributes', {
                        avatar: owner, data: { extensions: { regex_scripts: next } },
                    });
                    if (!response.ok) throw new Error(`角色卡「${owner}」正则保存失败（HTTP ${response.status}）`);
                    const saved = await fetchFullCharacter(owner);
                    const actual = cardResources(saved).rules;
                    updateCardRules(saved, actual);
                    if (!sameRules(actual, next)) throw new Error(`未能确认角色卡「${owner}」的正则已保存。`);
                } else {
                    const manager = (C().getPresetManager || internals.presets?.getPresetManager)?.(apiId);
                    const isActive = manager?.getSelectedPresetName() === owner;
                    const liveExtensions = isActive ? manager.getPresetList().settings?.extensions : null;
                    const liveRules = liveExtensions?.regex_scripts;
                    const liveNext = Array.isArray(liveRules)
                        ? sameRules(liveRules, rules) ? next : withoutMatchingRules(liveRules, group.map(r => r.rule)) : null;
                    const save = liveNext && !sameRules(liveNext, liveRules) ? settingsSave() : null;
                    const payload = { ...preset.data, extensions: { ...preset.data.extensions, regex_scripts: next } };
                    // The host sanitizes names before writing; block names that could address a different file.
                    if (safeName(owner) !== owner || /[\x00-\x1f\x80-\x9f]/.test(owner)
                        || !owner.trim() || /[. ]$/.test(owner)
                        || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(owner)
                        || new TextEncoder().encode(owner + '.json').length > 255) {
                        throw new Error(`预设「${owner}」的文件名无法安全保存，请先在酒馆重命名。`);
                    }
                    const result = await getJSON('/api/presets/save', { name: owner, apiId, preset: payload });
                    if (result?.name !== owner) throw new Error(`未能确认预设「${owner}」已保存。`);
                    const savedData = await getJSON('/api/settings/get');
                    S.regexPresets = collectRegexPresets(savedData);
                    if (!sameRules(S.regexPresets.find(p => p.name === owner && p.apiId === apiId)?.rules, next)) {
                        throw new Error(`未能确认预设「${owner}」的正则已保存。`);
                    }
                    const cached = manager?.getCompletionPresetByName(owner);
                    if (save) {
                        if (manager.getSelectedPresetName() !== owner || liveExtensions.regex_scripts !== liveRules) throw regexChanged();
                        liveExtensions.regex_scripts = liveNext;
                        await save();
                        const saved = JSON.parse((await getJSON('/api/settings/get')).settings);
                        const settingsKey = { openai: 'oai_settings', textgenerationwebui: 'textgenerationwebui_settings', novel: 'nai_settings', kobold: 'kai_settings' }[apiId];
                        if (settingsKey && !sameRules(saved?.[settingsKey]?.extensions?.regex_scripts, liveNext)) {
                            throw new Error(`预设文件已更新，但未能确认当前生效的正则已保存。请刷新并重新选用「${owner}」。`);
                        }
                    }
                    if (cached?.extensions && (cached.extensions !== liveExtensions || !save)) cached.extensions.regex_scripts = next;
                }
            }
        },
        verify: async () => { await loadData(); return []; }, // Each write is verified above against its owner.
    };
}

async function backupWorld(bk, name) {
    const data = await getJSON('/api/worldinfo/get', { name });
    if (!data?.entries || typeof data.entries !== 'object' || data.error) throw new Error(`无法备份世界书「${name}」`);
    bk.add(`世界书/${safeName(name)}.json`, JSON.stringify(data, null, 4));
}

async function backupChat(bk, record) {
    const data = await getJSON('/api/chats/export', { avatar_url: record.avatar, file: record.file,
        is_group: false, format: 'jsonl', exportfilename: record.file });
    if (typeof data?.result !== 'string' || !data.result.trim()) throw new Error('未获得完整聊天备份，已停止删除');
    bk.add(`聊天记录/${safeName(record.avatar)}/${safeName(record.file)}`, data.result);
}

async function planChats(ids, backupOnly = false) {
    const cached = new Map(itemsFor('chats').map(r => [r.id, r]));
    const selected = [...new Set(ids)].map(id => cached.get(id));
    if (!selected.length || selected.some(r => !r)) throw new Error('聊天列表已改变，请刷新后重新选择');
    const avatars = [...new Set(selected.map(r => r.avatar))];
    const latest = new Map();
    for (const avatar of avatars) for (const r of await readCharacterChats(avatar)) latest.set(r.id, r);
    for (const record of selected) {
        if (!latest.has(record.id)) throw new Error('所选聊天已不存在，请刷新后重新选择');
        const locked = chatLock(record);
        if (locked && !backupOnly) throw new Error(locked);
    }
    const records = selected.map(r => ({ ...r, ...latest.get(r.id) }));
    const knownSize = records.reduce((n, r) => n + (r.size || 0), 0);
    return {
        title: `删除 ${records.length} 个聊天记录？`, size: knownSize, sizeUnknown: records.some(r => r.size == null),
        gone: records.map(r => ({ label: `「${r.character}」· ${chatStem(r.file)}`, meta: `${chatTimeText(r.time)} · ${chatSizeText(r)}` })),
        kept: [{ label: '角色卡与世界书', reason: '只清理选中的聊天文件' }],
        note: '聊天内的结绳注入记忆、事件脉络、压缩备份会随聊天一起删除。世界书模式的总结、导出的世界书备份会保留。图片、音频和酒馆自动备份不在本次清理与空间统计范围内。',
        backup: async (bk, step) => {
            for (const record of records) {
                step(`备份「${record.character}」的聊天`);
                await backupChat(bk, record);
            }
        },
        run: async step => {
            for (const record of records) {
                const locked = chatLock(record);
                if (locked) throw new Error(locked);
                step(`删除「${record.character}」· ${chatStem(record.file)}`);
                // 不解析响应体：旧版酒馆返回纯文本 ok，新版返回 JSON。
                await post('/api/chats/delete', { avatar_url: record.avatar, chatfile: record.file });
            }
        },
        verify: async () => {
            const fails = [];
            for (const avatar of avatars) {
                try {
                    const left = await readCharacterChats(avatar);
                    S.chatLists.set(avatar, left); S.chatErrors.delete(avatar);
                    for (const record of records.filter(r => r.avatar === avatar)) {
                        if (left.some(r => r.id === record.id)) fails.push(`${record.character} · ${record.file}`);
                    }
                } catch (error) {
                    S.chatLists.delete(avatar); S.chatErrors.set(avatar, error.message);
                    fails.push(`无法核对「${records.find(r => r.avatar === avatar).character}」的聊天目录，请刷新后确认`);
                }
            }
            const refresh = C().getCharacters || internals.script?.getCharacters;
            if (typeof refresh === 'function') {
                try { await refresh(); } catch (error) { console.warn('[Dusted] 角色卡统计刷新失败', error); }
            }
            return fails;
        },
    };
}

async function planChars(ids) {
    const byAvatar = new Map(C().characters.filter(c => c?.avatar).map(c => [c.avatar, c]));
    const chars = ids.map(id => byAvatar.get(id));
    if (!chars.length || chars.some(c => !c)) throw new Error('角色卡列表已变化，请重新选择。');
    const ex = new Set(ids);
    const refsAfter = worldRefs(ex);
    const worlds = new Set();
    const keptMap = new Map();
    const chatLists = new Map();
    let size = 0, chatCount = 0, regex = 0, helperScripts = 0, tags = 0;
    let unknownCardResources = false;
    const groups = new Set();
    const allowed = regexList(C().extensionSettings?.character_allowed_regex);
    let allowCount = 0;

    const unreadable = [];
    await pool(chars, 4, async c => {
        try { chatLists.set(c.avatar, await readCharacterChats(c.avatar, true)); }
        catch { unreadable.push(c.name || c.avatar); }
    });
    if (unreadable.length) throw new Error(`无法读取「${unreadable.join('、')}」的聊天目录，已停止删卡。请刷新后重试。`);

    for (const c of chars) {
        const f = S.full.get(c.avatar) || (!c.shallow && c.data?.extensions ? cardResources(c) : null);
        if (!f) unknownCardResources = true;
        size += (Number(c.data_size) || 0) + (Number(c.chat_size) || 0);
        chatCount += chatLists.get(c.avatar).length;
        regex += f?.rules.length || 0;
        helperScripts += f?.helperScripts || 0;
        if (allowed.includes(c.avatar)) allowCount++;
        for (const b of [f?.world, ...charLoreFor(c.avatar)].filter(Boolean)) {
            if (!S.worldNames.includes(b)) continue;
            const r = refsAfter.get(b);
            if (r?.length) keptMap.set(b, `还被${r[0]}使用`);
            else if (S.scanErrors.size) keptMap.set(b, '部分角色卡读取失败，无法排除其他引用');
            else worlds.add(b);
        }
        for (const g of C().groups || []) if (g.members?.includes(c.avatar)) groups.add(g.id);
        tags += (C().tagMap?.[c.avatar] || []).length;
    }

    const gone = [{ label: '角色卡文件', meta: `${chars.length} 张` }];
    if (chars.length > 1) gone.push(...chars.map(c => ({ label: c.name || c.avatar, meta: c.avatar })));
    if (chatCount) gone.push({ label: `聊天记录 ${chatCount} 个`, meta: fmtSize(chars.reduce((a, c) => a + (Number(c.chat_size) || 0), 0)) });
    for (const w of worlds) gone.push({ label: `世界书「${w}」`, meta: '随卡导入' });
    if (regex || unknownCardResources) gone.push({ label: '卡内局部正则', meta: unknownCardResources ? '随卡删除 · 数量未能完整读取' : `${regex} 条` });
    if (helperScripts || unknownCardResources) gone.push({ label: '卡内酒馆助手脚本', meta: unknownCardResources ? '随卡删除 · 数量未能完整读取' : `${helperScripts} 个` });
    if (allowCount) gone.push({ label: '正则授权记录', meta: `${allowCount} 条` });
    if (tags) gone.push({ label: '标签关联', meta: `${tags} 个` });
    if (groups.size) gone.push({ label: '从群聊中移出', meta: `${groups.size} 个群` });
    gone.push({ label: '缩略图缓存', meta: '' });

    const kept = [...keptMap].map(([w, reason]) => ({ label: `世界书「${w}」`, reason }));

    return {
        title: `删除${nameList(chars.map((c) => c.name), '张角色卡')}？`,
        gone, kept, size,
        note: '卡内局部正则和卡内酒馆助手脚本随卡文件一起移除；全局正则、预设正则和独立脚本库保留。',
        backup: async (bk, step) => {
            for (const c of chars) {
                step(`备份「${c.name}」`);
                bk.add(`角色卡/${c.avatar}`, await fetchBytes(`/characters/${encodeURIComponent(c.avatar)}`));
                for (const ch of chatLists.get(c.avatar)) await backupChat(bk, ch);
            }
            for (const w of worlds) {
                await backupWorld(bk, w);
            }
        },
        run: async (step) => {
            if (chars.some(c => c.avatar === currentCharAvatar())) throw new Error('有选中的角色卡正在使用，请切换角色后重新确认。');
            let allDeleted = true;
            for (const c of chars) {
                if (c.avatar === currentCharAvatar()) throw new Error('有选中的角色卡正在使用，请切换角色后重新确认。');
                step(`删除「${c.name}」`);
                const r = await post('/api/characters/delete', { avatar_url: c.avatar, delete_chats: true });
                if (!r.ok) { allDeleted = false; continue; }
                await cleanupCharRefs(c.avatar);
                S.full.delete(c.avatar);
                S.chatLists.delete(c.avatar);
            }
            for (const w of allDeleted ? worlds : []) {
                step(`删除世界书「${w}」`);
                await deleteWorld(w);
            }
            C().saveSettingsDebounced();
            const refresh = C().getCharacters || internals.script?.getCharacters;
            if (typeof refresh === 'function') await refresh();
        },
        verify: async () => {
            const fails = [];
            const all = await getJSON('/api/characters/all');
            if (!Array.isArray(all)) throw new Error('无法核对剩余角色卡，请刷新后查看。');
            const left = new Set(all.map((x) => x.avatar));
            for (const c of chars) if (left.has(c.avatar)) fails.push(`角色卡「${c.name}」`);
            await loadData();
            for (const w of worlds) if (S.worldNames.includes(w)) fails.push(`世界书「${w}」`);
            return fails;
        },
    };
}

async function cleanupCharRefs(avatar) {
    const ctx = C();
    if (ctx.tagMap && avatar in ctx.tagMap) delete ctx.tagMap[avatar];
    const es = ctx.extensionSettings;
    if (Array.isArray(es?.character_allowed_regex)) {
        es.character_allowed_regex = es.character_allowed_regex.filter((x) => x !== avatar);
    }
    // Helper 4.x uses card avatars; older installs may have stored the filename stem.
    const withoutCard = (list) => Array.isArray(list)
        ? list.filter(x => x !== avatar && x !== fileStem(avatar)) : list;
    const helper = es?.tavern_helper?.script;
    if (Array.isArray(helper?.enabled?.characters)) helper.enabled.characters = withoutCard(helper.enabled.characters);
    if (Array.isArray(helper?.popuped?.characters)) helper.popuped.characters = withoutCard(helper.popuped.characters);
    const legacy = es?.TavernHelper?.script;
    if (Array.isArray(legacy?.characters_with_scripts)) legacy.characters_with_scripts = withoutCard(legacy.characters_with_scripts);
    const lore = charLoreArr();
    if (lore) {
        const i = lore.findIndex((e) => e.name === fileStem(avatar));
        if (i >= 0) lore.splice(i, 1);
    }
    for (const d of Object.values(powerUser().persona_descriptions || {})) {
        if (Array.isArray(d?.connections)) d.connections = d.connections.filter((x) => !(x?.type === 'character' && x?.id === avatar));
    }
    for (const g of ctx.groups || []) {
        if (!g.members?.includes(avatar)) continue;
        const updated = {
            ...g,
            members: g.members.filter((m) => m !== avatar),
            disabled_members: (g.disabled_members || []).filter((m) => m !== avatar),
        };
        const r = await post('/api/groups/edit', updated);
        if (r.ok) { g.members = updated.members; g.disabled_members = updated.disabled_members; }
    }
}

async function deleteWorld(name) {
    let ok = false;
    if (typeof internals.wi?.deleteWorldInfo === 'function') {
        try { ok = await internals.wi.deleteWorldInfo(name); } catch { ok = false; }
    }
    if (!ok) {
        const r = await post('/api/worldinfo/delete', { name });
        ok = r.ok;
    }
    if (!ok) return false;
    const sel = internals.wi?.selected_world_info;
    if (Array.isArray(sel)) {
        const i = sel.indexOf(name);
        if (i >= 0) sel.splice(i, 1);
    }
    const lore = charLoreArr();
    if (lore) for (const e of lore) if (Array.isArray(e.extraBooks)) e.extraBooks = e.extraBooks.filter((b) => b !== name);
    for (const d of Object.values(powerUser().persona_descriptions || {})) if (d?.lorebook === name) d.lorebook = '';
    S.worldCounts.delete(name);
    return ok;
}

async function planWorlds(ids) {
    const refs = worldRefs();
    const gone = ids.map((n) => {
        const r = refs.get(n) || [];
        return { label: `世界书「${n}」`, meta: r.length ? `${r[0]}会失去它` : `${S.worldCounts.get(n) ?? '?'} 条目`, warn: r.length > 0 };
    });
    return {
        title: `删除${nameList(ids, '本世界书')}？`,
        gone, kept: [], size: 0,
        note: S.scanErrors.size ? '部分角色卡读取失败，可能还有其他引用，请核实后再删除。' : '',
        backup: async (bk, step) => {
            for (const n of ids) {
                step(`备份「${n}」`);
                await backupWorld(bk, n);
            }
        },
        run: async (step) => {
            for (const n of ids) { step(`删除「${n}」`); await deleteWorld(n); }
            C().saveSettingsDebounced();
        },
        verify: async () => {
            await loadData();
            return ids.filter((n) => S.worldNames.includes(n)).map((n) => `世界书「${n}」`);
        },
    };
}

async function planPersonas(ids) {
    const pu = powerUser();
    const names = ids.map((av) => pu.personas?.[av] || av);
    let size = 0;
    await pool(ids, 4, async (av) => { const bytes = await headSize(`/User%20Avatars/${encodeURIComponent(av)}`); size += bytes; });
    return {
        title: `删除${nameList(names, '个人设')}？`,
        gone: [
            { label: '人设头像', meta: `${ids.length} 个` },
            { label: '人设描述和角色关联', meta: '' },
        ],
        kept: [], size,
        backup: async (bk, step) => {
            const desc = {};
            for (const av of ids) {
                step(`备份「${pu.personas?.[av] || av}」`);
                bk.add(`人设/${av}`, await fetchBytes(`/User%20Avatars/${encodeURIComponent(av)}`));
                desc[av] = { name: pu.personas?.[av], ...(pu.persona_descriptions?.[av] || {}) };
            }
            bk.add('人设/人设描述.json', JSON.stringify(desc, null, 4));
        },
        run: async (step) => {
            for (const av of ids) {
                step(`删除「${pu.personas?.[av] || av}」`);
                if (av === currentPersona()) throw new Error('人设已切换，请重新确认。');
                const r = await post('/api/avatars/delete', { avatar: av });
                if (!r.ok) continue;
                if (pu.personas) delete pu.personas[av];
                if (pu.persona_descriptions) delete pu.persona_descriptions[av];
                if (pu.default_persona === av) pu.default_persona = null;
            }
            C().saveSettingsDebounced();
        },
        verify: async () => {
            await loadData();
            if (S.avatarError) throw new Error('无法核对人设列表，请重新打开拂尘。');
            return ids.filter((av) => S.avatars.includes(av)).map((av) => `人设「${pu.personas?.[av] || av}」`);
        },
    };
}

async function planBgs(ids) {
    let size = 0;
    await pool(ids, 4, async (f) => { const bytes = await headSize(`/backgrounds/${encodeURIComponent(f)}`); size += bytes; });
    return {
        title: `删除${nameList(ids.map(fileStem), '张背景图')}？`,
        gone: [{ label: '背景图文件', meta: `${ids.length} 张 · ${fmtSize(size)}` }, { label: '缩略图缓存', meta: '' }],
        kept: [], size,
        note: '锁定在某个聊天里的背景检测不到，删掉后那个聊天会变回默认背景。',
        backup: async (bk, step) => {
            for (const f of ids) {
                step(`备份「${f}」`);
                bk.add(`背景图/${f}`, await fetchBytes(`/backgrounds/${encodeURIComponent(f)}`));
            }
        },
        run: async (step) => {
            for (const f of ids) {
                if (f === currentBg()) throw new Error('背景已切换，请重新确认。');
                step(`删除「${f}」`);
                await post('/api/backgrounds/delete', { bg: f });
            }
        },
        verify: async () => {
            await loadData();
            if (S.bgError) throw new Error('无法核对背景列表，请重新打开拂尘。');
            return ids.filter((f) => S.bgFiles.includes(f)).map((f) => `背景图「${f}」`);
        },
    };
}

async function readSavedPowerUser() {
    const data = await getJSON('/api/settings/get');
    return JSON.parse(data.settings)?.power_user;
}

async function leaveCurrentTheme(ids, step) {
    const pu = C().powerUserSettings;
    const save = internals.script?.saveSettings;
    if (!pu || typeof save !== 'function') throw new Error('酒馆的主题设置未就绪，无法安全切换。请刷新后重试。');

    step('正在切换到安全外观并保存设置…');
    const select = document.getElementById('themes');
    const canUseDefault = !ids.includes('Dark Lite')
        && S.themes.some(t => t.name === 'Dark Lite' && !String(t.custom_css ?? '').trim() && !t.waifuMode)
        && select && [...select.options].some(option => option.value === 'Dark Lite');
    // Use the normal theme switch even if the settings panel is hidden by CSS.
    if (canUseDefault) $(select).val('Dark Lite').trigger('change');
    const fallback = canUseDefault && pu.theme === 'Dark Lite' ? 'Dark Lite' : '';
    pu.theme = fallback;
    pu.custom_css = '';
    pu.waifuMode = false;
    if (select) select.value = fallback;
    const editor = document.getElementById('customCSS');
    if (editor) editor.value = '';
    const style = document.getElementById('custom-style');
    if (style) style.textContent = '';
    const waifu = document.getElementById('waifuMode');
    if (waifu) waifu.checked = false;
    document.body.classList.remove('waifuMode');

    await save();
    // SillyTavern can defer the save or report a failure internally without rejecting.
    const saved = await readSavedPowerUser();
    if (!saved || saved.theme !== fallback || saved.custom_css !== '' || saved.waifuMode !== false
        || pu.theme !== fallback || pu.custom_css !== '' || pu.waifuMode !== false) {
        throw new Error('没有确认安全外观已保存，未发送删除请求。请刷新后重试。');
    }
}

async function planThemes(ids) {
    const confirmedActive = ids.includes(powerUser().theme) ? powerUser().theme : null;
    return {
        title: `删除${nameList(ids, '个主题')}？`,
        gone: ids.map((n) => ({ label: `主题「${n}」`, meta: n === confirmedActive ? '当前主题' : '' })),
        kept: [], size: 0,
        note: confirmedActive ? '会先停用当前美化和自定义 CSS，切到 Dark Lite（可用时）或无自定义 CSS 的外观。确认保存成功后才删除主题。' : '',
        backup: async (bk) => {
            for (const n of ids) {
                const t = S.themes.find((x) => x.name === n);
                if (t) bk.add(`主题/${safeName(n)}.json`, JSON.stringify(t, null, 4));
                const pu = powerUser();
                if (t && n === confirmedActive && pu.theme === n && (pu.custom_css ?? '') !== (t.custom_css ?? '')) {
                    const name = `${n}（删除前的当前外观）`;
                    bk.add(`当前外观/${safeName(name)}.json`, JSON.stringify({ ...t, name, custom_css: pu.custom_css, waifuMode: pu.waifuMode }, null, 4));
                }
            }
        },
        run: async (step) => {
            const active = powerUser().theme;
            if (ids.includes(active)) {
                if (active !== confirmedActive) throw new Error('当前主题已变更，请重新确认要删除的主题。');
                await leaveCurrentTheme(ids, step);
            } else if (ids.includes((await readSavedPowerUser())?.theme)) {
                // A failed save or a second tab can leave the server on a theme that looks inactive here.
                throw new Error('酒馆保存的设置仍在使用选中的主题。请刷新页面后重新确认。');
            }
            for (const n of ids) {
                if (powerUser().theme === n) throw new Error('当前主题已变更，请重新确认要删除的主题。');
                step(`删除「${n}」`);
                await post('/api/themes/delete', { name: n });
            }
        },
        verify: async () => {
            await loadData();
            return ids.filter((n) => S.themes.some((t) => t.name === n)).map((n) => `主题「${n}」`);
        },
    };
}

async function planPresets(ids) {
    const list = ids.map((id) => S.presets.find((p) => `${p.apiId}::${p.name}` === id)).filter(Boolean);
    return {
        title: `删除${nameList(list.map((p) => p.name), '个预设')}？`,
        gone: list.map((p) => ({ label: `「${p.name}」`, meta: p.label })),
        kept: [], size: 0,
        backup: async (bk) => {
            for (const p of list) {
                let data = p.data;
                if (data == null) throw new Error(`无法备份预设「${p.name}」`);
                if (typeof data === 'string') { try { data = JSON.parse(data); } catch { /* 原样保存 */ } }
                bk.add(`预设/${p.label}/${safeName(p.name)}.json`, typeof data === 'string' ? data : JSON.stringify(data, null, 4));
            }
        },
        run: async (step) => {
            for (const p of list) {
                if (p.name === presetCurrent(p.apiId)) throw new Error('预设已切换，请重新确认。');
                step(`删除「${p.name}」`);
                await post('/api/presets/delete', { name: p.name, apiId: p.apiId });
            }
        },
        verify: async () => {
            await loadData();
            return list.filter((p) => S.presets.some((x) => x.apiId === p.apiId && x.name === p.name)).map((p) => `预设「${p.name}」`);
        },
    };
}

/* ---------------- 界面 ---------------- */

let root = null;
let pausedThemeSheet = null;
const $d = (sel) => root.querySelector(sel);

const ICON = {
    close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    sun: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
    moon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>',
    search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l5 5L19 7"/></svg>',
    minus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.4" stroke-linecap="round"><path d="M6 12h12"/></svg>',
    lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="11" width="12" height="9" rx="1.5"/><path d="M9 11V8a3 3 0 0 1 6 0v3"/></svg>',
    book: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5a2 2 0 0 1 2-2h12v16H6a2 2 0 0 0-2 2z"/><path d="M4 19V5"/></svg>',
    brush: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v7"/><path d="M8 10h8l1 11H7z"/></svg>',
};

function resolvedMode() {
    const m = localStorage.getItem(LS_MODE);
    if (m === 'day' || m === 'night') return m;
    return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'day' : 'night';
}

function applyMode() { if (root) root.dataset.mode = resolvedMode(); }

function toast(msg) {
    const t = document.createElement('div');
    t.className = 'd-toast';
    t.textContent = msg;
    root.appendChild(t);
    force(t, { 'z-index': '2147483002', 'pointer-events': 'none' });
    setTimeout(() => t.remove(), 2200);
}


/* 有些美化主题会用 !important 改掉所有 div 的定位和背景，这里用行内 !important 顶回去 */
function force(el, props) {
    if (!el) return;
    for (const [k, v] of Object.entries(props)) el.style.setProperty(k, v, 'important');
}

function hardenLayout() {
    force(root, {
        position: 'fixed', top: '0', left: '0', right: '0', bottom: '0',
        width: '100vw', height: '100vh', margin: '0', padding: '0',
        'z-index': '2147483000', display: 'block', background: 'var(--d-bg)',
        opacity: '1', visibility: 'visible', transform: 'none', filter: 'none',
        'backdrop-filter': 'none', overflow: 'hidden', 'max-width': 'none', 'max-height': 'none',
    });
    root.style.setProperty('height', '100dvh', 'important');
    force($d('.d-panel'), {
        display: 'flex', 'flex-direction': 'column', height: '100%', width: '100%',
        position: 'relative', 'z-index': '0', background: 'var(--d-bg)', overflow: 'hidden',
    });
    force($d('.d-list'), { flex: '1 1 auto', 'min-height': '0', 'overflow-y': 'auto' });
    for (const sel of ['.d-header', '.d-toolbar', '.d-bar']) force($d(sel), { flex: '0 0 auto' });

    setSheetVisible(false);
}

async function openPanel() {
    if (root) return;
    const epoch = ++S.chatEpoch;
    S.full.clear(); S.cardLoads.clear(); S.scanErrors.clear(); S.worldCounts.clear(); S.worldLoads.clear();
    S.scanning = S.counting = S.regexRefreshing = false;
    S.regexRefreshError = S.search = '';
    S.items = [];
    S.limit = LIST_PAGE;
    S.listView = localStorage.getItem(LS_VIEW) === 'list';
    S.chatLists.clear(); S.chatLoads.clear(); S.chatErrors.clear();
    root = document.createElement('div');
    root.id = 'dusted-root';
    root.innerHTML = `
        <div class="d-panel">
            <div class="d-header"></div>
            <div class="d-tabs" role="tablist"></div>
            <div class="d-toolbar"></div>
            <div class="d-list"></div>
            <div class="d-bar"></div>
        </div>
        <div class="d-sheet-wrap" hidden><div class="d-sheet"></div></div>`;
    document.body.appendChild(root);
    hardenLayout();
    applyMode();
    bindList();
    $d('.d-list').innerHTML = '<div class="d-empty">正在读取酒馆数据…</div>';
    renderHeader();
    $d('[data-act="enter-select"]').disabled = true;
    try {
        await loadData();
        if (epoch !== S.chatEpoch) return;
    } catch (e) {
        if (epoch !== S.chatEpoch) return;
        $d('.d-list').innerHTML = `<div class="d-empty">读取失败：${esc(e.message)}</div>`;
        return;
    }
    indexLoadedCards();
    if (['worlds', 'regex'].includes(S.tab)) void scanCharacters();
    if (S.tab === 'chats') showChats();
    else renderAll();
}

async function openThemeRecovery() {
    if (location.hash !== THEME_RECOVERY_HASH || S.busy) return;
    const url = new URL(location.href);
    url.hash = '';
    history.replaceState(history.state, '', url);
    // Pause only the stock custom CSS sheet while the recovery panel is open.
    // Closing without deleting must leave the user's theme and saved settings intact.
    const sheet = document.getElementById('custom-style')?.sheet;
    if (!pausedThemeSheet && sheet && !sheet.disabled) {
        sheet.disabled = true;
        pausedThemeSheet = sheet;
    }
    S.tab = 'themes';
    S.search = '';
    S.select = false;
    S.selected.clear();
    if (root) {
        hideSheet();
        renderAll();
    } else {
        await openPanel();
    }
}

function closePanel() {
    if (S.busy) return;
    S.chatEpoch++;
    S.items = [];
    S.chatLists.clear(); S.chatLoads.clear(); S.chatErrors.clear();
    S.full.clear(); S.cardLoads.clear(); S.scanErrors.clear(); S.worldCounts.clear(); S.worldLoads.clear();
    S.presets = []; S.regexPresets = []; S.themes = []; S.settings = null;
    root?.remove();
    root = null;
    if (pausedThemeSheet) {
        pausedThemeSheet.disabled = false;
        pausedThemeSheet = null;
    }
    S.select = false;
    S.selected.clear();
}

function renderAll() {
    renderTabs();
    renderToolbar();
    renderList();
    renderHeader();
}

function renderHeader() {
    if (!root) return;
    const h = $d('.d-header');
    const mode = resolvedMode();
    if (S.select) {
        h.innerHTML = `
            <button class="d-textbtn" data-act="cancel-select">取消</button>
            <div class="d-title-sm">${TABS.find(([id]) => id === S.tab)[1]}</div>
            <button class="d-textbtn d-accent-text" data-act="select-idle">${['chats', 'regex'].includes(S.tab) ? '全选可清理' : '全选闲置'}</button>`;
    } else {
        const label = TABS.find((t) => t[0] === S.tab)[1];
        const count = S.items.length;
        let sub = `${label} ${count}`;
        if (S.tab === 'chats') {
            const size = S.items.reduce((n, r) => n + (r.size || 0), 0);
            const unknown = S.items.some(r => r.size == null);
            sub += size ? ` · 约 ${fmtSize(size)}${unknown ? '（部分大小未知）' : ''}` : unknown ? ' · 大小未知' : ' · 0 B';
        }
        if (S.scanning) sub += ` · 正在清点引用 ${S.scanDone}/${S.scanTotal}`;
        h.innerHTML = `
            <div class="d-titles">
                <div class="d-title">拂尘</div>
                <div class="d-sub">${esc(sub)}</div>
            </div>
            <div class="d-head-btns">
                <button class="d-textbtn d-accent-text" data-act="enter-select">多选</button>
                <button class="d-iconbtn" data-act="mode" aria-label="切换日间/夜间">${mode === 'night' ? ICON.sun : ICON.moon}</button>
                <button class="d-iconbtn" data-act="close" aria-label="关闭">${ICON.close}</button>
            </div>`;
    }
    h.onclick = onHeaderClick;
}

function onHeaderClick(e) {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'close') closePanel();
    if (act === 'mode') {
        localStorage.setItem(LS_MODE, resolvedMode() === 'night' ? 'day' : 'night');
        applyMode();
        renderHeader();
    }
    if (act === 'enter-select' || act === 'cancel-select') {
        S.select = act === 'enter-select';
        S.selected.clear();
        $d('.d-list').classList.toggle('is-selecting', S.select);
        refreshSelection();
        renderHeader();
    }
    if (act === 'select-idle') {
        for (const it of S.items) if ((it.idle || ['chats', 'regex'].includes(S.tab)) && !it.locked) S.selected.add(it.id);
        refreshSelection();
    }
}

function renderTabs() {
    const t = $d('.d-tabs');
    t.innerHTML = TABS.map(([id, label]) =>
        `<button class="d-tab${S.tab === id ? ' is-on' : ''}" role="tab" aria-selected="${S.tab === id}" data-tab="${id}">${label}</button>`).join('');
    t.onclick = (e) => {
        const id = e.target.closest('[data-tab]')?.dataset.tab;
        if (!id || id === S.tab) return;
        if (id === 'chats') { showChats(); return; }
        S.tab = id;
        resetList();
        S.select = false;
        S.selected.clear();
        S.search = '';
        if (['worlds', 'regex'].includes(id)) void scanCharacters();
        renderAll();
    };
}

function resetList() {
    S.limit = LIST_PAGE;
    if (root) $d('.d-list').scrollTop = 0;
}

function renderToolbar() {
    const tb = $d('.d-toolbar');
    const chips = [];
    if (S.tab in S.onlyIdle) {
        const label = S.tab === 'worlds' ? '只看未绑定' : S.tab === 'chats' ? '只看 90 天前' : '只看闲置';
        chips.push(`<button class="d-chip${S.onlyIdle[S.tab] ? ' is-on' : ''}" data-chip="idle">${S.onlyIdle[S.tab] ? ICON.check : ''}${label}</button>`);
    }
    if (['chars', 'chats'].includes(S.tab)) chips.push(`<button class="d-chip${S.sortSize ? ' is-on' : ''}" data-chip="size">${S.sortSize ? ICON.check : ''}按大小</button>`);
    if (S.tab === 'worlds') chips.push(`<button class="d-chip" data-chip="count-worlds" ${S.counting ? 'disabled' : ''}>${S.counting ? '统计中…' : '统计条目'}</button>`);
    if (GRID_TABS[S.tab]) chips.push(`<button class="d-chip d-view" data-chip="view" aria-label="切换到${S.listView ? '网格' : '列表'}视图">${S.listView ? '网格' : '列表'}</button>`);
    if (S.tab === 'chats') chips.push('<button class="d-chip" data-chip="refresh-chats">刷新记录</button>');
    if (S.tab === 'regex') chips.push(`<button class="d-chip" data-chip="refresh-regex"${S.regexRefreshing || S.scanning ? ' disabled' : ''}>刷新正则</button>`);
    tb.classList.toggle('has-filter', ['chats', 'regex'].includes(S.tab));
    tb.innerHTML = `
        ${S.tab === 'chats' ? `<label class="d-chat-filter"><select aria-label="筛选角色卡"><option value="">全部角色</option>${C().characters.filter(c => c?.avatar).map(c => `<option value="${esc(c.avatar)}"${S.chatAvatar === c.avatar ? ' selected' : ''}>${esc(c.name || c.avatar)}</option>`).join('')}</select></label>` : ''}
        ${S.tab === 'regex' ? `<label class="d-chat-filter"><select aria-label="正则分类"><option value="">全部正则</option>${Object.entries(REGEX_SCOPES).map(([id, label]) => `<option value="${id}"${S.regexScope === id ? ' selected' : ''}>${label}</option>`).join('')}</select></label>` : ''}
        <div class="d-search">${ICON.search}<input type="search" aria-label="搜索" placeholder="搜索${TABS.find(([id]) => id === S.tab)[1]}" value="${esc(S.search)}">
            <button aria-label="清空搜索" data-clear ${S.search ? '' : 'hidden'}>${ICON.close}</button></div>
        ${chips.length ? `<div class="d-chips">${chips.join('')}</div>` : ''}`;
    const input = tb.querySelector('input');
    const characterSelect = tb.querySelector('.d-chat-filter select');
    if (characterSelect) characterSelect.onchange = () => {
        resetList();
        if (S.tab === 'regex') {
            S.regexScope = characterSelect.value; S.selected.clear();
            renderList(); renderHeader(); return;
        }
        S.chatAvatar = characterSelect.value; S.selected.clear();
        renderList(); renderHeader(); void loadChatFilter();
    };
    const clear = tb.querySelector('[data-clear]');
    input.oninput = () => {
        S.search = input.value;
        clear.hidden = !S.search;
        resetList(); renderList(); renderHeader();
    };
    clear.onclick = () => { input.value = ''; input.oninput(); input.focus(); };
    tb.onclick = (e) => {
        const c = e.target.closest('[data-chip]')?.dataset.chip;
        if (c === 'count-worlds') { void scanWorldCounts(); return; }
        if (c === 'view') {
            S.listView = !S.listView;
            localStorage.setItem(LS_VIEW, S.listView ? 'list' : 'grid');
        }
        if (c) resetList();
        if (c === 'idle') S.onlyIdle[S.tab] = !S.onlyIdle[S.tab];
        if (c === 'size') S.sortSize = !S.sortSize;
        if (c === 'refresh-chats') {
            S.selected.clear(); void loadChatFilter(true);
        }
        if (c === 'refresh-regex') { void refreshRegex(); return; }
        if (c) { renderToolbar(); renderList(); renderHeader(); }
    };
}

const GRID_TABS = { chars: 'd-grid-card', personas: 'd-grid-square', bgs: 'd-grid-wide' };

function renderList() {
    if (!root) return;
    S.items = visibleItems();
    // 删除范围始终限定在当前筛选结果内，包括尚未展开的分页。
    if (S.selected.size) {
        const available = new Set(S.items.filter(it => !it.locked).map(it => it.id));
        for (const id of S.selected) if (!available.has(id)) S.selected.delete(id);
    }
    const list = $d('.d-list');
    const readStatus = S.tab === 'chats' ? chatReadStatus() : S.tab === 'regex' ? regexReadStatus()
        : S.tab === 'worlds' && S.scanErrors.size ? '<div class="d-hint">部分角色卡读取失败，无法确认未绑定的世界书。切换分区后返回可重试。</div>' : '';
    if (!S.items.length) {
        list.className = 'd-list';
        const failed = (S.tab === 'personas' && S.avatarError) || (S.tab === 'bgs' && S.bgError);
        const empty = failed ? '读取失败，请重新打开拂尘。' : S.search || S.onlyIdle[S.tab] ? '没有符合条件的' : '这里是空的';
        list.innerHTML = readStatus || `<div class="d-empty">${empty}</div>`;
        renderBar();
        return;
    }
    const grid = !S.listView && GRID_TABS[S.tab];
    list.className = `d-list ${grid ? `d-grid ${grid}` : 'd-rows'}${S.select ? ' is-selecting' : ''}`;
    list.innerHTML = readStatus + S.items.slice(0, S.limit).map(it => grid ? gridItem(it) : rowItem(it)).join('')
        + (S.items.length > S.limit ? `<button class="d-more d-textbtn" data-more>加载更多（${S.limit} / ${S.items.length}）</button>` : '')
        + (S.tab === 'chats' ? '<div class="d-hint">大小为聊天文件磁盘占用，当前窗口受保护。</div>' : '')
        + (S.tab === 'bgs' ? '<div class="d-hint">锁定在某个聊天里的背景检测不到，删前留意。</div>' : '')
        + (S.items.length > S.limit ? '<div class="d-hint">全选包含未展开的筛选结果</div>' : '');
    refreshSelection();
}

function gridItem(it) {
    return `
        <button class="d-item" data-id="${esc(it.id)}">
            <span class="d-thumb"><img src="${esc(it.thumb)}" alt="" loading="lazy" draggable="false">
                ${it.badge ? `<span class="d-badge${it.locked ? ' is-use' : ''}">${esc(it.badge)}</span>` : ''}
                <span class="d-check">${ICON.check}</span>
            </span>
            <span class="d-name">${esc(it.name)}</span>
            <span class="d-meta">${esc(it.meta)}</span>
        </button>`;
}

function rowItem(it) {
    const icon = ['worlds', 'chats'].includes(S.tab) ? ICON.book : ICON.brush;
    return `
        <button class="d-item d-row" data-id="${esc(it.id)}">
            <span class="d-row-icon">${it.thumb ? `<img loading="lazy" alt="" draggable="false" src="${esc(it.thumb)}">` : icon}</span>
            <span class="d-row-main">
                <span class="d-row-top"><span class="d-name">${esc(it.name)}</span>${it.badge ? `<span class="d-tag${it.locked ? ' is-use' : ''}">${esc(it.badge)}</span>` : ''}</span>
                <span class="d-meta">${esc(it.meta)}</span>
            </span>
            <span class="d-box">${ICON.check}</span>
        </button>`;
}

function refreshSelection() {
    if (!root) return;
    root.querySelectorAll('.d-item').forEach(el => {
        const picked = S.selected.has(el.dataset.id);
        el.classList.toggle('is-picked', picked);
        if (S.select) el.setAttribute('aria-pressed', String(picked));
        else el.removeAttribute('aria-pressed');
    });
    renderBar();
}

function renderBar() {
    const bar = $d('.d-bar');
    if (!S.select) { bar.innerHTML = ''; bar.hidden = true; return; }
    bar.hidden = false;
    let sizeText = '';
    if (S.tab === 'chars' || S.tab === 'chats') {
        const records = S.items.filter(r => S.selected.has(r.id));
        const sum = records.reduce((n, r) => n + (r.size || 0), 0);
        const unknown = records.some(r => r.size == null);
        sizeText = sum ? `约 ${fmtSize(sum)}${unknown ? ' · 部分未知' : ''}` : unknown ? '大小未知' : '';
    }
    bar.innerHTML = `
        <div class="d-bar-info"><div class="d-bar-count">已选 ${S.selected.size} 项</div>${sizeText ? `<div class="d-bar-size">${sizeText}</div>` : ''}</div>
        <button class="d-textbtn" data-act="clear-selection" ${S.selected.size ? '' : 'disabled'}>清空选择</button>
        <button class="d-textbtn d-accent-text" data-act="backup" ${S.selected.size ? '' : 'disabled'}>仅备份</button>
        <button class="d-btn d-btn-danger" data-act="delete" ${S.selected.size ? '' : 'disabled'}>删除</button>`;
    bar.onclick = (e) => {
        if (e.target.closest('[data-act="clear-selection"]')) { S.selected.clear(); refreshSelection(); }
        if (e.target.closest('[data-act="backup"]') && S.selected.size) void backupOnly([...S.selected]);
        if (e.target.closest('[data-act="delete"]') && S.selected.size) openConfirm([...S.selected]);
    };
}

function bindList() {
    const list = $d('.d-list');
    let timer = null, pressed = false, sx = 0, sy = 0;
    list.addEventListener('pointerdown', (e) => {
        const el = e.target.closest('.d-item');
        if (!el) return;
        pressed = false;
        sx = e.clientX; sy = e.clientY;
        timer = setTimeout(() => {
            if (!el.isConnected || !root?.contains(el)) return;
            pressed = true;
            const it = S.items.find((x) => x.id === el.dataset.id);
            if (!S.select) { S.select = true; renderHeader(); list.classList.add('is-selecting'); }
            if (it && !it.locked) S.selected.add(it.id);
            else if (it?.locked) toast(it.locked);
            refreshSelection();
            navigator.vibrate?.(15);
        }, 450);
    });
    const clear = () => { clearTimeout(timer); timer = null; };
    list.addEventListener('pointerup', clear);
    list.addEventListener('pointercancel', clear);
    list.addEventListener('pointermove', (e) => { if (Math.abs(e.clientX - sx) + Math.abs(e.clientY - sy) > 10) clear(); });
    list.addEventListener('contextmenu', (e) => { if (e.target.closest('.d-item')) e.preventDefault(); });
    list.addEventListener('click', (e) => {
        if (e.target.closest('[data-more]')) { S.limit += LIST_PAGE; renderList(); return; }
        const el = e.target.closest('.d-item');
        if (!el) return;
        if (pressed) { pressed = false; return; }
        const it = S.items.find((x) => x.id === el.dataset.id);
        if (!it) return;
        if (S.select) {
            if (it.locked) { toast(it.locked); return; }
            S.selected.has(it.id) ? S.selected.delete(it.id) : S.selected.add(it.id);
            refreshSelection();
        } else {
            openDetail(it);
        }
    });
}

/* ---------------- 弹层 ---------------- */

function showSheet(html) {
    const wrap = $d('.d-sheet-wrap');
    const sheet = $d('.d-sheet');
    // 清掉上一页的动作，避免清点或执行期间再次触发旧的删除按钮。
    sheet.onclick = null;
    sheet.innerHTML = `<div class="d-grabber"></div>${html}`;
    setSheetVisible(true);
    sheet.scrollTop = 0;
    wrap.onclick = (e) => { if (e.target === wrap && !S.busy) hideSheet(); };
    return sheet;
}

function hideSheet() {
    setSheetVisible(false);
    const sheet = $d('.d-sheet');
    if (sheet) sheet.onclick = null;
}

function setSheetVisible(visible) {
    const wrap = $d('.d-sheet-wrap');
    if (!wrap) return;
    wrap.hidden = !visible;
    // 酒馆的 html 有 transform/perspective，固定定位会以其 0 高度为基准。
    // 弹层改为相对已铺满视口的 root 绝对定位，同时防止隐藏样式被美化覆盖。
    force(wrap, {
        position: 'absolute', top: '0', left: '0', right: '0', bottom: '0',
        width: '100%', height: '100%', margin: '0', padding: '0',
        'max-width': 'none', 'max-height': 'none',
        'z-index': '2147483001', display: visible ? 'flex' : 'none',
        'pointer-events': visible ? 'auto' : 'none',
        visibility: visible ? 'visible' : 'hidden', opacity: visible ? '1' : '0',
        'align-items': 'flex-end', 'justify-content': 'center',
        transform: 'none', filter: 'none',
    });
    force($d('.d-sheet'), {
        position: 'relative', top: 'auto', left: 'auto', right: 'auto', bottom: 'auto',
        display: 'flex', 'flex-direction': 'column', 'pointer-events': 'auto',
        visibility: 'visible', opacity: '1', transform: 'none',
        width: '100%', 'max-width': '560px', height: 'auto',
        'max-height': '88dvh', 'overflow-y': 'auto', 'z-index': '0',
    });
}

function detailLines(it, tab = S.tab) {
    const lines = [];
    if (tab === 'chars') {
        const f = S.full.get(it.id);
        const lore = charLoreFor(it.id);
        if (!f) lines.push(['引用', S.scanErrors.has(it.id) ? '读取失败' : '还在清点中']);
        else {
            lines.push(['绑定世界书', f.world || '无']);
            if (lore.length) lines.push(['附加世界书', lore.join('、')]);
            lines.push(['卡内局部正则', `${f.rules.length} 条`], ['卡内酒馆助手脚本', `${f.helperScripts} 个`]);
        }
        const groups = (C().groups || []).filter((g) => g.members?.includes(it.id)).map((g) => g.name);
        if (groups.length) lines.push(['所在群聊', groups.join('、')]);
    }
    if (tab === 'worlds') {
        lines.push(['条目', S.worldCounts.has(it.id) ? `${S.worldCounts.get(it.id)} 条` : '统计中']);
        lines.push(['被谁使用', it.refs?.length ? it.refs.join('\n') : (S.scanning || S.scanErrors.size ? '引用待核实' : '没有')]);
    }
    if (tab === 'chats') {
        lines.push(['所属角色', it.character], ['聊天文件', it.file], ['最后消息时间', chatTimeText(it.time)], ['文件占用', chatSizeText(it)]);
        if (it.count != null) lines.push(['消息条数', String(it.count)]);
        lines.push(['结绳记忆', '聊天内的注入记忆随文件删除；世界书中的总结保留']);
    }
    if (tab === 'regex') {
        lines.push(['范围', REGEX_SCOPES[it.scope]], ['状态', it.rule.disabled ? '已停用' : '规则未停用']);
        if (it.ownerLabel) lines.push(['所属资源', it.ownerLabel]);
    }
    if (tab === 'personas') {
        const pu = powerUser();
        const descriptor = pu.persona_descriptions?.[it.id] || {};
        if (descriptor.title) lines.push(['人设称号', descriptor.title]);
        lines.push(['默认人设', pu.default_persona === it.id ? '是' : '否']);
        lines.push(['绑定世界书', descriptor.lorebook || '无']);
    }
    if (!lines.length) lines.push(['信息', it.meta]);
    return lines;
}

function previewText(value, emptyText) {
    const text = String(value ?? '');
    if (!text.trim()) return `<div class="d-note">${esc(emptyText)}</div>`;
    const compact = text.replace(/\s+/g, ' ').trim();
    const chars = Array.from(compact);
    const truncated = chars.length > PREVIEW_TEXT_LIMIT;
    const short = truncated || compact !== text;
    return `<div class="d-preview-content">${esc(truncated ? chars.slice(0, PREVIEW_TEXT_LIMIT).join('') + '…' : compact)}</div>
        ${short ? `<details class="d-preview-more"><summary>展开全文</summary><div class="d-preview-content">${esc(text)}</div></details>` : ''}`;
}

function personaPreview(avatar) {
    const descriptor = powerUser().persona_descriptions?.[avatar] || {};
    const ctx = C();
    const connections = Array.isArray(descriptor.connections) ? descriptor.connections : [];
    const seen = new Set();
    const cards = [], groups = [];
    for (const connection of connections) {
        if (connection?.id == null || connection.id === '' || !['character', 'group'].includes(connection.type)) continue;
        const key = `${connection.type}::${connection.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (connection.type === 'character') {
            const card = ctx.characters.find((c) => c.avatar === connection.id);
            cards.push(`<div class="d-preview-link">
                ${card ? `<img src="/thumbnail?type=avatar&file=${encodeURIComponent(card.avatar)}" alt="" loading="lazy">` : ''}
                <div><div class="d-preview-title">${esc(card?.name || connection.id)}</div><div class="d-note">${esc(card ? card.avatar : '找不到对应角色卡，关联记录仍存在')}</div></div>
            </div>`);
        } else {
            const group = (ctx.groups || []).find((g) => String(g.id) === String(connection.id));
            groups.push(`<div class="d-preview-link"><div><div class="d-preview-title">${esc(group?.name || connection.id)}</div><div class="d-note">${group ? '关联群聊' : '找不到对应群聊，关联记录仍存在'}</div></div></div>`);
        }
    }
    return `<div class="d-card d-preview-card"><div class="d-card-label">人设描述</div>${previewText(descriptor.description, '还没有填写人设描述')}</div>
        <div class="d-card d-preview-card"><div class="d-card-label">关联角色卡 · ${cards.length} 张</div>${cards.length ? cards.join('') : '<div class="d-note">没有关联角色卡</div>'}</div>
        ${groups.length ? `<div class="d-card d-preview-card"><div class="d-card-label">关联群聊 · ${groups.length} 个</div>${groups.join('')}</div>` : ''}`;
}

function worldPreview(entries, shown) {
    const visible = entries.slice(0, shown);
    return `<div class="d-card d-preview-card"><div class="d-card-label">条目预览 · ${entries.length} 条${entries.length > shown ? ` · 已显示 ${visible.length} 条` : ''}</div>
        ${visible.length ? visible.map(({ id, entry }) => {
            const keywords = Array.isArray(entry.key) ? entry.key.join('、') : String(entry.key || '');
            const secondary = Array.isArray(entry.keysecondary) ? entry.keysecondary.join('、') : String(entry.keysecondary || '');
            const title = entry.comment || keywords || `条目 ${entry.uid ?? id}`;
            return `<div class="d-preview-entry"><div class="d-preview-entry-head"><span class="d-preview-title">${esc(title)}</span>
                ${entry.disable ? '<span class="d-tag">已禁用</span>' : entry.constant ? '<span class="d-tag">常驻</span>' : ''}</div>
                <div class="d-note">关键词：${esc(keywords || '无')}${secondary ? `<br>次关键词：${esc(secondary)}` : ''}</div>
                ${previewText(entry.content, '这条还没有内容')}</div>`;
        }).join('') : '<div class="d-note">这本世界书没有条目</div>'}
        ${entries.length > shown ? `<button class="d-textbtn d-preview-next" data-act="preview-more">再看 ${Math.min(WORLD_PREVIEW_PAGE, entries.length - shown)} 条</button>` : ''}</div>`;
}

function loadWorldPreview(name, preview, sheet) {
    let entries = [], shown = WORLD_PREVIEW_PAGE;
    const active = () => preview.isConnected && root?.contains(preview) && !$d('.d-sheet-wrap')?.hidden;
    const render = () => { if (active()) preview.innerHTML = worldPreview(entries, shown); };
    const load = async () => {
        preview.innerHTML = '<div class="d-note" role="status">正在读取世界书条目…</div>';
        try {
            entries = await readWorldEntries(name);
            if (!active()) return;
            const count = sheet.querySelector('[data-world-count]');
            if (count) count.textContent = `${entries.length} 条`;
            render();
        } catch (error) {
            if (active()) preview.innerHTML = `<div class="d-note">条目读取失败：${esc(error.message)}</div><button class="d-textbtn" data-act="preview-retry">重试</button>`;
        }
    };
    preview.onclick = (e) => {
        const action = e.target.closest('[data-act]')?.dataset.act;
        if (action === 'preview-more') { shown += WORLD_PREVIEW_PAGE; render(); }
        if (action === 'preview-retry') load();
    };
    load();
}

function detailFields(it, tab) {
    return detailLines(it, tab).map(([k, v]) => `<div class="d-kv"><span>${esc(k)}</span><span class="d-kv-v"${tab === 'worlds' && k === '条目' ? ' data-world-count' : ''}>${esc(v)}</span></div>`).join('');
}

function pickReplacement(tab, item, origin) {
    if (S.busy || S.regexRefreshing || S.scanning || S.counting) return toast('正在清点资源，请稍后再替换');
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = tab === 'chars' ? '.json,.png,application/json,image/png' : '.json,application/json';
    input.hidden = true;
    origin.appendChild(input);
    input.oncancel = () => input.remove();
    input.onchange = async () => {
        const file = input.files?.[0];
        input.remove();
        if (!file || !root?.contains(origin) || $d('.d-sheet-wrap').hidden || S.busy) return;
        const marker = showSheet('<div class="d-sheet-title">正在读取替换文件…</div>').querySelector('.d-sheet-title');
        const active = () => root?.contains(marker) && !$d('.d-sheet-wrap').hidden;
        try {
            const { preview } = await import('./replace.js');
            if (active()) await preview({
                S, C, internals, getJSON, post, collectPresets, collectRegexPresets, fetchFullCharacter,
                currentCharAvatar, cardResources, esc, showSheet, hideSheet, Backup, renderAll, finish,
            }, tab, item, file, active);
        } catch (e) {
            if (!active()) return;
            showSheet('<div class="d-sheet-title">无法替换</div><div class="d-note">' + esc(e.message)
                + '</div><button class="d-btn d-btn-ghost" data-act="close">关闭</button>').onclick = ev => {
                if (ev.target.closest('[data-act="close"]')) hideSheet();
            };
        }
    };
    input.click();
}

function openDetail(it) {
    const tab = S.tab;
    const thumb = it.thumb ? `<img class="d-detail-img d-detail-${tab}" src="${esc(it.thumb)}" alt="">` : '';
    const sheet = showSheet(`
        <div class="d-actions d-detail-actions">
            <button class="d-btn d-btn-ghost" data-act="close">关闭</button>
            ${['chars', 'presets', 'worlds'].includes(tab) ? '<button class="d-btn d-btn-accent" data-act="replace">替换</button>' : ''}
            <button class="d-btn d-btn-ghost" data-act="backup">仅备份</button>
            <button class="d-btn d-btn-danger" data-act="delete" ${it.locked ? 'disabled' : ''}>删除</button>
        </div>
        <div class="d-detail-head">${thumb}<div><div class="d-sheet-title">${esc(it.name)}</div><div class="d-sub">${esc(it.meta)}</div></div></div>
        <div class="d-card">${detailFields(it, tab)}</div>
        ${tab === 'chars' ? '<button class="d-btn d-btn-ghost d-chat-entry" data-act="character-chats">清理这张卡的聊天记录</button>' : ''}
        ${tab === 'personas' ? personaPreview(it.id) : tab === 'worlds' ? '<div class="d-detail-preview"></div>' : tab === 'regex' ? `
            <div class="d-card d-preview-card"><div class="d-card-label">查找</div>${previewText(it.rule.findRegex, '没有查找内容')}</div>
            <div class="d-card d-preview-card"><div class="d-card-label">替换</div>${previewText(it.rule.replaceString, '替换为空')}</div>` : ''}
        ${it.locked ? `<div class="d-note">${esc(it.locked)}</div>` : ''}`);
    sheet.onclick = (e) => {
        const act = e.target.closest('[data-act]')?.dataset.act;
        if (act === 'close') hideSheet();
        if (act === 'character-chats' && tab === 'chars') showChats(it.id);
        if (act === 'replace') pickReplacement(tab, it, sheet.querySelector('.d-detail-head'));
        if (act === 'backup') void backupOnly([it.id]);
        if (act === 'delete' && !it.locked) openConfirm([it.id]);
    };
    if (tab === 'chars' && !S.full.has(it.id)) {
        const card = sheet.querySelector('.d-card');
        void readCardResources(it.id).then(() => {
            if (root?.contains(card) && !$d('.d-sheet-wrap').hidden) {
                card.innerHTML = detailFields(it, tab);
            }
        });
    }
    if (tab === 'worlds') loadWorldPreview(it.id, sheet.querySelector('.d-detail-preview'), sheet);
}

async function downloadBackup(plan, step) {
    const bk = new Backup();
    await plan.backup(bk, step);
    if (!bk.zips[0].files.length) throw new Error('没有可备份的内容');
    step('正在打包下载…');
    await bk.download();
}

// 独立导出不进入删除流程，也不修改“删除前下载备份”的偏好。
async function backupOnly(ids) {
    if (S.busy || !ids.length) return;
    if (S.tab === 'regex' && S.regexRefreshing) return toast('正在刷新正则，请稍等');
    if (S.tab === 'chars' && S.scanning) return toast('正在清点引用，请稍等');
    S.busy = true;
    const sheet = showSheet('<div class="d-sheet-title">仅备份</div><div class="d-progress">正在清点文件…</div>');
    const progress = sheet.querySelector('.d-progress');
    try {
        if (S.tab === 'chars') await scanCharacters();
        const plan = S.tab === 'chats' ? await planChats(ids, true) : await planFor(S.tab, ids);
        await downloadBackup(plan, msg => { progress.textContent = msg; });
        progress.textContent = '已发起下载，请在浏览器中确认文件已保存。没有删除任何内容。';
    } catch (error) {
        progress.textContent = `备份失败，未删除任何内容。${error.message}`;
    } finally {
        S.busy = false;
    }
    sheet.insertAdjacentHTML('beforeend', '<button class="d-btn d-btn-accent" data-act="close">关闭</button>');
    sheet.onclick = e => { if (e.target.closest('[data-act="close"]')) hideSheet(); };
}

async function openConfirm(ids) {
    if (S.busy) return;
    if (S.tab === 'regex' && S.regexRefreshing) {
        toast('正在刷新正则，请稍等');
        return;
    }
    if (['chars', 'worlds'].includes(S.tab) && S.scanning) {
        toast('还在清点引用，稍等几秒');
        return;
    }
    const pending = showSheet('<div class="d-sheet-title">正在清点要删除的内容…</div>').querySelector('.d-sheet-title');
    const active = () => root?.contains(pending) && !$d('.d-sheet-wrap').hidden;
    let plan;
    try {
        if (S.tab === 'chars') await scanCharacters();
        if (!active()) return;
        plan = await planFor(S.tab, ids);
    } catch (e) {
        if (!active()) return;
        showSheet(`<div class="d-sheet-title">清点失败</div><div class="d-note">${esc(e.message)}</div><div class="d-actions"><button class="d-btn d-btn-ghost" data-act="close">关闭</button></div>`)
            .onclick = (ev) => { if (ev.target.closest('[data-act]')) hideSheet(); };
        return;
    }
    if (!active()) return;
    const backupOn = localStorage.getItem(LS_BACKUP) !== 'off';
    const parts = plan.size > ZIP_PART_LIMIT ? Math.ceil(plan.size / ZIP_PART_LIMIT) : 1;
    const sizeText = plan.size ? `约 ${fmtSize(plan.size)}${plan.sizeUnknown ? '（部分大小未知）' : ''}` : '大小未知';
    const sheet = showSheet(`
        <div class="d-sheet-title">${esc(plan.title)}</div>
        <div class="d-card">
            <div class="d-card-label">会一起删除</div>
            ${plan.gone.map((g) => `<div class="d-line"><span class="d-dot d-dot-del">${ICON.minus}</span><span class="d-line-label">${esc(g.label)}</span><span class="d-line-meta${g.warn ? ' is-warn' : ''}">${esc(g.meta || '')}</span></div>`).join('')}
        </div>
        ${plan.kept.length ? `<div class="d-card">
            <div class="d-card-label">保留</div>
            ${plan.kept.map((k) => `<div class="d-line"><span class="d-dot d-dot-keep">${ICON.lock}</span><span class="d-line-label">${esc(k.label)}<small>${esc(k.reason)}</small></span></div>`).join('')}
        </div>` : ''}
        ${plan.note ? `<div class="d-note">${esc(plan.note)}</div>` : ''}
        <label class="d-switch-row">
            <span><span class="d-switch-title">删除前下载备份</span><span class="d-sub">${sizeText} · 存到这台设备，不占酒馆空间${parts > 1 ? ` · 分 ${parts} 个压缩包` : ''}</span></span>
            <input type="checkbox" role="switch" ${backupOn ? 'checked' : ''}>
        </label>
        <div class="d-actions">
            <button class="d-btn d-btn-ghost" data-act="close">取消</button>
            <button class="d-btn d-btn-danger d-grow" data-act="go">${backupOn ? '备份并删除' : '删除'}</button>
        </div>`);
    const sw = sheet.querySelector('input[type=checkbox]');
    const goBtn = sheet.querySelector('[data-act="go"]');
    sw.onchange = () => {
        localStorage.setItem(LS_BACKUP, sw.checked ? 'on' : 'off');
        goBtn.textContent = sw.checked ? '备份并删除' : '删除';
    };
    sheet.onclick = (e) => {
        const act = e.target.closest('[data-act]')?.dataset.act;
        if (act === 'close') hideSheet();
        if (act === 'go') execute(plan, sw.checked);
    };
}

async function execute(plan, withBackup) {
    if (S.busy) return;
    S.busy = true;
    const sheet = showSheet('<div class="d-sheet-title">正在处理</div><div class="d-progress"></div>');
    const prog = sheet.querySelector('.d-progress');
    const step = (msg) => { prog.textContent = msg; };
    let fails = [];
    let phase = 'backup';
    try {
        if (withBackup) await downloadBackup(plan, step);
        phase = 'delete';
        await plan.run(step);
        phase = 'verify';
        step('正在核对是否真的删掉了…');
        fails = await plan.verify();
    } catch (e) {
        const where = phase === 'backup' ? '备份没完成，所以什么都没删。' : '操作已中止，已尝试重新读取列表。';
        await loadData().catch(() => {});
        if (S.tab === 'chats') await loadChatFilter(true);
        S.busy = false;
        showSheet(`<div class="d-sheet-title">出错了</div><div class="d-note">${esc(e.message)}</div><div class="d-note">${where}</div><div class="d-actions"><button class="d-btn d-btn-ghost" data-act="done">关闭</button></div>`)
            .onclick = (ev) => { if (ev.target.closest('[data-act]')) finish(); };
        return;
    }
    S.busy = false;
    const needReload = ['themes', 'presets', 'bgs', 'personas', 'regex'].includes(S.tab);
    const ok = fails.length === 0;
    const res = showSheet(`
        <div class="d-sheet-title">${ok ? '已经删干净了' : `有 ${fails.length} 项没删掉`}</div>
        ${ok ? '' : `<div class="d-card">${fails.map((f) => `<div class="d-line"><span class="d-dot d-dot-keep">${ICON.lock}</span><span class="d-line-label">${esc(f)}</span></div>`).join('')}</div>`}
        ${needReload ? `<div class="d-note">${S.tab === 'regex' ? '刷新页面后，酒馆自带的正则列表和聊天显示才会同步。' : '酒馆里的下拉菜单要刷新页面后才会同步。'}</div>` : ''}
        <div class="d-actions">
            ${needReload ? '<button class="d-btn d-btn-ghost" data-act="reload">刷新页面</button>' : ''}
            <button class="d-btn d-btn-accent d-grow" data-act="done">完成</button>
        </div>`);
    res.onclick = (e) => {
        const act = e.target.closest('[data-act]')?.dataset.act;
        if (act === 'reload') location.reload();
        if (act === 'done') finish();
    };
}

function finish() {
    hideSheet();
    S.select = false;
    S.selected.clear();
    renderAll();
}

/* ---------------- 入口 ---------------- */

jQuery(async () => {
    await loadInternals();

    const menuItem = $(`
        <div id="dusted-menu" class="list-group-item flex-container flexGap5 interactable" tabindex="0">
            <div class="fa-solid fa-broom extensionsMenuExtensionButton"></div>
            <span>拂尘</span>
        </div>`);
    menuItem.on('click', openPanel);
    $('#extensionsMenu').append(menuItem);

    const settings = $(`
        <div class="dusted-settings">
            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b>拂尘 · Dusted</b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content">
                    <div class="menu_button" id="dusted-open">打开清理面板</div>
                </div>
            </div>
        </div>`);
    settings.find('#dusted-open').on('click', openPanel);
    $('#extensions_settings2').append(settings);

    window.matchMedia?.('(prefers-color-scheme: light)').addEventListener?.('change', () => {
        if (!localStorage.getItem(LS_MODE)) { applyMode(); renderHeader(); }
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && root && !S.busy) {
            if (!$d('.d-sheet-wrap').hidden) hideSheet();
            else if (S.select) $d('[data-act="cancel-select"]').click();
            else closePanel();
        }
    });
    window.addEventListener('hashchange', () => void openThemeRecovery());
    void openThemeRecovery();
});

