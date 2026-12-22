const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require(process.env.JSDOM_MODULE || 'jsdom');

async function setup(t) {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://dusted.test', runScripts: 'outside-only' });
    t.after(() => dom.window.close());
    const w = dom.window;
    const chars = [{ avatar: 'a.png', name: '角色 A', data: { extensions: {} } }, { avatar: 'b.png', name: '角色 B', data: { extensions: {} } }];
    const ctx = { characters: chars, characterId: 0, chatId: 'current', powerUserSettings: {}, extensionSettings: {}, getRequestHeaders: () => ({}) };
    const files = {
        'a.png': [{ file_name: 'old.jsonl', file_size: '2 MB', last_mes: '2020-01-02T03:04:00Z' }, { file_name: 'current.jsonl', file_size: '1 KB', last_mes: '2026-10-31T01:02:00Z' }],
        'b.png': [{ file_name: 'old.jsonl', file_size: '1 MB', last_mes: '2021-01-02T03:04:00Z' }],
    };
    const calls = [];
    const h = { w, ctx, chars, files, calls, failRead: false, badBackup: false, themes: [], savedPowerUser: {} };
    w.jQuery = () => {};
    w.matchMedia = () => ({ matches: false });
    w.TextEncoder = TextEncoder; w.Blob = Blob;
    w.SillyTavern = { getContext: () => ctx };
    w.localStorage.setItem('dusted-backup', 'off');
    w.fetch = async (url, options = {}) => {
        const body = JSON.parse(options.body || '{}'); calls.push({ url, body });
        let value;
        if (url === '/api/settings/get') value = {
            settings: JSON.stringify({ power_user: h.savedPowerUser, extension_settings: h.savedExtensions, oai_settings: h.savedPresetSettings }),
            world_names: [], themes: h.themes,
            openai_setting_names: Object.keys(h.presets || {}),
            openai_settings: Object.values(h.presets || {}).map(p => JSON.stringify(p)),
        };
        else if (['/api/avatars/get', '/api/backgrounds/all'].includes(url)) value = [];
        else if (url === '/api/characters/get') {
            const card = h.fullCards?.get(body.avatar_url);
            return card ? new Response(JSON.stringify(card)) : new Response('missing', { status: 404 });
        } else if (url === '/api/characters/merge-attributes') {
            const card = h.fullCards?.get(body.avatar);
            assert.ok(card);
            Object.assign(card.data.extensions, body.data.extensions);
            card.json_data = JSON.stringify({ data: card.data });
            return new Response('ok');
        } else if (url === '/api/characters/delete') {
            if (h.failCardDelete) return new Response('failed', { status: 500 });
            chars.splice(chars.findIndex(c => c.avatar === body.avatar_url), 1);
            h.fullCards?.delete(body.avatar_url);
            return new Response('ok');
        } else if (url === '/api/characters/all') value = chars;
        else if (url === '/api/presets/save') {
            assert.ok(h.presets[body.name]);
            h.presets[body.name] = body.preset;
            value = { name: body.name };
        }
        else if (url === '/api/characters/chats') value = h.failRead ? { error: true } : files[body.avatar_url];
        else if (url === '/api/chats/export') value = h.badBackup ? {} : { result: '{"chat_metadata":{"autoSummaryAdv_v1":{"segments":[]}}}\n' };
        else if (url === '/api/themes/delete') {
            h.themes = h.themes.filter(t => t.name !== body.name);
            return new Response('ok');
        } else if (url === '/api/chats/delete') {
            if (h.throwForAvatar === body.avatar_url) throw Error('network interrupted');
            files[body.avatar_url] = files[body.avatar_url].filter(r => r.file_name !== body.chatfile);
            return new Response('ok');
        } else throw Error('Unexpected endpoint: ' + url);
        return new Response(JSON.stringify(value));
    };
    w.eval(fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8') + '\nwindow.plugin={S,internals,openPanel,closePanel,openThemeRecovery,showChats,renderAll,finish,planRegex,regexItems};');
    await w.plugin.openPanel();
    h.$ = sel => w.document.querySelector(sel);
    h.click = sel => { const el = h.$(sel); assert.ok(el, sel); el.click(); };
    h.wait = async predicate => {
        for (let i = 0; i < 100; i++) { if (predicate()) return; await new Promise(r => setTimeout(r, 5)); }
        assert.fail('等待界面超时：' + w.document.body.textContent);
    };
    return h;
}

test('真实 DOM 操作角色入口、当前窗口保护、跨卡多选与清理完成后的刷新', async t => {
    const h = await setup(t), { w, $, click, wait } = h;
    click('.d-item'); click('[data-act="character-chats"]');
    await wait(() => w.plugin.S.chatLoads.size === 0);
    assert.equal(w.document.querySelectorAll('.d-item').length, 2);
    assert.match($('.d-list').textContent, /2020/);
    assert.match($('.d-list').textContent, /2.0 MB/);
    w.document.querySelectorAll('.d-item')[1].click();
    assert.equal($('.d-sheet [data-act="delete"]').disabled, true);
    click('.d-sheet [data-act="close"]');
    const select = $('.d-chat-filter select');
    select.value = ''; select.dispatchEvent(new w.Event('change'));
    await wait(() => w.plugin.S.chatLoads.size === 0);
    click('[data-act="enter-select"]'); click('[data-act="select-idle"]');
    assert.equal(w.plugin.S.selected.size, 2);
    assert.match($('.d-bar').textContent, /3.0 MB/);
    click('.d-bar [data-act="delete"]');
    await wait(() => !!$('.d-sheet [data-act="go"]'));
    assert.match($('.d-sheet').textContent, /注入记忆/);
    assert.match($('.d-sheet').textContent, /世界书模式/);
    click('.d-sheet [data-act="go"]');
    await wait(() => !!$('.d-sheet [data-act="done"]'));
    click('.d-sheet [data-act="done"]');
    assert.equal(w.document.querySelectorAll('.d-item').length, 1);
    assert.match($('.d-header').textContent, /聊天记录 1/);
    assert.equal(h.chars.length, 2);
    assert.equal(h.calls.filter(c => c.url === '/api/chats/delete').length, 2);
    assert.equal(h.files['a.png'][0].file_name, 'current.jsonl');
});

test('目录读取失败显示重试提示，刷新后恢复列表', async t => {
    const h = await setup(t), { w, $, click, wait } = h;
    h.failRead = true; w.plugin.showChats('a.png');
    await wait(() => w.plugin.S.chatLoads.size === 0);
    assert.match($('.d-list').textContent, /读取失败|未能读取/);
    assert.equal(w.document.querySelectorAll('.d-item').length, 0);
    h.failRead = false; click('[data-chip="refresh-chats"]');
    await wait(() => w.plugin.S.chatLoads.size === 0);
    assert.equal(w.document.querySelectorAll('.d-item').length, 2);
    assert.equal($('.d-chat-notice'), null);
});

test('备份响应不完整时执行按钮停止删除，原聊天仍在', async t => {
    const h = await setup(t), { w, $, click, wait } = h;
    w.plugin.showChats('b.png'); await wait(() => w.plugin.S.chatLoads.size === 0);
    click('.d-item'); click('.d-sheet [data-act="delete"]');
    await wait(() => !!$('.d-sheet [data-act="go"]'));
    const backup = $('.d-sheet input[type="checkbox"]'); backup.checked = true; backup.dispatchEvent(new w.Event('change'));
    h.badBackup = true; click('.d-sheet [data-act="go"]');
    await wait(() => $('.d-sheet-title')?.textContent === '出错了');
    assert.match($('.d-sheet').textContent, /什么都没删/);
    assert.equal(h.files['b.png'].length, 1);
    assert.equal(h.calls.some(c => c.url.endsWith('/delete')), false);
});

test('确认期间用户切换到选中的聊天时，执行前重新检查并保护该窗口', async t => {
    const h = await setup(t), { w, $, click, wait } = h;
    w.plugin.showChats('b.png'); await wait(() => w.plugin.S.chatLoads.size === 0);
    click('.d-item'); click('.d-sheet [data-act="delete"]');
    await wait(() => !!$('.d-sheet [data-act="go"]'));
    h.ctx.characterId = 1; h.ctx.chatId = 'old';
    click('.d-sheet [data-act="go"]');
    await wait(() => $('.d-sheet-title')?.textContent === '出错了');
    assert.match($('.d-sheet').textContent, /正在打开/);
    assert.equal(h.calls.some(c => c.url.endsWith('/delete')), false);
});

test('批量删除中途断网后重新读取目录，关闭错误页显示实际剩余记录', async t => {
    const h = await setup(t), { w, $, click, wait } = h;
    w.plugin.showChats(''); await wait(() => w.plugin.S.chatLoads.size === 0);
    click('[data-act="enter-select"]'); click('[data-act="select-idle"]');
    click('.d-bar [data-act="delete"]'); await wait(() => !!$('.d-sheet [data-act="go"]'));
    h.throwForAvatar = 'b.png'; click('.d-sheet [data-act="go"]');
    await wait(() => $('.d-sheet-title')?.textContent === '出错了');
    assert.equal(h.files['a.png'].length, 1);
    assert.equal(h.files['b.png'].length, 1);
    click('.d-sheet [data-act="done"]');
    assert.equal(w.document.querySelectorAll('.d-item').length, 2);
});

for (const scenario of ['Dark Lite', '无可用默认主题', '保存失败']) {
    test(`当前主题应急清理：${scenario}`, async t => {
        const h = await setup(t), { w, $, click, wait } = h;
        w.plugin.closePanel();
        const css = '#tavern-menu { display: none !important; }';
        Object.assign(h.ctx.powerUserSettings, { theme: '问题主题', custom_css: css, waifuMode: true });
        h.savedPowerUser = { ...h.ctx.powerUserSettings };
        h.themes = [{ name: '问题主题', custom_css: css }];
        if (scenario === 'Dark Lite') h.themes.push({ name: 'Dark Lite', custom_css: '' });
        w.document.body.classList.add('waifuMode');
        w.document.body.insertAdjacentHTML('beforeend', '<div id="tavern-menu">酒馆菜单</div><select id="themes"><option>问题主题</option><option>Dark Lite</option></select>');
        w.document.head.insertAdjacentHTML('beforeend', `<style id="custom-style">${css}</style>`);
        // Stand in for the native #themes change handler.
        w.$ = select => ({
            val(value) { select.value = value; return this; },
            trigger() { h.ctx.powerUserSettings.theme = select.value; },
        });
        w.plugin.internals.script = { saveSettings: async () => {
            h.calls.push({ url: 'saveSettings' });
            if (scenario !== '保存失败') h.savedPowerUser = { ...h.ctx.powerUserSettings };
        } };
        async function openRecovery() {
            w.history.replaceState(null, '', '?user=demo#dusted-themes');
            await w.plugin.openThemeRecovery();
            assert.equal(w.location.search, '?user=demo');
            assert.equal(w.location.hash, '');
            assert.equal(w.plugin.S.tab, 'themes');
            assert.equal($('#custom-style').sheet.disabled, true);
        }
        await openRecovery();
        w.plugin.closePanel();
        assert.equal($('#custom-style').sheet.disabled, false);
        assert.equal($('#custom-style').textContent, css);
        assert.equal(h.calls.some(c => c.url === 'saveSettings'), false);

        await openRecovery();
        click('.d-item');
        assert.equal($('.d-sheet [data-act="delete"]').disabled, false);
        click('.d-sheet [data-act="delete"]');
        await wait(() => !!$('.d-sheet [data-act="go"]'));
        assert.match($('.d-sheet').textContent, /确认保存成功后才删除主题/);
        click('.d-sheet [data-act="go"]');
        await wait(() => !!$('.d-sheet [data-act="done"]'));
        const deletes = h.calls.filter(c => c.url === '/api/themes/delete');
        if (scenario === '保存失败') {
            assert.match($('.d-sheet').textContent, /没有确认安全外观已保存/);
            assert.equal(deletes.length, 0);
            assert.equal(h.savedPowerUser.theme, '问题主题');
            assert.equal(h.themes[0].name, '问题主题');
            // The local appearance has changed, but retrying must not bypass the persisted-theme guard.
            click('.d-sheet [data-act="done"]');
            click('.d-item');
            click('.d-sheet [data-act="delete"]');
            await wait(() => !!$('.d-sheet [data-act="go"]'));
            click('.d-sheet [data-act="go"]');
            await wait(() => !!$('.d-sheet [data-act="done"]'));
            assert.match($('.d-sheet').textContent, /保存的设置仍在使用选中的主题/);
            assert.equal(h.calls.filter(c => c.url === '/api/themes/delete').length, 0);
        } else {
            assert.match($('.d-sheet').textContent, /已经删干净了/);
            assert.deepEqual(deletes.map(c => c.body), [{ name: '问题主题' }]);
            const saveIndex = h.calls.findIndex(c => c.url === 'saveSettings');
            assert.deepEqual(h.calls.slice(saveIndex, saveIndex + 3).map(c => c.url),
                ['saveSettings', '/api/settings/get', '/api/themes/delete']);
            assert.deepEqual(h.savedPowerUser, { theme: scenario === 'Dark Lite' ? 'Dark Lite' : '', custom_css: '', waifuMode: false });
            assert.deepEqual(h.themes.map(t => t.name), scenario === 'Dark Lite' ? ['Dark Lite'] : []);
            assert.equal(w.document.body.classList.contains('waifuMode'), false);
            click('.d-sheet [data-act="done"]');
            w.plugin.closePanel();
            assert.equal($('#custom-style').textContent, '');
        }
    });
}

async function regexFixture(t) {
    const h = await setup(t);
    const { w, ctx, chars } = h;
    const rule = (replaceString, disabled = false) => ({
        id: 'same-id', scriptName: '同名规则', findRegex: '<img src=x onerror=alert(1)>', replaceString, disabled,
    });
    h.global = rule('全局规则', true);
    h.localA = rule('角色 A');
    h.localB = rule('角色 B');
    h.preset = rule('预设规则');
    h.otherRule = { id: 'keep', scriptName: '保留', findRegex: 'x', replaceString: 'y' };
    const scripts = [{ type: 'folder', scripts: [{ type: 'script' }, { type: 'script' }] }];
    chars[0].data.extensions = { regex_scripts: [h.localA], tavern_helper: { scripts } };
    // Simulate shallow listing of an inactive card, with an older embedded Helper folder.
    chars[1].shallow = true;
    h.fullCards = new Map([
        ['a.png', structuredClone(chars[0])],
        ['b.png', { ...structuredClone(chars[1]), shallow: false, data: { extensions: {
            regex_scripts: [h.localB], TavernHelper_scripts: [{ type: 'folder', value: [{ id: '1' }, { id: '2' }] }], keep: true,
        } } }],
    ]);
    h.presets = { Test: { temperature: 0.7, extensions: { regex_scripts: [h.preset, h.otherRule], keep: 'yes' } } };
    const cache = structuredClone(h.presets.Test);
    const presetSettings = { extensions: { regex_scripts: [h.preset, h.otherRule, { id: 'extra', scriptName: '当前额外调整' }] } };
    ctx.getPresetManager = id => id === 'openai' ? {
        getSelectedPresetName: () => 'Test', getPresetList: () => ({ settings: presetSettings }),
        getCompletionPresetByName: () => cache,
    } : null;
    Object.assign(ctx.extensionSettings, {
        regex: [h.global, h.otherRule], character_allowed_regex: ['a.png', 'b.png'],
        tavern_helper: { script: { enabled: { characters: ['a.png', 'b.png'] }, popuped: { characters: ['b.png', 'a.png'] },
            scripts: [{ id: 'global-script' }] } },
        TavernHelper: { script: { characters_with_scripts: ['a', 'b'] } },
    });
    h.cache = cache;
    h.save = () => {
        h.savedExtensions = structuredClone(ctx.extensionSettings);
        h.savedPresetSettings = structuredClone(presetSettings);
    };
    h.save();
    ctx.saveSettingsDebounced = () => h.save();
    w.plugin.internals.script = { saveSettings: async () => { if (!h.failSettings) h.save(); } };
    await h.wait(() => !w.plugin.S.scanning);
    h.click('[data-tab="regex"]');
    h.click('[data-chip="refresh-regex"]');
    await h.wait(() => !w.plugin.S.regexRefreshing);
    h.confirmDelete = async () => {
        h.click('.d-sheet [data-act="delete"]');
        await h.wait(() => !!h.$('.d-sheet [data-act="go"]'));
    };
    h.runDelete = async () => {
        h.click('.d-sheet [data-act="go"]');
        await h.wait(() => !!h.$('.d-sheet [data-act="done"]'));
    };
    return h;
}

test('正则分类、纯文本预览与跨范围多选只删除所选规则', async t => {
    const h = await regexFixture(t), { w, $, click, wait, ctx } = h;
    const scope = $('[aria-label="正则分类"]');
    const count = () => w.document.querySelectorAll('.d-item').length;
    assert.equal(count(), 6);
    for (const [value, expected] of [['global', 2], ['character', 2], ['preset', 2], ['', 6]]) {
        scope.value = value; scope.dispatchEvent(new w.Event('change'));
        assert.equal(count(), expected);
    }
    click('.d-item');
    assert.match($('.d-sheet').textContent, /<img src=x onerror=alert\(1\)>/);
    assert.equal($('.d-sheet img'), null);
    click('.d-sheet [data-act="close"]');

    const selected = w.plugin.regexItems().filter(r => [h.global.replaceString, h.localB.replaceString, h.preset.replaceString].includes(r.rule.replaceString));
    const plan = await w.plugin.planRegex(selected.map(r => r.id));
    const saved = [];
    await plan.backup({ add: (name, data) => saved.push([name, JSON.parse(data)]) });
    assert.deepEqual(saved.map(x => x[1].replaceString), ['全局规则', '角色 B', '预设规则']);
    click('[data-act="enter-select"]');
    for (const record of selected) [...w.document.querySelectorAll('.d-item')].find(el => el.dataset.id === record.id).click();
    click('.d-bar [data-act="delete"]');
    await wait(() => !!$('.d-sheet [data-act="go"]'));
    await h.runDelete();
    assert.match($('.d-sheet').textContent, /已经删干净了/);
    assert.deepEqual(ctx.extensionSettings.regex, [h.otherRule]);
    assert.deepEqual(h.fullCards.get('a.png').data.extensions.regex_scripts, [h.localA]);
    assert.deepEqual(h.fullCards.get('b.png').data.extensions.regex_scripts, []);
    assert.equal(h.fullCards.get('b.png').data.extensions.keep, true);
    assert.equal(h.fullCards.get('b.png').data.extensions.TavernHelper_scripts.length, 1);
    assert.deepEqual(h.presets.Test, { temperature: 0.7, extensions: { regex_scripts: [h.otherRule], keep: 'yes' } });
    assert.deepEqual(structuredClone(h.cache.extensions.regex_scripts), [h.otherRule]);
    assert.equal(h.savedPresetSettings.extensions.regex_scripts.length, 2);
    assert.deepEqual(h.savedPresetSettings.extensions.regex_scripts.map(r => r.id), ['keep', 'extra']);
    assert.equal(h.calls.some(c => ['/api/characters/delete', '/api/presets/delete'].includes(c.url)), false);
});

test('选中后卡内正则变化时拒绝覆盖；全局设置保存失败时还原', async t => {
    const h = await regexFixture(t), { w, $, ctx } = h;
    const rows = w.plugin.regexItems();
    const local = await w.plugin.planRegex([rows.find(r => r.owner === 'b.png').id]);
    h.fullCards.get('b.png').data.extensions.regex_scripts[0].replaceString = '新编辑';
    await assert.rejects(local.run(() => {}), /已变更/);
    assert.equal(h.calls.some(c => c.url === '/api/characters/merge-attributes'), false);

    h.failSettings = true;
    h.click('.d-item');
    await h.confirmDelete();
    await h.runDelete();
    assert.match($('.d-sheet').textContent, /未能确认全局正则已保存/);
    assert.deepEqual(ctx.extensionSettings.regex, [h.global, h.otherRule]);
});

test('删卡确认列出内置资源，删除成功才清对应授权，共享资源和其他卡保留', async t => {
    const h = await regexFixture(t), { $, click, ctx } = h;
    click('[data-tab="chars"]');
    const row = [...h.w.document.querySelectorAll('.d-item')].find(el => el.dataset.id === 'b.png');
    row.click();
    assert.match($('.d-sheet').textContent, /卡内酒馆助手脚本2 个/);
    await h.confirmDelete();
    assert.match($('.d-sheet').textContent, /卡内局部正则1 条/);
    assert.match($('.d-sheet').textContent, /卡内酒馆助手脚本2 个/);
    h.failCardDelete = true;
    await h.runDelete();
    assert.match($('.d-sheet').textContent, /有 1 项没删掉/);
    assert.equal(h.fullCards.has('b.png'), true);
    assert.deepEqual(h.savedExtensions.character_allowed_regex, ['a.png', 'b.png']);
    assert.deepEqual(h.savedExtensions.tavern_helper.script.enabled.characters, ['a.png', 'b.png']);
    click('.d-sheet [data-act="done"]');
    h.failCardDelete = false;
    [...h.w.document.querySelectorAll('.d-item')].find(el => el.dataset.id === 'b.png').click();
    await h.confirmDelete();
    await h.runDelete();
    assert.match($('.d-sheet').textContent, /已经删干净了/);
    assert.equal(h.fullCards.has('b.png'), false);
    assert.equal(ctx.characters[0].data.extensions.tavern_helper.scripts.length, 1);
    const es = h.savedExtensions;
    assert.deepEqual(es.character_allowed_regex, ['a.png']);
    assert.deepEqual(es.tavern_helper.script.enabled.characters, ['a.png']);
    assert.deepEqual(es.tavern_helper.script.popuped.characters, ['a.png']);
    assert.deepEqual(es.TavernHelper.script.characters_with_scripts, ['a']);
    assert.deepEqual(es.tavern_helper.script.scripts, [{ id: 'global-script' }]);
    assert.deepEqual(es.regex, [h.global, h.otherRule]);
    assert.equal(h.presets.Test.extensions.regex_scripts.length, 2);
});

test('长列表分批显示，搜索覆盖未展开的角色，筛选移除隐藏选择，切换视图后记住偏好', async t => {
    const h = await setup(t), { w, click, $ } = h;
    h.chars.push(...Array.from({length: 120}, (_, i) => ({ avatar: i + '.png', name: '新角色' + i, data: { extensions: {} } })));
    w.plugin.renderAll();
    const count = () => w.document.querySelectorAll('.d-item').length;
    assert.equal(count(), 60);
    click('[data-more]');
    assert.equal(count(), 120);
    click('[data-act="enter-select"]');
    click('[data-act="select-idle"]');
    assert.equal(w.plugin.S.selected.size, 121);
    assert.equal(w.plugin.S.selected.has('a.png'), false);
    const input = $('.d-search input');
    input.value = '新角色119';
    input.dispatchEvent(new w.Event('input'));
    assert.equal(count(), 1);
    assert.deepEqual([...w.plugin.S.selected], ['119.png']);
    click('[data-clear]');
    assert.equal(count(), 60);
    click('[data-act="clear-selection"]');
    assert.equal(w.plugin.S.selected.size, 0);
    click('[data-chip="view"]');
    assert.ok($('.d-row img'));
    w.plugin.closePanel();
    await w.plugin.openPanel();
    assert.ok($('.d-row img'));
});

test('打开面板不下载简略卡和世界书正文，引用不完整时不自动勾选或连删世界书', async t => {
    const h = await setup(t), { w, click, $, wait, ctx } = h;
    w.plugin.closePanel();
    h.chars[0].shallow = true;
    h.chars[1].data.extensions.world = '档案';
    await w.plugin.openPanel();
    w.plugin.S.worldNames = ['档案', '另一本'];
    assert.equal(h.calls.some(c => c.url === '/api/characters/get'), false);
    click('[data-tab="worlds"]');
    await wait(() => !w.plugin.S.scanning);
    assert.equal(h.calls.some(c => c.url === '/api/worldinfo/get'), false);
    assert.match($('.d-list').textContent, /引用待核实/);
    click('[data-act="enter-select"]');
    click('[data-act="select-idle"]');
    assert.equal(w.plugin.S.selected.size, 0);
    click('[data-tab="chars"]');
    click('[data-id="b.png"]');
    click('.d-sheet [data-act="delete"]');
    await wait(() => !!$('.d-sheet [data-act="go"]'));
    assert.match($('.d-sheet').textContent, /无法排除其他引用/);
    ctx.saveSettingsDebounced = () => {};
    click('.d-sheet [data-act="go"]');
    await wait(() => !!$('.d-sheet [data-act="done"]'));
    assert.equal(h.calls.filter(c => c.url === '/api/characters/delete').length, 1);
    assert.equal(h.calls.some(c => c.url === '/api/worldinfo/delete'), false);
});

test('删卡时目录读取失败必须中止，不能按无聊天处理', async t => {
    const h = await setup(t);
    h.failRead = true;
    h.click('[data-id="b.png"]');
    h.click('.d-sheet [data-act="delete"]');
    await h.wait(() => /清点失败/.test(h.$('.d-sheet-title').textContent));
    assert.equal(h.$('.d-sheet [data-act="go"]'), null);
    assert.equal(h.calls.some(c => c.url.endsWith('/delete')), false);
});

test('关闭再打开面板，过期的加载和删除确认响应不能覆盖新面板', async t => {
    const h = await setup(t), { w, click, $ } = h;
    const { openPanel, closePanel } = w.plugin;
    const orig = w.fetch;
    let release;
    const delay = url => {
        w.fetch = (request, opts) => request === url
            ? new Promise(resolve => { release = () => resolve(orig(request, opts)); })
            : orig(request, opts);
    };
    closePanel();
    delay('/api/settings/get');
    const previous = openPanel();
    closePanel();
    w.fetch = orig;
    await openPanel();
    const first = $('.d-item');
    release();
    await previous;
    assert.equal($('.d-item'), first);
    delay('/api/characters/chats');
    click('[data-id="b.png"]');
    click('.d-sheet [data-act="delete"]');
    await h.wait(() => h.calls.some(c => c.url === '/api/settings/get') && /正在清点/.test($('.d-sheet').textContent));
    await new Promise(r => setTimeout(r, 0));
    closePanel();
    w.fetch = orig;
    await openPanel();
    click('[data-id="a.png"]');
    release();
    await new Promise(r => setTimeout(r, 10));
    assert.equal($('.d-sheet-title').textContent, '角色 A');
    assert.equal($('.d-sheet [data-act="go"]'), null);
});
