# 单实例多订阅（构建期打补丁）

让**一个** Worker/Pages 项目对外提供**多条**订阅，每条返回各自的节点清单。

原版是实例级单例：一个部署 = 一个 UUID + 一个 token + 一条订阅。节点可以塞很多，订阅只能有一条。

## 为什么不直接改 `_worker.js`

本仓库是 `cmliu/edgetunnel` 的 fork，`.github/workflows/sync.yml` **每天自动从上游同步 main**，规则是「本地有改动就 `git pull`，冲突即停摆」。

直接把补丁提交进 `_worker.js`，等于让自动同步每次上游更新都失败一次。所以这里采取：

```
main               = 上游原版，逐字节一致 → sync.yml 永不冲突，天天自动跟进
multi-sub/         = 补丁定义 + 构建脚本（新增文件，上游不会碰，也不冲突）
dist/_worker.js    = 构建期生成的补丁产物 → Pages 部署这个
```

## 部署配置（一次性，之后全自动）

Cloudflare Pages 项目 → Settings → **Build & deployments** → Edit configuration：

| 项 | 值 |
|---|---|
| Framework preset | None |
| **Build command** | `node multi-sub/build.mjs` |
| **Build output directory** | `dist` |
| Production branch | `main`（保持不变） |

之后：上游更新 → `sync.yml` 把 main 快进/合并 → 触发 Pages 构建 → 构建脚本自动打补丁 + 跑自测 → 部署。**全程无需人工介入。**

构建失败（上游改动了被锚定的代码）时退出码非 0，Pages 保留上一个可用版本，线上不受影响。

## 工作机制

`build.mjs` 按**代码内容**而非行号定位 11 处改动，因此上游增删行不影响；只有被锚定的那几行本身被改写时才失败，并会打印期望内容与失败序号。

产物落盘前会跑 `selftest.mjs` 的 18 项断言（内存 KV）：分发隔离、停用 404、admin 增删改查、`?sub=` 读写配置。全过才写出 `dist/_worker.js`。

## 数据模型

```
KV: subs.json            { "<token>": { "id": "s1", "name": "同事A", "disabled": false } }
KV: config.json          默认订阅配置（面板改的就是它）
KV: config.s1.json       订阅 s1 的配置（新增时自动从默认克隆）
KV: ADD.txt / ADD.s1.txt 各自的优选/自定义 IP 清单
```

`subs.json` 不存在时行为与原版完全一致；删掉它即回退。

URL 参数 `?sub=<id>` 可让 `admin/config.json`、`admin/ADD.txt` 读写指定订阅。

## 日常管理

```bash
BASE=https://<你的域名>
curl -s -X POST "$BASE/login" --data-urlencode "password=$ADMIN" -c cookie.txt

# 列出全部订阅（含默认订阅的 token）
curl -s -b cookie.txt "$BASE/admin/subs.json"

# 新增一条订阅
curl -s -b cookie.txt -X POST "$BASE/admin/subs.json" \
  -H 'content-type: application/json' -d '{"action":"add","name":"同事A"}'

# 给它配自己的节点（每行 IP:端口#备注）
curl -s -b cookie.txt -X POST "$BASE/admin/subs.json" -H 'content-type: application/json' \
  -d '{"action":"setAdd","id":"s1","content":"104.16.1.1:443#香港\n104.17.2.2:443#日本"}'

# 改协议/路径/优选 API 等整份配置
curl -s -b cookie.txt "$BASE/admin/config.json?sub=s1" > s1.json
#   编辑 s1.json 后 POST 回去
curl -s -b cookie.txt -X POST "$BASE/admin/config.json?sub=s1" \
  -H 'content-type: application/json' --data-binary @s1.json

# 停用某条订阅（/sub 返回 404）
curl -s -b cookie.txt -X POST "$BASE/admin/subs.json" -H 'content-type: application/json' \
  -d '{"action":"update","id":"s1","disabled":true}'
```

订阅地址：`/sub?token=<token>`，`target=clash|singbox|surge|quanx|loon` 等参数照原版用法。

## 上游改了锚定代码怎么办

CI（`.github/workflows/multi-sub-check.yml`）会在 main 推送时用同一命令跑一遍，红了就说明要更新补丁：

```bash
git fetch origin main && git checkout main
node multi-sub/build.mjs          # 会指出第几条操作失败、期望匹配什么
```

按提示更新 `patch-ops.json` 中对应条目的 `anchor`（原文，逐行数组）或 `replacement`（改后内容），再跑一次直到 18 项自测全过。

## 边界（本方案无法解决）

1. **共用 UUID**：数据面只校验 UUID，不看 token。所以不同订阅可以给不同节点清单，但服务端分不清谁是谁——`disabled` 只断供（`/sub` 404），已导入的客户端用旧节点照样能连。要真正按人封禁必须改成每订阅独立 UUID。
2. **面板 UI 只对应默认订阅**：前端在外部 Pages（`edt-pages.github.io`），不在本仓库，其它订阅只能走上面的 API。
3. **无法按订阅统计流量**：`Subscription-Userinfo` 用的是账号级用量。
