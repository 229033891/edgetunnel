#!/usr/bin/env node
/**
 * 构建期打补丁：把「单实例多订阅」应用到上游原版的 _worker.js。
 *
 * 设计要点
 *  - main 分支的 _worker.js 永远与 cmliu 上游保持逐字节一致，因此 .github/workflows/sync.yml
 *    的每日自动同步永远不会冲突；
 *  - 补丁以「代码内容」为锚点（不是行号），上游挪动行号不影响；锚点本身被上游改掉时才失败；
 *  - 补丁应用后先跑 18 项功能自测，全部通过才写出 dist/_worker.js；
 *  - 任一环节失败 → 退出码非 0 → Pages 构建失败 → 线上继续跑上一个可用版本。
 *
 * 用法
 *   node multi-sub/build.mjs            应用补丁 + 自测 + 写出 dist/_worker.js
 *   node multi-sub/build.mjs --dry-run  只验证，不落盘
 */
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { 安装MD5垫片, 运行自测 } from './selftest.mjs';

const 脚本目录 = dirname(fileURLToPath(import.meta.url));
const 仓库根 = dirname(脚本目录);
const 源文件 = join(仓库根, '_worker.js');
const 补丁文件 = join(脚本目录, 'patch-ops.json');
const 产物目录 = join(仓库根, 'dist');
const 试运行 = process.argv.includes('--dry-run');

const 致命 = (标题, 详情 = '') => {
    console.error('\n[FAIL] ' + 标题);
    if (详情) console.error(详情);
    console.error('\n提示：上游可能改动了被锚定的代码。请在本地执行');
    console.error('    git fetch origin main && git checkout main');
    console.error('    node multi-sub/build.mjs');
    console.error('  定位失败的那一条操作，更新 multi-sub/patch-ops.json 的 anchor/replacement 后重试。\n');
    process.exit(1);
};

// ---------- 1. 读取原始 worker ----------
if (!existsSync(源文件)) 致命('找不到 _worker.js', 源文件);
const 源 = readFileSync(源文件, 'utf8');
const 源md5 = createHash('md5').update(源, 'utf8').digest('hex');

const 已打补丁标记 = ['读取订阅表', '规范化订阅ID', 'admin/subs.json'];
if (已打补丁标记.some((m) => 源.includes(m))) {
    致命(
        '_worker.js 看起来已经是打过补丁的版本',
        '分支 main 必须保持上游原版；补丁只在构建期应用。\n' +
        '若这是多订阅分支（feat/multi-sub 之类），请改用 Pages 的手动上传方式部署。'
    );
}

// ---------- 2. 按内容锚点应用补丁 ----------
const 操作 = JSON.parse(readFileSync(补丁文件, 'utf8'));
const 行 = 源.split('\n');

function 定位(片段, 说明) {
    const 命中 = [];
    for (let i = 0; i + 片段.length <= 行.length; i++) {
        let 全等 = true;
        for (let j = 0; j < 片段.length; j++) {
            if (行[i + j] !== 片段[j]) { 全等 = false; break; }
        }
        if (全等) 命中.push(i);
    }
    if (命中.length === 0) {
        致命(`锚点未找到：${说明}`, '期望匹配的内容：\n  ' + 片段[0].trim().slice(0, 160));
    }
    if (命中.length > 1) {
        致命(`锚点不唯一（命中 ${命中.length} 处）：${说明}`, '需要让 anchor 包含更多上下文行以唯一定位。\n  当前：' + 片段[0].trim().slice(0, 160));
    }
    return 命中[0];
}

const 摘要 = [];
操作.forEach((op, i) => {
    const 序号 = `#${i + 1}`;
    if (op.before) {
        const 位置 = 定位([op.before], `${序号} 纯插入的参照行`);
        行.splice(位置, 0, ...op.replacement);
        摘要.push(`${序号} 插入 ${op.replacement.length} 行（第 ${位置 + 1} 行前）`);
    } else {
        const 位置 = 定位(op.anchor, `${序号} 替换锚点`);
        行.splice(位置, op.anchor.length, ...op.replacement);
        摘要.push(`${序号} 替换 ${op.anchor.length} → ${op.replacement.length} 行（第 ${位置 + 1} 行）`);
    }
});

const 结果 = 行.join('\n');
if (!结果.includes('读取订阅表') || !结果.includes('规范化订阅ID')) {
    致命('补丁应用后缺少多订阅关键代码', '产物中找不到 读取订阅表 / 规范化订阅ID，请检查 patch-ops.json。');
}

console.log(`[1/4] 补丁已应用：${操作.length} 条操作`);
摘要.forEach((s) => console.log('      ' + s));
console.log(`      源 ${源md5.slice(0, 8)}…  →  ${行.length} 行`);

// ---------- 3. 导入并自测（语法错误会在这里暴露） ----------
const 临时目录 = join(tmpdir(), 'edgetunnel-multisub-' + process.pid);
let 自测结果;
try {
    mkdirSync(临时目录, { recursive: true });
    const 临时文件 = join(临时目录, '_worker.mjs');
    writeFileSync(临时文件, 结果.replace(/^\uFEFF/, ''), 'utf8');

    安装MD5垫片();
    let 模块;
    try {
        模块 = await import(pathToFileURL(临时文件).href);
    } catch (e) {
        致命('补丁后的 _worker.js 无法被加载（语法/顶层错误）', String(e && e.stack || e));
    }
    console.log('[2/4] 模块加载通过（语法 OK）');

    try {
        自测结果 = await 运行自测(模块, { 静默: 试运行 ? false : true });
    } catch (e) {
        致命('自测执行中抛异常', String(e && e.stack || e));
    }
} finally {
    try { rmSync(临时目录, { recursive: true, force: true }); } catch { /* 忽略 */ }
}

const 失败项 = 自测结果.结果.filter((r) => !r.通过);
if (失败项.length) {
    失败项.forEach((f) => console.error('  ❌ ' + f.名));
    致命(`自测失败 ${失败项.length}/${自测结果.结果.length} 项`, '产物未写出，线上保持上一个可用版本。');
}
console.log(`[3/4] 自测 ${自测结果.结果.length}/${自测结果.结果.length} 项通过`);

// ---------- 4. 写出产物 ----------
if (试运行) {
    console.log('[4/4] --dry-run：跳过写出 dist/');
    process.exit(0);
}

mkdirSync(产物目录, { recursive: true });
writeFileSync(join(产物目录, '_worker.js'), 结果, 'utf8');
const 产物md5 = createHash('md5').update(readFileSync(join(产物目录, '_worker.js'), 'utf8'), 'utf8').digest('hex');
console.log(`[4/4] 已写出 dist/_worker.js  (${(Buffer.byteLength(结果, 'utf8') / 1024 / 1024).toFixed(2)} MB, md5 ${产物md5.slice(0, 12)}…)`);
