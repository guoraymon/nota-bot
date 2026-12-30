export function renderAdminUi(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>nota-bot 对话历史管理后台</title>
  <style>
    :root {
      --bg: #f5f7fb;
      --panel: #ffffff;
      --border: #e5e7eb;
      --text: #111827;
      --muted: #6b7280;
      --accent: #2563eb;
      --accent-soft: #eff6ff;
      --user-bg: #2563eb;
      --user-text: #ffffff;
      --assistant-bg: #f3f4f6;
      --pi-bg: #dcfce7;
      --pi-text: #166534;
      --claude-bg: #fef3c7;
      --claude-text: #92400e;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      background: var(--bg);
      color: var(--text);
      height: 100vh;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    header {
      background: var(--panel);
      border-bottom: 1px solid var(--border);
      padding: 12px 20px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      flex-shrink: 0;
    }
    .brand { font-size: 16px; font-weight: 600; display: flex; align-items: center; gap: 10px; }
    .stats { display: flex; gap: 10px; flex-wrap: wrap; font-size: 12px; color: var(--muted); }
    .stat-pill {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 4px 10px;
    }
    .stat-pill b { color: var(--text); }
    .actions { display: flex; gap: 8px; }
    .tabs { display: flex; gap: 6px; margin-left: 8px; }
    .tab-btn {
      border: 1px solid var(--border);
      background: transparent;
      color: var(--muted);
      border-radius: 6px;
      padding: 5px 10px;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
    }
    .tab-btn.active {
      background: var(--accent-soft);
      border-color: var(--accent);
      color: var(--accent);
    }
    button {
      border: 1px solid var(--border);
      background: var(--panel);
      color: var(--text);
      border-radius: 6px;
      padding: 6px 12px;
      font-size: 13px;
      cursor: pointer;
    }
    button:hover { background: var(--bg); }
    button.primary { background: var(--accent); color: #fff; border-color: var(--accent); }
    button.primary:hover { opacity: 0.92; }
    button.danger { color: #b91c1c; border-color: #fecaca; }
    button.danger:hover { background: #fef2f2; }
    .badge.active, .badge.succeeded { background: #dcfce7; color: #166534; }
    .badge.paused, .badge.silent, .badge.skipped { background: #fef3c7; color: #92400e; }
    .badge.disabled, .badge.failed, .badge.timed_out { background: #fee2e2; color: #991b1b; }
    .badge.archived, .badge.missed, .badge.running { background: #e5e7eb; color: #374151; }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 14px 16px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .kv { font-size: 13px; line-height: 1.5; color: var(--text); }
    .kv b { color: var(--muted); font-weight: 500; margin-right: 6px; }
    .run-item {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .run-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 12px; }
    .run-pre {
      margin: 0;
      padding: 8px 10px;
      background: #f9fafb;
      border-radius: 6px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 240px;
      overflow-y: auto;
    }

    main {
      flex: 1;
      display: grid;
      grid-template-columns: 360px 1fr;
      min-height: 0;
    }
    .sidebar {
      background: var(--panel);
      border-right: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      min-height: 0;
    }
    .filters {
      padding: 12px;
      border-bottom: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .filter-row { display: flex; gap: 8px; }
    input, select {
      width: 100%;
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 7px 10px;
      font-size: 13px;
      background: #fff;
      color: var(--text);
    }
    .session-list {
      flex: 1;
      overflow-y: auto;
      padding: 8px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .session-item {
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 12px;
      cursor: pointer;
      background: #fff;
      transition: border-color 0.12s, background 0.12s;
    }
    .session-item:hover { background: #fafafa; }
    .session-item.active { border-color: var(--accent); background: var(--accent-soft); }
    .session-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      margin-bottom: 4px;
    }
    .session-id {
      font-size: 13px;
      font-weight: 600;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .badges { display: flex; gap: 4px; flex-shrink: 0; }
    .badge {
      font-size: 11px;
      padding: 1px 6px;
      border-radius: 4px;
      font-weight: 500;
    }
    .badge.pi { background: var(--pi-bg); color: var(--pi-text); }
    .badge.claude { background: var(--claude-bg); color: var(--claude-text); }
    .badge.channel { background: #e5e7eb; color: #374151; }
    .session-preview {
      font-size: 12px;
      color: var(--muted);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      margin-bottom: 4px;
    }
    .session-meta {
      display: flex;
      justify-content: space-between;
      font-size: 11px;
      color: var(--muted);
    }

    .detail {
      display: flex;
      flex-direction: column;
      min-height: 0;
      background: var(--bg);
    }
    .detail-header {
      background: var(--panel);
      border-bottom: 1px solid var(--border);
      padding: 12px 20px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      flex-shrink: 0;
    }
    .detail-title { font-size: 15px; font-weight: 600; }
    .detail-sub { font-size: 12px; color: var(--muted); margin-top: 2px; }
    .messages {
      flex: 1;
      overflow-y: auto;
      padding: 20px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .msg {
      max-width: 82%;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .msg.user { align-self: flex-end; align-items: flex-end; }
    .msg.assistant { align-self: flex-start; align-items: flex-start; }
    .bubble {
      padding: 10px 14px;
      border-radius: 12px;
      font-size: 14px;
      line-height: 1.55;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .msg.user .bubble { background: var(--user-bg); color: var(--user-text); border-bottom-right-radius: 4px; }
    .msg.assistant .bubble {
      background: var(--panel);
      border: 1px solid var(--border);
      color: var(--text);
      border-bottom-left-radius: 4px;
    }
    .msg-time { font-size: 11px; color: var(--muted); padding: 0 4px; display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    .usage-tag {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11px;
      background: #eef2ff;
      color: #3730a3;
      padding: 1px 6px;
      border-radius: 4px;
    }
    details.tool-box {
      margin-top: 6px;
      background: #f9fafb;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 6px 10px;
      font-size: 12px;
      max-width: 100%;
    }
    details.tool-box summary { cursor: pointer; color: #374151; font-weight: 500; }
    .tool-item {
      margin-top: 6px;
      padding-top: 6px;
      border-top: 1px dashed var(--border);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
      white-space: pre-wrap;
      word-break: break-all;
      color: #4b5563;
    }
    .empty {
      margin: auto;
      text-align: center;
      color: var(--muted);
      font-size: 14px;
      padding: 40px 20px;
    }

    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(17, 24, 39, 0.45);
      display: none;
      align-items: center;
      justify-content: center;
      z-index: 50;
    }
    .modal-backdrop.open { display: flex; }
    .modal {
      background: #fff;
      border-radius: 10px;
      padding: 20px;
      width: 360px;
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.15);
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .modal h3 { margin: 0; font-size: 16px; }
    .modal p { margin: 0; font-size: 13px; color: var(--muted); }
    .modal-actions { display: flex; justify-content: flex-end; gap: 8px; }

    @media (max-width: 820px) {
      main { grid-template-columns: 1fr; }
      .sidebar { max-height: 40vh; border-right: none; border-bottom: 1px solid var(--border); }
    }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <span>nota-bot 管理后台</span>
      <div class="tabs">
        <button class="tab-btn active" id="tabHistory">对话历史</button>
        <button class="tab-btn" id="tabSchedules">定时任务</button>
        <button class="tab-btn" id="tabMemories">记忆管理</button>
        <button class="tab-btn" id="tabFavours">好感度</button>
      </div>
      <div class="stats" id="statsBar"></div>
    </div>
    <div class="actions">
      <button id="tokenBtn" title="配置访问口令">Token</button>
      <button class="primary" id="refreshBtn">刷新</button>
    </div>
  </header>

  <main id="historyView">
    <aside class="sidebar">
      <div class="filters">
        <input id="searchInput" type="search" placeholder="搜索会话 ID 或消息内容..." />
        <div class="filter-row">
          <select id="sourceSelect">
            <option value="">全部来源</option>
            <option value="pi">Pi</option>
            <option value="claude">Claude</option>
          </select>
          <select id="channelSelect">
            <option value="">全部渠道</option>
            <option value="dingtalk">钉钉</option>
            <option value="qq">QQ</option>
            <option value="task">后台任务</option>
            <option value="other">其他</option>
          </select>
        </div>
      </div>
      <div class="session-list" id="sessionList">
        <div class="empty">加载中...</div>
      </div>
    </aside>

    <section class="detail">
      <div class="detail-header" id="detailHeader" style="display:none">
        <div>
          <div class="detail-title" id="detailTitle"></div>
          <div class="detail-sub" id="detailSub"></div>
        </div>
        <button id="reloadDetailBtn">刷新当前会话</button>
      </div>
      <div class="messages" id="messagesPane">
        <div class="empty">请从左侧选择一个会话查看对话历史</div>
      </div>
    </section>
  </main>

  <main id="schedulesView" style="display:none">
    <aside class="sidebar">
      <div class="filters">
        <div style="font-size:13px;font-weight:600">已注册定时任务</div>
      </div>
      <div class="session-list" id="jobList">
        <div class="empty">暂无定时任务</div>
      </div>
    </aside>

    <section class="detail">
      <div class="detail-header" id="jobDetailHeader" style="display:none">
        <div>
          <div class="detail-title" id="jobDetailTitle"></div>
          <div class="detail-sub" id="jobDetailSub"></div>
        </div>
        <div class="actions">
          <button class="primary" id="jobRunBtn">立即运行</button>
          <button id="jobToggleBtn">暂停</button>
          <button class="danger" id="jobDeleteBtn">删除</button>
        </div>
      </div>
      <div class="messages" id="jobDetailPane">
        <div class="empty">请从左侧选择一个定时任务查看详情与运行记录</div>
      </div>
    </section>
  </main>

  <main id="memoriesView" style="display:none">
    <aside class="sidebar">
      <div class="filters">
        <input id="memSearchInput" type="search" placeholder="搜索记忆内容、标签或 ID..." />
        <div class="filter-row">
          <select id="memScopeSelect">
            <option value="">全部范围</option>
            <option value="public">全局 (public)</option>
            <option value="conversation">会话 (conversation)</option>
            <option value="private">私聊 (private)</option>
          </select>
        </div>
        <div class="filter-row" style="align-items:center;justify-content:space-between;gap:6px">
          <button id="memDreamNowBtn" style="flex:1">立即沉淀</button>
          <button id="memDreamViewBtn" style="flex:1">沉淀记录与摘要</button>
        </div>
        <div id="memDreamPendingMeta" style="font-size:12px;color:var(--muted)"></div>
        <details class="tool-box" id="memAddBox">
          <summary>新增记忆</summary>
          <div style="display:flex;flex-direction:column;gap:8px;margin-top:8px">
            <textarea id="memContentInput" rows="3" placeholder="输入长期记忆内容（最多 500 字）..." style="width:100%;border:1px solid var(--border);border-radius:6px;padding:7px 10px;font-size:13px;font-family:inherit"></textarea>
            <select id="memTargetSelect">
              <option value="bot">全局记忆 (bot)</option>
              <option value="conversation">会话记忆 (conversation)</option>
            </select>
            <input id="memSessionInput" type="text" placeholder="会话 ID（如 dingtalk-group-xxx）" style="display:none" />
            <input id="memTagsInput" type="text" placeholder="标签（逗号分隔，可选）" />
            <button class="primary" id="memAddBtn">保存记忆</button>
          </div>
        </details>
      </div>
      <div class="session-list" id="memList">
        <div class="empty">暂无记忆记录</div>
      </div>
    </aside>

    <section class="detail">
      <div class="detail-header" id="memDetailHeader" style="display:none">
        <div>
          <div class="detail-title" id="memDetailTitle"></div>
          <div class="detail-sub" id="memDetailSub"></div>
        </div>
        <div class="actions">
          <button class="danger" id="memDeleteBtn">遗忘/删除</button>
        </div>
      </div>
      <div class="messages" id="memDetailPane">
        <div class="empty">请从左侧选择一条记忆查看详情</div>
      </div>
    </section>
  </main>

  <main id="favoursView" style="display:none">
    <aside class="sidebar">
      <div class="filters">
        <input id="favSearchInput" type="search" placeholder="搜索昵称或 userId..." />
        <div class="filter-row">
          <select id="favChannelSelect">
            <option value="">全部渠道</option>
            <option value="dingtalk">钉钉</option>
            <option value="qq">QQ</option>
            <option value="other">其他</option>
          </select>
        </div>
      </div>
      <div class="session-list" id="favList">
        <div class="empty">暂无好感度记录</div>
      </div>
    </aside>

    <section class="detail">
      <div class="detail-header" id="favDetailHeader" style="display:none">
        <div>
          <div class="detail-title" id="favDetailTitle"></div>
          <div class="detail-sub" id="favDetailSub"></div>
        </div>
        <div class="actions">
          <button id="favResetBtn">重置为 0</button>
          <button class="danger" id="favDeleteBtn">删除记录</button>
        </div>
      </div>
      <div class="messages" id="favDetailPane">
        <div class="empty">请从左侧选择成员查看与调整好感度</div>
      </div>
    </section>
  </main>

  <div class="modal-backdrop" id="tokenModal">
    <div class="modal">
      <h3>需要访问口令</h3>
      <p>当前管理后台已开启 Token 鉴权，请输入配置中的 admin.token。</p>
      <input id="tokenInput" type="password" placeholder="输入 Token" />
      <div class="modal-actions">
        <button id="cancelTokenBtn">取消</button>
        <button class="primary" id="saveTokenBtn">保存并加载</button>
      </div>
    </div>
  </div>

  <script>
    const TOKEN_KEY = "nota_bot_admin_token";
    const CHANNEL_LABEL = { dingtalk: "钉钉", qq: "QQ", task: "后台任务", other: "其他" };

    let activeSession = null;
    let activeTab = "history";
    let activeJobId = null;
    let cachedJobs = [];
    let activeMemId = null;
    let cachedMemories = [];
    let activeFavKey = null;
    let cachedFavours = [];
    let cachedFavLogs = [];
    let favConfig = { min: -100, max: 100, initial: 0, levels: [] };
    let searchTimer = null;
    let memSearchTimer = null;
    let favSearchTimer = null;

    const $ = (id) => document.getElementById(id);

    function getToken() {
      return localStorage.getItem(TOKEN_KEY) || "";
    }

    function openTokenModal() {
      $("tokenInput").value = getToken();
      $("tokenModal").classList.add("open");
      $("tokenInput").focus();
    }

    function closeTokenModal() {
      $("tokenModal").classList.remove("open");
    }

    async function apiFetch(path, options = {}) {
      const token = getToken();
      const headers = {
        ...(options.headers || {}),
        ...(token ? { Authorization: "Bearer " + token } : {}),
      };
      const res = await fetch(path, { ...options, headers });
      if (res.status === 401) {
        openTokenModal();
        throw new Error("Unauthorized");
      }
      if (!res.ok) {
        throw new Error("HTTP " + res.status);
      }
      return res.json();
    }

    function formatTime(iso) {
      if (!iso) return "";
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return iso;
      return d.toLocaleString("zh-CN", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
    }

    function formatTokens(n) {
      if (typeof n !== "number" || !Number.isFinite(n)) return "";
      if (n >= 1000) return (n / 1000).toFixed(1) + "k";
      return String(n);
    }

    function formatPct(rate) {
      if (typeof rate !== "number" || !Number.isFinite(rate)) return "";
      return Math.round(rate * 100) + "%";
    }

    function escapeHtml(str) {
      return String(str ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    }

    async function loadStats() {
      const stats = await apiFetch("/api/stats");
      $("statsBar").innerHTML = [
        '<span class="stat-pill">总计 <b>' + stats.totalSessions + '</b></span>',
        '<span class="stat-pill">Pi <b>' + stats.bySource.pi + '</b></span>',
        '<span class="stat-pill">Claude <b>' + stats.bySource.claude + '</b></span>',
        '<span class="stat-pill">钉钉 <b>' + stats.byChannel.dingtalk + '</b></span>',
        '<span class="stat-pill">QQ <b>' + stats.byChannel.qq + '</b></span>',
      ].join("");
    }

    async function loadSessions() {
      const params = new URLSearchParams();
      const source = $("sourceSelect").value;
      const channel = $("channelSelect").value;
      const q = $("searchInput").value.trim();
      if (source) params.set("source", source);
      if (channel) params.set("channel", channel);
      if (q) params.set("q", q);
      params.set("limit", "100");

      const data = await apiFetch("/api/sessions?" + params.toString());
      const listEl = $("sessionList");
      if (!data.sessions || data.sessions.length === 0) {
        listEl.innerHTML = '<div class="empty">没有匹配的会话记录</div>';
        return;
      }

      listEl.innerHTML = data.sessions
        .map((s) => {
          const isActive = activeSession && activeSession.source === s.source && activeSession.id === s.id;
          return (
            '<div class="session-item' + (isActive ? " active" : "") + '" data-source="' + escapeHtml(s.source) + '" data-id="' + escapeHtml(s.id) + '">' +
              '<div class="session-top">' +
                '<div class="session-id" title="' + escapeHtml(s.sessionId) + '">' + escapeHtml(s.sessionId) + '</div>' +
                '<div class="badges">' +
                  '<span class="badge ' + escapeHtml(s.source) + '">' + escapeHtml(s.source) + '</span>' +
                  '<span class="badge channel">' + escapeHtml(CHANNEL_LABEL[s.channel] || s.channel) + '</span>' +
                '</div>' +
              '</div>' +
              '<div class="session-preview">' + escapeHtml(s.preview) + '</div>' +
              '<div class="session-meta">' +
                '<span>' + s.messageCount + ' 条' + (s.lastContextTokens ? ' · ctx ' + formatTokens(s.lastContextTokens) : '') + (typeof s.lastCacheHitRate === "number" ? ' · 缓存 ' + formatPct(s.lastCacheHitRate) : '') + '</span>' +
                '<span>' + escapeHtml(formatTime(s.updatedAt)) + '</span>' +
              '</div>' +
            '</div>'
          );
        })
        .join("");

      listEl.querySelectorAll(".session-item").forEach((el) => {
        el.addEventListener("click", () => {
          const source = el.getAttribute("data-source");
          const id = el.getAttribute("data-id");
          selectSession(source, id);
        });
      });
    }

    async function selectSession(source, id) {
      activeSession = { source, id };
      document.querySelectorAll(".session-item").forEach((el) => {
        const match = el.getAttribute("data-source") === source && el.getAttribute("data-id") === id;
        el.classList.toggle("active", match);
      });

      $("messagesPane").innerHTML = '<div class="empty">正在加载对话...</div>';
      const detail = await apiFetch("/api/sessions/" + encodeURIComponent(source) + "/" + encodeURIComponent(id));

      $("detailHeader").style.display = "flex";
      $("detailTitle").textContent = detail.sessionId;
      $("detailSub").textContent = [
        detail.source.toUpperCase(),
        CHANNEL_LABEL[detail.channel] || detail.channel,
        detail.model || "",
        detail.messageCount + " 条消息",
        detail.lastContextTokens ? "最新上下文 " + formatTokens(detail.lastContextTokens) : "",
        typeof detail.lastCacheHitRate === "number" ? "缓存命中 " + formatPct(detail.lastCacheHitRate) : "",
        "更新于 " + formatTime(detail.updatedAt),
      ].filter(Boolean).join(" · ");

      if (!detail.messages || detail.messages.length === 0) {
        $("messagesPane").innerHTML = '<div class="empty">该会话暂无可展示的消息</div>';
        return;
      }

      $("messagesPane").innerHTML = detail.messages
        .map((m) => {
          const textHtml = m.text ? '<div class="bubble">' + escapeHtml(m.text) + '</div>' : "";
          let toolsHtml = "";
          if (m.toolCalls && m.toolCalls.length > 0) {
            const items = m.toolCalls
              .map((t) => '<div class="tool-item"><b>' + escapeHtml(t.name) + '</b>' + (t.inputPreview ? "\\n" + escapeHtml(t.inputPreview) : "") + '</div>')
              .join("");
            toolsHtml = '<details class="tool-box"><summary>工具调用 (' + m.toolCalls.length + ')</summary>' + items + '</details>';
          }
          let usageHtml = "";
          if (m.usage) {
            const hit = typeof m.usage.cacheHitRate === "number" ? " (" + formatPct(m.usage.cacheHitRate) + ")" : "";
            usageHtml =
              '<span class="usage-tag">ctx ' + formatTokens(m.usage.contextTokens) +
              " · cache读 " + formatTokens(m.usage.cacheReadTokens) + hit +
              (m.usage.cacheWriteTokens > 0 ? " · cache写 " + formatTokens(m.usage.cacheWriteTokens) : "") +
              " · out " + formatTokens(m.usage.outputTokens) + "</span>";
          }
          return (
            '<div class="msg ' + escapeHtml(m.role) + '">' +
              textHtml +
              toolsHtml +
              '<div class="msg-time"><span>' + escapeHtml(m.role === "user" ? "用户" : "助手") + " · " + escapeHtml(formatTime(m.timestamp)) + '</span>' + usageHtml + '</div>' +
            '</div>'
          );
        })
        .join("");

      $("messagesPane").scrollTop = $("messagesPane").scrollHeight;
    }

    function formatRule(rule) {
      if (!rule) return "";
      if (rule.type === "at") return "一次性 " + rule.at;
      return "cron " + rule.expr + " (" + rule.timezone + ")";
    }

    async function loadJobs() {
      const data = await apiFetch("/api/schedules");
      cachedJobs = data.jobs || [];
      const listEl = $("jobList");
      if (cachedJobs.length === 0) {
        listEl.innerHTML = '<div class="empty">暂无定时任务</div>';
        $("jobDetailHeader").style.display = "none";
        $("jobDetailPane").innerHTML = '<div class="empty">暂无定时任务</div>';
        return;
      }
      listEl.innerHTML = cachedJobs
        .map((j) => {
          const isActive = activeJobId === j.id;
          return (
            '<div class="session-item' + (isActive ? " active" : "") + '" data-job-id="' + escapeHtml(j.id) + '">' +
              '<div class="session-top">' +
                '<div class="session-id">' + escapeHtml(j.name) + '</div>' +
                '<div class="badges">' +
                  '<span class="badge ' + escapeHtml(j.state) + '">' + escapeHtml(j.state) + '</span>' +
                  '<span class="badge channel">' + escapeHtml(j.taskType) + '</span>' +
                '</div>' +
              '</div>' +
              '<div class="session-preview">' + escapeHtml(formatRule(j.schedule)) + '</div>' +
              '<div class="session-meta">' +
                '<span>' + escapeHtml(j.source) + (j.lastStatus ? " · " + escapeHtml(j.lastStatus) : "") + '</span>' +
                '<span>' + (j.nextRunAt ? "下次 " + escapeHtml(formatTime(j.nextRunAt)) : "无下次触发") + '</span>' +
              '</div>' +
            '</div>'
          );
        })
        .join("");

      listEl.querySelectorAll(".session-item").forEach((el) => {
        el.addEventListener("click", () => {
          selectJob(el.getAttribute("data-job-id"));
        });
      });

      if (activeJobId && cachedJobs.some((j) => j.id === activeJobId)) {
        await selectJob(activeJobId);
      }
    }

    async function selectJob(id) {
      activeJobId = id;
      const job = cachedJobs.find((j) => j.id === id);
      if (!job) return;
      document.querySelectorAll("#jobList .session-item").forEach((el) => {
        el.classList.toggle("active", el.getAttribute("data-job-id") === id);
      });

      $("jobDetailHeader").style.display = "flex";
      $("jobDetailTitle").textContent = job.name + " (" + job.id + ")";
      $("jobDetailSub").textContent = [
        "来源: " + job.source,
        "类型: " + job.taskType,
        "状态: " + job.state,
        formatRule(job.schedule),
        "连续失败: " + job.consecutiveFailures,
      ].join(" · ");
      $("jobToggleBtn").textContent = job.state === "active" ? "暂停" : "恢复";

      const runsData = await apiFetch("/api/schedules/" + encodeURIComponent(id) + "/runs");
      const runs = runsData.runs || [];
      const infoHtml =
        '<div class="card">' +
          '<div class="kv"><b>推送目标</b>' + escapeHtml((job.targets || []).join(", ") || "无") + '</div>' +
          '<div class="kv"><b>下次运行</b>' + escapeHtml(job.nextRunAt ? formatTime(job.nextRunAt) : "无") + '</div>' +
          '<div class="kv"><b>任务配置</b><pre class="run-pre">' + escapeHtml(JSON.stringify(job.taskConfig || {}, null, 2)) + '</pre></div>' +
        '</div>';

      const runsHtml = runs.length === 0
        ? '<div class="empty">暂无运行记录</div>'
        : runs.map((r) => {
            const detail = r.error
              ? '<pre class="run-pre">' + escapeHtml(r.error) + '</pre>'
              : r.output
                ? '<details class="tool-box"><summary>查看输出</summary><pre class="run-pre">' + escapeHtml(r.output) + '</pre></details>'
                : "";
            return (
              '<div class="run-item">' +
                '<div class="run-top">' +
                  '<div><span class="badge ' + escapeHtml(r.status) + '">' + escapeHtml(r.status) + '</span> ' + escapeHtml(r.trigger) + (r.missedCount ? " · 错过 " + r.missedCount + " 次" : "") + (r.skipReason ? " · " + escapeHtml(r.skipReason) : "") + '</div>' +
                  '<span style="color:var(--muted)">' + escapeHtml(formatTime(r.scheduledAt)) + '</span>' +
                '</div>' +
                detail +
              '</div>'
            );
          }).join("");

      $("jobDetailPane").innerHTML = infoHtml + runsHtml;
    }

    function formatMemScope(scope) {
      if (!scope) return "";
      if (scope.kind === "public") return "全局";
      if (scope.kind === "private") return "私聊:" + (scope.userId || "");
      return "会话:" + (scope.sessionId || "");
    }

    async function loadMemories() {
      const params = new URLSearchParams();
      const q = $("memSearchInput").value.trim();
      const scope = $("memScopeSelect").value;
      if (q) params.set("q", q);
      if (scope) params.set("scope", scope);
      const data = await apiFetch("/api/memories?" + params.toString());
      cachedMemories = data.memories || [];
      void refreshDreamPendingMeta();
      const listEl = $("memList");
      if (cachedMemories.length === 0) {
        listEl.innerHTML = '<div class="empty">没有匹配的记忆记录</div>';
        $("memDetailHeader").style.display = "none";
        $("memDetailPane").innerHTML = '<div class="empty">暂无记忆记录</div>';
        return;
      }
      listEl.innerHTML = cachedMemories
        .map((m) => {
          const isActive = activeMemId === m.id;
          return (
            '<div class="session-item' + (isActive ? " active" : "") + '" data-mem-id="' + escapeHtml(m.id) + '">' +
              '<div class="session-top">' +
                '<div class="session-id">' + escapeHtml(m.id) + '</div>' +
                '<div class="badges">' +
                  '<span class="badge channel">' + escapeHtml(m.scope.kind) + '</span>' +
                  '<span class="badge ' + (m.source && m.source.via === "dream" ? "active" : "pi") + '">' + escapeHtml(m.source ? m.source.via : "tool") + '</span>' +
                  '<span class="badge ' + (m.trust === "owner" ? "active" : "pi") + '">' + escapeHtml(m.trust) + '</span>' +
                '</div>' +
              '</div>' +
              '<div class="session-preview">' + escapeHtml(m.content) + '</div>' +
              '<div class="session-meta">' +
                '<span>' + escapeHtml((m.tags || []).join(", ") || "无标签") + '</span>' +
                '<span>' + escapeHtml(formatTime(m.createdAt)) + '</span>' +
              '</div>' +
            '</div>'
          );
        })
        .join("");

      listEl.querySelectorAll(".session-item").forEach((el) => {
        el.addEventListener("click", () => {
          selectMemory(el.getAttribute("data-mem-id"));
        });
      });

      if (activeMemId && cachedMemories.some((m) => m.id === activeMemId)) {
        selectMemory(activeMemId);
      }
    }

    function selectMemory(id) {
      activeMemId = id;
      const m = cachedMemories.find((item) => item.id === id);
      if (!m) return;
      document.querySelectorAll("#memList .session-item").forEach((el) => {
        el.classList.toggle("active", el.getAttribute("data-mem-id") === id);
      });
      $("memDetailHeader").style.display = "flex";
      $("memDeleteBtn").style.display = "inline-flex";
      $("memDetailTitle").textContent = m.id;
      $("memDetailSub").textContent = [
        "范围: " + formatMemScope(m.scope),
        "来源: " + (m.source ? m.source.via : ""),
        "信任: " + m.trust,
        "引用次数: " + (m.useCount || 0),
      ].filter(Boolean).join(" · ");
      $("memDetailPane").innerHTML =
        '<div class="card">' +
          '<div class="kv"><b>记忆内容</b><div style="margin-top:6px;white-space:pre-wrap;line-height:1.6">' + escapeHtml(m.content) + '</div></div>' +
          '<div class="kv"><b>标签</b>' + escapeHtml((m.tags || []).join(", ") || "无") + '</div>' +
          '<div class="kv"><b>主体</b>' + escapeHtml(JSON.stringify(m.subject || {})) + '</div>' +
          '<div class="kv"><b>范围明细</b>' + escapeHtml(JSON.stringify(m.scope || {})) + '</div>' +
          '<div class="kv"><b>创建时间</b>' + escapeHtml(formatTime(m.createdAt)) + '</div>' +
          (m.lastUsedAt ? '<div class="kv"><b>最近使用</b>' + escapeHtml(formatTime(m.lastUsedAt)) + '</div>' : '') +
        '</div>';
    }

    async function refreshDreamPendingMeta() {
      const metaEl = $("memDreamPendingMeta");
      if (!metaEl) return;
      try {
        const data = await apiFetch("/api/memories/dreams?limit=1");
        const pending = data.pending || [];
        const totalTurns = pending.reduce((sum, p) => sum + (p.pendingCount || 0), 0);
        metaEl.textContent = pending.length > 0
          ? "待沉淀: " + pending.length + " 个会话 · " + totalTurns + " 条素材"
          : "当前无待沉淀素材";
      } catch {
        metaEl.textContent = "";
      }
    }

    async function triggerDreamRun(sessionId) {
      const btn = $("memDreamNowBtn");
      const oldText = btn.textContent;
      btn.disabled = true;
      btn.textContent = "沉淀中...";
      try {
        const res = await apiFetch("/api/memories/dream", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(sessionId ? { sessionId } : {}),
        });
        const runs = res.runs || [];
        await loadMemories();
        await loadDreamOverview();
        if (runs.length === 0) {
          alert("当前没有可沉淀的新素材。");
        }
      } catch (err) {
        alert("沉淀失败：" + (err && err.message ? err.message : String(err)));
      } finally {
        btn.disabled = false;
        btn.textContent = oldText;
      }
    }

    async function loadDreamOverview() {
      activeMemId = null;
      document.querySelectorAll("#memList .session-item").forEach((el) => el.classList.remove("active"));
      $("memDetailHeader").style.display = "flex";
      $("memDetailTitle").textContent = "记忆沉淀记录与阶段摘要";
      $("memDetailSub").textContent = "空闲 30 分钟或积满 50 条素材 / 20k 字自动触发";
      $("memDeleteBtn").style.display = "none";
      const pane = $("memDetailPane");
      pane.innerHTML = '<div class="empty">加载中...</div>';
      try {
        const data = await apiFetch("/api/memories/dreams?limit=30");
        const pending = data.pending || [];
        const episodes = data.episodes || [];
        const runs = data.runs || [];
        const parts = [];

        parts.push('<div class="card">');
        parts.push('<div class="kv"><b>待沉淀会话 (' + pending.length + ')</b></div>');
        if (pending.length === 0) {
          parts.push('<div style="color:var(--muted);font-size:13px">暂无待沉淀素材</div>');
        } else {
          for (const p of pending) {
            parts.push(
              '<div style="display:flex;justify-content:space-between;align-items:center;padding:6px 0;border-top:1px solid var(--border);gap:8px">' +
                '<div style="min-width:0">' +
                  '<div style="font-weight:600;font-size:13px;word-break:break-all">' + escapeHtml(p.sessionId) + '</div>' +
                  '<div style="font-size:12px;color:var(--muted)">待处理 ' + escapeHtml(p.pendingCount) + ' 条 · ' + escapeHtml(p.pendingChars) + ' 字 · 水位 #' + escapeHtml(p.watermark) + ' · 最近 ' + escapeHtml(formatTime(p.lastTurnAt)) + '</div>' +
                '</div>' +
                '<button class="dream-session-btn" data-session-id="' + escapeHtml(p.sessionId) + '">沉淀</button>' +
              '</div>'
            );
          }
        }
        parts.push('</div>');

        parts.push('<div class="card">');
        parts.push('<div class="kv"><b>最近阶段摘要 (' + episodes.length + ')</b></div>');
        if (episodes.length === 0) {
          parts.push('<div style="color:var(--muted);font-size:13px">暂无阶段摘要</div>');
        } else {
          for (const ep of episodes) {
            parts.push(
              '<div style="padding:8px 0;border-top:1px solid var(--border)">' +
                '<div style="font-size:12px;color:var(--muted);margin-bottom:4px">' +
                  escapeHtml(ep.sessionId) + ' · #' + escapeHtml(ep.fromTurnId) + '~#' + escapeHtml(ep.toTurnId) + ' · ' + escapeHtml(formatTime(ep.createdAt)) +
                '</div>' +
                '<div style="font-size:13px;line-height:1.6;white-space:pre-wrap">' + escapeHtml(ep.summary) + '</div>' +
              '</div>'
            );
          }
        }
        parts.push('</div>');

        parts.push('<div class="card">');
        parts.push('<div class="kv"><b>运行记录 (' + runs.length + ')</b></div>');
        if (runs.length === 0) {
          parts.push('<div style="color:var(--muted);font-size:13px">暂无运行记录</div>');
        } else {
          for (const r of runs) {
            const badgeCls = r.status === "succeeded" ? "active" : r.status === "failed" ? "disabled" : "channel";
            parts.push(
              '<div style="padding:8px 0;border-top:1px solid var(--border)">' +
                '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:4px">' +
                  '<div style="font-weight:600;font-size:13px;word-break:break-all">' + escapeHtml(r.sessionId) + ' (#' + escapeHtml(r.fromTurnId) + '~#' + escapeHtml(r.toTurnId) + ')</div>' +
                  '<span class="badge ' + badgeCls + '">' + escapeHtml(r.status) + '</span>' +
                '</div>' +
                '<div style="font-size:12px;color:var(--muted)">生效 ' + escapeHtml(r.appliedCount) + ' · 跳过 ' + escapeHtml(r.skippedCount) + ' · ' + escapeHtml(formatTime(r.startedAt)) + '</div>' +
                (r.error ? '<div style="font-size:12px;color:#b91c1c;margin-top:4px;white-space:pre-wrap">' + escapeHtml(r.error) + '</div>' : '') +
                (r.skippedReasons && r.skippedReasons.length ? '<div style="font-size:12px;color:var(--muted);margin-top:4px;white-space:pre-wrap">跳过原因：' + escapeHtml(r.skippedReasons.join("；")) + '</div>' : '') +
                (r.summary ? '<div style="font-size:13px;margin-top:4px;white-space:pre-wrap;line-height:1.5">' + escapeHtml(r.summary) + '</div>' : '') +
              '</div>'
            );
          }
        }
        parts.push('</div>');

        pane.innerHTML = parts.join("");
        pane.querySelectorAll(".dream-session-btn").forEach((el) => {
          el.addEventListener("click", () => {
            void triggerDreamRun(el.getAttribute("data-session-id"));
          });
        });
      } catch (err) {
        pane.innerHTML = '<div class="empty">加载失败：' + escapeHtml(err && err.message ? err.message : String(err)) + '</div>';
      }
    }

    function favourBadgeClass(entry) {
      if (entry && entry.level && entry.level.cold) return "disabled";
      if (entry && entry.score >= 30) return "active";
      return "channel";
    }

    async function loadFavours() {
      const params = new URLSearchParams();
      const channel = $("favChannelSelect").value;
      const q = $("favSearchInput").value.trim();
      if (channel) params.set("channel", channel);
      if (q) params.set("q", q);
      params.set("logsLimit", "100");
      const data = await apiFetch("/api/favours?" + params.toString());
      cachedFavours = data.entries || [];
      cachedFavLogs = data.logs || [];
      favConfig = data.config || favConfig;
      const listEl = $("favList");
      if (cachedFavours.length === 0) {
        listEl.innerHTML = '<div class="empty">暂无匹配的好感度记录</div>';
        $("favDetailHeader").style.display = "none";
        renderFavourLogsOverview();
        return;
      }
      listEl.innerHTML = cachedFavours
        .map((e) => {
          const key = e.channel + "::" + e.userId;
          const isActive = activeFavKey === key;
          const title = e.displayName ? e.displayName + " (" + e.userId + ")" : e.userId;
          return (
            '<div class="session-item' + (isActive ? " active" : "") + '" data-fav-key="' + escapeHtml(key) + '">' +
              '<div class="session-top">' +
                '<div class="session-id" title="' + escapeHtml(title) + '">' + escapeHtml(e.displayName || e.userId) + '</div>' +
                '<div class="badges">' +
                  '<span class="badge ' + favourBadgeClass(e) + '">' + escapeHtml(e.level ? e.level.name : "") + ' ' + e.score + '</span>' +
                  '<span class="badge channel">' + escapeHtml(CHANNEL_LABEL[e.channel] || e.channel) + '</span>' +
                '</div>' +
              '</div>' +
              '<div class="session-preview">' + escapeHtml(e.lastReason || "暂无变动理由") + '</div>' +
              '<div class="session-meta">' +
                '<span>' + escapeHtml(e.userId) + '</span>' +
                '<span>' + escapeHtml(formatTime(e.updatedAt)) + '</span>' +
              '</div>' +
            '</div>'
          );
        })
        .join("");

      listEl.querySelectorAll(".session-item").forEach((el) => {
        el.addEventListener("click", () => {
          selectFavour(el.getAttribute("data-fav-key"));
        });
      });

      if (activeFavKey && cachedFavours.some((e) => (e.channel + "::" + e.userId) === activeFavKey)) {
        selectFavour(activeFavKey);
      } else {
        activeFavKey = null;
        $("favDetailHeader").style.display = "none";
        renderFavourLogsOverview();
      }
    }

    function renderFavourLogsHtml(logs) {
      if (!logs || logs.length === 0) {
        return '<div class="empty" style="padding:20px">暂无变动记录</div>';
      }
      return logs.map((l) => {
        const sign = l.delta >= 0 ? "+" : "";
        const badgeCls = l.delta < 0 ? "disabled" : l.delta > 0 ? "active" : "channel";
        const name = l.displayName ? l.displayName + " (" + l.userId + ")" : l.userId;
        return (
          '<div class="run-item">' +
            '<div class="run-top">' +
              '<div><span class="badge ' + badgeCls + '">' + sign + l.delta + '</span> <span class="badge channel">' + escapeHtml(l.source) + '</span> ' + escapeHtml(name) + ' · ' + l.beforeScore + ' → ' + l.afterScore + '</div>' +
              '<span style="color:var(--muted)">' + escapeHtml(formatTime(l.createdAt)) + '</span>' +
            '</div>' +
            (l.reason ? '<div style="font-size:12px;color:var(--muted)">' + escapeHtml(l.reason) + '</div>' : '') +
          '</div>'
        );
      }).join("");
    }

    function renderFavourLogsOverview() {
      $("favDetailPane").innerHTML =
        '<div class="card">' +
          '<div class="kv"><b>最近好感度变动日志</b></div>' +
        '</div>' +
        renderFavourLogsHtml(cachedFavLogs.slice(0, 30));
    }

    function selectFavour(key) {
      activeFavKey = key;
      const entry = cachedFavours.find((e) => (e.channel + "::" + e.userId) === key);
      if (!entry) return;
      document.querySelectorAll("#favList .session-item").forEach((el) => {
        el.classList.toggle("active", el.getAttribute("data-fav-key") === key);
      });
      $("favDetailHeader").style.display = "flex";
      $("favDetailTitle").textContent = (entry.displayName || entry.userId) + " · " + (entry.level ? entry.level.name : "") + " (" + entry.score + ")";
      $("favDetailSub").textContent = [
        CHANNEL_LABEL[entry.channel] || entry.channel,
        "userId: " + entry.userId,
        "更新于 " + formatTime(entry.updatedAt),
      ].join(" · ");

      const memberLogs = cachedFavLogs.filter((l) => l.channel === entry.channel && l.userId === entry.userId);
      $("favDetailPane").innerHTML =
        '<div class="card">' +
          '<div class="kv"><b>当前态度</b>' + escapeHtml(entry.level ? entry.level.attitude : "") + '</div>' +
          '<div class="kv"><b>最近原因</b>' + escapeHtml(entry.lastReason || "无") + '</div>' +
          '<div class="filter-row" style="align-items:center;margin-top:6px">' +
            '<input id="favScoreInput" type="number" min="' + favConfig.min + '" max="' + favConfig.max + '" value="' + entry.score + '" style="max-width:120px" />' +
            '<input id="favReasonInput" type="text" placeholder="调整备注（可选）" />' +
            '<button class="primary" id="favSaveBtn" style="white-space:nowrap">保存分数</button>' +
          '</div>' +
        '</div>' +
        '<div style="font-size:13px;font-weight:600;color:var(--muted);padding:0 4px">该成员变动记录</div>' +
        renderFavourLogsHtml(memberLogs);

      $("favSaveBtn").addEventListener("click", async () => {
        const score = Number($("favScoreInput").value);
        if (!Number.isInteger(score) || score < favConfig.min || score > favConfig.max) {
          alert("分数必须是 " + favConfig.min + " ~ " + favConfig.max + " 之间的整数");
          return;
        }
        const reason = $("favReasonInput").value.trim();
        await apiFetch("/api/favours", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            channel: entry.channel,
            userId: entry.userId,
            displayName: entry.displayName,
            score,
            reason: reason || "后台手动调整",
          }),
        });
        await loadFavours();
      });
    }

    function switchTab(tab) {
      activeTab = tab;
      $("tabHistory").classList.toggle("active", tab === "history");
      $("tabSchedules").classList.toggle("active", tab === "schedules");
      $("tabMemories").classList.toggle("active", tab === "memories");
      $("tabFavours").classList.toggle("active", tab === "favours");
      $("historyView").style.display = tab === "history" ? "grid" : "none";
      $("schedulesView").style.display = tab === "schedules" ? "grid" : "none";
      $("memoriesView").style.display = tab === "memories" ? "grid" : "none";
      $("favoursView").style.display = tab === "favours" ? "grid" : "none";
      refreshAll();
    }

    async function refreshAll() {
      try {
        if (activeTab === "schedules") {
          await loadJobs();
          return;
        }
        if (activeTab === "memories") {
          await loadMemories();
          return;
        }
        if (activeTab === "favours") {
          await loadFavours();
          return;
        }
        await Promise.all([loadStats(), loadSessions()]);
        if (activeSession) {
          await selectSession(activeSession.source, activeSession.id);
        }
      } catch (err) {
        if (err && err.message !== "Unauthorized") {
          console.error(err);
        }
      }
    }

    $("tabHistory").addEventListener("click", () => switchTab("history"));
    $("tabSchedules").addEventListener("click", () => switchTab("schedules"));
    $("tabMemories").addEventListener("click", () => switchTab("memories"));
    $("tabFavours").addEventListener("click", () => switchTab("favours"));
    $("favChannelSelect").addEventListener("change", loadFavours);
    $("favSearchInput").addEventListener("input", () => {
      clearTimeout(favSearchTimer);
      favSearchTimer = setTimeout(loadFavours, 200);
    });
    $("favResetBtn").addEventListener("click", async () => {
      if (!activeFavKey) return;
      const entry = cachedFavours.find((e) => (e.channel + "::" + e.userId) === activeFavKey);
      if (!entry) return;
      await apiFetch("/api/favours", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          channel: entry.channel,
          userId: entry.userId,
          displayName: entry.displayName,
          score: 0,
          reason: "后台重置为 0",
        }),
      });
      await loadFavours();
    });
    $("favDeleteBtn").addEventListener("click", async () => {
      if (!activeFavKey) return;
      const entry = cachedFavours.find((e) => (e.channel + "::" + e.userId) === activeFavKey);
      if (!entry) return;
      if (!confirm("确认删除 " + (entry.displayName || entry.userId) + " 的好感度记录？")) return;
      await apiFetch("/api/favours/" + encodeURIComponent(entry.channel) + "/" + encodeURIComponent(entry.userId), {
        method: "DELETE",
      });
      activeFavKey = null;
      await loadFavours();
    });
    $("memScopeSelect").addEventListener("change", loadMemories);
    $("memSearchInput").addEventListener("input", () => {
      clearTimeout(memSearchTimer);
      memSearchTimer = setTimeout(loadMemories, 200);
    });
    $("memTargetSelect").addEventListener("change", () => {
      $("memSessionInput").style.display = $("memTargetSelect").value === "conversation" ? "block" : "none";
    });
    $("memAddBtn").addEventListener("click", async () => {
      const content = $("memContentInput").value.trim();
      if (!content) {
        alert("请输入记忆内容");
        return;
      }
      const target = $("memTargetSelect").value;
      const sessionId = $("memSessionInput").value.trim();
      const tags = $("memTagsInput").value
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean);
      try {
        const res = await apiFetch("/api/memories", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content, target, sessionId: sessionId || undefined, tags }),
        });
        $("memContentInput").value = "";
        $("memTagsInput").value = "";
        activeMemId = res.fact && res.fact.id ? res.fact.id : null;
        await loadMemories();
      } catch (err) {
        alert("保存失败：" + (err && err.message ? err.message : String(err)));
      }
    });
    $("memDeleteBtn").addEventListener("click", async () => {
      if (!activeMemId) return;
      if (!confirm("确认遗忘并撤销记忆 " + activeMemId + "？")) return;
      await apiFetch("/api/memories/" + encodeURIComponent(activeMemId), { method: "DELETE" });
      activeMemId = null;
      await loadMemories();
    });
    $("memDreamNowBtn").addEventListener("click", () => {
      void triggerDreamRun();
    });
    $("memDreamViewBtn").addEventListener("click", () => {
      void loadDreamOverview();
    });
    $("jobRunBtn").addEventListener("click", async () => {
      if (!activeJobId) return;
      await apiFetch("/api/schedules/" + encodeURIComponent(activeJobId) + "/run", { method: "POST" });
      setTimeout(loadJobs, 500);
    });
    $("jobToggleBtn").addEventListener("click", async () => {
      if (!activeJobId) return;
      const job = cachedJobs.find((j) => j.id === activeJobId);
      const action = job && job.state === "active" ? "pause" : "resume";
      await apiFetch("/api/schedules/" + encodeURIComponent(activeJobId) + "/" + action, { method: "POST" });
      await loadJobs();
    });
    $("jobDeleteBtn").addEventListener("click", async () => {
      if (!activeJobId) return;
      const job = cachedJobs.find((j) => j.id === activeJobId);
      const tip = job && job.source === "config"
        ? "该任务来自 config.json，删除后重启服务会重新同步。确认删除？"
        : "确认删除该定时任务及其历史记录？";
      if (!confirm(tip)) return;
      await apiFetch("/api/schedules/" + encodeURIComponent(activeJobId), { method: "DELETE" });
      activeJobId = null;
      await loadJobs();
    });

    $("refreshBtn").addEventListener("click", refreshAll);
    $("reloadDetailBtn").addEventListener("click", () => {
      if (activeSession) selectSession(activeSession.source, activeSession.id);
    });
    $("sourceSelect").addEventListener("change", loadSessions);
    $("channelSelect").addEventListener("change", loadSessions);
    $("searchInput").addEventListener("input", () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(loadSessions, 200);
    });

    $("tokenBtn").addEventListener("click", openTokenModal);
    $("cancelTokenBtn").addEventListener("click", closeTokenModal);
    $("saveTokenBtn").addEventListener("click", () => {
      localStorage.setItem(TOKEN_KEY, $("tokenInput").value.trim());
      closeTokenModal();
      refreshAll();
    });
    $("tokenInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter") $("saveTokenBtn").click();
    });

    refreshAll();
  </script>
</body>
</html>`;
}
