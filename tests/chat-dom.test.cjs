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
    const h = { w, ctx, chars, files, calls, failRead: false, badBackup: false };
    w.jQuery = () => {};
    w.matchMedia = () => ({ matches: false });
    w.TextEncoder = TextEncoder; w.Blob = Blob;
    w.SillyTavern = { getContext: () => ctx };
    w.localStorage.setItem('dusted-backup', 'off');
    w.fetch = async (url, options = {}) => {
        const body = JSON.parse(options.body || '{}'); calls.push({ url, body });
        let value;
        if (url === '/api/settings/get') value = { settings: '{}', world_names: [] };
        else if (['/api/avatars/get', '/api/backgrounds/all'].includes(url)) value = [];
        else if (url === '/api/characters/chats') value = h.failRead ? { error: true } : files[body.avatar_url];
        else if (url === '/api/chats/export') value = h.badBackup ? {} : { result: '{"chat_metadata":{"autoSummaryAdv_v1":{"segments":[]}}}\n' };
        else if (url === '/api/chats/delete') {
            if (h.throwForAvatar === body.avatar_url) throw Error('network interrupted');
            files[body.avatar_url] = files[body.avatar_url].filter(r => r.file_name !== body.chatfile);
            return new Response('ok');
        } else throw Error('Unexpected endpoint: ' + url);
        return new Response(JSON.stringify(value));
    };
    w.eval(fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8') + '\nwindow.plugin={S,openPanel,showChats,renderAll,finish};');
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
