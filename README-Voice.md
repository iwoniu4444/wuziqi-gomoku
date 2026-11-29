# 五子棋 · 实时语音版 (WebRTC)

在 Render/Railway 版五子棋服务器上加了实时语音通话, 棋照下, 话照说。

> 2026-11-29 更新: **棋盘背景功能已按用户要求彻底去掉** — 房主换背景的面板、上传、服务器的背景消息全部删除, 棋盘永远是默认石面。本包里已没有任何背景功能代码。
>
> 同日还修了实时语音没声音的问题, 见下面的“语音没声音修了什么”。
>
> 2026-11-29 再更新: **语音加上了免费 TURN 中转** — 之前只用一个 Google STUN, 在国内运营商 NAT 下经常直连失败; 现在直连不通时自动走 TURN 中转音频, 并加了 ICE 重启恢复和语音诊断行, 见“语音还是连不上 (TURN 版)”一节。

## 语音是怎么工作的

1. 两个人进同一个密码房间, 各自点面板里的 **🎙 开麦**, 并在浏览器里允许麦克风权限。
2. 麦克风只在点开麦后才打开, 页面加载时绝不会自动开麦。
3. 语音本身是 **WebRTC 点对点** (DTLS/SRTP 加密), 直接在两个浏览器之间传, **不经过服务器**。
4. 服务器只做信令中转: 帮两人交换 `voice-offer` / `voice-answer` / `voice-ice-candidate`, 以及 `voice-join` / `voice-leave` / `voice-state`(静音状态)。信令只在同房间内转发给对方, 不记录、不存储信令内容。
5. **不录音、不发语音消息、不保存任何音频。** 说完就没了, 和打电话一样。

## 怎么用

1. 两人都进入同一个房间 (创建/加入房间, 和以前一样)。
2. 各自点 **🎙 开麦**, 浏览器弹出麦克风权限时点“允许”。
3. 后开麦的那个人自动发起连接, 先开麦的人自动接听, 状态行变成“通话中 · 语音已接通”。
4. 点 **🔇 静音** 可以让对方听不到你 (对方那边会显示“已静音”); 再点一次恢复。
5. 点 **🎙 关麦** 挂断语音, 只关语音, 棋局和聊天不受影响。
6. 对方离开房间或挂断语音时, 你的语音连接会自动断开, 状态行会提示; 对方重新开麦即可恢复。
7. 如果两人都开麦了还是没声音, 点 **🔄 重连语音** (不用退房), 它会重新向对方打招呼并重发连接请求。

## 语音没声音修了什么 (2026-11-29)

旧版有个死锁: 房主先开麦时房间里只有一个人, 服务器把他的 `voice-join` 丢了 (没有对方可转发); 客人后进房再开麦, 房主收到 `voice-join` 后只改了状态文字, 从不发起连接 — 结果双方都等对方先发起, 永远接不通, 没有声音也没有报错。

修法:

1. 收到对方的 `voice-join` 时, 只要我已开麦、连接还没建立, 就由我主动发起 offer (`onVoiceMsg` 的 `voice-join` 分支, 带 `signalingState==='stable'`、未在连接中、`makingOffer` 防重复检查)。
2. 对方先发了 offer、而我还没开麦时, 不再直接丢弃, 而是存为 `pendingOffer`; 我点开麦后直接应答这个 offer, 不再另发新 offer (`startVoice` 里先判断 `pendingOffer`)。对方挂断或我关麦时, 存着的 offer 会清掉, 不会拿过期 offer 去接。
3. 新增 **🔄 重连语音** 按钮 (`reconnectVoice()`): 开麦状态下重发 `voice-join`, 连接没建立时重发 offer, 卡住的通话不用退房就能恢复。
4. 收到对方音频时, 明确把远端播放元素的音量设为 1、取消静音再播放 (`pc.ontrack` 里 `a.volume=1; a.muted=false`)。

本地信令测试 16 项全过 (含上面两种死锁场景), 详见发布记录; 真机声音仍需两个人实测, STUN-only 的限制不变 (个别严格网络仍可能接不通)。

## 语音还是连不上 (TURN 版, 2026-11-29)

为什么之前还是连不上: 语音本身不走服务器, 是两个浏览器直连。直连之前要靠 STUN 服务器互相发现地址, 但旧版只配了一个 Google STUN (`stun.l.google.com:19302`)。在国内, Google STUN 常常不可达, 而且两边大多在运营商 / 家庭 NAT (甚至 CGNAT) 后面, 互相看不到对方, 直连就失败了, 没有声音也没有明确报错。

这版改了什么 (都在 `public/index.html`, 服务器没动):

1. **多 STUN + 免费 TURN 中转** (`ICE_SERVERS`): STUN 加到 4 个 — Google 两个、Cloudflare (`stun.cloudflare.com:3478`，国内通常能通)、Metered (`stun.metered.ca:80`); 再加免费公开 TURN (Open Relay by Metered, 公开账号 `openrelayproject` / `openrelayproject`): `turn:openrelay.metered.ca:80`、`turn:openrelay.metered.ca:443`、`turns:openrelay.metered.ca:443`。`iceTransportPolicy` 保持默认 `all`, 浏览器直连、打洞、中转三种候选都能用。直连不通时音频自动走 TURN 中转 (仍是 DTLS/SRTP 加密, TURN 服务器只转发加密后的音频, 听不到内容, 也不保存)。
2. **ICE 重启恢复** (`createPeerConnection` 的 `oniceconnectionstatechange`): 直连失败时只重启 ICE 一次, 让浏览器重新收集候选 (含 TURN 中转候选), 重启后通过 `onnegotiationneeded` 重发 offer; 状态行会显示“直连失败，正在尝试中转连接…”。如果重启后还是失败, 状态行明说“直连和中转都失败，可能是网络限制，请换个网络（比如一个用 WiFi 一个用流量）再试”。断开超过约 5 秒会提示“语音连接不稳，点“重连语音”再试一次”。连接状态变化由 `onconnectionstatechange` 负责, 其中只有“已接通”会写状态行, 失败/断开交给 ICE 处理, 两处不抢同一行文字。
3. **语音诊断行** (`#voiceDiag`, `updateVoiceDiag()`, `startDiagWatch()`): 语音区里多了一行小字, 实时显示真实的 WebRTC 状态 (中文, 如“已接通 / 正在连接 / 连接失败正在重试 / 已断开”), 开麦期间每 2 秒刷新一次, 状态变化时立刻刷新。
4. **重连按钮也能拿一次新的 ICE 重启机会** (`reconnectVoice()` 会把 `iceRestarted` 清零再重发 offer)。

怎么测:

1. 两人进同一房间, 各自点开麦、允许麦克风。
2. 诊断行显示“已接通”就能说话; 如果显示“已接通”但听不到声音, 先查手机音量和静音开关, 再点“重连语音”。
3. 如果诊断行显示“连接失败”或“直连和中转都失败”, 换网络再试: 一个用 WiFi、一个用手机流量, 成功率最高; 也可以两人都切到流量。
4. 下棋和文字聊天不受语音影响, 语音不通也能继续下。

本地信令测试 16 项全过 (建房、加房、落子、聊天、语音 offer/answer/ICE 中转、死锁场景、背景消息已拒绝), 真机声音和真实 NAT 穿透仍需两台真机实测 — 这台机器没有麦克风和第二个网络, 测不了真实音频。

说话指示: 开麦后面板里会显示“你：● 说话中 / 对方：● 说话中”, 只根据本地音量在页面内显示, 不上传。

## 限制, 先说清楚

- **必须用 HTTPS 才能开麦** (Railway 的地址就是 HTTPS, 没问题), 或者本机 localhost 测试。HTTP 打开时开麦按钮是禁用的, 会提示需要 HTTPS。
- **直连优先, 中转兜底**: 4 个免费 STUN + 免费公开 TURN 中转 (`openrelay.metered.ca`, 公开账号)。大多数家庭/手机网络能直接连通; 直连不通时自动走 TURN 中转; 极个别严格网络 (公司/学校防火墙、对称型 NAT、双方都在 CGNAT 后面且 TURN 也被墙) 下仍可能接不通, 诊断行会明说, 换网络 (一个 WiFi 一个流量) 再试。这时下棋和文字聊天仍然正常, 只是语音不通。免费公开 TURN 是共享资源, 高峰期可能变慢; 想更稳可以以后自建 TURN (另议)。
- 语音只在两人都开麦、都在房间里时才通; 一人离开房间, 语音即断。
- 房间、棋盘、聊天仍和原来一样存在服务器内存里, 服务重启/休眠后房间清空。

## 部署

和 Render/Railway 版完全一样: 把本包里的文件推到 GitHub 仓库 `iwoniu4444/wuziqi-gomoku` 的 main 分支 (覆盖 `server.js` 和 `public/index.html`), Railway 检测到推送后自动重新部署, 新地址不变
(`https://wuziqi-gomoku-production.up.railway.app`)。

- 构建命令: `npm install`
- 启动命令: `node server.js`
- 不需要新增环境变量, 端口由 Railway 注入 (`PORT`)。
- 依赖仍只有一个 `ws`, 没有新增依赖。

## 改了什么

- `server.js`: 增加 `VOICE_TYPES` 信令集合与中转逻辑 (只转发给同房间对方, 校验发送者已在房间、两人都在、对局在 waiting/playing 状态、报文不超过 32KB、SDP/ICE 格式正确; 日志只记“转发了某类信令”, 不含任何载荷); 玩家离开/断线/被踢时, `removePlayerFromRoom` 先给对方发 `voice-leave`。2026-11-29 已删除棋盘背景功能 (换背景消息处理、房间里的背景字段、房间状态里的背景标志、加入时补发背景), 其余逻辑 (scrypt 密码、限流、房主踢人、胜负判定、聊天) 一字未动。
- `public/index.html`: 面板新增“实时语音”区 (开麦/关麦、静音按钮、状态行、说话指示、`<audio autoplay playsinline>` 远端播放); `getUserMedia({audio:true})` 只在点开麦后调用; 后加入语音者发起 offer, 先加入者应答; 对方挂断/离开时关闭本次连接但保留本地麦克风, 等对方重开。2026-11-29: 删掉房主背景面板、上传与恢复函数、背景消息处理和棋盘背景图片变量, 棋盘永远画默认石面; 修复语音死锁 (见上节), 新增“重连语音”按钮。2026-11-29 (TURN 版): `ICE_SERVERS` 换成 4 个 STUN + 3 个免费公开 TURN (Open Relay, `openrelay.metered.ca`); `createPeerConnection` 新增 `oniceconnectionstatechange` (失败时 `restartIce()` 一次, 断开 5 秒提示重连) 与 `onnegotiationneeded` (仅 ICE 重启后重发 offer); 新增语音诊断行 `#voiceDiag` (`updateVoiceDiag()` + 每 2 秒刷新的 `startDiagWatch()`); `onconnectionstatechange` 只在“已接通”时写状态行, 不再与 ICE 处理抢文字。外观 (石墩、棋盘、水、鱼) 未改。
