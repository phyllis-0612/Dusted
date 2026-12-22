// 只在用户选择替换文件后加载。所有写入目标都来自拂尘列表，文件只能提供内容。
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const object = v => !!v && typeof v === 'object' && !Array.isArray(v);
const clone = v => JSON.parse(JSON.stringify(v));
const count = v => Object.keys(v?.entries || {}).length;
const check = (ok, message) => { if (!ok) throw new Error(message); };
const changed = '目标已变化或不存在，请重新打开详情，核对后再替换。';
const labels = { chars: '角色卡', worlds: '世界书', presets: '预设' };

function equal(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(k => own(b, k) && equal(a[k], b[k]));
}

function safeTarget(name) {
    check(typeof name === 'string' && name.trim() && !/[\\/:*?"<>|\x00-\x1f\x80-\x9f]|[. ]$/.test(name)
        && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name)
        && new TextEncoder().encode(name + '.json').length <= 255, '目标文件名无法安全写回，请先在酒馆中重命名。');
}

function parseFile(text) {
    let data;
    try {
        data = JSON.parse(text.replace(/^\uFEFF/, ''), (key, value) => {
            if (['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error();
            return value;
        });
    } catch { throw new Error('无法读取 JSON，请检查文件是否完整、编码是否为 UTF-8。'); }
    check(object(data), '请使用酒馆导出的单个 JSON 文件。');
    return data;
}

// 只读取 PNG 的文字块，不解码、不上传来源图片。与酒馆一样优先读 ccv3。
function pngCard(bytes) {
    const view = new DataView(bytes);
    const decoder = new TextDecoder();
    check(view.byteLength >= 12 && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a, '不是有效的 PNG 角色卡。');
    let text;
    for (let i = 8; i + 12 <= view.byteLength;) {
        const size = view.getUint32(i);
        check(i + size + 12 <= view.byteLength, 'PNG 文件不完整。');
        if (view.getUint32(i + 4) === 0x74455874) {
            const chunk = new Uint8Array(bytes, i + 8, size);
            const split = chunk.indexOf(0);
            const key = split > 0 ? decoder.decode(chunk.subarray(0, split)).toLowerCase() : '';
            if (key === 'chara' || key === 'ccv3') {
                text = decoder.decode(chunk.subarray(split + 1));
                if (key === 'ccv3') break;
            }
        }
        i += size + 12;
    }
    check(text, '图中没有找到角色卡数据，请选择带设定的 PNG 卡或 JSON 文件。');
    return parseFile(decoder.decode(Uint8Array.from(atob(text), c => c.charCodeAt(0))));
}

function presetInput(raw, target) {
    const has = (...keys) => keys.some(k => own(raw, k));
    const types = {
        openai: has('prompts', 'prompt_order', 'openai_max_tokens', 'openai_max_context', 'chat_completion_source', 'main_prompt', 'temperature'),
        textgenerationwebui: has('temp', 'rep_pen', 'sampler_order', 'sampler_priority', 'max_new_tokens'),
        instruct: has('input_sequence') && has('output_sequence'),
        context: has('story_string'),
        sysprompt: typeof raw.content === 'string',
        reasoning: ['prefix', 'suffix', 'separator'].every(k => typeof raw[k] === 'string'),
    };
    check(types[target.apiId] && !has('entries', 'spec', 'first_mes', 'character_book', 'data', 'scriptName')
        && (target.apiId !== 'openai' || !types.textgenerationwebui)
        && (target.apiId !== 'textgenerationwebui' || !has('prompts', 'prompt_order', 'openai_max_tokens')),
        '文件与「' + target.label + '」类型不符，请选择该分类导出的单个预设。');
    for (const k of ['prompts', 'prompt_order']) if (has(k)) check(Array.isArray(raw[k]), '预设提示词格式错误。');
    if (has('extensions')) check(object(raw.extensions), '预设扩展格式错误。');
    if (raw.extensions?.regex_scripts != null) check(Array.isArray(raw.extensions.regex_scripts), '预设正则格式错误。');
    if (has('name') || !['openai', 'textgenerationwebui'].includes(target.apiId)) raw.name = target.name;
    return raw;
}

function worldInput(raw, wi) {
    check(object(raw) && !raw.spec && !raw.lorebookVersion && raw.kind !== 'memory' && raw.type !== 'risu',
        '请选择酒馆世界书 JSON 或角色卡中的世界书。');
    const entries = raw.entries;
    if (Array.isArray(entries)) {
        check(typeof wi?.convertCharacterBook === 'function', '酒馆世界书转换器未就绪，请刷新后重试。');
        const ids = new Set();
        entries.forEach((e, i) => {
            const id = e?.id ?? i;
            check(object(e) && Array.isArray(e.keys) && typeof e.content === 'string'
                && Number.isSafeInteger(id) && id >= 0 && !ids.has(id), '内置世界书存在无效或重复条目。');
            ids.add(id);
        });
        raw = clone(wi.convertCharacterBook(clone(raw)));
        // 1.20 的转换器保留来源数据，但扫描器只检查独立条目的 characterFilter。
        // 按条目 ID 复制，不按显示顺序套用。旧式对象交给酒馆加载时迁移。
        if (wi.newWorldInfoEntryDefinition?.characterFilter?.type === 'array') {
            entries.forEach((entry, i) => {
                const filter = entry.character_filter ?? entry.characterFilter
                    ?? entry.extensions?.character_filter ?? entry.extensions?.characterFilter;
                if (filter == null) return;
                const target = raw.entries?.[entry.id ?? i];
                check(object(target), '卡内世界书筛选条件无法对应到目标条目。');
                if (target.characterFilter != null && (!Array.isArray(target.characterFilter) || target.characterFilter.length)) return;
                const valid = Array.isArray(filter)
                    ? filter.every(f => object(f) && ['character', 'tag', 'persona'].includes(f.type)
                        && typeof f.name === 'string' && (['oneOf', 'required', 'excluded'].includes(f.state)
                            || (f.state == null && typeof f.exclude === 'boolean')))
                    : object(filter) && (Array.isArray(filter.names) || Array.isArray(filter.tags));
                check(valid, '卡内世界书的角色或人设筛选格式异常，请核对源文件。');
                target.characterFilter = clone(filter);
            });
        }
    }
    check(object(raw?.entries), '请使用酒馆导出的世界书 JSON。');
    for (const [key, e] of Object.entries(raw.entries)) {
        check(/^(0|[1-9]\d*)$/.test(key) && object(e) && typeof e.content === 'string'
            && (e.uid == null || String(e.uid) === key) && (e.key == null || Array.isArray(e.key)),
            '世界书条目格式错误或编号不一致，请核对源文件。');
    }
    return raw;
}

const textKeys = ['name', 'description', 'personality', 'scenario', 'first_mes', 'mes_example',
    'creator', 'creator_notes', 'character_version', 'system_prompt', 'post_history_instructions'];
const protectedExt = ['world', 'fav', 'regex_scripts', 'tavern_helper', 'TavernHelper_scripts'];
function cardInput(raw) {
    check(!raw.spec || ['chara_card_v2', 'chara_card_v3'].includes(raw.spec), '不支持此角色卡版本。');
    const data = raw.data ?? raw;
    check(object(data) && typeof data.name === 'string' && data.name.trim() && !raw.entries
        && ['description', 'first_mes', 'personality', 'scenario', 'mes_example'].some(k => typeof data[k] === 'string'),
        '请选择角色卡 JSON 或带角色数据的 PNG 文件。');
    for (const k of textKeys) if (own(data, k)) check(typeof data[k] === 'string', '角色卡字段格式有误：' + k);
    for (const k of ['alternate_greetings', 'group_only_greetings', 'tags']) {
        if (own(data, k)) check(Array.isArray(data[k]) && data[k].every(x => typeof x === 'string'), '角色卡列表格式有误：' + k);
    }
    if (data === raw && typeof raw.creatorcomment === 'string' && !own(data, 'creator_notes')) data.creator_notes = raw.creatorcomment;
    if (own(data, 'extensions')) check(object(data.extensions), '角色卡扩展格式错误。');
    const ext = data.extensions || {};
    if (own(ext, 'regex_scripts')) check(Array.isArray(ext.regex_scripts) && ext.regex_scripts.every(object), '角色卡正则格式错误。');
    if (own(ext, 'depth_prompt')) {
        const depth = ext.depth_prompt;
        check(object(depth) && Number.isFinite(Number(depth.depth ?? 4)) && typeof (depth.prompt ?? '') === 'string'
            && typeof (depth.role ?? 'system') === 'string', '角色卡深度提示格式错误。');
    }
    if (own(ext, 'talkativeness')) check(Number.isFinite(Number(ext.talkativeness)), '角色卡发言频率格式错误。');
    return data;
}

function cardGroups(old, source, resources) {
    const ext = source.extensions || {};
    const from = resources({ data: old }), to = resources({ data: source });
    const n = (a, b) => a + ' → ' + b;
    const groups = [];
    function group(id, label, keys, scope = source, detail = '') {
        const fields = keys.filter(k => own(scope, k));
        if (fields.length) groups.push({ id, label, fields, detail });
    }
    group('name', '角色名', ['name'], source, old.name + ' → ' + source.name);
    group('profile', '人设与提示词', ['description', 'personality', 'scenario', 'mes_example', 'system_prompt', 'post_history_instructions']);
    group('greetings', '开场白与备选开场白', ['first_mes', 'alternate_greetings', 'group_only_greetings']);
    group('author', '作者、版本和卡内标签', ['creator', 'creator_notes', 'character_version', 'tags', 'nickname', 'creator_notes_multilingual', 'source']);
    group('regex', '局部正则', ['regex_scripts'], ext, n(from.rules.length, to.rules.length) + ' 条');
    group('helper', '酒馆助手配置与脚本', ['tavern_helper', 'TavernHelper_scripts'], ext, n(from.helperScripts, to.helperScripts) + ' 个脚本');
    group('extra', '其他扩展与深度提示', Object.keys(ext).filter(k => !protectedExt.includes(k)), ext);
    if (source.character_book != null) group('book', '卡内世界书', ['character_book'], source, n(count(old.character_book), count(source.character_book)) + ' 条');
    return groups;
}

function composeCard(card, source, groups, selected, binding) {
    const data = clone(card.data);
    const ext = data.extensions ||= {};
    for (const g of groups) {
        if (!selected.has(g.id)) continue;
        const isExt = ['regex', 'helper', 'extra'].includes(g.id);
        if (g.id === 'helper') { delete ext.tavern_helper; delete ext.TavernHelper_scripts; }
        for (const key of g.fields) (isExt ? ext : data)[key] = clone((isExt ? source.extensions : source)[key]);
    }
    ext.world = binding;
    ext.fav = [true, 'true'].includes(card.fav ?? ext.fav);
    ext.talkativeness ??= card.talkativeness ?? 0.5;
    const depth = ext.depth_prompt || {};
    ext.depth_prompt = { ...depth, prompt: depth.prompt ?? '', role: depth.role ?? 'system', depth: Number(depth.depth ?? 4) };
    for (const k of textKeys) data[k] ??= '';
    data.tags ??= [];
    data.alternate_greetings ??= [];
    data.group_only_greetings ??= [];
    check(data.name.trim() && data.name !== '.' && !/[<>\x00-\x1f]/.test(data.name), '角色名无效，请取消勾选角色名。');
    return data;
}

// /edit 不带图片时由酒馆沿用目标 PNG。world 参数会让酒馆把旧书重新写进卡，
// 因此通过最后合并的 extensions 传递绑定，保留 json_data 里的独立卡内条目。
function editPayload(card, data) {
    const ext = data.extensions, depth = ext.depth_prompt;
    // 原卡可能包含第三方自定义的顶层信息，只带回原文件的这些信息。
    const original = card.json_data ? JSON.parse(card.json_data) : {};
    const payload = {
        avatar_url: card.avatar, chat: card.chat, create_date: card.create_date,
        ch_name: data.name, fav: String(ext.fav), talkativeness: ext.talkativeness,
        depth_prompt_prompt: depth.prompt, depth_prompt_depth: depth.depth, depth_prompt_role: depth.role,
        tags: data.tags, group_only_greetings: data.group_only_greetings, alternate_greetings: data.alternate_greetings,
        json_data: JSON.stringify({ ...original, data }), world: '',
        extensions: JSON.stringify({ world: ext.world, talkativeness: ext.talkativeness }),
    };
    for (const k of textKeys) if (k !== 'name') payload[k] = data[k];
    return payload;
}

async function getWorld(h, name, knownNames) {
    safeTarget(name);
    const names = knownNames ?? (await h.getJSON('/api/settings/get')).world_names;
    check(Array.isArray(names) && names.includes(name), changed);
    const data = await h.getJSON('/api/worldinfo/get', { name });
    check(object(data?.entries), '原世界书无法读取。');
    return data;
}

async function saveWorld(h, name, data) {
    safeTarget(name);
    const result = await h.getJSON('/api/worldinfo/edit', { name, data });
    check(result?.ok === true, '酒馆未确认世界书保存成功。');
    h.internals.wi?.worldInfoCache?.delete(name);
    const saved = await getWorld(h, name);
    check(equal(saved, data), '世界书回读与预览不一致。');
    h.S.worldCounts.set(name, count(saved));
    if (!h.S.worldNames.includes(name)) h.S.worldNames.push(name);
}

async function refreshWorld(h, name, created) {
    const wi = h.internals.wi;
    if (created) await wi?.updateWorldInfoList?.();
    const select = document.getElementById('world_editor_select');
    if (select?.selectedOptions[0]?.text === name) await wi?.showWorldEditor?.(name);
    return wi?.worldInfoCache ? '' : '请刷新酒馆后使用新版世界书。';
}

async function getPreset(h, target) {
    const res = await h.getJSON('/api/settings/get');
    const item = h.collectPresets(res).find(p => p.apiId === target.apiId && p.name === target.name);
    check(item && item.data != null, changed);
    const data = typeof item.data === 'string' ? JSON.parse(item.data) : item.data;
    check(object(data), '原预设格式异常，已停止。');
    return { data, res };
}

async function refreshPreset(h, target, data) {
    const { apiId, name } = target;
    const manager = (h.C().getPresetManager || h.internals.presets?.getPresetManager)?.(apiId);
    const list = manager?.getPresetList?.();
    const names = list?.preset_names;
    const index = Array.isArray(names) ? names.indexOf(name) : names && own(names, name) ? names[name] : -1;
    if (!list?.presets?.[index]) return '请刷新酒馆后重新选择该预设。';
    list.presets[index] = clone(data);
    if (manager.getSelectedPresetName() === name) {
        const value = manager.findPreset?.(name);
        if (value == null || !manager.selectPreset) return '请重新选择该预设，使新设置生效。';
        await manager.selectPreset(value);
    }
    return '';
}

async function prepareSingle(h, tab, item, raw) {
    const preset = tab === 'presets';
    const target = preset ? h.S.presets.find(p => p.apiId + '::' + p.name === item.id) : item;
    check(target, changed);
    const { name } = target;
    safeTarget(name);
    const data = preset ? presetInput(raw, target) : worldInput(raw, h.internals.wi);
    if (!preset && own(data, 'name')) data.name = name;
    const read = async () => preset ? (await getPreset(h, target)).data : getWorld(h, name);
    const before = await read();
    const info = preset
        ? target.label + ' · ' + Object.keys(before).length + ' → ' + Object.keys(data).length + ' 个字段'
            + ' · 正则 ' + (before.extensions?.regex_scripts?.length || 0) + ' → ' + (data.extensions?.regex_scripts?.length || 0) + ' 条'
        : count(before) + ' → ' + count(data) + ' 条，所有引用这本书的角色和聊天都会使用新版。';
    return {
        info, note: preset ? '保留原分类和名称，完整替换预设。若正在使用，会重新应用，未保存的参数改动会丢失。'
            : '保留原文件名与绑定，整本覆盖。旧书中自行添加的条目也会被替换。' + (!count(data) ? '注意，新书是空的！' : ''),
        backup: async bk => bk.add((preset ? '预设/' + target.label + '/' : '世界书/') + name + '.json', JSON.stringify(before, null, 4)),
        async apply(_, status) {
            check(equal(before, await read()), changed);
            status.writing = true;
            if (!preset) {
                await saveWorld(h, name, data);
                status.verified = true;
                return refreshWorld(h, name, false);
            }
            const result = await h.getJSON('/api/presets/save', { apiId: target.apiId, name, preset: data });
            check(result?.name === name, '酒馆返回的预设名与目标不一致。');
            const saved = await getPreset(h, target);
            check(equal(saved.data, data), '预设回读与预览不一致。');
            status.verified = true;
            h.S.presets = h.collectPresets(saved.res);
            h.S.regexPresets = h.collectRegexPresets(saved.res);
            return refreshPreset(h, target, data);
        },
    };
}

async function readCover(avatar) {
    const response = await fetch('/characters/' + encodeURIComponent(avatar), { cache: 'no-store' });
    check(response.ok, '无法读取原卡面。');
    const bytes = new Uint8Array(await response.arrayBuffer());
    check(bytes.length >= 24 && new DataView(bytes.buffer).getUint32(0) === 0x89504e47, '未获得有效的原卡 PNG。');
    return bytes;
}

async function checkCover(before, after) {
    // 酒馆可能重新编码 PNG，比较解码后的像素而非文件字节或元数据。
    const pixels = async bytes => {
        const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        try {
            const canvas = document.createElement('canvas');
            canvas.width = image.width;
            canvas.height = image.height;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(image, 0, 0);
            return ctx.getImageData(0, 0, image.width, image.height).data;
        } finally { image.close(); }
    };
    check(before.slice(16, 24).every((byte, i) => after[16+i] === byte), '卡面尺寸发生变化，请检查原卡备份。');
    if (typeof createImageBitmap !== 'function') return '已核对卡面尺寸，此浏览器无法比对像素。';
    const a = await pixels(before), b = await pixels(after);
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return '酒馆重新编码后卡面像素有差异，请核对图片。';
    }
    return '原卡面像素已核对。';
}

function freeBookName(names, avatar) {
    const base = Array.from(avatar.slice(0, -4)).slice(0, 45).join('') + ' · 卡内世界书';
    const used = new Set(names.map(s => s.toLowerCase()));
    let name = base;
    for (let i = 2; used.has(name.toLowerCase()); i++) name = base + ' ' + i;
    safeTarget(name);
    return name;
}

async function refreshCard(h, saved) {
    const index = h.C().characters.findIndex(c => c?.avatar === saved.avatar);
    check(index >= 0, changed);
    h.S.full.set(saved.avatar, h.cardResources(saved));
    h.S.scanErrors.delete(saved.avatar);
    h.C().characters[index] = saved;
    const script = h.internals.script;
    if (document.getElementById('avatar_url_pole')?.value === saved.avatar) {
        script?.select_selected_character?.(String(index), { switchMenu: false });
    }
    await script?.printCharacters?.(true);
    return h.currentCharAvatar() === saved.avatar ? '当前角色已更新，建议刷新酒馆后继续聊天。' : '';
}

function toScriptWarning(data) {
    const ext = data.extensions;
    return !!(ext?.tavern_helper || ext?.TavernHelper_scripts);
}

async function prepareCard(h, item, raw) {
    const source = cardInput(raw);
    const avatar = item.id;
    check(/^[^/\\\0]+\.png$/.test(avatar) && avatar.indexOf('.png') === avatar.length - 4, '无法安全写回此角色文件名。');
    const card = await h.fetchFullCharacter(avatar);
    check(object(card.data) && typeof card.chat === 'string', '无法确认原角色数据或聊天关联。');
    const groups = cardGroups(card.data, source, h.cardResources);
    const oldWorld = card.data.extensions?.world || '';
    const book = source.character_book;
    let newWorld, oldBook, converted;
    if (book != null) {
        check(Array.isArray(book.entries), '卡内世界书缺少条目数组。');
        converted = worldInput(book, h.internals.wi);
        const names = (await h.getJSON('/api/settings/get')).world_names;
        check(Array.isArray(names), '无法核对酒馆世界书列表。');
        newWorld = freeBookName(names, avatar);
        if (oldWorld && names.includes(oldWorld)) oldBook = await getWorld(h, oldWorld, names);
    }
    let cover;
    return {
        info: '保留原卡面、文件名、聊天与收藏。' + (toScriptWarning(source) ? '新版含脚本，请确认来源可信。' : ''),
        note: '只改勾选的项目。源文件缺少的字段保留，空文本或空列表会清空对应内容。原有脚本和正则授权可能对新版生效，请使用可信文件。',
        groups, newWorld, oldWorld: oldBook && oldWorld,
        async backup(bk, options) {
            cover = await readCover(avatar);
            bk.add('角色卡/' + avatar, cover);
            if (options.world === 'overwrite') bk.add('世界书/' + oldWorld + '.json', JSON.stringify(oldBook, null, 4));
        },
        async apply({ selected, world }, status) {
            const binding = world === 'create' ? newWorld : oldWorld;
            const data = composeCard(card, source, groups, selected, binding);
            const payload = editPayload(card, data);
            const fresh = await h.fetchFullCharacter(avatar);
            check(equal(fresh.data, card.data) && fresh.chat === card.chat && fresh.create_date === card.create_date, changed);
            const latest = await readCover(avatar);
            check(!cover || (cover.length === latest.length && cover.every((b, i) => b === latest[i])), changed);
            cover = latest;
            if (world === 'create') {
                const names = (await h.getJSON('/api/settings/get')).world_names;
                check(Array.isArray(names) && freeBookName(names, avatar) === binding, changed);
            } else if (world === 'overwrite') {
                check(oldBook && equal(await getWorld(h, binding), oldBook), changed);
            }
            if (world === 'create') {
                status.writing = true;
                status.partial = '请核对世界书「' + binding + '」，角色卡尚未写入。';
                await saveWorld(h, binding, converted);
                status.partial = '世界书「' + binding + '」已写入，请单独核对角色卡。';
            }
            if (world === 'overwrite') status.partial = '原绑定的独立世界书尚未修改。';
            status.writing = true;
            const response = await h.post('/api/characters/edit', payload);
            check(response.ok, '角色卡保存失败（HTTP ' + response.status + '）。');
            const saved = await h.fetchFullCharacter(avatar);
            check(equal(saved.data, data) && saved.chat === card.chat && saved.create_date === card.create_date,
                '角色设定或聊天关联与预期不一致，请核对原卡备份。');
            const coverNote = await checkCover(cover, await readCover(avatar));
            if (world === 'overwrite') {
                // 原书可能由多张卡共用，只有卡片保存成功并回读后才允许覆盖。
                status.partial = '角色卡已保存，请单独核对原绑定的世界书「' + binding + '」。';
                check(equal(await getWorld(h, binding), oldBook), changed);
                await saveWorld(h, binding, converted);
            }
            status.verified = true;
            const cardNote = await refreshCard(h, saved);
            const bookNote = world === 'keep' ? '' : await refreshWorld(h, binding, world === 'create');
            return [coverNote, cardNote, bookNote].join(' ');
        },
    };
}

export async function preview(h, tab, item, file, active) {
    const { esc, showSheet, hideSheet, S } = h;
    const png = tab === 'chars' && /\.png$/i.test(file.name);
    check(png || /\.json$/i.test(file.name), '请选择 JSON 文件，角色卡也支持 PNG。');
    const raw = png ? pngCard(await file.arrayBuffer()) : parseFile(await file.text());
    if (!active()) return;
    const plan = tab === 'chars' ? await prepareCard(h, item, raw) : await prepareSingle(h, tab, item, raw);
    if (!active()) return;
    const title = '替换' + labels[tab];
    const groups = (plan.groups || []).map(g =>
        '<label class="d-replace-row"><input type="checkbox" data-field="' + g.id + '" checked><span>' + esc(g.label)
        + (g.detail ? '<small>' + esc(g.detail) + '</small>' : '') + '</span></label>').join('');
    const linked = plan.newWorld ? '<div class="d-book-mode"><label>独立世界书<select data-world-mode>'
        + '<option value="create">新建并绑定，保留原书</option>'
        + (plan.oldWorld ? '<option value="overwrite">同步覆盖原绑定的世界书</option>' : '')
        + '<option value="keep">仅更新卡内，保留原绑定</option></select></label><div class="d-note" data-book-info></div></div>' : '';
    const sheet = showSheet(
        '<div class="d-sheet-title">' + title + ' · ' + esc(item.name) + '</div>'
        + '<div class="d-card d-source"><div class="d-sub">新文件 · ' + esc(file.name) + '</div>'
        + '<div class="d-sub">原目标 · ' + esc(item.id) + '</div><div>' + esc(plan.info) + '</div>'
        + (plan.newWorld ? '<div class="d-sub" data-world-summary></div>' : '') + '</div>'
        + (groups ? '<div class="d-card d-options">' + groups + '</div>' : '') + linked
        + '<div class="d-note">' + esc(plan.note) + '</div>'
        + '<label class="d-replace-row"><input type="checkbox" data-before checked><span>替换前下载原文件备份</span></label>'
        + '<div class="d-actions d-replace-actions"><button class="d-btn d-btn-ghost" data-act="cancel">取消</button>'
        + '<button class="d-btn d-btn-accent d-grow" data-act="apply">确认替换</button></div>');
    const mode = sheet.querySelector('[data-world-mode]');
    const apply = sheet.querySelector('[data-act="apply"]');
    const backup = sheet.querySelector('[data-before]');
    const selectedFields = () => new Set([...sheet.querySelectorAll('[data-field]:checked')].map(el => el.dataset.field));
    const update = () => {
        const selected = selectedFields();
        apply.disabled = !!plan.groups && !selected.size;
        if (!mode) return;
        mode.closest('.d-book-mode').hidden = !selected.has('book');
        sheet.querySelector('[data-world-summary]').textContent = !selected.has('book') ? '保留卡内世界书与原绑定'
            : mode.value === 'create' ? '将新建并绑定世界书，原书保留'
                : mode.value === 'overwrite' ? '将同时覆盖「' + plan.oldWorld + '」' : '仅更新卡内世界书';
        sheet.querySelector('[data-book-info]').textContent = mode.value === 'overwrite'
            ? '将整本覆盖「' + plan.oldWorld + '」，所有引用它的角色和聊天都会受影响。'
            : mode.value === 'create' ? '新书「' + plan.newWorld + '」将作为这张卡的主世界书。'
                : '当前绑定不变，新条目只写进卡内，不会自动参与聊天。';
    };
    sheet.querySelectorAll('select,input').forEach(el => { el.onchange = update; });
    update();
    sheet.onclick = async e => {
        const act = e.target.closest('[data-act]')?.dataset.act;
        if (act === 'cancel') return hideSheet();
        if (act !== 'apply' || S.busy || apply.disabled) return;
        S.busy = true;
        const selected = selectedFields();
        const options = { selected, world: selected.has('book') ? mode.value : 'keep' };
        const status = { writing: false, verified: false, partial: '' };
        let message, result;
        try {
            const progress = showSheet('<div class="d-sheet-title">' + title + '</div><div class="d-progress"></div>').querySelector('.d-progress');
            if (backup.checked) {
                progress.textContent = '正在备份原文件…';
                const bk = new h.Backup();
                await plan.backup(bk, options);
                await bk.download();
            }
            progress.textContent = '正在核对目标、保存并回读…';
            message = await plan.apply(options, status);
            result = '替换完成';
        } catch (error) {
            result = status.verified ? '已保存，请刷新酒馆' : status.writing ? '未能确认全部写入' : '未替换';
            message = (status.verified ? '界面未同步。' : status.partial) + error.message;
            if (status.writing && !status.verified) message += ' 请刷新并核实实际内容后再操作。';
        } finally {
            S.busy = false;
        }
        showSheet('<div class="d-sheet-title">' + esc(result) + '</div><div class="d-note">' + esc(message) + '</div>'
            + '<div class="d-actions">' + (status.writing ? '<button class="d-btn d-btn-ghost" data-act="reload">刷新酒馆</button>' : '')
            + '<button class="d-btn d-btn-accent" data-act="finish">完成</button></div>').onclick = event => {
            const action = event.target.closest('[data-act]')?.dataset.act;
            if (action === 'reload') location.reload();
            if (action === 'finish') h.finish();
        };
        h.renderAll();
    };
}
