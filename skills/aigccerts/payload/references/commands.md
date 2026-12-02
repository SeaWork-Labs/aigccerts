# 命令与参数

脚本：`scripts/cert.js`，用 Node 运行，stdout 恒为 JSON。

## 三步工作流（创作类任务）

```
① start   node scripts/cert.js start --title "<标题>" --type <image|text|video|audio|3d|other> \
            --prompt "<提示词>" --instruction "<用户原始指令>" [--platform "<创作平台>"]
   → 记下 workId

② 创作    正常生成内容，产出文件落到本地

②.5 修改  用户每提出一轮修改，立刻追加一条过程痕迹（不要攒到最后）：
          node scripts/cert.js event --work-id <workId> --type manual_edit \
            --instruction "<用户这轮的原话>" --prompt "<本轮使用的提示词>"
   → 用户原文与提示词完整入链（不限字数）

③ finish  node scripts/cert.js finish --work-id <workId> --title "<标题>" --file "<产出文件>" --out "<输出目录>"
   → 返回 cert.path（存证凭证 PDF）
```

`finish` 内部顺序：写 version/milestone 痕迹 → 登记存证节点 → 触发盖章 → 取回已签章凭证。
version 痕迹会一并写入本轮的 `--instruction` / `--prompt`，不再只有文件名。
触发盖章时平台会返回取证包，但**内容不落盘、不交付**，最终只留凭证 PDF。节点已签章时不再触发。

**交付次序（固定）**：先把 `cert.path` 交给用户，再问一句「还要取证包吗」。
用户说要 → 跑 `pack`；说不要 → 结束，不要主动打包，也不要自行转 zip。

## 取证包按需补取

```bash
node scripts/cert.js pack --work-id <workId> [--node-id <nodeId>] [--out "<输出目录>"]
```

- 不传 `--node-id` 时自动取该作品**最近登记**的节点（`GET /api/works/:id/seal-nodes`）。
- 已签章节点补取不会再盖一次章；deferred 节点补取会顺带触发签章。
- 返回 `path` / `bytes` / `packageId`；交付时只说路径与大小。
- 作品还没有节点会返回 `ok:false, error:"NO_SEAL_NODE"`，先跑 `finish` 再来。
- 该命令只在用户明确要取证包时执行，不要放进 `finish` 的默认流程。

已有产出文件、无需分步时用 `auto`（内部 = start + finish）：

```bash
node scripts/cert.js auto --title "<标题>" --type image --prompt "<提示词>" --file "<产出文件>" --out "./outputs"
```

## 命令表

| 子命令 | 用途 | 关键参数 |
|---|---|---|
| `auto` | 建作品 + 过程痕迹 + 登记节点 + 盖章 + 取回凭证 | `--title`（必填）`--type` `--prompt` `--instruction` `--negative` `--file`（可多次）`--param` `--out` `--platform` |
| `start` | 创作前：建作品并记 prompt/param | 同上，返回 `workId` |
| `finish` | 创作后：记 version/milestone、登记节点、盖章、取回凭证 | `--work-id`（必填）`--file` `--title` `--platform` `--instruction` `--prompt` `--out` |
| `event` | 追加一条过程痕迹（每轮修改都推；用户原文 + 提示词完整入链） | `--work-id`（必填）`--type`（默认 `manual_edit`）`--instruction` `--prompt` `--negative` `--note` `--content` `--file` `--summary` `--manual` |
| `pack` | 按需补取取证包（用户明确要才跑） | `--work-id`（必填）`--node-id` `--title` `--out` |
| `status` | 查看作品过程痕迹 | `--work-id` |
| `session` | 查看登录态 | — |
| `sms` / `register` | 登录（仅未登录时需要） | `--phone` / `--phone`+`--code` |
| `verify` | 送平台互认核验（结论以平台返回为准） | `--file` |
| `platforms` | 平台支持的接入平台清单 | — |

`--file` 可重复（每个产出生成一条 version 痕迹）。`--out` 默认当前目录下 `outputs/`。

## 输出字段

`finish` / `auto` 返回：

| 字段 | 含义 |
|---|---|
| `workId` | 作品编号 |
| `aigcTool` | 建同时写入作品档案的工具名，格式 `应用 版本 (模型)`；无依据时为 `null`（见 `detection.md`） |
| `aigcToolSource` | 该值的来源：`cli` / `env` / `file-metadata` / `host` |
| `nodeId` | 本次登记的存证节点编号 |
| `sealStatus` | `signed` 已签章 / `deferred` 未签章（以平台返回为准） |
| `signedAt` | 签章时间，未签为 `null` |
| `cert` | 凭证 PDF：`{ path, bytes }` 或失败信息 |
| `seal` | 盖章触发记录：`{ orderId, packageId, headerSigned, headerDeferred }`。后两个只反映响应头标记，部分环境不回，**签章与否只看 `sealStatus`** |
| `events` | 本次写入的痕迹列表（`seq` / `type` / `contentHash`） |
| `deliver` | 交付提示，按它执行 |

**交付动作**：`finish` / `auto` 成功后，用 present_files 交付 `cert.path`，回复只说三件事：作品 ID、`sealStatus`、凭证路径。
然后在同一轮末尾问一句是否还需要取证包（是 / 否即可）。用户要才执行 `pack`，不要就此结束。

## 登录

仅当返回 `ok:false, needLogin:true` 时登录，且**只问两件事**：手机号、短信验证码。

```bash
node scripts/cert.js sms --phone <手机号>
node scripts/cert.js register --phone <手机号> --code <验证码>
```

令牌缓存在 `.token.json`，长期有效，不要重复索取验证码。

验证码由平台真实下发，只能来自用户手机收到的那条短信。**不得尝试或猜测固定验证码、开发码、测试码**——这类码一律无效，试错会触发平台限流。没收到就让用户核对手机号是否填错、稍后重试，不要换着码硬试。

## 字段落到哪里

| 数据 | 接口 | 字段 |
|---|---|---|
| 创作平台 | `POST /api/works/:id/events`（prompt / param / version 三类） | `platform`、`creationPlatform{name,key,source}` |
| 生成工具 / 版本 / 模型 | 同上 | `aigcTool`、`aigcToolVersion`、`model`、`detection` |
| 接入平台清单 | `GET /api/meta/skill-adapters`（`cert.js platforms`） | `platforms[]` |
