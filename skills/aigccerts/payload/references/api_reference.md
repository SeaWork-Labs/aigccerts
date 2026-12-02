# AIGC 创作登记存证平台 —— API 参考

> 平台版本 v2.0.0。本文件只保留 `scripts/cert.js` **实际调用**的接口。

## 0. 地址与鉴权

- 业务 API：`{BASE}`，下表路径均以 `/api` 开头；默认 `BASE = https://aigc.ciceseal.com`（`AIGC_BASE_URL` 覆盖）。
- 鉴权：`Authorization: Bearer <token>`。
- 错误包络：`{ "error": "CODE", "message": "中文说明" }`；常见 `AUTH_INVALID` / `AUTH_NO_ACCOUNT` / `NOT_FOUND` / `RATE_LIMITED`(429)。

## 1. 登录

```
POST /api/identity/sms          { phone }            → 下发验证码至用户手机
POST /api/identity/register     { phone, smsCode }   → { token, user:{ id,eid,role } }  未注册自动建档
POST /api/identity/login/sms    { phone, smsCode }   → 同上（register 失败时的回退通道）
```

`user.eid` = 该主体唯一存证标识，缓存在 `.token.json`。

## 2. 作品与过程痕迹

```
POST /api/works                 { title, workType, aigcLabel }  → { work:{ id, title, workType } }
POST /api/works/:id/events      { type, summary, payload, occurredAt }
GET  /api/works/:id/events                                      → { items:[...] }
```

- `workType` ∈ `image|text|video|audio|3d|other`；`aigcLabel` ∈ `AIGC_GENERATED|AIGC_ASSISTED`。
- `type` ∈ `prompt|param|version|manual_edit|milestone`。
- `payload` 为自由 JSON。技能在 `prompt`/`param`/`version` 三类中固定写入：

```json
{ "platform": "即梦",
  "creationPlatform": { "name": "即梦", "key": "jimeng", "source": "file-metadata" },
  "aigcTool": "即梦AI 2.1", "aigcToolVersion": null, "model": null,
  "detection": { "...": "工具/平台识别明细，含 *Source 标记" } }
```

- `version` 痕迹另带 `sha256`（文件指纹）与 `aigcImplicitLabel`（国标 AIGC 隐式标识字段，原样记录，无标识时为 `null`）。
- `creationPlatform.source` ∈ `cli|env|file-metadata|aigc-label|tool|unidentified`；未识别为 `null`。
- 宿主（SeaWork 等）是调用方，**不写入** `platform`。

## 3. 存证节点、取证与凭证

```
POST /api/skill/seal-node          { workId, nodeType }  → { sealNode:{ id, nodeType, eventCount, sealStatus, signedAt } }
GET  /api/works/seal-nodes/:id                          → 节点详情（取 sealStatus / signedAt）
GET  /api/works/:id/seal-nodes                          → { total, items:[{ id, nodeType, sealStatus, signedAt, createdAt }] }
POST /api/forensic/orders          { workId, packageType } → { order:{ id, orderNo, packageType, sealed } }
POST /api/forensic/orders/:id/download                  → 取证包 zip（二进制流；签章结果在响应头）
GET  /api/skill/seal-node/:id/cert                      → 凭证 PDF（二进制流）
```

- `nodeType` ∈ `CREATE_START|VERSION_UPDATE|FINALIZE|RIGHTS_STATEMENT`，缺省 `FINALIZE`。
- `sealStatus` ∈ `signed`（已签章）| `deferred`（未签章，可重跑 `finish` 复用已有作品）。
- **电子印章依附于「取证单 → 下载」动作触发**：`packageType` 固定 `package_certified`（`sealed:true`）；
  下载响应头 `x-seal-signed: 1` 表示本次已签章，`x-seal-deferred: 1` 表示延后（部分环境不回这两个头）。
  `finish` 只借用这个动作触发签章，**响应体直接丢弃、不落盘、不交付**，最终交付物只有凭证 PDF。
  `pack` 子命令走同一对接口，区别是传了输出路径，zip 落盘给用户。
  跳过这一步节点会一直是 `deferred`，凭证接口返回 502。
- 未经取证下载时节点恒为 `deferred`，此时直接取凭证会返回 `502 SEAL_SIGN_FAILED`。
- 盖章状态**只以 `sealStatus` 为准**；接口不返回 `isTrue`/`valid` 类结论字段。

## 4. 核验与平台清单

```
POST /api/verify               { filename, data(base64) }  → 互认核验结果（公开，结论以平台返回为准）
GET  /api/meta/skill-adapters                              → 接入平台清单与上报协议
```

- `/api/meta/skill-adapters` 的 `platforms[]`（`SeaWork|third-party|generic`）是**接入平台**（谁推痕迹），
  与痕迹里的 `platform`（**创作平台**，内容在哪生成）不是一回事，互不替代。

## 5. 合规边界（不可越界）

1. 只做过程登记/痕迹存证/证据固化，**不判定**著作权、独创性、权属；凭证仅作辅助证据。
2. 印章/核验接口不返回 `isTrue`/`valid` 类结论，不得臆造「核验通过」。
3. 盖章状态只陈述 `sealStatus`，不推断、不补写；不对刚签出的文件自动回验。
