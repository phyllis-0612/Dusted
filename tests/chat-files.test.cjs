const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));

function harness() {
    const chars = [{ avatar: 'a.png', name: '相同名字', chat: 'current' }, { avatar: 'b.png', name: '相同名字' }];
    const ctx = { characters: chars, characterId: 0, chatId: 'current', extensionSettings: {}, getRequestHeaders: () => ({ 'Content-Type': 'application/json' }) };
    const files = new Map([
        ['a.png', [{ file_name: 'old.jsonl', file_size: '2 MB', chat_items: 100, last_mes: '2020-01-02T03:04:00Z' },
            { file_name: 'current.jsonl', file_size: '4 KB', chat_items: 4, last_mes: '2026-10-31T01:02:00Z' }]],
        ['b.png', [{ file_name: 'old.jsonl', file_size: '1.5 MB', chat_items: 2, last_mes: '2021-01-02T03:04:00Z' }]],
    ]);
    const raw = '{"chat_metadata":{"autoSummaryAdv_v1":{"segments":[{"text":"完整记忆"}],"threadNodes":[]},"autoSummaryAdv_v1_backup":{"segments":[]}}}\n{"mes":"原文","extra":{"stImageAtelier":{"tags":[]}}}\n';
    const calls = [];
    const h = { ctx, chars, files, raw, calls, failRead: false, failDelete: false, badExport: false };
    const sandbox = { console: { warn() {} }, Date, TextEncoder, Blob, Response,
        jQuery() {}, document: {}, SillyTavern: { getContext: () => ctx },
        fetch: async (url, options) => {
            const body = JSON.parse(options.body || '{}'); calls.push({ url, body });
            if (url === '/api/characters/chats') {
                if (h.failRead) return new Response(JSON.stringify({ error: true }));
                return new Response(JSON.stringify(files.get(body.avatar_url) || []));
            }
            if (url === '/api/chats/export') return new Response(JSON.stringify(h.badExport ? { message: 'missing' } : { result: raw }));
            if (url === '/api/chats/delete') {
                if (h.failDelete) return new Response('failed', { status: 503 });
                files.set(body.avatar_url, files.get(body.avatar_url).filter(r => r.file_name !== body.chatfile));
                return new Response('ok'); // 酒馆 1.14 的纯文本响应
            }
            throw new Error('Unexpected endpoint ' + url);
        },
    };
    vm.createContext(sandbox);
    vm.runInContext(source + '\nthis.plugin = {S, chatSize, chatTime, chatLock, chatId, readCharacterChats, loadChatIndex, loadChatFilter, itemsFor, visibleItems, planChats};', sandbox);
    h.p = sandbox.plugin;
    return h;
}

async function ready(h, avatar = '') {
    h.p.S.chatAvatar = avatar;
    h.p.S.tab = 'chats';
    await h.p.loadChatFilter();
}

test('懒读取聊天索引，包含角色、时间、文件大小，重名角色和文件不会串号', async () => {
    const h = harness(); await ready(h);
    const items = h.p.itemsFor('chats');
    assert.equal(items.length, 3);
    assert.equal(new Set(items.map(r => r.id)).size, 3);
    assert.equal(items.find(r => r.avatar === 'b.png').size, 1.5 * 1024 ** 2);
    assert.equal(items.find(r => r.file === 'current.jsonl').locked.length > 0, true);
    assert.equal(h.calls.length, 2);
    assert.ok(h.calls.every(c => c.url === '/api/characters/chats' && !c.body.metadata));
    assert.deepEqual(plain(h.p.visibleItems().map(r => r.avatar)), ['a.png', 'b.png', 'a.png']);
    h.p.S.sortSize = true;
    assert.deepEqual(plain(h.p.visibleItems().map(r => r.size)), [2 * 1024 ** 2, 1.5 * 1024 ** 2, 4096]);
    h.p.S.onlyIdle.chats = true;
    assert.equal(h.p.visibleItems().length, 2);
});

test('读取指定角色不会扫描所有卡；刷新重新读取并清理过期缓存', async () => {
    const h = harness(); await ready(h, 'b.png');
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].body.avatar_url, 'b.png');
    h.files.set('b.png', []);
    await h.p.loadChatFilter(true);
    assert.equal(h.p.itemsFor('chats').length, 0);
});

test('同一角色并发读取合并为一条请求', async () => {
    const h = harness();
    await Promise.all([h.p.loadChatIndex('a.png'), h.p.loadChatIndex('a.png')]);
    assert.equal(h.calls.length, 1);
});

test('多角色批量删除精确匹配头像与文件名，验证刷新不删除卡片、世界书或其他聊天', async () => {
    const h = harness(); await ready(h);
    const ids = h.p.itemsFor('chats').filter(r => r.file === 'old.jsonl').map(r => r.id);
    const plan = await h.p.planChats(ids);
    assert.equal(plan.size, 3.5 * 1024 ** 2);
    assert.match(plan.note, /注入记忆/); assert.match(plan.note, /世界书模式/);
    await plan.run(() => {});
    assert.deepEqual(plain(await plan.verify()), []);
    assert.equal(h.chars.length, 2);
    assert.deepEqual(h.files.get('a.png').map(r => r.file_name), ['current.jsonl']);
    assert.deepEqual(h.files.get('b.png'), []);
    assert.equal(h.p.itemsFor('chats').length, 1);
    assert.equal(h.calls.filter(c => c.url === '/api/chats/delete').length, 2);
    assert.equal(h.calls.some(c => /characters\/delete|worldinfo\/delete/.test(c.url)), false);
});

test('备份保留原始 JSONL 字节内容，包括聊天头的结绳记忆和压缩备份', async () => {
    const h = harness(); await ready(h);
    const plan = await h.p.planChats([h.p.chatId('b.png', 'old.jsonl')]);
    const written = [];
    await plan.backup({ add: (...args) => written.push(args) }, () => {});
    assert.equal(written.length, 1);
    assert.equal(written[0][0], '聊天记录/b.png/old.jsonl');
    assert.equal(written[0][1], h.raw);
    assert.equal(h.calls.some(c => c.url.endsWith('/delete')), false);
    h.badExport = true;
    await assert.rejects(plan.backup({ add() { assert.fail('Invalid backup'); } }, () => {}), /完整聊天备份/);
});

test('当前窗口、选中后切换到该窗口、无法确认窗口时均拦截删除', async () => {
    const h = harness(); await ready(h);
    await assert.rejects(h.p.planChats([h.p.chatId('a.png', 'current.jsonl')]), /正在打开/);
    const plan = await h.p.planChats([h.p.chatId('b.png', 'old.jsonl')]);
    h.ctx.characterId = 1; h.ctx.chatId = 'old';
    await assert.rejects(plan.run(() => {}), /正在打开/);
    h.ctx.chatId = undefined;
    await assert.rejects(plan.run(() => {}), /无法确认/);
    assert.equal(h.calls.some(c => c.url.endsWith('/delete')), false);
});

test('删除失败和读取失败不会伪装成删除成功或空列表', async () => {
    const h = harness(); await ready(h);
    const plan = await h.p.planChats([h.p.chatId('b.png', 'old.jsonl')]);
    h.failDelete = true;
    await plan.run(() => {});
    assert.equal((await plan.verify()).length, 1);
    h.failRead = true;
    assert.match((await plan.verify())[0], /无法核对/);
    assert.equal(h.p.S.chatErrors.has('b.png'), true);
    assert.equal(h.p.S.chatLists.has('b.png'), false);
});

test('已被外部删除的选项不再发删除请求', async () => {
    const h = harness(); await ready(h);
    h.files.set('b.png', []);
    await assert.rejects(h.p.planChats([h.p.chatId('b.png', 'old.jsonl')]), /已不存在/);
    assert.equal(h.calls.some(c => c.url.endsWith('/delete')), false);
});

test('大小和时间不伪造未知值，兼容酒馆旧日期格式与 KB/MB', () => {
    const h = harness(), p = h.p;
    assert.equal(p.chatSize('12 KB'), 12288);
    assert.equal(p.chatSize('1.5 MiB'), 1572864);
    assert.equal(p.chatSize('0 B'), 0);
    assert.equal(p.chatSize('no data'), null);
    assert.equal(p.chatTime('not a date'), null);
    assert.equal(p.chatTime('2024-1-2 @03h 04m 05s 006ms'), new Date(2024, 0, 2, 3, 4, 5, 6).getTime());
});

test('拒绝异常文件名；扫描面板关闭后迟到响应不回填过期数据', async () => {
    const h = harness();
    h.files.set('b.png', [{ file_name: '../other.jsonl' }]);
    await assert.rejects(h.p.loadChatIndex('b.png'), /文件名异常/);
    h.files.set('b.png', [{ file_name: 'valid.jsonl' }]);
    const request = h.p.loadChatIndex('b.png', true);
    h.p.S.chatEpoch++;
    await request;
    assert.equal(h.p.S.chatLists.has('b.png'), false);
});
