# 完整使用示例

> 先说清楚一件事：日常使用你不需要记命令。下面是给「需要自己跑脚本」或「想核对每一步到底在做什么」的人看的完整示例。平时你只要把文件给我、告诉我标题和类型，剩下的我来跑。

## 概念回顾：两种方式，终点一样

- **分步（`start` → `event`… → `finish`）**：创作还没开始，或过程中要改很多轮。先用 `start` 建档记下起点，中途每改一轮用 `event` 追一条，最后用 `finish` 定稿、登记节点、盖章、取回凭证。
- **一步（`auto`）**：内容已经做好了，一条命令完成建档 + 记录 + 盖章 + 出凭证。

两种方式最后都做同一件事：**先把凭证 PDF 给你，再问你要不要取证包**。你说了要，我才跑 `pack`；说不要就结束，不会主动塞给你。

所有命令都走 `scripts/cert.js`，stdout 恒为 JSON。下面的路径用相对路径，实际以你的工作目录为准。

---

## 示例一：分步——创作前建档，过程中多轮修改

适合「先有想法、边做边改」的情况。

### 1) 建档（记下创作起点）

```bash
node scripts/cert.js start \
  --title "国潮风新春海报" \
  --type image \
  --prompt "生成一张国潮风格的新春海报，主色青花蓝，含祥云与锦鲤元素" \
  --instruction "帮我做一张国潮风新春海报" \
  --platform "即梦"
```

返回（节选）：

```json
{
  "ok": true,
  "workId": "w_8f3a2c...",
  "deliver": { "next": "await-creation" }
}
```

→ 记下 `workId`，后续步骤都靠它。创作可以正常开始了。

### 2) 创作进行中，每改一轮立刻追一条痕迹

第一轮修改——把用户这轮的原话和对应提示词完整入链（不限字数）：

```bash
node scripts/cert.js event \
  --work-id w_8f3a2c... \
  --type manual_edit \
  --instruction "主色换成青花蓝，祥云再密一点" \
  --prompt "青花蓝主色，祥云密度提升，保留锦鲤元素"
```

第二轮修改：

```bash
node scripts/cert.js event \
  --work-id w_8f3a2c... \
  --type manual_edit \
  --instruction "再出一个竖版，给朋友圈用" \
  --prompt "沿用上一版，额外输出竖版 1080x1920"
```

> 不要攒到最后统一补。每轮改完就推一条，凭证里的过程记录才是连续的，而不是中间空一大段。

### 3) 完成后定稿、登记节点、盖章、取回凭证

```bash
node scripts/cert.js finish \
  --work-id w_8f3a2c... \
  --title "国潮风新春海报" \
  --file "./outputs/海报-横版.png" \
  --file "./outputs/海报-竖版.png" \
  --out "./outputs"
```

`finish` 内部顺序：写 version / milestone 痕迹 → 登记存证节点 → 触发盖章 → 取回已签章凭证。每个 `--file` 生成一条 version 痕迹。

返回（节选）：

```json
{
  "ok": true,
  "workId": "w_8f3a2c...",
  "nodeId": "n_2b1c9e...",
  "sealStatus": "signed",
  "signedAt": "2026-10-26T09:15:00+08:00",
  "cert": { "path": "./outputs/国潮风新春海报_存证凭证.pdf", "bytes": 48213 },
  "events": [ { "seq": 3, "type": "version", "contentHash": "a1b2..." } ],
  "deliver": { "next": "ask-pack" }
}
```

→ 用 `present_files` 把 `cert.path` 交给你。**同一轮末尾**问一句：「还要取证包吗？」你说了要，才跑示例三的 `pack`；说不要就结束。

---

## 示例二：一步——内容已经做好

适合「文件已经在我手上、无需分步」的情况，一条命令走完。

```bash
node scripts/cert.js auto \
  --title "产品介绍短视频" \
  --type video \
  --prompt "用可灵生成一段 15 秒的产品展示短视频" \
  --instruction "帮我生成产品介绍短视频" \
  --file "./outputs/产品视频.mp4" \
  --out "./outputs"
```

返回结构与示例一第 3 步相同（`workId` / `nodeId` / `sealStatus` / `cert.path`）。

创作平台优先从 `./outputs/产品视频.mp4` 的元数据里读（如可灵的 `©too` 盒、C2PA 声明），读不到就留空，不会用宿主名填。`--platform` 也可以显式传。

---

## 示例三：按需补取取证包

只有你明确要取证包时才执行。`finish` / `auto` 默认**不打包、不交付**取证包。

```bash
node scripts/cert.js pack \
  --work-id w_8f3a2c... \
  --out "./outputs"
```

- 不传 `--node-id` 时自动取该作品**最近登记**的节点（`GET /api/works/:id/seal-nodes`）。
- 已签章节点补取不会再盖一次章；`deferred` 节点补取会顺带触发签章。
- 返回 `path` / `bytes` / `packageId`；交付时只说路径与大小。
- 作品还没有节点会返回 `NO_SEAL_NODE`，先跑 `finish` 再来。

---

## 示例四：需要登录

仅当命令返回 `ok:false, needLogin:true` 时才登录。**只问两件事**：手机号、短信验证码。

```bash
node scripts/cert.js sms --phone 13800000000
# 用户手机收到验证码后：
node scripts/cert.js register --phone 13800000000 --code 123456
```

令牌缓存在 `.token.json`，长期有效，不要重复索取验证码。验证码是平台真实下发的，只能来自用户手机短信——不要尝试固定码 / 开发码 / 测试码，会触发平台限流；没收到就让用户核对手机号、稍后重试。

---

## 示例五：送平台互认核验

凭证拿回去后，若你想核验真伪：

```bash
node scripts/cert.js verify --file "./outputs/国潮风新春海报_存证凭证.pdf"
```

结论以平台返回为准，脚本不替你下「核验通过」这类判断。

---

## 示例六：查看进度

```bash
node scripts/cert.js status --work-id w_8f3a2c...
```

查看该作品已写入的过程痕迹（prompt / param / version / manual_edit / milestone），用来核对过程记录是否连续、完整。

---

## 速查：从「你手里的东西」到「该跑哪条」

| 你的状态 | 该跑的命令 |
|---|---|
| 还没开始做，只想先占个起点 | `start` |
| 做的过程中每改一轮 | `event`（循环） |
| 做完了，想定稿出凭证 | `finish`（用 `start` 的 `workId`） |
| 文件已经做好，一次搞定 | `auto` |
| 凭证到手，想再要取证包 | `pack` |
| 返回 `needLogin:true` | `sms` → `register` |
| 想核验凭证真伪 | `verify` |
| 想看过程记录全不全 | `status` |
