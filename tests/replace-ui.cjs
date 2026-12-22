const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = path.resolve(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const filters = [
    {type:'persona', name:'local.png', state:'required'},
    {type:'character', name:'old', state:'excluded'},
    {type:'tag', name:'night', state:'oneOf'},
];
const newCard = {
    spec: 'chara_card_v2', data: {
        name: '新版', description: '新设定', first_mes: '新开场白',
        character_book: { name: '外来书名', entries: [{ id: 0, keys: ['猫'], content: '新的世界', enabled: true, character_filter: filters },
            { id: 17, keys: ['云'], content: '第二条', enabled: true, extensions: { character_filter: [filters[1]] } }] },
        extensions: { world: '不可覆盖', fav: false, regex_scripts: [{ scriptName: '新正则' }], tavern_helper: { scripts: [{id:'new'}] } },
    }, avatar: 'other.png', chat: 'other',
};

async function run(browser) {
    const page = await browser.newPage({ viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true });
    page.setDefaultTimeout(5500);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('http://dusted.test/**', r => {
        const name = new URL(r.request().url()).pathname;
        if (name === '/ext/replace.js') return r.fulfill({ contentType:'text/javascript', body:read('replace.js') });
        if (name === '/ext/index.js') return r.fulfill({ contentType:'text/javascript', body:read('index.js') +
            '\nwindow.plugin={S,internals,openPanel,hideSheet,renderAll};' });
        return r.fulfill({ contentType:'text/html', body:'<meta name="viewport" content="width=device-width,initial-scale=1"><body></body>' });
    });
    await page.goto('http://dusted.test');
    await page.addStyleTag({ content: read('style.css') });
    await page.evaluate(() => {
        window.jQuery = () => {};
        window.calls = [];
        window.card = { avatar:'old.png', name:'原角色', chat:'我的窗口', fav:true, create_date:'2021-02-01',
            data:{ name:'原角色', description:'原设定', first_mes:'原开场白', tags:['旧标签'],
                extensions:{ fav:true, world:'原书', custom:'仅本地', regex_scripts:[{scriptName:'旧正则'}] } } };
        window.worlds = { 原书:{entries:{0:{uid:0,content:'旧条目'}}}, 不可覆盖:{entries:{}} };
        window.preset = { name:'原预设', temperature:0.8, prompts:[] };
        window.live = [structuredClone(preset)];
        window.manager = { getSelectedPresetName:()=> '原预设', getPresetList:()=>({ presets:live,preset_names:{原预设:0} }),
            findPreset:()=> '0', selectPreset:async value=>{window.applied=value;} };
        const ctx = { characters:[structuredClone(card)], characterId:0, chatId:card.chat, powerUserSettings:{}, extensionSettings:{},
            getRequestHeaders:()=>({}), getPresetManager:()=>manager, chatCompletionSettings:{preset_settings_openai:'原预设'} };
        window.SillyTavern = { getContext:()=>ctx };
        const canvas = document.createElement('canvas');
        canvas.width=4; canvas.height=4;
        const c=canvas.getContext('2d'); c.fillStyle='#123456'; c.fillRect(0,0,4,4);
        window.blankPNG = window.png = canvas.toDataURL().split(',')[1];
        window.fetch = async (url, opts={}) => {
            const body = JSON.parse(opts.body || '{}');
            calls.push({url, body});
            if (url === '/characters/old.png') return new Response(Uint8Array.from(atob(png), x=>x.charCodeAt(0)), {status:window.badBackup?500:200});
            if (url === '/api/characters/get') return Response.json(card);
            if (url === '/api/characters/edit') {
                if (window.failEdit) return new Response(null, {status:500});
                const data = JSON.parse(body.json_data).data;
                if (window.writePNG) {
                    const result = await window.writePNG(body, png);
                    window.png = result.png;
                    window.card = result.card;
                } else {
                    window.card = { ...card, name:body.ch_name, chat:body.chat, create_date:body.create_date, data };
                }
                return new Response('OK');
            }
            if (url === '/api/settings/get') return Response.json({settings:'{}',world_names:Object.keys(worlds),
                openai_setting_names:['原预设'], openai_settings:[JSON.stringify(preset)]});
            if (url === '/api/worldinfo/get') return Response.json(worlds[body.name]);
            if (url === '/api/worldinfo/edit') { worlds[body.name]=body.data; return Response.json({ok:true}); }
            if (url === '/api/presets/save') {
                if (!window.ignoreSave) window.preset=body.preset;
                return Response.json({name:body.name});
            }
            if (['/api/avatars/get','/api/backgrounds/all'].includes(url)) return Response.json([]);
            throw Error('Unexpected request ' + url);
        };
    });
    await page.addScriptTag({ url:'http://dusted.test/ext/index.js', type:'module' });
    await page.evaluate(async () => {
        plugin.internals.wi = {
            worldInfoCache:new Map(), newWorldInfoEntryDefinition:{characterFilter:{type:'array'}},
            convertCharacterBook:b=>({entries:Object.fromEntries(b.entries.map(e=>[e.id,{uid:e.id,key:e.keys,content:e.content}]))}),
        };
        await plugin.openPanel();
    });
    const tap = sel => page.locator(sel).tap();
    const title = text => page.locator('.d-sheet-title').filter({hasText:text}).waitFor();
    const select = async (tab, data, png=false) => {
        await tap('[data-tab="'+tab+'"]');
        await page.locator('.d-item').first().tap();
        assert.ok(await page.locator('.d-detail-actions').evaluate(e=>e.scrollWidth<=e.clientWidth));
        const picker=page.waitForEvent('filechooser');
        await tap('[data-act="replace"]');
        await (await picker).setFiles({name:png?'新版.png':'新版.json',mimeType:png?'image/png':'application/json',
            buffer:png?data:Buffer.from(JSON.stringify(data))});
    };
    async function apply(expect='替换完成',backup=false) {
        const box=page.locator('[data-before]');
        assert.ok(await box.isChecked());
        if (!backup) await box.uncheck();
        await tap('[data-act="apply"]');
        await title(expect);
    }
    const finish=()=>tap('[data-act="finish"]');
    const writes=()=>page.evaluate(()=>calls.filter(x=>/\/(edit|save|delete|import)$/.test(x.url)).length);
    try {
        await select('chars',newCard);
        await title('替换角色卡');
        assert.equal(await writes(),0);
        await page.locator('[data-field="greetings"]').uncheck();
        assert.equal(await page.locator('[data-world-mode]').inputValue(),'create');
        assert.ok(await page.locator('.d-sheet').evaluate(e=>e.scrollWidth<=e.clientWidth));
        await page.screenshot({path:path.join(root,'work','replacement.png')});
        const download=page.waitForEvent('download');
        await apply('替换完成',true);
        const zip=fs.readFileSync(await (await download).path());
        assert.ok(zip.includes('角色卡/old.png'));
        const result=await page.evaluate(()=>({card,worlds,body:calls.find(c=>c.url==='/api/characters/edit').body}));
        assert.equal(result.card.avatar,'old.png');
        assert.equal(result.card.chat,'我的窗口');
        assert.equal(result.card.data.description,'新设定');
        assert.equal(result.card.data.first_mes,'原开场白');
        assert.equal(result.card.data.extensions.custom,'仅本地');
        assert.equal(result.card.data.extensions.fav,true);
        assert.equal(result.card.data.extensions.regex_scripts[0].scriptName,'新正则');
        assert.equal(result.card.data.extensions.tavern_helper.scripts[0].id,'new');
        assert.equal(result.card.data.character_book.entries[0].content,'新的世界');
        assert.equal(result.worlds.原书.entries[0].content,'旧条目');
        assert.equal(result.worlds[result.card.data.extensions.world].entries[0].content,'新的世界');
        const linked = result.worlds[result.card.data.extensions.world].entries;
        assert.deepEqual(linked[0].characterFilter, filters);
        assert.deepEqual(linked[17].characterFilter, [filters[1]]);
        console.log('PASS: 1.20 character, tag and persona filters survive embedded book conversion by entry ID');
        assert.equal(result.body.avatar_url,'old.png');
        assert.equal('avatar' in result.body,false);
        assert.equal('file' in result.body,false);
        assert.match(await page.locator('.d-sheet').innerText(),/像素已核对/);
        await finish();
        console.log('PASS: JSON card, selected groups, linked copy, preserved cover, chat, favorites and original PNG backup');

        const encoded=await page.evaluate(source=>{
            const a=Uint8Array.from(atob(blankPNG), c=>c.charCodeAt(0));
            const rest=new TextEncoder().encode('ccv3\0'+btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(source)))));
            const chunk=new Uint8Array(rest.length+12);
            new DataView(chunk.buffer).setUint32(0,rest.length);
            chunk.set([116,69,88,116],4); chunk.set(rest,8);
            return [...a.slice(0,-12),...chunk,...a.slice(-12)];
        },{name:'PNG 设定',description:'来自 PNG',extensions:{regex_scripts:[]}});
        await select('chars',Buffer.from(encoded),true);
        await apply();
        assert.deepEqual(await page.evaluate(()=>[card.data.name,card.data.extensions.regex_scripts.length,card.data.character_book.entries.length]),['PNG 设定',0,2]);
        await finish();
        console.log('PASS: PNG text import, explicit empty regex list and preservation of omitted book');

        await select('worlds',{name:'别的书',entries:{1:{uid:1,key:['新'],content:'替换条目'}}});
        await apply();
        assert.deepEqual(await page.evaluate(()=>worlds.原书),{name:'原书',entries:{1:{uid:1,key:['新'],content:'替换条目'}}});
        await finish();
        console.log('PASS: replace standalone world under the original name');
        await select('presets',{name:'另一个名字',temperature:0.2,prompts:[]});
        await apply();
        assert.deepEqual(await page.evaluate(()=>[preset.name,preset.temperature,live[0].temperature,applied]),['原预设',0.2,0.2,'0']);
        await finish();
        console.log('PASS: preset target and active preset re-application');

        const previous=await writes();
        await select('presets',newCard);
        await title('无法替换');
        await tap('.d-sheet [data-act="close"]');
        await select('presets',{temperature:0.3});
        await tap('.d-sheet [data-act="cancel"]');
        await select('worlds',{entries:{}});
        await title('替换世界书');
        await page.evaluate(()=>{worlds.原书.entries[1].content='另一个窗口刚修改';});
        await apply('未替换');
        await finish();
        await page.evaluate(()=>{window.badBackup=true;});
        await select('chars',newCard);
        await apply('未替换',true);
        await finish();
        assert.equal(await writes(),previous);
        console.log('PASS: wrong file, cancellation, stale target and failed backup never write');
        await page.evaluate(()=>{window.badBackup=false;window.ignoreSave=true;});
        await select('presets',{temperature:0.7});
        await apply('未能确认全部写入');
        await finish();
        await page.evaluate(()=>{window.failEdit=true;});
        await select('chars',newCard);
        await page.locator('[data-world-mode]').selectOption('overwrite');
        await apply('未能确认全部写入');
        assert.match(await page.locator('.d-sheet').innerText(),/独立世界书尚未修改/);
        await finish();
        await page.evaluate(()=>{window.failEdit=false;});
        const update=structuredClone(newCard);
        update.data.character_book.entries[0].content='更新绑定书';
        await select('chars',update);
        await page.locator('[data-world-mode]').selectOption('overwrite');
        await apply();
        assert.equal(await page.evaluate(()=>worlds[card.data.extensions.world].entries[0].content),'更新绑定书');
        await finish();
        update.data.character_book.entries[0].content='仅存卡内';
        await select('chars',update);
        await page.locator('[data-world-mode]').selectOption('keep');
        await apply();
        assert.equal(await page.evaluate(()=>worlds[card.data.extensions.world].entries[0].content),'更新绑定书');
        assert.equal(await page.evaluate(()=>card.data.character_book.entries[0].content),'仅存卡内');
        assert.equal(await page.evaluate(()=>Object.keys(worlds).length),3);
        console.log('PASS: explicit linked overwrite and embedded-only modes');
        assert.equal(await page.evaluate(()=>calls.some(c=>/\/(delete|import)$/.test(c.url))),false);
        assert.deepEqual(errors,[]);
        console.log('PASS: skipped write and partial failure detected without delete/import requests');
    } catch(error) {
        console.error(errors,await page.locator('.d-sheet').innerText());
        throw error;
    }
}

(async()=>{
    fs.mkdirSync(path.join(root,'work'),{recursive:true});
    const browser=await chromium.launch({headless:true,executablePath:process.env.DUSTED_BROWSER_EXECUTABLE});
    try {await run(browser);} finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
