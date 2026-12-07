# 社媒沟通

从一级导航进入「社媒沟通」。在 WhatsApp 收件箱中可按号码、项目、状态和关键字筛选。同一客户联系两个号码时，会话、原始消息编号和发送身份分别记录。页面以实际收件号码回复。侧栏显示登录者有权查看的会话总数，包含待人工确认和已解决会话。搜索、筛选和分页只改变会话列表。手机布局可在会话列表、正文和联系人详情之间切换。

桌面端拖动会话列表与正文之间的分隔线可调整宽度。也可以用 Tab 聚焦分隔线，再按左右方向键调整。浏览器会记住上一次的宽度比例。

## 号码接入

在「渠道设置 → WhatsApp」打开接入窗口。页面在检查服务配置后显示当前可用的方式。只有一种方式时直接进入对应表单，多种方式可切换。接入后编辑收件箱，绑定项目和选择 AI 模式。

| 接入方式                | 前置条件                                                                                                           | 手机和页面同步                                                                     |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| Baileys 扫码            | 服务端可连通 WhatsApp Web，手机在「已关联设备」扫描页面二维码。普通 WhatsApp 和 Business App 均可尝试。            | 通过关联设备接收客户来信、手机发出的消息和页面回复。资格与实际收发逐号核对。       |
| Meta Cloud API          | WhatsApp Manager 中已有状态为已连接的 Cloud API 号码。输入同一 Meta App 的系统用户令牌、WABA ID、Phone Number ID。 | 同号共存号码的受支持一对一消息可双向同步，手机回复通过 `smb_message_echoes` 到达。 |
| Meta Cloud API 标准号码 | Meta 已为该号码开通 Cloud API，且未开通 Business App 共存。                                                        | 页面可收客户来信和发回复。同号手机收发需要开通 Business App 共存。                 |

Meta 通过管理接口核对号码和 WABA 归属、Cloud API 状态以及 `is_on_biz_app`，随后订阅已验证的 WABA。共存开通由有资格的 Solution Partner 或 Tech Provider 使用 Embedded Signup 完成。开通会解除已关联设备，受支持的设备可以重新关联。普通 WhatsApp 同号保留手机 App 可试用 Baileys，官方共存流程适用于 Business App。参考 [Meta 共存接入](https://developers.facebook.com/documentation/business-messaging/whatsapp/embedded-signup/onboarding-business-app-users)、[手机消息事件](https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/smb_message_echoes)和 [WhatsApp App 切换说明](https://faq.whatsapp.com/663543925287107)。

接入范围为一对一对话。Baileys 建立连接时读取 WhatsApp 下发的通讯录资料，并接收后续联系人和历史事件。已接入号码可在现有对话中选择「同步更早消息」。页面仅导入 WhatsApp 提供的记录，导入的来信可手动起草。Meta 网页内自由文本依据最近一次通过 API 收到的客户消息计算 24 小时窗口，窗口结束后提示到手机处理。Meta 历史导入和模板发送属于后续范围。[Meta 服务消息](https://developers.facebook.com/documentation/business-messaging/whatsapp/messages/send-messages)

会话优先显示工作台备注名，其次显示 WhatsApp 提供的通讯录姓名、企业名或公开昵称。缺少姓名资料时显示号码或联系人标识。可在「联系人详情 → 设置备注名」为当前收件号码的这段会话保存名称。备注名会显示在列表和会话标题，项目成员可搜索并编辑。留空保存后恢复默认显示。同一联系人在不同收件号码下的备注名各自保存。

二维码用于等待扫码。WhatsApp 确认号码并建立连接后，收件箱才出现在列表。可在扫码窗口取消尚未完成的连接。管理员可从「渠道设置 → 现有收件箱」断开已接入的号码。系统保留收件箱、项目设置和历史会话，清理本地连接凭据，暂停该号的收发并切回草稿模式。Baileys 在线时会向 WhatsApp 解除关联设备，远端结果无法确认时提示到手机核对。Meta 按号码停用，同一 WABA 下其他号码可继续接收事件。重新扫码或重新授权从原收件箱恢复。

### 号码状态与附件

「收件号码已断开」适用于该收件箱下的全部会话。管理员从「渠道设置 → 现有收件箱」选择原号码的「重新连接」，扫码号在手机 WhatsApp 的「已关联设备」扫码。未绑定项目影响成员协作与 AI 起草，单独绑定项目不会恢复连接。

在「社媒沟通 → WhatsApp」打开一对一会话，点图片或贴纸查看大图，使用播放控件查看视频、收听语音。PDF 可逐页预览，TXT 与 CSV 可查看文本，DOCX、XLSX、PPTX 通过服务器上的 Docling 预览文字和表格（最多 20 万字符，不保留完整排版和插图）。可下载原件。浏览器不支持的编码、其他文件格式或预览失败时使用下载入口。

接收 Baileys 来信、关联设备出站消息和历史记录，以及 Meta 来信和共存回传时，有可用下载资料的普通媒体在后台逐件下载，视频上限 80 MiB，其他文件 50 MiB。一次性消息不保存附件。获取失败可在已连接的号码上点「重新获取」。旧记录如仅有类别和说明，在扫码号码已连接、同一会话还有后续平台消息时，可点「尝试同步原件」请求该消息附近的历史。只有 WhatsApp 再次下发原件资料且文件仍可下载时才能补回。无法补回的原件请在手机核对。

附件与会话一同保存在 OUTREACH_DB_PATH 指定的 SQLite 数据库，备份大小随原件增加。待取回的媒体定位信息加密保存，成功后清除。每次读取、预览和下载都按当前项目权限检查会话及消息归属，网页读取原件不调用 WhatsApp。断开后仍可查看已保存附件，收到撤回事件后删除相应附件。会话分页只返回附件元数据，原件按需读取，音视频支持分段请求。

### 实号盘点（2026-12-03）

| 号码或样本     | 当前 App 与项目          | Cloud API 状态 | 保留原 App                 | 客户来信两端可见               | 手机发 → 页面                        | 页面发 → 手机 | 依据与实测                                                                                                                            |
| -------------- | ------------------------ | -------------- | -------------------------- | ------------------------------ | ------------------------------------ | ------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| +86，尾号 9364 | Business App，未绑定项目 | 共存资格待核对 | Baileys 已从原凭据恢复连接 | 页面已有入站记录，手机端待核对 | 页面已有设备出站记录，手机原件待核对 | 待实测        | 本机工作区有三段会话，一段已显示通讯录姓名。仍需在手机和页面两端逐条核对新收发。Meta 审核需取得 WhatsApp Manager 或合作伙伴授权结果。 |

用户提到的其余号码待补充别名或尾号、区号、App 类型、项目和接入状态。逐号验收须保留测试收发记录与本地会话对应关系。接入前如果 Meta 要求迁移、切换 App 或中断现有连接，先取得号码所有人确认。

## 项目、成员与 AI

在「渠道设置 → WhatsApp 项目」设置项目名称、默认提示词、引用素材和已有的个人登录用户名。管理员管理所有号码和项目，成员可读取并回复获准项目下的会话。号码未绑定时只供管理员处理，绑定后团队随项目权限查看该号对话。变更号码所属项目时，当前会话的访问权限和引用素材随所选项目更新。

管理员可从项目列表删除未绑定收件号码的项目。若仍有号码绑定，先在「收件箱管理」编辑号码并迁移项目或解除绑定，再删除项目。历史会话仍随原收件号码保留。

在「渠道设置 → 收件箱管理 → 编辑」按号码设置回复语气和引用素材。既有号码默认沿用项目配置，也可以分别自定义。自定义素材为空时该号码没有可引用资料。同一份素材或 FAQ 可以供不同号码使用，原件仍在素材库维护。回复模型沿用「API 连接」中的现有配置。需要配置模型时，由管理员在模型服务商的控制台创建 API 密钥，在本项目的「API 连接」保存。

保存后，可在渠道设置的号码旁打开「试聊」，按该号码已保存的资料和语气预览答复、引用或转人工结果。试聊调用工作区模型和发送前复核，不创建客户会话、不发送消息。接口或模型故障时可修正配置后重试。

点击 WhatsApp 会话输入区的「AI 起草」，通过复核的文案直接填入回复框，可编辑并查看下方的起草依据。空白和单行回复框高 65 px，较长的内容可展开或滚动查看。回复框采用无焦点高亮样式。系统优先匹配号码已选的 FAQ，再用已选、已审核的素材补足所缺信息。资料无法覆盖整条来信时，输入区显示原因。号码未绑定项目时，可前往渠道设置。

号码默认使用草稿模式。常规问题必须有该号码的资料支持并通过独立复核，才可由已启用的试点号码自动发送。混合问题整体评估。优惠、单独报价、特殊要求、资料未覆盖或互相矛盾时，系统发送转人工提示，并保留原问题待客服处理。管理员可在号码设置中自定义转人工文案，留空使用中文或英文默认提示。若当前通道状态不允许发送通知，对话仍进入人工处理。

项目成员在原会话查看「已转人工，自动回复已暂停」，直接使用正常回复框。暂停跟随这段对话，在新来信和人工回复后保留。回复待处理来信并确认发送结果后，可在原会话点击「恢复自动回复」，仅恢复后续来信。切回号码草稿模式可以取消待发自动消息。

### 单号码试点

管理员可以在已连接的 Meta Cloud API 号码的编辑窗口执行「检查 Meta Business Agent 资格」。它以该号码已保存的系统用户授权请求官方资格接口。授权不足、查询失败和 Meta 明确判定不符合资格分别显示。若还没有 Cloud API 授权，在 WhatsApp Manager 取得 Messaging account/WABA ID 和 Phone Number ID，在 Meta Business Suite 的「系统用户」中给所用 App 和 WhatsApp 资产授权后生成令牌，再从本项目的 Meta Cloud API 表单保存。参见 [Agent Eligibility](https://developers.facebook.com/documentation/meta-business-agent/reference/onboard/agent-eligibility) 和 [官方设置指南](https://developers.facebook.com/documentation/meta-business-agent/get-started)。

本地已实现的 FAQ 回复和人工接管沿用项目模型与现有收发通道。Meta 托管 Agent 的上线还需实号资格、所需条款及消息路由确认。[Meta Conversation Routing](https://developers.facebook.com/documentation/meta-business-agent/conversation-routing/)

指定试点后，在运行环境将 `WHATSAPP_FAQ_PILOT_NUMBER_ID` 设为该号码的收件箱 ID，再由管理员在对应号码设置中选择「自动回复常规问题」。环境值留空时所有号码均按草稿模式工作。配置单个 ID 后，其他号码仍只能使用草稿。资格查询不变更 Meta 路由。

发送前检查新来信、同事回复、手机回复、项目素材和同步状态。Baileys 未完成挂起消息同步、Meta 共存号码近 24 小时未观察到手机回复回调、回调明显延迟或发送结果不明时，草稿交给人工核对。收到手机或关联设备的回复后更新会话并撤掉仍待发送的自动回复。平台收发是异步的，同一秒内收到且无法关联的未引用手机回复交给人工确认。未收到的设备事件无法用于比对，Meta 与关联设备也没有跨设备原子发送接口。需要在手机端处理的时段可以切回草稿。发送结果不明时，可等平台回执，或核对手机和页面记录后解除待确认。

## 运行配置

应用继续使用 Nginx Basic Auth。为用户创建独立登录账号，在应用环境填 `WHATSAPP_ADMIN_USERS`（逗号分隔的管理员用户名）、`SOCIAL_GATEWAY_TOKEN`（随机 32 字符以上）和 `WHATSAPP_CREDENTIAL_KEY`（32 字节随机值的 64 位十六进制字符串）。将相同的网关令牌通过仅管理员可读的 `/etc/nginx/shadeflow-social/*.conf` 设置为 `set $social_gateway_token "实际令牌";`。Nginx 以认证后的用户名覆盖请求头，应用仍只在环回地址监听。会话和加密凭据随 `OUTREACH_DB_PATH` 保存，恢复备份需要原加密密钥。

- **Baileys** 在服务端独立安装 `@whiskeysockets/baileys@7.0.0-rc13`、`pino@9.14.0`、`qrcode@1.5.4`，把安装根目录填到 `WHATSAPP_BAILEYS_RUNTIME`。本机也可指向已安装这些包的 GoodJob `whatsapp-plugin`。如部署环境依赖 HTTP(S) CONNECT 代理，可在该安装目录安装 `https-proxy-agent@9.1.0`、`undici@6.28.0`，以 `WHATSAPP_BAILEYS_PROXY_URL` 提供已有的服务器代理。UI、业务库和权限由 AI-SDR 管理。
- **Meta** 设置 `SOCIAL_WHATSAPP_APP_ID`、`SOCIAL_WHATSAPP_APP_SECRET`、`SOCIAL_WHATSAPP_WEBHOOK_TOKEN`。在 Meta App 配置 HTTPS 回调 `/api/v1/social/connections/whatsapp/webhook`，订阅 `messages`、`account_update` 与共存号码的 `smb_message_echoes`。仅这条回调对 Meta 开放，服务端核对令牌和请求原始内容的签名。号码系统用户令牌应归属同一 Meta App，拥有 `whatsapp_business_management`、`whatsapp_business_messaging` 与所选号码资产权限。

Baileys 的运行设计参考 GoodJob `whatsapp-plugin/src/server/providers` 的扫码、加密 AuthState、恢复和移动端出站事件处理，调用独立安装的上游库。两条通道发送身份由实际绑定的号码确定。AI-SDR 的构建无需安装 Baileys。[Baileys 上游](https://github.com/WhiskeySockets/Baileys)

## 其他私信渠道的官方接入范围

| 渠道               | 个人号私信                                                                         | 可接入的主页或专业账号                                                                                         | 无第三方订阅的使用方式                                                             |
| ------------------ | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Facebook Messenger | 公开接口面向主页会话，个人 Messenger 收件箱无该接口授权范围。                      | 以公共主页为授权主体，由有权限的个人账号登录授权。读取会话、接收 Webhook 并以主页身份回复。                    | 用官方 API 自建，或在 Meta Business Suite 处理主页消息。                           |
| Instagram          | 普通个人账号不具备私信 API 资格。                                                  | Business 或 Creator 可用 Instagram Login 授权 `instagram_business_manage_messages`，该流程无需 Facebook 主页。 | 用官方 API 自建。账号符合相应配置时，可在 Meta Business Suite 处理私信。           |
| LinkedIn           | 公开自助权限不含会员私信。会员 Messages API 仅对获准伙伴开放，发送需会员明确操作。 | 公司主页开启消息后，可通过 LinkedIn 列出的合作伙伴平台收发。                                                   | 有权限的管理员可用 LinkedIn 原生主页收件箱。自建系统尚无已核实的免费自助接入路径。 |

这里的「自建」使用平台授权和自有服务器，无需购买第三方收件箱订阅，仍需配置权限和运行环境。Meta、LinkedIn 具体账号接入状态须按其授权结果核对。[Facebook 主页会话](https://developers.facebook.com/docs/graph-api/reference/page/conversations/) · [Instagram 消息权限](https://developers.facebook.com/documentation/business-messaging/instagram-messaging/changelog) · [Meta Business Suite](https://en-gb.facebook.com/business/tools/meta-business-suite/help) · [LinkedIn 会员 Messages API](https://learn.microsoft.com/en-us/linkedin/shared/integrations/communications/messages) · [LinkedIn 主页消息合作伙伴](https://www.linkedin.com/help/linkedin/answer/a6246714)

本次联调范围限于 WhatsApp。

## 验收

运行 `npm run build`，然后执行 `node --test tests/social-communication.test.mjs tests/whatsapp-inbox.test.mjs tests/whatsapp-browser.test.mjs`。浏览器验收使用实际应用前端和 API，测试夹具在独立 SQLite 和本机 Basic Auth 网关运行。测试身份为 `owner / owner-test`、`helper / helper-test`、`outside / outside-test`，素材由测试写入，扫码、WebSocket、Meta Webhook、平台手机记录和模型均使用替身。故障用例包含过时回调、手机先回和发送响应超时。附件验收使用 tests/fixtures 中的 material-spec.webp、material-spec-demo.mp4 和 quote-table.pdf，核对两段附件会话与纯文字对照。收件箱测试模拟旧消息重放和首次下载缺少原件，补齐后重试，核对未重复入库、断开后读取、撤回失效与跨会话拒绝。测试素材、账号与替身位于 `tests/`。
