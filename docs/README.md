# 文档职责与索引

## 按任务查找

| 想做的事 | 入口 |
| --- | --- |
| 第一次用，或换电脑 | [安装与启动](../README.md#安装与启动) · [升级与迁移书库](RELEASING.md#书库升级和迁移) |
| 读书、标记段落、带走标注 | [导入](USER_GUIDE.md#导入书籍) · [阅读](USER_GUIDE.md#阅读页) · [书签](USER_GUIDE.md#书签页) · [导出](USER_GUIDE.md#导出窗口) |
| 识别说话人、核对错标 | [模型配置](USER_GUIDE.md#模型配置页) · [处理一章](USER_GUIDE.md#预览与处理页) · [核对对白和场景边界](USER_GUIDE.md#待确认队列页) · [整理人物](USER_GUIDE.md#全书人物页) |
| 控制用量、处理失败或中断 | [选择处理策略](PROCESSING_OPTIONS.md) · [生成与思考设置](USER_GUIDE.md#生成与思考设置) · [任务队列](USER_GUIDE.md#任务队列页) |
| 查日志、维护书库 | [日志与容量](../DEVELOPMENT.md#日志排查与容量) · [空间维护](../DEVELOPMENT.md#数据库空间维护) · [离线目录维护](../DEVELOPMENT.md#离线目录维护) |
| 改代码或对接接口 | [开发环境](../DEVELOPMENT.md#2-本地开发) · [运行验证](../DEVELOPMENT.md#7-测试要求) · [数据语义](CONTRACTS.md) · [接口字段](openapi.json) |

## 公开文档分工

维护时在负责该主题的文档更新细节，其他入口用链接指向它。

| 面向谁 | 文档 | 负责的内容 |
| --- | --- | --- |
| 初次使用者 | [项目首页](../README.md) | 功能概览、安装启动、快速使用与关键限制 |
| 读者 | [用户指南](USER_GUIDE.md) | 按页面查找操作、[合并分卷](USER_GUIDE.md#合并分卷)、费用与恢复步骤 |
| 选择模型与预算的读者 | [处理策略选择](PROCESSING_OPTIONS.md) | 比较上下文范围、复核、人物修复及额外调用 |
| 免安装包使用者 | [包内说明](PORTABLE_README.txt) | 随包附带的独立 TXT，涵盖启动、设置、数据、升级和安全 |
| 使用者与发布维护者 | [免安装版与发布](RELEASING.md) | 下载校验、书库迁移、打包验收、Actions 发布和图标 |
| 开发与部署维护者 | [开发说明](../DEVELOPMENT.md) | 环境、模块、验证命令、[配置示例](../.env.example)与离线维护 |
| 接口与模块维护者 | [接口与数据契约](CONTRACTS.md) | 单位、状态、幂等、并发、安全、数据和兼容规则 |
| 客户端与工具作者 | [OpenAPI](openapi.json) | 由服务端生成的路径、参数、枚举和响应，前端类型从此生成 |
| 贡献者与执行代理 | [仓库协作规范](../AGENTS.md) | 影响评估、提交、审查、文档同步与安全约束 |

### 评测与复现

| 环节 | 文档 | 负责的内容 |
| --- | --- | --- |
| 准备 | [评测清单](../evaluation/manifests/README.md) | 作品划分、私有文件路径与清单校验 |
| 标注 | [金标准标注](../evaluation/annotation-guide.md) | 坐标、字段、证据、歧义和人工复核 |
| 配置 | [评测配置](../evaluation/configs/README.md) | 配置字段与实际生效的选项 |
| 设计对照 | [对照方法](../evaluation/ablations.md) | B0～B4 的差异、复现与证据要求 |
| 验证协议 | [短协议与评测](../evaluation/compact-protocol.md) | 隔离编译、身份评分、调用预算和正式任务接入范围 |
| 本地演练 | [原创样例](../evaluation/examples/README.md) | 样例来源、文件和适用场景 |
| 验证导出 | [导出夹具](../evaluation/examples/exports/README.md) | 固定产物的校验方法和标准检查范围 |
| 解释结果 | [评测报告](../evaluation/reports/README.md) | 历史报告来源、指标和复现限制 |

评测数据的格式见 [schemas](../evaluation/schemas/)。复现实验时另存输出，保留原始夹具和历史报告。项目授权见 [LICENSE](../LICENSE)。
