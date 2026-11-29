// multi-sub/selftest.mjs
// 多订阅分发层的自测：用内存 KV 跑通 /sub 分发、admin 增删改查、?sub= 读写配置。
// 只依赖 Web 标准 API（Request/Response/crypto），可在 Node 与 CI 中直接跑。
import { createHash } from 'node:crypto';

/** Node 的 WebCrypto 不一定支持 MD5，worker 顶层算式依赖它，导入前先垫一层。 */
export function 安装MD5垫片() {
    const 原始 = globalThis.crypto?.subtle;
    if (!原始) throw new Error('当前运行环境没有 crypto.subtle');
    try {
        Object.defineProperty(globalThis.crypto, 'subtle', {
            configurable: true,
            value: {
                async digest(算法, 数据) {
                    if (String(算法).toUpperCase() === 'MD5') {
                        const h = createHash('md5').update(Buffer.from(数据)).digest();
                        return h.buffer.slice(h.byteOffset, h.byteOffset + h.byteLength);
                    }
                    return 原始.digest(算法, 数据);
                },
                importKey: (...a) => 原始.importKey(...a),
                deriveBits: (...a) => 原始.deriveBits(...a),
                encrypt: (...a) => 原始.encrypt(...a),
                decrypt: (...a) => 原始.decrypt(...a),
                sign: (...a) => 原始.sign(...a),
                verify: (...a) => 原始.verify(...a),
                generateKey: (...a) => 原始.generateKey(...a),
                exportKey: (...a) => 原始.exportKey(...a),
            },
        });
    } catch { /* 已被别处定义则忽略 */ }
}

const md5 = (s) => createHash('md5').update(s, 'utf8').digest('hex');
const MD5MD5 = (s) => { const a = md5(s); return md5(a.slice(7, 27)); };

/**
 * @param {{ default: { fetch: Function } }} 模块 已导入的 worker 模块
 * @param {{ 静默?: boolean }} 选项
 * @returns {Promise<{ 结果: {名: string, 通过: boolean}[], 失败数: number }>}
 */
export async function 运行自测(模块, 选项 = {}) {
    const 静默 = !!选项.静默;

    const ADMIN = 'testadmin', KEY = 'testkey', HOST = 'scmec.cc.cd';
    const userIDMD5 = MD5MD5(ADMIN + KEY);
    const userID = [
        userIDMD5.slice(0, 8), userIDMD5.slice(8, 12),
        '4' + userIDMD5.slice(13, 16), '8' + userIDMD5.slice(17, 20),
        userIDMD5.slice(20),
    ].join('-');
    const 默认TOKEN = MD5MD5(HOST + userID);
    const 自定义TOKEN = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const 停用TOKEN = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

    const 内存 = new Map();
    const KV = {
        async get(k) { return 内存.has(k) ? 内存.get(k) : null; },
        async put(k, v) { 内存.set(k, v); },
        async delete(k) { 内存.delete(k); },
    };
    const env = { ADMIN, KEY, HOST, KV };
    const ctx = { waitUntil() {} };
    const UA = 'v2rayN/7.0';

    async function 请求(路径, init = {}) {
        const req = new Request('https://' + HOST + 路径, {
            headers: { 'User-Agent': UA, ...(init.headers || {}) },
            method: init.method || 'GET',
            body: init.body,
        });
        try {
            Object.defineProperty(req, 'cf', { value: { colo: 'HKG', asn: 0, country: 'HK', city: 'HK', region: '', timezone: '' } });
        } catch { /* 忽略 */ }
        return 模块.default.fetch(req, env, ctx);
    }

    const 结果 = [];
    const 断言 = (名, 通过, 详情 = '') => {
        结果.push({ 名, 通过 });
        if (!静默) console.log((通过 ? '✅ ' : '❌ ') + 名 + (详情 ? '  → ' + 详情 : ''));
    };
    const 解码 = async (r) => {
        const t = await r.text();
        if (!t) return '';
        try {
            const d = Buffer.from(t, 'base64').toString('utf8');
            return d.includes('://') ? d : t;
        } catch { return t; }
    };

    // ---- 配置初始化 ----
    const 首访 = await 请求('/sub?token=' + 默认TOKEN + '&target=mixed');
    断言('空 KV 首访自动初始化配置', 首访.status === 200 && 内存.has('config.json'), 'status=' + 首访.status);

    const 基础 = JSON.parse(内存.get('config.json'));
    基础.优选订阅生成.local = true;
    基础.优选订阅生成.本地IP库.随机IP = false;
    基础.优选订阅生成.本地IP库.随机数量 = 8;
    基础.优选订阅生成.SUBNAME = '默认订阅';
    内存.set('config.json', JSON.stringify(基础, null, 2));

    const 克隆 = (名称) => JSON.stringify({ ...基础, 优选订阅生成: { ...基础.优选订阅生成, SUBNAME: 名称 } }, null, 2);
    内存.set('config.s1.json', 克隆('同事A订阅'));
    内存.set('config.s2.json', 克隆('已停用订阅'));
    内存.set('ADD.txt', '1.1.1.1:443#default-edge');
    内存.set('ADD.s1.txt', '2.2.2.2:8443#s1-edge\n3.3.3.3:2053#s1-edge2');
    内存.set('subs.json', JSON.stringify({
        [自定义TOKEN]: { id: 's1', name: '同事A订阅', disabled: false },
        [停用TOKEN]: { id: 's2', name: '已停用订阅', disabled: true },
    }));

    // ---- 分发隔离 ----
    const 默认正文 = await 解码(await 请求('/sub?token=' + 默认TOKEN + '&target=mixed'));
    断言('默认订阅含自己的 IP', 默认正文.includes('1.1.1.1'), 默认正文.split('\n').filter(Boolean).length + ' 行');
    断言('默认订阅不含他人 IP', !默认正文.includes('2.2.2.2'));

    const 自定义响应 = await 请求('/sub?token=' + 自定义TOKEN + '&target=mixed');
    const 自定义正文 = await 解码(自定义响应);
    const 自定义CD = 自定义响应.headers.get('Content-Disposition') || '';
    断言('自定义订阅含自己的 IP', 自定义正文.includes('2.2.2.2') && 自定义正文.includes('3.3.3.3'), 自定义正文.split('\n').filter(Boolean).length + ' 行');
    断言('自定义订阅不含默认 IP', !自定义正文.includes('1.1.1.1'));
    断言('自定义订阅用自己备注名', decodeURIComponent(自定义CD).includes('同事A订阅'), 自定义CD.slice(0, 60));

    断言('停用订阅 404', (await 请求('/sub?token=' + 停用TOKEN)).status === 404);
    const 无效 = await 请求('/sub?token=deadbeef');
    const 无效正文 = await 解码(无效);
    断言('无效 token 不吐节点', 无效.status !== 200 || !无效正文.includes('vless://'), 'status=' + 无效.status);

    // ---- admin 管理接口 ----
    const auth = MD5MD5(UA + KEY + ADMIN);
    const 带Admin = (额外 = {}) => ({ Cookie: 'auth=' + auth, ...额外 });

    const 列表 = JSON.parse(await (await 请求('/admin/subs.json', { headers: 带Admin() })).text());
    断言('admin 列出 2 条订阅', Array.isArray(列表.subs) && 列表.subs.length === 2, 'defaultToken=' + String(列表.defaultToken).slice(0, 8) + '…');
    断言('admin 返回的 defaultToken 正确', 列表.defaultToken === 默认TOKEN);

    const 新增 = JSON.parse(await (await 请求('/admin/subs.json', {
        method: 'POST', headers: 带Admin({ 'content-type': 'application/json' }),
        body: JSON.stringify({ action: 'add', name: '同事B订阅' }),
    })).text());
    断言('新增订阅', 新增.success === true && /^[0-9a-f]{32}$/.test(新增.token || ''), 新增.token ? 新增.token.slice(0, 8) + '…' : JSON.stringify(新增));
    断言('新增时克隆默认配置', 内存.has('config.' + (新增.sub?.id) + '.json'), 'config.' + (新增.sub?.id) + '.json');

    const 写IP = JSON.parse(await (await 请求('/admin/subs.json', {
        method: 'POST', headers: 带Admin({ 'content-type': 'application/json' }),
        body: JSON.stringify({ action: 'setAdd', id: 新增.sub.id, content: '9.9.9.9:443#b-edge' }),
    })).text());
    断言('写该订阅的 IP 清单', 写IP.success === true && 内存.get('ADD.' + 新增.sub.id + '.txt') === '9.9.9.9:443#b-edge');

    const 新正文 = await 解码(await 请求('/sub?token=' + 新增.token + '&target=mixed'));
    断言('新订阅返回自己的 IP', 新正文.includes('9.9.9.9') && !新正文.includes('1.1.1.1'), 新正文.split('\n').filter(Boolean).length + ' 行');

    const 停用动作 = JSON.parse(await (await 请求('/admin/subs.json', {
        method: 'POST', headers: 带Admin({ 'content-type': 'application/json' }),
        body: JSON.stringify({ action: 'update', id: 新增.sub.id, disabled: true }),
    })).text());
    断言('停用动作', 停用动作.success === true);
    断言('停用后该订阅 404', (await 请求('/sub?token=' + 新增.token)).status === 404);

    // ---- 按订阅读写整份配置 ----
    const 改配置 = JSON.parse(await (await 请求('/admin/config.json?sub=s1', {
        method: 'POST', headers: 带Admin({ 'content-type': 'application/json' }),
        body: JSON.stringify({ ...基础, 优选订阅生成: { ...基础.优选订阅生成, SUBNAME: '同事A新名' } }),
    })).text());
    断言('按订阅保存配置', 改配置.success === true);
    断言('按订阅读配置', (await (await 请求('/admin/config.json?sub=s1', { headers: 带Admin() })).text()).includes('同事A新名'));

    const 失败 = 结果.filter((r) => !r.通过);
    return { 结果, 失败数: 失败.length };
}
