# 创作平台与工具识别

## 创作平台自动获取（每次存证都要带上）

「创作平台」= 用户实际生成内容的产品（即梦 / 可灵 / 剪映 / Midjourney / ComfyUI …），**不是**宿主 SeaWork。

三层获取，先到先得，**不问用户**：

1. **对话已明示** → 传 `--platform "<平台名>"`（用户说「用即梦做的」就传「即梦」）
2. **对话未明示** → 不传，由脚本从产出文件元数据读（PNG `tEXt` / `eXIf` / JPEG `EXIF` / MP4 `©too` / C2PA / 国标 AIGC 隐式标识）
3. **仍拿不到** → 保持 `null`。**不要用宿主名、工具名或猜测值填空**

脚本把别名收敛成规范名（`即梦AI 2.1` / `jimeng` / `Dreamina` → `即梦`），stdout 回显：

```
"platform": "即梦", "platformKey": "jimeng", "platformSource": "file-metadata"
```

`platformSource` ∈ `cli`（显式传入）/ `env`（`AIGC_PLATFORM`）/ `file-metadata` / `aigc-label`（国标隐式标识里的服务商标识）/ `tool`（由 `--tool` 归一）/ `unidentified`。

宿主程序（SeaWork / Cursor 等）永不作为创作平台回填。未收录的平台不丢弃，记 `{ key:"custom", name:"原值" }`。

## 工具与模型自动登记（无需人工填写）

脚本同时判定 `tool` / `toolVersion` / `model` 与宿主环境，**默认不要传 `--tool`**。优先级：

`--tool` 等命令行 > `AIGC_TOOL` 等环境变量 > 产出文件元数据（含 SD `parameters` / ComfyUI workflow 内的模型名）> 宿主产品名 > `unidentified`。

每个值带 `*Source`（`cli`/`env`/`file-metadata`/`host`/`host-session`/`unidentified`）。**无法确证时置 `null`，不臆造。**

### 元数据抓取覆盖的格式

脚本按魔数判断容器，不是按扩展名，改过名字的文件也能读：

| 格式 | 读取位置 | 拿到的字段 |
|---|---|---|
| PNG | `tEXt` / `iTXt` / `zTXt` 文本块；`eXIf` 块（TIFF/IFD） | `Software`、`parameters`、`workflow`、`Model`、`Make`、`UserComment` |
| JPEG | APPn 段、EXIF IFD、XMP | `Software`、`Model`、`CreatorTool` |
| WebP | RIFF 里的 `EXIF` / `XMP ` 块 | `Software`、`CreatorTool` |
| PDF | Info 字典 `/Producer` `/Creator`、XMP | 生成程序 |
| DOCX/XLSX/PPTX | `docProps/app.xml`（走 zip 中央目录解压） | `Application`、`AppVersion` |
| SVG | `<svg generator="...">`、`<!-- Generator: -->` | 生成器 |
| MP3 | ID3v2 `TSSE` / `TENC` | 编码设置、编码者 |
| MP4/MOV | `©too` 等 box 里的可打印串 | 编码工具 |
| 任意 | C2PA / JUMBF 声明里的 `claim_generator` | 生成器 |
| 任意 | 国标 AIGC 隐式标识 `{"AIGC":{…}}`（PNG eXIf / EXIF / C2PA 清单里的明文 JSON） | `Label`、`ContentProducer`、`ProduceID`、绑定算法 |

名字会做清洗：下划线转空格、截掉 PDF `Producer` 常见的 `; modified using ...` 库后缀、限长 80。

### 国标 AIGC 隐式标识

按 GB 45438 系（`TC260PG`）生成的图片/视频，元数据里会带一段明文 JSON：

```json
{"AIGC":{"Label":"1","ContentProducer":"0011…N858","ProduceID":"jimeng-p-01a1…","ReservedCode1":"{\"Type\":\" TC260PG\",\"Version\":1,\"Bindings\":[{\"Type\":\"soft\",\"AlgID\":\"sm3\",\"Value\":\"…\"}]}"}}
```

脚本做的事：

- **原样提取**进 `detection.aigcImplicitLabel`（`label` / `contentProducer` / `produceId` / `producerSlug` / `bindingAlg` / `bindingValue`），并在 `version` 痕迹的 payload 里留一份，作为「文件带国标标识」的客观记录。
- **服务商标识**取 `ProduceID` 首段（`jimeng-p-…` → `jimeng`），走平台目录归一：命中已收录平台则回填 `platform`，`platformSource` 记 `aigc-label`。
- **不做的事**：不解码 `ContentProducer`（那是服务商编码，需向发证机构查询，脚本里没有编码表）、不校验 `BindingValue` 与文件是否匹配、不据此判定真伪。标识只是文件自带的一条线索，缺失也不影响存证。

## 作品档案里的工具名

识别结果在建档那一刻写进作品档案（`POST /api/works` 的 `aigcTool`），平台侧存档里的 `work.aigcTool` 读的就是这个值。

**格式：`应用 版本 (模型)`**，三段都在运行时取得，脚本里没有任何产品名常量。

| 来源 | 写入值 | 示例 |
|---|---|---|
| `cli` / `env` | 显式给的 | `即梦 2.1 (SDXL)` |
| `file-metadata` | 元数据里的工具名 | `即梦AI 2.1`、`WPS Office 12.1.0.16929`、`Figma 0.98` |
| `host` | 宿主产品名 + 版本 + 会话模型 | `SeaWork 5.8.3 (balanced-model)` |
| `unidentified` / `fallback` | 不写（`null`） | — |

规则细节：

- 名字里已有版本号（形如 `2.1`、`12.1.0.16929`）时不再叠加版本，避免 `WPS Office_xxx 12.0000` 这种重复。
- 只有当**宿主就是生成者**（未识别到任何第三方工具）时，才用宿主会话模型（`CODEBUDDY_CURRENT_MODEL_ID`）充当模型，`modelSource` 标 `host-session`。已识别到第三方工具时不采用会话模型——否则会把"谁在跑脚本"记成"谁生成内容"。
- **为什么不能留空**：该字段只有一个字符串，且建完即定、事后改不了，留空就永久显示「未填写」。写入宿主名不算臆造，来源由痕迹里的 `detection.toolSource` 标注，可追溯。

**概念要分清**：`aigcTool` 记"用什么工具做的"，`platform` 记"在哪个平台做的"。纯文本创作 `tool=SeaWork 5.8.3 (balanced-model)`、`platform=null`；宿主里调用即梦出图则两者都是即梦。

`POST /api/works` 只接受 `aigcTool`；`aigcToolVersion` / `model` 会被丢弃，这两个值只存在于痕迹中，所以版本号与模型都并进这个字符串一起写。
`PATCH /api/works/:id` 对 `description` 有效，但 `aigcTool` 不在白名单内——返回 200 而值不变。**建完即定，事后补不了，`DELETE` 接口也不存在**，只能在建档时写对。

## 固定工具信息

写入环境变量 `AIGC_PLATFORM` / `AIGC_TOOL` / `AIGC_TOOL_VERSION` / `AIGC_MODEL`，后续免参数。
