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
        if (url === '/api/settings/get') value = { settings: JSON.stringify({ power_user: h.savedPowerUser }), world_names: [], themes: h.themes };
        else if (['/api/avatars/get', '/api/backgrounds/all'].includes(url)) value = [];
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
    w.eval(fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8') + '\nwindow.plugin={S,internals,openPanel,closePanel,openThemeRecovery,showChats,renderAll,finish};');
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
