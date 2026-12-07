# 联系人查询服务商本地验收

- 入口为 [本地验收工作台](http://127.0.0.1:54975/leads)。同一套生产构建及后端使用临时 SQLite，Hunter 和官网读取由本地夹具提供。无需登录工作台。
- 从「批量查找联系人」进入配置，在「API 连接 → 联系人查询」添加 Hunter 连接，填测试密钥 `hunter-local-acceptance`，保存后「测试连接」并「设为当前连接」。测试账户显示 50 个剩余积分。测试密钥仅用于本机验收环境。
- 选择 Harbour Blinds、Cove Awnings、Plain Shades。Harbour 应找到 Alex Reeves 和备选 Jamie Clark，只有 Alex 的工作邮箱和个人 WhatsApp 可写入，另有一个公司的 WhatsApp。Cove 第一次因模拟限流失败，点击「重试失败的 1 家」后找到 Morgan Wilson 和其工作邮箱。Plain 查无目标联系人。
- 预览应有 4 项可写入。确认后打开 Harbour 的「联系方式」，核对个人与公司 WhatsApp 各自归属。再次单家查 Harbour，预览显示重复项。
- 重新启动本地验收脚本可恢复未配置和首次限流状态。真实账户需要实际 Hunter API Key，并使用运行环境的正式官网数据。

## 获客任务自动补查验收

打开 [本地获客任务](http://127.0.0.1:54976/automation)。此入口使用生产构建、隔离 SQLite、模拟获客与模拟 Hunter，验收连接已配置。选「澳大利亚」，本次新增目标填 5。在「获客后处理」打开「自动补查联系人」，确认默认选中 A 级。可勾选 B 级再取消，验收时保留 A 级。保留「仅获客」，开始任务。

| 样例             | 预期                                             |
| ---------------- | ------------------------------------------------ |
| Harbour Blinds   | A 级且缺少可联系采购负责人，找到候选，可预览确认 |
| Cove Awnings     | A 级且已有采购负责人邮箱，跳过                   |
| Plain Shades     | A 级且有联系缺口，Hunter 查无目标联系人          |
| Summit Shades    | B 级，评级范围外，跳过                           |
| Willow Awnings   | A 级，首次模拟额度不足。可从结果重试             |
| Existing Screens | 已在客户库，跳过                                 |

执行记录显示新增 5 家，实际调用过的公司行显示「服务商 Hunter」，已跳过的公司行只显示原因。由 Harbour 的结果进入客户库并确认回填。重启验收服务可重新验收新入库和首次额度不足。正式 Hunter 额度、数据命中率及云端页面须另用正式账号核对。

本机以 300 条含候选正文的查询记录重复读取状态投影 31 次，中位数 2.75 毫秒，最慢 5.00 毫秒。投影结果约 18.5 KB，仅包含执行记录所需状态和服务商。该数据是 SQLite 服务层测量。

## 切换联系人查询服务商

打开 [联系人查询设置](http://127.0.0.1:54977/settings?tab=contact-lookup)。验收环境模拟 Hunter、Apollo 和官网，初始选 Hunter。添加 Apollo 连接，填本地验收密钥 `apollo-local-acceptance` 并保存。点击「测试连接」后设为当前连接。切回 Hunter 可复用原连接所保存的密钥。

保存 Apollo 后，从客户库批量查 Harbour Blinds、Cove Awnings、Plain Shades，应分别得到 Alex Reeves、Morgan Wilson 和无结果，且不会纳入同邮箱域名但当前雇主不同的候选。Apollo 使用同一官网证据与手工确认规则。切换前的 Hunter 失败任务重试仍调用 Hunter。正式账号配置需要 People Search 和 Bulk People Enrichment 两个 API 权限。成功测试连接只验证搜索权限，不消耗补全额度。

## 多连接与统一网关验收

打开 [联系人查询连接](http://127.0.0.1:54978/settings?tab=contact-lookup)。此环境使用隔离 SQLite 和模拟服务，Hunter 原连接已启用。新增连接后可逐一测试、切换或停用。

- 添加「Hunter」第二连接，名称可填「Hunter 二组」，API Key 为 `hunter-second-local-acceptance`。
- 添加「兼容 HTTP」连接，基础地址填 `https://gateway.example.net/v1`，API Key 填 `gateway-local-acceptance`。测试并设为当前连接。
- 在客户库选 Harbour Blinds、Cove Awnings、Plain Shades，分别应返回 Alex Reeves、Morgan Wilson 和无结果。任务详情展示所用连接。切回 Hunter 后，旧任务仍显示原连接；停用当前连接时，新的查询入口提示先配置并启用连接。
- 生产发布包排除上述网关替身和样例密钥。真实网关需实现[兼容 HTTP 联系人查询协议](customer-data.md#兼容-http-联系人查询协议)。
