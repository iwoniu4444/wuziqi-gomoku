# 五子棋联机服务器 — Render 免费部署

石墩棋盘、流水游鱼、房间密码、实时聊天、房主换背景。
服务器：Node + `ws`，房间状态在内存里，密码只存 scrypt 加盐哈希。

## 部署步骤（免费，不用绑卡）

1. **注册 / 登录 Render**
   打开 https://render.com ，用 GitHub 账号登录（没有 GitHub 账号先注册一个，不用绑卡）。

2. **把这些文件推到 GitHub**
   在 GitHub 上新建一个公开仓库（比如 `wuziqi-gomoku`），把本包里的全部文件传上去，
   保持 `public/` 文件夹结构不变。可以用网页上传，也可以用 git：
   ```bash
   git init
   git add .
   git commit -m "wuziqi gomoku server"
   git branch -M main
   git remote add origin https://github.com/<你的用户名>/wuziqi-gomoku.git
   git push -u origin main
   ```

3. **在 Render 上建 Web Service**
   Render 控制台 → **New +** → **Web Service** → **Build and deploy from a Git repository**
   → 选刚建的仓库 → 按下面填：
   - Name: `wuziqi-gomoku`
   - Region: `Singapore`（新加坡，离国内近）
   - Branch: `main`
   - Build Command: `npm install`
   - Start Command: `node server.js`
   - Instance Type / Plan: `Free`
   - 不用填任何环境变量，Render 会自动注入 `PORT`，服务器监听 `0.0.0.0:$PORT`。

   本包里已有 `render.yaml`，Render 检测到它会自动按上面的配置建服务，
   也可以直接用 Blueprint 方式部署。

4. **等部署完成，打开地址**
   地址是：`https://wuziqi-gomoku.onrender.com`
   看到石墩棋盘页面就是成功了。再用第二个浏览器（或手机）打开同一个地址，
   用房间号 + 密码加入，落子、聊天能同步就是真联通了。

## 免费版的限制（先说明）

- **15 分钟没人访问就休眠**，下次打开要等约 30–50 秒冷启动才能醒。
- **房间存在服务器内存里**，休眠 / 重启后房间就没了，需要重新建房。
- 免费版每月 750 小时实例时长，单个服务一直开着够用。

## 安全说明

- Render 在边缘终止 TLS，浏览器走 `https://` / `wss://`，容器内是普通 HTTP/WebSocket，
  这是 Render 的正常做法，不用在服务器上配证书。
- 房间密码用 `scrypt` + 随机 16 字节盐哈希后保存，永不记明文、不进 URL、不进 localStorage。
- 连续输错 5 次密码会被限流 60 秒；换背景、踢人等房主操作凭 hostToken 校验。
