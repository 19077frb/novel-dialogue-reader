# 开发说明

本页供贡献者和部署维护者使用。以下 PowerShell 命令都从**仓库根目录**运行。安装与页面操作见 [项目首页](README.md) 和 [用户指南](docs/USER_GUIDE.md)，免安装包构建、验收和发布见 [发布指南](docs/RELEASING.md)。

| 我要做什么 | 从这里开始 |
| --- | --- |
| 启动或修改程序 | [本地开发](#2-本地开发) · [生成接口](#开发环境与接口生成) · [查找模块](#5-api-和模块边界) |
| 验证改动 | [常用检查](#7-测试要求) · [测试隔离与 CI](#本地测试隔离与-ci-分组) · [临时目录](#管理测试临时目录) |
| 部署或排错 | [环境配置](#环境配置) · [日志排查](#日志排查与容量) · [依赖下载缓存](#依赖下载缓存) |
| 维护已有书库 | [操作前检查](#8-配置与离线维护) · [修复旧目录](#离线目录维护) · [整理或压缩数据库](#数据库空间维护) · [核查旧记录](#历史待确认记录检查) |

## 1. 开发原则

原文保持不变，模型结果、人工更正和导出快照单独保存。模型只提交结构化判断，程序负责校验、计量和写入。无法确定归属时保留未知，有证据的匿名人物可以使用简短称呼。

修改前按 [协作规范](AGENTS.md) 创建或复用中文 Issue，在独立分支完成影响评估和自审。合并前核对关联 PR 最新提交及合并测试提交的检查结果。

### 前端设计与依赖

[组件配置](frontend/components.json) 使用 shadcn/ui Nova 的 `radix-nova` 和 Lucide。[基础组件](frontend/src/components/ui/) 随仓库维护，保留来源和许可，升级时逐项审查差异。依赖使用锁文件，新增前先核对现有库能否满足需求。

| 关注点 | 实现约定 |
| --- | --- |
| 样式 | [global.css](frontend/src/styles/global.css) 的 `--ndr-*` 统一颜色、圆角、阴影和暗色模式。[nova.css](frontend/src/styles/nova.css) 映射语义令牌，不加载 Tailwind Preflight，保留表单与正文排版。 |
| 导航与操作 | 书架、队列与两类设置页共用 `--ndr-page-content-gap`。设置导航复用 `.ndr-page-navigation` 和 `.ndr-section-nav`。导航链接保留链接语义，可用 `ndr-button` 或 `Button asChild`。按钮层级、禁用原因、折叠与分页见 [界面规范](AGENTS.md#前端-ui-风格统一规范)。 |
| 首屏与导航 | [App.tsx](frontend/src/App.tsx) 直接加载书架，其他页面进入时再加载。导航、健康检查和任务恢复常驻。部署时一起更新整个 `dist` 目录，避免新旧页面脚本混用。 |
| 状态 | React Query 管理服务端缓存，Zustand 管理书架排序、阅读导航和栏宽。设置草稿、任务记录、执行锁和阅读位置各自保存。折叠面板不能中断轮询或丢失编辑。 |
| 交互 | 图标从 `lucide-react` 按名导入，折叠和等待反馈用 CSS，排序位移用 dnd-kit。动效遵循 `prefers-reduced-motion`。`react-resizable-panels` 调整阅读侧栏，dnd-kit 处理书架内部排序，外部文件走原生上传。 |

## 2. 本地开发

准备 Windows、PowerShell 7、uv、Python 3.11+ 和 Node.js 22 / npm 10。**开发脚本与启动 BAT 在拉起新服务前都会执行数据库迁移**。建议使用独立开发书库。若指定已有书库，先停服并备份整个目录。

### 开发环境与接口生成

要**同时开发前后端**，请在新 PowerShell 窗口安装依赖，把本次会话指向专用书库，再启动服务。

```powershell
uv sync --project backend --locked --all-groups
npm --prefix frontend ci
$env:NDR_DATA_DIR = Join-Path $PWD '.tmp/dev-library'
pwsh -File scripts/dev.ps1
```

- 打开 [Vite 开发页](http://127.0.0.1:5173)，通过 [健康检查](http://127.0.0.1:8765/api/health) 确认后端就绪。前端支持热更新，Python 代码变更后需重启后端。后端端口有变时，启动前同步设置 `NDR_DEV_API_TARGET` 为实际服务地址。
- [dev.ps1](scripts/dev.ps1) 支持 `-SkipFrontend` 和 `-SkipBackend`。两者只跳过对应服务的启动，脚本仍会执行迁移。结束前先等任务收尾，再按 `Ctrl+C` 或另开终端运行 `pwsh -File scripts/dev.ps1 -Stop`。脚本按记录清理进程树，并按默认端口和进程名兜底，避免与其他服务共用端口。
- **验证同源部署**时改用 `.\start.bat`，也可附端口，默认 `8765`。设 `NDR_NO_BROWSER=1` 可跳过自动打开浏览器。运行 `.\stop.bat` 时按仓库内 `data/run/serve-cmd.json` 验证进程身份并请求正常退出。等待 30 秒后仍未结束会保留记录，稍后可重试。旧版启动记录缺少身份信息时，在原窗口按 `Ctrl+C`。

**修改公共接口时**，先改路由、后端类型和测试，再按顺序生成 [OpenAPI](docs/openapi.json) 和 [前端类型](frontend/src/api/schema.d.ts)，连同源码提交。只想检查现有文件时用[一致性检查](#7-测试要求)。

```powershell
uv run --project backend python backend/scripts/export_openapi.py --output docs/openapi.json
npm --prefix frontend run generate:api
```

## 3. 数据和持久化约束

- 书库根目录由 `NDR_DATA_DIR` 等[环境配置](#环境配置)确定。数据库文件为 `ndr.sqlite3`，时间保存为带时区的 UTC。文本坐标一律按规范化全文的 Unicode 码点计算，区间左闭右开 `[start_cp, end_cp)`。
- [数据库模型](backend/src/ndr/storage/models/) 与 [Alembic 迁移](backend/migrations/versions/) 必须一致。新增可逆迁移，不改已发布迁移。查询变更时检查复合索引左前缀、外键覆盖和查询计划，同步 [索引策略测试](backend/tests/integration/test_index_policy.py)。
- 在线读写统一走 `create_session_factory`。写操作使用显式事务，释放写入资格后再发网络请求。写入队列按数据库文件在当前进程内协调，离线维护仍须停服。缓存键使用语义输入，不含任务 ID 等运行时字段。

在目标书库执行 `current` 检查版本。**升级前停服并备份**，确认书库路径后再执行第二条命令。

```powershell
uv run --project backend alembic -c backend/alembic.ini current
uv run --project backend alembic -c backend/alembic.ini upgrade head
```

回滚时优先恢复完整备份。以 [迁移 0023](backend/migrations/versions/0023_job_request_keys.py) 为例，降至 0022 会丢失活动任务复用时登记的其他请求键。重新升级只能回填原键，无法恢复这些回执。

## 4. 识别流程

1. **导入时**，TXT 和 EPUB 转为统一文档树。规则扫描候选引语和相邻叙述，保留原文位置。
2. **规划窗口时**，按预算组装人物、主视角、最近对白和证据。显式初读请求受可见位置限制。页面的单章与批量处理按重读提交，可能使用后文，详见[各入口的可见范围](docs/CONTRACTS.md#初读重读阅读位置与书签)。章节、场景和模型窗口分别划分。章节人物表只提供候选，场景切换后要重新建立场景内引用。
3. **保存结果前**，校验结构、引用、角色和目标覆盖。模型回答依次经过[完整对象解析](backend/src/ndr/llm/model_json.py)、协议校验和[有限纠错与部分恢复](docs/CONTRACTS.md#格式纠错与部分结果)。排查时区分内容不可用、调用结果未知和本地保存中断，三者的重试成本不同。模型不得覆盖 `user_locked`。后台能否更新人工人物资料由另一项显式设置控制。
4. **导出时**只读取冻结快照，不调用模型。回导按原文和位置校验可恢复的标注与人物资料，具体范围见 [导出与回导契约](docs/CONTRACTS.md#导出与回导)。

## 5. API 和模块边界

后端路径相对于 [backend/src/ndr/](backend/src/ndr/)，前端路径相对于 [frontend/src/](frontend/src/)。完整字段查 [OpenAPI](docs/openapi.json)，状态、版本与兼容条件查 [接口与数据契约](docs/CONTRACTS.md)。

| 改动对象 | 主要入口 | 需要一起检查 |
| --- | --- | --- |
| HTTP 接口 | 后端 `api/` 路由、`domain/` 类型与枚举 | 前端 `api/` 的调用和生成类型，按[接口生成步骤](#开发环境与接口生成)同步 |
| 书籍与位置 | `ingest/` 导入、`quotes/` 扫描和定位、`exports/` 快照与生成 | [原文坐标和源映射](docs/CONTRACTS.md#原文坐标与导入)、目录锚点、注音与图片 |
| 合并分卷 | `ingest/volumes.py` 准备文件并提交快照，`volume_copy.py` 转换卷内坐标与引用，`toc.py` 解释卷界 | [分卷快照](docs/CONTRACTS.md#分卷快照)、人物历史、首读起点与重复提交 |
| 人物与可见性 | `characters/` 管理人物资料、身份与合并，`speakers/` 管理说话人 | [身份与颜色](docs/CONTRACTS.md#人物身份与颜色)、[初读与重读](docs/CONTRACTS.md#初读重读阅读位置与书签)、稳定 ID 和人工保护 |
| 对白归属 | `context/` 规划窗口和预算，`llm/` 定义协议和校验，`scenes/` 应用标注 | 人物输入、场景状态、`corrections/` 的更正、撤销和依赖失效 |
| 任务执行 | `jobs/` 准入、派发、计量与重试，`recovery/` 恢复，`storage/` 持久化 | [模型请求版本](docs/CONTRACTS.md#模型请求版本与身份资料)、[重试与恢复](docs/CONTRACTS.md#重试协议与恢复)、缓存和幂等键 |
| 页面与队列 | [批量表单](frontend/src/components/BatchProcessor.tsx) 提交计划，[进度订阅](frontend/src/processing/batchProgress.ts) 驱动页面，[队列](frontend/src/processing/workQueue.ts) 按书调度 | 页面切换和分块加载失败时仍可恢复、停止和核对回执 |
| 阅读模式任务提示 | [只读订阅](frontend/src/processing/readerActivity.ts) 汇合[浏览器任务记录](frontend/src/processing/browserTaskActivity.ts)和[短操作通知](frontend/src/processing/taskActivity.ts)，[阅读提示](frontend/src/components/ReaderTaskNotices.tsx) 按任务显示 | 只看在途与新变化，保留原窗口编号。独立任务从活动列表消失后按 ID 核实结果。退出阅读模式清理订阅和只读请求，不能触发任务恢复或重试 |
| 批量与自动处理 | [执行与恢复](frontend/src/processing/batchWorkflow.ts)、[浏览器记录](frontend/src/processing/batchJournal.ts)、[重试核对](frontend/src/processing/batchRequests.ts)、[用量与预留](frontend/src/processing/batchMeter.ts) | 入队和进度保存共用窗口字段清单。核对跨标签页互斥、取消后停止派发、重试只计新增用量 |

**改人物输入时**，先看 [facts.py](backend/src/ndr/characters/facts.py) 和 [input_view.py](backend/src/ndr/characters/input_view.py)。

- `OriginalIdentitySnapshot` 校验全文哈希，`read_identity_facts()` 只读原文事实。写入、合并和缓存使用包含资料修订的 `read_identity_records()`。
- 旧资料缺失事实时不能推填首次出现位置，也不能把已删除的别名重新注入提示。资料更新和合并的准备函数不写库，由调用方在事务内核对版本并提交。

**改人物修复时**，从 [roster_pipeline.py](backend/src/ndr/jobs/roster_pipeline.py) 跟踪调用、计量和恢复。

- `roster-repair-1` 需要 `sourced-roster-2`。按任务冻结的策略选择 [严格编译](backend/src/ndr/llm/roster_repair.py) 或 [分组隔离](backend/src/ndr/llm/isolated_roster_repair.py)。
- 保留各组原始索引和调用来源，复用任务时不升级策略。

**改对白协议时**，先区分默认 `1.0` 和显式选择的短协议。正式多阶段复核、缓存与恢复见 [expression_pipeline.py](backend/src/ndr/jobs/expression_pipeline.py)。

- `range.output_protocol=expression-production-1` 由[编译器](backend/src/ndr/llm/expression_compiler.py)转为 `1.1`。生成结构使用 `expression_output_json_schema()`。编译结果必须连同接受上限一起应用，`owner_approvals` 只能收紧判断。
- 单独验证 `scenes.runner.run_window()` 后，仍要检查调度器的预算、绑定与回执恢复。评测模块的中间结果不可直接写入书库。

## 6. 模型、安全与成本

[适配器工厂](backend/src/ndr/llm/adapters/registry.py) 供人物、对白、复核与合并任务共用。配置填写 API 根地址，适配器添加端点。

| 协议 | 请求与验证 |
| --- | --- |
| OpenAI Chat Completions 兼容协议 | 根地址后追加 `/chat/completions`，兼容网关所需版本号应包含在根地址内。 |
| Anthropic Messages | 根地址以 `/v1` 结尾时追加 `/messages`，否则追加 `/v1/messages`。使用 `x-api-key` 和 `anthropic-version: 2023-06-01`。系统消息单独传递，非流式文本 JSON 按业务类型校验。 |
| FakeProvider | 仅在显式启用且选用 `fake-provider` 时生效。真实服务失败时不会切换到它。隔离测试通过不能证明外部模型质量。 |

- 密钥仅保存到系统凭据库或会话内存。禁止把凭据、授权头、原书、导出文件、调用归档和运行数据提交到仓库。
- 调用前检查预算，区分实际用量和未知用量。重试必须有上限，结果未知时不能自动重发。离线检查使用模拟适配器或 `MockTransport`。
- `ProviderResult.receipt` 与 `ProviderError.receipt` 私有属性传递请求和已接收响应。[run_archive.py](backend/src/ndr/storage/run_archive.py) 压缩保存调用证据，其中可能含正文和模型返回。恢复时仍须验证任务绑定，不能把归档、提示、响应或 SQL 参数写入[诊断日志](#日志排查与容量)。

## 7. 测试要求

[本地验证脚本](scripts/verify.ps1) 运行 Ruff、后端全量测试、OpenAPI 一致性、前端类型与 API 一致性、前端单元测试和生产构建。依赖策略检查单独运行。两者均不启动浏览器，也不生成免安装包。

```powershell
pwsh -File scripts/verify.ps1
npm --prefix frontend run check:dependencies
```

开发时可先缩小范围定位问题。

| 目标 | 命令 |
| --- | --- |
| 后端检查、测试与 OpenAPI | `pwsh -File scripts/verify.ps1 -SkipFrontend` |
| 单个后端测试文件 | `uv run --project backend python -m pytest backend/tests/integration/test_book_import.py` |
| 只检查 OpenAPI，不覆盖文件 | `uv run --project backend python backend/scripts/export_openapi.py --output docs/openapi.json --check` |
| 核对前端生成类型 | `npm --prefix frontend run check:api` |
| 只跑书架组件测试 | `npm --prefix frontend run test -- LibraryPage` |
| 单独检查前端类型并构建 | `npm --prefix frontend run build` |
| 浏览器回归 | 安装 Playwright 所需浏览器后运行 `npm --prefix frontend run test:e2e`。先看[隔离要求](#本地测试隔离与-ci-分组)。 |

### 回归范围

按改动选择检查。后端测试位于 [unit/](backend/tests/unit/) 和 [integration/](backend/tests/integration/)，前端测试位于 [tests/](frontend/tests/) 和 [e2e/](frontend/e2e/)。

| 改动 | 重点检查 | 可从这些用例入手 |
| --- | --- | --- |
| 导入、导出与回导 | 正文、注音、段落位置、未标注对白和原有书签 | `test_epub_ingest.py`、`test_export_annotation_roundtrip.py`、`test_bookmarks.py` |
| 合卷和续读 | 两种来源、同名人物、卷间重扫、纯图片章节和起点选择前的调度 | `test_volume_merge.py`、`test_reading_progress.py`、`ReaderPage.test.tsx`、`volumes.spec.ts` |
| 人物与身份 | 主人公、同名人物、合并与修订、初读可见范围 | `test_character_facts.py`、`test_character_directory.py`、`test_visibility.py` |
| 人物修复与对白编译 | 失败组的调用来源、场景切换、证据不足时保留未知、人工锁定 | `test_roster_pipeline.py`、`test_expression_compiler.py`、`test_attribution_engine.py` |
| 调度与恢复 | 同键复用、不同请求冲突、未知用量、检查点和回执恢复 | `test_job_request_keys.py`、`test_expression_pipeline.py`、`test_local_write_recovery.py` |
| 持久化 | 新旧库结构一致，原书、标注与人工更正保持不变 | `test_schema.py`、`test_upgrade_preserves_data.py`、`test_index_policy.py` |
| 页面交互 | 范围与估算匹配，失败可重试，阅读位置和未保存草稿可恢复 | `PreviewPage.test.tsx`、`ReaderPage.test.tsx`、`recovery.spec.ts` |

### 本地测试隔离与 CI 分组

**后端**用 [pytest 夹具](backend/tests/conftest.py) 把已保存设置指向临时路径。每个进程通过真实迁移生成一次空库模板，普通已迁移用例各复制一份，已有数据库不会被覆盖。迁移与离线维护测试仍验证真实迁移。共享书库夹具忽略 `.env`，其他进程环境变量仍可能生效。

- `tmp_settings` 使用会话凭据并关闭 FakeProvider。需要模拟模型时选 `fake_provider_client`，它只在本次客户端的配置副本中启用 FakeProvider。
- [共享夹具](backend/tests/fixtures/) 中，`fixtures.api` 提供导入与模拟配置，`fixtures.jobs.run_with_adapter` 用指定适配器执行真实调度。`fixtures.database.session_scope` 管理独立引擎的释放。统计 SQL 次数用 `fixtures.database.counted_queries`。不要把测试书库或模板放入 Git 或 Actions 缓存。

**浏览器**使用 [Playwright 配置](frontend/playwright.config.ts)，默认后端端口 `8795`、前端端口 `5273`，启用会话凭据与离线 FakeProvider。每轮自动分配独立书库。手动设置 `NDR_E2E_DATA_DIR` 时，必须是 `frontend/.e2e/` 下未使用的空子目录，路径不能包含符号链接。服务退出后由创建者核对归属，再清理本轮数据库，需分析的截图或 trace 另存。

**CI** 由[回归工作流](.github/workflows/schema-indexes.yml)执行。每个 PR 都触发，主分支推送按路径触发。新提交会取消同组旧运行。

| 检查 | 通过条件 |
| --- | --- |
| `checks` | Ruff 与 OpenAPI 一致性通过 |
| `Tests` | `unit`、`database`、`integration-1`、`integration-2` 四组均通过。分组见[脚本](backend/scripts/run_test_group.py)，一个组失败不取消其他组。 |
| `frontend` | 依赖、类型、API、单元测试通过，并用 `build:assets` 生成生产网页 |
| `database` 汇总 | 上述所有组成功。与 `Tests (database)` 分开检查。 |

复现数据库组，或只列出第一组集成测试的用例。分组和本地全量检查会列出最耗时的 20 个测试阶段，CI 的 JUnit 附件保留 7 天。

```powershell
uv run --project backend python backend/scripts/run_test_group.py --group database
uv run --project backend python backend/scripts/run_test_group.py --group integration-1 --collect-only
```

### 管理测试临时目录

pytest 默认使用系统临时目录。成功用例清理 `tmp_path`，整轮成功时清理会话与模板，失败的编号会话最多保留三轮。运行锁、异常退出或权限问题可能延迟清理。

受限环境可在当前 PowerShell 会话中固定一个绝对路径。连续测试复用同一根目录，避免绕过留存上限。

```powershell
$env:PYTEST_DEBUG_TEMPROOT = (New-Item -ItemType Directory -Force -Path .tmp/pytest-managed).FullName
```

**指定 `--basetemp` 会在 pytest 启动时清空该目录**，且不按上述策略回收。仅在单独的诊断目录使用，先核对路径和占用情况。手工副本由创建者负责清理，不放进实际书库或内部报告目录。需要保留的失败材料和不可再生的评测证据单独存放。

### 依赖下载缓存

uv 与 npm 默认复用当前用户的下载缓存。它们和 `backend/.venv`、`frontend/node_modules` 安装环境分别占用空间。受限环境可在当前会话指定其他缓存，离线前确认所需依赖可用。

```powershell
$env:UV_CACHE_DIR = Join-Path $PWD '.uv-cache'
$env:npm_config_cache = Join-Path $PWD '.npm-cache'
uv cache dir
npm config get cache
```

关闭此 PowerShell 窗口后会话设置失效。需要维护时先核对目录，再使用 `uv cache prune` 或 `npm cache verify`。`uv cache prune --ci` 会移除预构建 wheel，后续可能需要重新下载。

## 8. 配置与离线维护

**操作前先核对书库**，第 2 节设置的 `NDR_DATA_DIR` 在当前会话中仍有效。维护已有资料前，先让任务结束并等待保存完成，停止服务，备份整个书库。下列工具不调用模型。先运行预览，确认范围后才给同一命令追加 `--apply`，不要一次执行多个维护工具。

- 备份文件只含数据库或指定的元数据。原书、图片和其他外部文件仍需整目录备份。免安装版的迁移与兼容条件见 [发布指南](docs/RELEASING.md#书库升级和迁移)。
- 维护期间保持停服，确认成功后再启动。需要恢复数据库时先把备份解压或复制到独立文件，检查后再替换。整库回退会覆盖备份之后的修改，切勿手改迁移版本。

### 环境配置

源码版从仓库根目录运行时会读取 `.env`，配置名和单位见 [.env.example](.env.example)。免安装版不读 `.env`。显式启动参数、进程环境变量、页面保存值、源码 `.env` 和默认值依次生效，详见 [应用配置与安全](docs/CONTRACTS.md#应用配置与安全)。

[应用设置](backend/src/ndr/application_settings.py) 固定保存在默认数据目录的 `application-settings.json`。源码版默认目录为 `<仓库>\data`，免安装版为 `%LOCALAPPDATA%\NovelDialogueReader\data`。切换书库既不移动资料，也不改变设置文件位置。禁止在 `.env` 和设置文件里写密钥。

下列部署与离线测试选项不在通用设置页展示。

| 选项 | 含义 |
| --- | --- |
| 上传及 EPUB 限额 | 上传大小、解压总量、单条目容量、内部文件数及正文文档数，默认 `0` 不限，正数启用，负数无效。仍执行格式、路径、重复条目、符号链接和加密校验。 |
| 容量单位 | `*_MB` 支持小数，1 MB 按 1,048,576 字节换算。同一来源优先于旧 `*_BYTES`。保存配置时才转换 JSON 容量键，内部设置和接口仍用整数字节。 |
| 服务与凭据 | `NDR_STATIC_DIR` 指向构建产物，`NDR_CORS_ORIGINS` 允许指定跨域来源。`NDR_CREDENTIAL_BACKEND=system` 允许每个模型选择存储方式，`session` 禁用系统凭据库访问。 |
| 测试提供方 | `NDR_ALLOW_FAKE_PROVIDER` 和 `NDR_FAKE_PROVIDER_*` 仅用于隔离测试和演示。 |

### 离线目录维护

已有 EPUB 缺少层级时，用[目录修复工具](backend/src/ndr/storage/toc_repair.py)读取保存的原书。将示例目录和 `BOOK_ID` 换成目标值，这两个参数都必填。

```powershell
uv run --project backend python -m ndr.storage.toc_repair --data-dir "D:\Library\data" --book-id BOOK_ID
```

检查 `title_changes` 与目录节点。原文摘要、章节来源、顺序或非空边界不符，遇到无法确认的标题或本书有阻塞任务时，工具拒绝修复。无正文彩页保留原章节身份，不重新导入。已有导出快照保持原状，目录更新后需重新生成预览。

执行时取得书库锁与数据库独占访问。若有变更，需预留**数据库大小的 2 倍加 16 MiB**，工具先备份再迁移，写入后核对其他业务数据。重复执行相同计划不会再生成备份。

- `backup_path` 指向完整数据库备份，`metadata_backup_path` 指向本次修复前后的目录元数据。
- 只回退目录时，给预览命令追加 `--restore-metadata "元数据备份路径"`，该文件须在本书库 `backups` 下。确认后再加 `--apply`。书籍版本、目录或相关标题与修复结果不符时会拒绝覆盖，成功回退后书籍版本号继续递增。

### 日志排查与容量

从页面错误编号取得 `request_id`，或从任务详情取得 `job_id`，同时搜索当前书库的活动与轮转日志。下例使用源码默认路径，自定义书库请替换路径。

```powershell
Select-String -Path .\data\logs\tasks.log* -SimpleMatch '待查的任务ID或错误编号'
```

| 想确认什么 | 查看哪些事件 |
| --- | --- |
| 是否已派发 | `job_admitted` 区分新建、复用与派发，`job_control` 记录暂停、恢复和核对。尚未提交的浏览器队列不会出现在服务端日志。 |
| 是否重复调用 | 先找 `job_worker_start` 和 `job_worker_finished`，再按 `run_id`、`window_id`、`stage` 串联调用。`*_call_restored` 表示恢复回执。调用返回后仍要检查错误、`usage_unknown` 和任务终态。 |
| 失败发生在哪一步 | `reason_code` 与 `error.chain` 给出安全错误分类和代码位置，最多四层原因、每层八个源码帧。用量和恢复以任务记录与回执为准，未知用量不能按零费用处理。 |
| 是否卡在写入 | `settlement_deferred` 表示等待本地保存，查找邻近写入等待事件和 `settlement_recovered`。不要为此重提模型任务。 |

[本地写事务](backend/src/ndr/storage/transactions.py) 总耗时达到 1 秒时记录 `writer_released`。`wait_ms` 是取锁等待，`initial_hold_ms` 统计取锁至首次提交或退出，`write_context_ms` 覆盖整个写上下文，其中 `work_ms` 和 `commit_ms` 分别计业务与提交耗时。显式提交可能提前释放锁，不能用上下文时长推断锁一直被占用。

[诊断日志](backend/src/ndr/diagnostics.py) 按书库写入 `logs/tasks.log`，保留 `.1` 至 `.3` 三个轮转文件，每份约 5 MiB，总计约 20 MiB。每行一个 JSON 事件，包含 UTC 时间、级别、事件名和版本，单条上限 8 KiB。旧文本日志可能暂时并存。

正常轮询不逐次记录。重复后台故障保留首条，随后按 60 秒窗口汇总，最多跟踪 256 组。日志写入失败不改变业务结果，未落盘或已轮转淘汰的记录无法补录。排错时及时另存相关文件，避免长期重定向控制台产生无上限日志。

### 数据库空间维护

删除数据后，空闲页可以复用，文件未必缩小。**想清理历史执行材料，先看留存计划。想缩小数据库文件，先看可回收空间。** 普通启动不自动执行 `VACUUM`。

| 目标 | 预览命令 | 如何判断 |
| --- | --- | --- |
| [整理已完成任务](backend/src/ndr/storage/retention.py) | `uv run --project backend python -m ndr.storage.retention` | 查看待精简检查点、归档和可共享的展示历史。逻辑字节减少量不等于文件缩小量。 |
| [压缩数据库](backend/src/ndr/storage/maintenance.py) | `uv run --project backend python -m ndr.storage.maintenance` | `database_bytes` 是数据库页总量，`reclaimable_bytes` 是空闲页容量。 |

两条命令都支持 `--data-dir "D:\Library\data"`。执行前按[维护准备](#8-配置与离线维护)停服，预留**数据库大小的 3 倍加 16 MiB**。加 `--apply` 后，工具须取得书库锁和 SQLite 独占访问，且不能有排队、运行或正在暂停的任务。备份在当前书库的 `backups/` 内，经校验后才继续。

- **留存整理**要求数据库已是当前版本，备份名为 `before-retention-*.sqlite3.gz`。工具在单个事务中精简已完成执行材料、共享人物展示历史、移除无引用基线。未完成任务恢复材料和归属未知的缓存保留。正文、标注、人物事实、撤销、书签、阅读位置、任务状态和用量核对失败时回滚。此操作不升级、不压缩。
- **压缩**先生成 `before-compact-*.sqlite3.gz`，升级前后核对原有业务字段，确认一致才提交迁移。随后执行 `VACUUM`，对比压缩前后全部业务数据。若压缩阶段失败，迁移可能已经提交，请先检查错误与备份。工具不清理旧备份、回收文件或模型缓存。

要排查后续成功调用的全文，复现前开启“保留已完成调用详情”并保存重启，或设置 `NDR_RETAIN_COMPLETED_CALL_DETAILS=1` 后重启。默认关闭，留存整理也遵循此设置。开启后不能重建已精简的历史响应，只能从整理前的备份查找。留存条件见 [任务与恢复契约](docs/CONTRACTS.md#模型配置任务和恢复)。

### 历史待确认记录检查

[旧记录修复工具](backend/src/ndr/scenes/repair_reviews.py) 只处理有匹配证据的旧自动记录，保留人工锁定，不创建人物、不改任务状态。**此命令不支持 `--data-dir`**，先核对应用配置和当前会话的 `NDR_DATA_DIR`。

```powershell
uv run --project backend python -m ndr.scenes.repair_reviews --book-id BOOK_ID
```

默认检查后回滚。加 `--apply` 会先创建 `backups/review-repair-*.sqlite3` 备份，再尝试修复。本书仍有排队、运行或正在暂停的任务时拒绝应用。请核对报告中恢复的对白、已处理的待确认记录和跳过的未知项。
