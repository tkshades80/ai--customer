# 项目定位

本项目是业务团队长期用于日常工作的商业项目。设计或修改任何功能时，都要考虑业务规模、流程、人员和配置在投入使用后会怎样变化。用当前客户、品牌和数据验证设计，把确实会因业务而异的内容交给相应的使用者或管理员维护。

评审功能时，既要走通首次使用，也要检查日常操作、交接和异常恢复。修改已投入使用的流程或数据结构时，明确已有记录和进行中任务如何继续使用。按实际业务需要取舍复杂度。

## 获客业务范围

- 修改获客地区选项、全球与指定市场任务范围、入库判断时，按[经营主体属地规则](docs/acquisition.md#经营主体属地)核对排除地区、属地冲突和已有档案。

## Maintainability

- Design for long-term operation. Reuse existing components and shared logic when they meet the requirement. When a maintained library or ready-made component already fits, use it before writing a custom implementation.

## Git 提交规范

- 每次提交并推送项目代码时，提交说明都使用“英文类型前缀 + 中文说明”的格式。
- 格式：`<英文前缀>: <中文说明>`。
- 英文前缀使用简短、常见的 Conventional Commits 类型，例如 `feat`、`fix`、`docs`、`refactor`、`test`、`chore`。
- 示例：`feat: 增加客户线索筛选`、`fix: 修复飞书分页读取`。
- 冒号后的说明使用中文，清楚概括本次变更。

## Feature replacement

- The project is still pre-launch. When rewriting a feature, switch every caller to the replacement in the same change. Delete the superseded implementation, entry points, APIs, and dedicated configuration. Backward compatibility with the replaced feature is unnecessary.
- Delete documentation that describes the removed behavior, including obsolete passages in otherwise current documents. Use Git history for the old description. Update affected tests and search for old routes, API names, and configuration keys to catch stale references. Keep the removal scoped to the feature and preserve existing business data.

## Local Git checkpoints

- Before starting any new feature, including the first one in a new conversation, save the current project progress in a local Git commit so it can be restored. Also checkpoint completed work before moving to another independent request in the same conversation. Corrections and follow-up edits belong to the work already in progress.
- Review staged and unstaged changes. Include only files or hunks that belong to the progress being saved. If that work is already committed, use the existing commit as the checkpoint.
- Follow the commit message convention above and report the short hash and what it covers. Resolve any checkpoint failure before starting the next change. Push only when the user requests it.

## 云端发布与运维

- 用户要求上传 GitHub、合并 main、发布云端、回退版本或检查备份／告警时，先读 [架构与运行：标准交付流程](docs/architecture.md#标准交付流程codex执行入口)，按本次要求执行到对应阶段。
- “按标准流程发布”表示提交本次改动、合并 main、普通推送、等待同一提交 CI 成功、检查云端任务、备份、部署及验收，无需用户逐条重复步骤。仅完成开发不自动触发推送或部署；用户明确的“只推送”“不部署”“不重启”等限制优先。
- 历史文档 `docs/archive/**` 保留在 GitHub，云端发布使用 `git archive` 并由根 `.gitattributes` 的 `export-ignore` 排除；不将归档打包上传。现行文档与运行所需的模板保留，本规则不删除云端既有文件或历史备份。

自动 CD 启用后，推送 main 即进入正式发布流程；“只推送／不部署”使用功能分支上传，保持远端 main 不变。首次启用、维护超时、失败回退及凭据配置见上述架构文档的“自动 CD”。

## 飞书 Base 目标

- 云端正式数据同步到领导原建的 Base `Xat4bgUFuaL6tBsXqRccnYaknEf`；本机配置的飞书 Base 属于个人测试环境。操作 T7、T8、T10、T11 前读取运行环境的有效连接配置与数据路径，核对 Base 和真实表 ID；用云端数据库补写正式表，不把本机测试记录或其关联 ID 搬入正式表。

## 新功能设计的文档依据

- **查询性能。** 新增或修改网页读取、搜索、筛选、分页、轮询接口，或修复慢查询时，先读并执行[查询性能与验收](docs/architecture.md#查询性能与验收)。交付时报告代表性数据规模、结果及查询耗时。
- 从 `docs/README.md` 进入当前主题文档，按需读取根目录 `GLOSSARY.md` 及仍有效的 ADR；已撤销或被替代的内容不作为设计约束。文档与代码不一致时，明确指出差异，区分当前实现与待实现设计。
- 日常设计、开发和代码探索的文件枚举、全文搜索与读取默认排除 `docs/archive/**`；使用 `rg` 时加 `-g '!docs/archive/**'`。当前文档中的归档链接只作历史标记，不自动跟随读取。
- 只有用户明确要求查阅历史或比对旧版本时才读取相关归档，并标注为历史资料，不把旧规则恢复为当前需求。

## 文档维护流程

- **随功能更新。** 新增、修改或删除功能时，在同一任务中更新 `docs/README.md` 指向的相关主题；涉及术语、架构取舍、接口、配置或运行步骤时同步其对应说明。代码与必要文档一起交付、一起提交；无文档影响的内部改动在交付说明中注明即可。
- **区分实现状态。** 当前主题只描述现行规则，已确认但未实现的设计明确标注；本地实现、GitHub 已提交版本与云端实际部署分别说明，不能由文档或测试通过推断云端已上线。
- **Archiving.** For feature rewrites, follow the deletion rules under “Feature replacement.” For other retired documents, move them to `docs/archive/YYYY-MM-DD/` with the date, reason, and current reference. In documents that still apply, update only the affected passages. Update `docs/README.md`, the archive index, and affected links. Keep historical counts and one-off execution records in the archive.
- **完成前核对。** 对照相关代码、接口及测试检查文档，搜索受影响的旧名称和旧规则时排除归档，核对导航、链接、状态及生成资产一致性。运行代码读取的 Markdown 提示词和模板按运行资产核对，不能因文档整理改变其业务含义。只暂存本次相关文件或代码块，不混入其他任务的修改。
- **发布只带现行文档。** 云端发布的非归档文档与本次已验证提交一起打包，发布前检查 `docs/archive/**` 已由 `.gitattributes` 排除，并保留运行所需的现行模板。归档保留在 GitHub，默认不参与后续设计；更新项目规则本身不自动授权推送、部署或清理云端文件。
- **仅同步文档时。** 用户明确要求后，从已提交且与云端代码兼容的版本同步到核实过的当前运行目录；保留已提交的较新说明，不上传本机未提交功能文档，不覆盖历史发布目录。按文件核对同步结果及归档排除情况；保持业务代码、数据、备份、运行版本和服务进程不变，不借此部署或重启。

## Agent skills

### Issue tracker

Issues and specs live in this repo's GitHub Issues; use the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Use the default triage label vocabulary. See `docs/agents/triage-labels.md`.

### Domain docs

Use the single-context layout: root `GLOSSARY.md` and `docs/adr/`. See `docs/agents/domain.md`.

## 开发验收

- 接手沟通中心、跟进任务或产品资料时，先读[当前进展与验收](docs/mail-automation/status.md)。跨对话交接前，写回工作项、验证环境、可复现结果和下一步。标记「已上线」时附对应提交的 production 发布记录。
- **修前复现。** 从用户出错的页面、API 或任务入口操作，记录初始状态、最小输入、步骤、预期结果和实际结果。优先用测试夹具或本机测试环境复现。用日志、响应或数据回读定位第一次偏离预期的位置，再修改对应逻辑。暂时无法复现时，写明已尝试的条件和缺少的证据。
- **修后验收。** 从相同的初始状态，用同一入口和输入重跑原步骤，核对用户实际看到或读到的结果。例如排查飞书分页漏读，用两页测试数据复现，断言返回结果包含第二页的已知记录。涉及持久化时重新读取，涉及重试时核对是否重复写入或发送；外部发送使用测试替身。
- **防止复发。** 按根因查找同一接口的其他调用点。在能稳定触发问题的层级补回归测试，让同一断言在旧实现上因原缺陷失败、在修复后通过。若多个调用方重复犯错，优先在共享接口或类型中消除错误用法；对可准确识别的违规模式，可接入自动检查，并用一个违规样例和一个合法样例验证。
- **交付证据。** 报告根因、修前与修后的关键结果，以及回归测试的位置和运行命令。代码变更按仓库 CI 运行 `npm run format:check`、`npm test` 和 `npm run build`。把原场景的验收结果与自动检查结果分别列出；未能执行的项目标明原因和剩余验证步骤。
