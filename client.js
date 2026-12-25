/**
 * dsh-continue-guard — Client half.
 *
 * Renders one 「继续」 pill in the composer dock (`conversation.composer.dock`,
 * the ambient row below the input card where the shell draws its own
 * round/step/token pills) and drives the host operation behind it.
 *
 * The browser holds no opinion about whether a session was interrupted: it asks
 * the host every poll and paints whatever the host reports. Its only local
 * authority is `navigator.onLine` and the window online/offline events, which
 * are forwarded as HINTS — the host's outbound probe is the verdict, because
 * `onLine` is true whenever a network adapter is up even when the internet is
 * not (a captive portal, a dead uplink, or a VPN with no route).
 *
 * A manual click sends 「继续」 through the session's REAL submission pipeline
 * (`sessions.binding(id).session.beginSubmission` + `.prompt`) — the same pair
 * the composer calls when the user types and presses Enter. So the message
 * appears in the transcript as an ordinary user message. Note what this is NOT:
 * no message source is fabricated anywhere in this file — the human really did
 * click, and routing the click through the real pipe lets the harness attest the
 * input itself. The host HTTP route is only the FALLBACK for a profile whose
 * client half cannot reach `sessions`.
 */
window.__ModuleLoader__.load({
  id: 'dsh-continue-guard',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const NS = 'dsh-continue-guard';
    /** Document-relative on purpose (see the host route comment). */
    const API = {
      state: 'api/dsh-continue-guard/state',
      resume: 'api/dsh-continue-guard/resume',
      probe: 'api/dsh-continue-guard/probe',
      network: 'api/dsh-continue-guard/network',
      handoff: 'api/dsh-continue-guard/handoff',
      triggers: 'api/dsh-continue-guard/triggers',
      triggersCreate: 'api/dsh-continue-guard/triggersCreate',
      triggersCancel: 'api/dsh-continue-guard/triggersCancel',
      restartStatus: 'api/dsh-continue-guard/restartStatus',
      restartApp: 'api/dsh-continue-guard/restartApp',
    };
    /** What the composer would have sent had the user typed it themselves. */
    const DEFAULT_TEXT = '继续';

    /**
     * The live `sessions` service, captured by the deferred inject in `apply`.
     *
     * Held in a module slot rather than React state because the click handler
     * only reads it at call time, and because the pill must keep RENDERING on a
     * profile that never provides it — the fallback path covers that case.
     * @type {object | null}
     */
    let sessionsService = null;

    /**
     * The workspace shell: `startSession(workspaceId, { prompt })` opens a blank in
     * a workspace and prefills its composer — the same entry the sidebar's New
     * Session button uses, which is why a handoff opens a real conversation instead
     * of a plugin-invented one.
     *
     * Deferred like `sessions`: a profile without the shell must still render both
     * buttons, and the handoff one then explains itself instead of vanishing.
     * @type {object | null}
     */
    let workspaceService = null;

    /**
     * Send the resume text the way the composer sends anything.
     *
     * `beginSubmission` registers the optimistic echo bubble the input box would
     * show; it is cosmetic, so a failure there is a warning, not an abort — the
     * send still goes through. Only a rejected `prompt` is a real failure.
     *
     * @param {string} sessionId
     * @param {string} text
     * @returns {Promise<{ok: true} | {ok: false, unavailable?: true, error?: string}>}
     *   `unavailable` means "no sessions service / no binding" — the caller
     *   should fall back. A plain `ok:false` is a real rejection and must be
     *   reported rather than retried down another path.
     */
    async function submitAsUser(sessionId, text) {
      const sessions = sessionsService;
      if (sessions === null || sessions === undefined || typeof sessions.binding !== 'function') {
        return { ok: false, unavailable: true };
      }
      let binding;
      try {
        binding = sessions.binding(sessionId);
      } catch (error) {
        return { ok: false, error: String(error?.message ?? error) };
      }
      const session = binding === undefined || binding === null ? undefined : binding.session;
      if (session === undefined || session === null || typeof session.prompt !== 'function') {
        return { ok: false, unavailable: true };
      }

      let handle;
      try {
        handle = session.beginSubmission({ mode: 'queue', text, attachments: [] });
      } catch (error) {
        console.warn('[dsh-continue-guard] 提交回显注册失败，改为直接发送', error);
      }

      let result;
      try {
        result = await session.prompt(
          [{ type: 'text', text }],
          'queue',
          undefined,
          handle === undefined ? undefined : handle.requestId,
        );
      } catch (error) {
        if (handle !== undefined && typeof handle.abandon === 'function') handle.abandon();
        return { ok: false, error: String(error?.message ?? error) };
      }
      if (result === null || result === undefined || result.ok !== true) {
        if (handle !== undefined && typeof handle.abandon === 'function') handle.abandon();
        const failure = result === null || result === undefined ? undefined : result.error;
        const message = typeof failure === 'string' ? failure : (failure?.message ?? '');
        return { ok: false, error: message };
      }
      return { ok: true };
    }

    const COPY = {
      zh: {
        resume: '继续',
        resuming: '发送中…',
        sent: '已发送，任务重新跑起来了',
        armed: (s) => `网络已恢复，${s}秒后自动继续…`,
        waitingNetwork: '等网络恢复后自动继续',
        probing: '正在检测网络…',
        budget: '自动续跑已达上限',
        failed: '发送失败',
        noAgent: '这个会话当前没有运行中的 Agent，重新打开它再点',
        tip: '一键把意外中断的会话重新跑起来。网络中断、上游截断（输出超限）恢复后会自动点这一下。',
        tipOffline: '网络还没恢复，恢复后会自动继续。',
        tipIdle: '没有检测到中断。点一下也会补发「继续」。',
        netDown: '离线',
        handoff: '交接',
        handoffBusy: '开新会话…',
        handoffSent: '已在新会话里预填「交接」',
        handoffFailed: '交接失败',
        handoffNoService: '这个界面拿不到会话服务，交接用不了',
        handoffTip: '在同项目里新建一个会话，并把「交接（原会话 id）」预填进输入框',
        noticeTitle: '即将提交',
        noticeFiles: '个文件',
        noticeLines: '行',
        noticePostpone: '延后',
        noticeCommit: '立即提交',
        noticeHint: '不操作就会照常提交',
        noticeForced: '静默期已到上限',
        noticeSeconds: '提交前提示（秒）',
        noticeHint2: '判定要提交后，先弹提示让你有机会延后。0 = 不提示，直接提交。不操作仍会照常提交。',
        noticeCountdown: (s) => `${s} 秒后自动提交`,
        trig: '自动触发',
        trigWithCount: (n) => `自动触发 ${n}`,
        trigTitle: '自动触发：给本会话添加定时或「本轮结束后」的提示词，并在这里查看 / 取消',
        trigPanelTitle: '自动触发（本会话）',
        trigClose: '收起',
        trigEmpty: '本会话还没有自动触发。',
        trigKindTimer: '定时',
        trigKindTurnEnd: '本轮回复结束后',
        trigKind: '触发方式',
        trigAfter: '多久之后',
        trigAfterPlaceholder: '数字',
        trigUnit: '时间单位',
        trigUnitSeconds: '秒',
        trigUnitMinutes: '分钟',
        trigUnitHours: '小时',
        trigLabel: '备注（可选）',
        trigLabelPlaceholder: '给这个触发起个短名字',
        trigPrompt: '触发提示词',
        trigPromptPlaceholder: '到点或本轮结束后，要发回本会话的提示词（必填）',
        trigAdd: '添加触发',
        trigAdding: '添加中…',
        trigCancel: '取消',
        trigCancelBusy: '取消中…',
        trigAdded: '已添加。到点会在本会话里自动发送提示词。',
        trigCancelled: '已取消',
        trigFailed: '操作失败：',
        trigNeedPrompt: '请填写触发提示词',
        trigNeedAfter: '请填写大于 0 的等待时间',
        trigLoadFailed: '读取触发列表失败：',
        trigDue: '计划',
        trigDueUnknown: '时间未知',
        trigSent: '已发送',
        trigSendFailed: '发送失败',
        trigRetryAfter: (s) => `${s} 秒后重试`,
        trigHistory: '最近发送',
        trigTooLong: (n) => `提示词太长（${n} 字），上限 8000 字`,
        trigStatusDone: '已完成',
        trigStatusFailed: '失败',
        trigTooMany: '待处理触发已达上限',
        trigNoSession: '拿不到当前会话，无法添加',
        restart: '重启',
        restartBusy: '正在重启…',
        restartTitle: '完全退出 DeepSeek Harness（应用与 Host 都关闭），然后重新启动',
        restartConfirmTitle: '重启 DeepSeek Harness？',
        restartConfirmBody: '将完全退出当前应用与所有运行中的 Host 进程，再重新启动。正在跑的任务会中断；配置、会话记录和已保存的插件设置都会保留。',
        restartConfirmOk: '完全重启',
        restartConfirmCancel: '取消',
        restartFailed: '重启失败：',
        restartAlready: '正在重启中，请稍候…',
        restartReconnecting: '正在重启，应用会自动回来…',
      },
      en: {
        resume: 'Continue',
        resuming: 'Sending…',
        sent: 'Sent — the task is running again',
        armed: (s) => `Back online — auto-resume in ${s}s…`,
        waitingNetwork: 'Waiting for the network to come back…',
        probing: 'Checking the connection…',
        budget: 'Auto-resume limit reached',
        failed: 'Send failed',
        noAgent: 'No live agent for this session; open it and try again',
        tip: 'Re-runs a session that stopped unexpectedly. After a network drop or an upstream cut (output limit) it clicks itself once the link is back.',
        tipOffline: 'Offline — it will resume automatically when the link returns.',
        tipIdle: 'No interruption detected. Clicking still sends a「继续」.',
        netDown: 'offline',
        handoff: 'Handoff',
        handoffBusy: 'Opening…',
        handoffSent: 'Prefilled「交接」in a new session',
        handoffFailed: 'Handoff failed',
        handoffNoService: 'The session service is unavailable here, so handoff cannot run',
        handoffTip: 'Open a new session in the same workspace and prefill「交接（session id）」',
        noticeTitle: 'Committing soon',
        noticeFiles: 'files',
        noticeLines: 'lines',
        noticePostpone: 'Later',
        noticeCommit: 'Commit now',
        noticeHint: 'it commits on its own if you do nothing',
        noticeForced: 'quiet period capped',
        noticeSeconds: 'Notice before committing (seconds)',
        noticeHint2: 'Once a commit is decided, show it first so it can be postponed. 0 disables it; doing nothing still commits.',
        noticeCountdown: (s) => `Auto-commit in ${s}s`,
        trig: 'Auto triggers',
        trigWithCount: (n) => `Auto triggers ${n}`,
        trigTitle: 'Auto triggers: add a timed or end-of-reply prompt for this session, and view or cancel them here',
        trigPanelTitle: 'Auto triggers (this session)',
        trigClose: 'Collapse',
        trigEmpty: 'No auto triggers for this session yet.',
        trigKindTimer: 'Timer',
        trigKindTurnEnd: 'When the reply finishes',
        trigKind: 'Trigger',
        trigAfter: 'Wait for',
        trigAfterPlaceholder: 'number',
        trigUnit: 'Unit',
        trigUnitSeconds: 'seconds',
        trigUnitMinutes: 'minutes',
        trigUnitHours: 'hours',
        trigLabel: 'Note (optional)',
        trigLabelPlaceholder: 'A short name for this trigger',
        trigPrompt: 'Trigger prompt',
        trigPromptPlaceholder: 'Prompt sent back to this session when the trigger fires (required)',
        trigAdd: 'Add trigger',
        trigAdding: 'Adding…',
        trigCancel: 'Cancel',
        trigCancelBusy: 'Cancelling…',
        trigAdded: 'Added. The prompt is delivered into this session when due.',
        trigCancelled: 'Cancelled',
        trigFailed: 'Action failed: ',
        trigNeedPrompt: 'Please enter the trigger prompt',
        trigNeedAfter: 'Please enter a wait time greater than 0',
        trigLoadFailed: 'Could not load triggers: ',
        trigDue: 'Due',
        trigDueUnknown: 'time unknown',
        trigSent: 'sent',
        trigSendFailed: 'delivery failed',
        trigRetryAfter: (s) => `retrying in ${s}s`,
        trigHistory: 'Recent deliveries',
        trigTooMany: 'Too many pending triggers',
        trigNoSession: 'No current session; cannot add',
        restart: 'Restart',
        restartBusy: 'Restarting…',
        restartTitle: 'Fully quit DeepSeek Harness (app and host) and start it again',
        restartConfirmTitle: 'Restart DeepSeek Harness?',
        restartConfirmBody: 'This fully quits the app and its running host process, then starts it again. Tasks currently running are interrupted; configuration, sessions and plugin settings are kept.',
        restartConfirmOk: 'Restart now',
        restartConfirmCancel: 'Cancel',
        restartFailed: 'Restart failed: ',
        restartAlready: 'Restart already in progress…',
        restartReconnecting: 'Restarting — the app will come back…',
      },
    };

    function pickCopy() {
      const lang = (typeof document !== 'undefined' && document.documentElement && document.documentElement.lang) || '';
      return lang.toLowerCase().startsWith('zh') ? COPY.zh : COPY.en;
    }

    // ── styles ──────────────────────────────────────────────────────────────
    // Only --dsw-alias-* tokens, with a fallback each, so a renamed token
    // degrades the look without ever breaking the render.
    const PILL_STYLE = {
      display: 'inline-flex',
      alignItems: 'center',
      gap: '5px',
      height: '22px',
      padding: '0 9px 0 7px',
      borderRadius: '11px',
      border: '0.5px solid var(--dsw-alias-border-l2, #4a4a4a)',
      background: 'var(--dsw-alias-fill-l1, rgba(255,255,255,0.06))',
      color: 'var(--dsw-alias-label-primary, #e8e8e8)',
      fontSize: '12px',
      lineHeight: '22px',
      cursor: 'pointer',
      fontVariantNumeric: 'tabular-nums',
      whiteSpace: 'nowrap',
      userSelect: 'none',
      transition: 'background 120ms ease, border-color 120ms ease, opacity 120ms ease',
    };
    const ACTIVE_STYLE = {
      border: '0.5px solid var(--dsw-alias-brand-primary, #4f8cff)',
      background: 'rgba(79,140,255,0.14)',
      color: 'var(--dsw-alias-brand-primary, #4f8cff)',
      fontWeight: 600,
    };
    const ARMED_STYLE = {
      border: '0.5px solid var(--dsw-alias-brand-warning, #d9a13c)',
      background: 'rgba(217,161,60,0.14)',
      color: 'var(--dsw-alias-brand-warning, #d9a13c)',
      fontWeight: 600,
    };
    const DONE_STYLE = {
      border: '0.5px solid var(--dsw-alias-brand-success, #4caf78)',
      background: 'rgba(76,175,120,0.13)',
      color: 'var(--dsw-alias-brand-success, #4caf78)',
    };
    const ICON_WRAP = { display: 'inline-flex', alignItems: 'center' };
    const HIDDEN = { display: 'none' };

    function ResumeGlyph() {
      return h('svg', {
        viewBox: '0 0 16 16', width: 12, height: 12, fill: 'currentColor',
        'aria-hidden': 'true', style: ICON_WRAP,
      }, h('path', { d: 'M3 2.6c0-.5.55-.79.98-.54l8.1 4.4a.64.64 0 0 1 0 1.12l-8.1 4.4A.64.64 0 0 1 3 11.4z' }));
    }

    function SpinnerGlyph() {
      return h('svg', {
        viewBox: '0 0 16 16', width: 12, height: 12, fill: 'none',
        stroke: 'currentColor', strokeWidth: 2, 'aria-hidden': 'true', style: ICON_WRAP,
      }, h('circle', { cx: 8, cy: 8, r: 5.6, opacity: 0.25 }),
        h('path', { d: 'M13.6 8a5.6 5.6 0 0 0-5.6-5.6', strokeLinecap: 'round' }));
    }

    /**
     * Poll the host for this session's state. Cadence follows the work: fast
     * while a resume is counting down (the pill shows a live second), medium
     * while an interruption is pending, slow once the session is back to normal
     * — an idle chat must not cost one request every second.
     */
    function useHostState(sessionId, online) {
      const [state, setState] = React.useState(null);
      const [busy, setBusy] = React.useState('');
      const [flash, setFlash] = React.useState('');

      React.useEffect(() => {
        if (sessionId === undefined || sessionId === null) { setState(null); return undefined; }
        let stopped = false;
        let timer;
        const tick = async () => {
          let delay = 4000;
          try {
            const response = await fetch(`${API.state}?sessionId=${encodeURIComponent(String(sessionId))}`, {
              headers: { accept: 'application/json' }, cache: 'no-store',
            });
            const payload = response.ok ? await response.json() : null;
            if (stopped) return;
            if (payload && payload.ok === true) {
              const value = payload.value;
              setState(value);
              // An armed countdown needs ~1 Hz to show honest seconds; anything
              // else can wait for the next slow beat.
              if (value && value.armed === true) delay = 500;
              else if (value && value.stopped === true) delay = 1500;
              else if (value && value.probing === true) delay = 1000;
              else delay = 4000;
            }
          } catch {
            if (stopped) return;
            // A failed poll says nothing about the session — it means THIS page
            // lost the host (a restart, a dropped loopback call). Keep the last
            // known state rather than blanking the pill, and back off further
            // when the browser already believes it is offline.
            delay = online ? 3000 : 8000;
          }
          if (!stopped) timer = setTimeout(() => void tick(), delay);
        };
        void tick();
        return () => { stopped = true; if (timer !== undefined) clearTimeout(timer); };
      }, [sessionId, online]);

      /** Post an intent and let the host decide; every path refreshes once. */
      const call = React.useCallback(async (path, body) => {
        try {
          const response = await fetch(path, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
            cache: 'no-store',
          });
          const payload = await response.json().catch(() => null);
          return payload && payload.ok === true ? (payload.value ?? {}) : { ok: false, error: payload?.error ?? `HTTP ${response.status}` };
        } catch (error) {
          return { ok: false, error: String(error?.message ?? error) };
        }
      }, []);

      return { state, setState, busy, setBusy, flash, setFlash, call };
    }

    function ContinueButton(props) {
      const t = React.useMemo(pickCopy, []);
      const sessionId = props.sessionId;
      const [online, setOnline] = React.useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine !== false));
      const { state, setState, busy, setBusy, flash, setFlash, call } = useHostState(sessionId, online);

      // The browser's own edge is a hint, never a verdict: forward both, and let
      // the host's probe decide whether anything actually fires.
      React.useEffect(() => {
        const goDown = () => { setOnline(false); void call(API.network, { sessionId, down: true }); };
        const goUp = () => { setOnline(true); void call(API.network, { sessionId, down: false }); };
        // ⚠️ Report the CURRENT state once on mount. A WiFi drop that happened
        // BEFORE this page loaded fires no `offline` event — there is no edge to
        // observe — so the host would never learn this machine is offline, and the
        // discriminator it uses to tell a link failure from a model error would
        // have no evidence to work with. Reporting the standing state closes that
        // hole; the host treats it as a hint either way, never as a verdict.
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          void call(API.network, { sessionId, down: true });
        }
        window.addEventListener('offline', goDown);
        window.addEventListener('online', goUp);
        return () => {
          window.removeEventListener('offline', goDown);
          window.removeEventListener('online', goUp);
        };
      }, [call, sessionId]);

      // Re-render the countdown from the host's absolute deadline, so the pill's
      // seconds stay honest between polls.
      const [, force] = React.useReducer((n) => n + 1, 0);
      React.useEffect(() => {
        if (!state || state.armed !== true) return undefined;
        const timer = setInterval(force, 250);
        return () => clearInterval(timer);
      }, [state && state.armed]);

      React.useEffect(() => {
        if (flash === '') return undefined;
        const timer = setTimeout(() => setFlash(''), 2600);
        return () => clearTimeout(timer);
      }, [flash]);

      // A session that started turning again means the resume worked: the host
      // clears the episode on turn/start, so `stopped` flipping to false is the
      // success signal and needs no separate ack.
      const wasStopped = React.useRef(false);
      React.useEffect(() => {
        const stoppedNow = state ? state.stopped === true : false;
        if (wasStopped.current && !stoppedNow) setFlash(t.sent);
        wasStopped.current = stoppedNow;
      }, [state, t.sent, setFlash]);

      /** Pull one fresh snapshot; used after any send so the pill repaints. */
      const refresh = React.useCallback(async () => {
        if (sessionId === undefined || sessionId === null) return;
        const next = await fetch(`${API.state}?sessionId=${encodeURIComponent(String(sessionId))}`, { cache: 'no-store' })
          .then((r) => (r.ok ? r.json() : null)).catch(() => null);
        if (next && next.ok === true) setState(next.value);
      }, [sessionId, setState]);

      // A ref, not `busy`: React state is not updated synchronously, so two
      // clicks landing in the same tick would both pass a state-based guard and
      // send twice.
      const sending = React.useRef(false);

      /**
       * One-click handoff: open a blank in THIS session's workspace and prefill it
       * with `交接（<sessionId>）`.
       *
       * The prompt text and the workspace id both come from the host, because the
       * workspace id exists only in DSH's own workspace store and the session does
       * not carry it. The blank is created through `uiWorkspace.startSession`, the
       * same entry the sidebar's New Session button uses, so the new conversation
       * lands in the same workspace rather than wherever the main view happens to be.
       *
       * Draft policy is the composer's default (`keep`): an empty box receives the
       * text, and a box the user already typed into is left alone. Overwriting a
       * half-written message to satisfy a prefill would be the wrong trade.
       */
      /**
       * The commit notice.       *
       * The host decides; this only asks. A snapshot is announced for a few seconds
       * before it is written, and the popup is the chance to stop it — doing nothing
       * still commits, which is why the card says so instead of pretending to need
       * an answer. Polling (not the settings page's snapshot) is deliberate: the
       * notice has to appear while the user is in a conversation, not only while the
       * settings page happens to be open.
       */
      const [notice, setNotice] = React.useState(null);
      const [noticeBusy, setNoticeBusy] = React.useState('');
      const noticeRef = React.useRef(null);
      // Identity of the notice this component is currently handling, and holds we
      // have already answered (commit/postpone). The 4s poll and the seen/auto-
      // commit effects can otherwise fight over `notice`: a stale poll resurrects
      // a card we just dismissed, or re-renders it with an older deadline, which
      // shows up as the popup flickering back several times inside one window.
      const answeredRef = React.useRef(new Set());
      // Identity is `repoRoot|at` — stable across the `seen`-driven deadline
      // change. Including expiresAt would let a stale poll (old deadline) look
      // like a different hold and replace our updated one, restarting the flicker.
      const holdKey = (row) => row && row.hold
        ? `${row.repoRoot}|${row.hold.at}`
        : null;
      React.useEffect(() => {
        let alive = true;
        const poll = async () => {
          try {
            const response = await fetch(SNAP_API.status, {
              method: 'GET', cache: 'no-store', headers: { accept: 'application/json' },
            });
            const payload = await response.json();
            if (!alive || payload?.ok !== true) return;
            const rows = Array.isArray(payload.value?.repos) ? payload.value.repos : [];
            const pending = rows.find((row) => row?.hold !== null && row?.hold !== undefined);
            const key = holdKey(pending);
            if (key === null || answeredRef.current.has(key)) {
              // No hold, or one we already committed/postponed: never resurrect it.
              setNotice((current) => current === null ? current : null);
              return;
            }
            setNotice((current) => {
              const currentKey = holdKey(current);
              // Same hold, already on screen: keep OUR copy (which carries the
              // seen-updated deadline) rather than a possibly stale poll snapshot.
              if (currentKey === key) return current;
              // A genuinely new hold: show it. Answered keys are left in the
              // set — they are keyed by hold identity (repoRoot|at), so an old
              // entry can never collide with a future hold.
              return pending;
            });
          } catch {
            // Best effort: a notice that fails to load must never disturb the pill.
          }
        };
        void poll();
        // Faster than the host's beat: the window is seconds long, so a slow poll
        // would show the card after the commit had already happened.
        const timer = setInterval(poll, 4000);
        return () => { alive = false; clearInterval(timer); };
      }, []);
      // Keep a ref so the ticking effect can fire the commit the instant the
      // deadline passes, without waiting up to 4s for the next status poll.
      noticeRef.current = notice;
      // On FIRST seeing a hold, tell the host so it restarts the notice window
      // from this moment — the card gets a full `noticeSeconds` even if the poll
      // found it late. `seen` is idempotent on the host, so re-renders are safe.
      React.useEffect(() => {
        if (!notice || !notice.hold || notice.hold.seen === true) return;
        const key = holdKey(notice);
        // Only ack once per hold identity. Without this guard, a re-render caused
        // by the ticker could re-send `seen`; although the host is idempotent, the
        // returned hold would replace our copy and retrigger this very effect.
        if (answeredRef.current.has(`seen:${key}`)) return;
        answeredRef.current.add(`seen:${key}`);
        void snapFetch(SNAP_API.commitHold, { repoRoot: notice.repoRoot, action: 'seen' })
          .then((result) => {
            if (result?.ok === true && result.value?.hold) setNotice((current) =>
              current && holdKey(current) === key
                ? { ...current, hold: result.value.hold }
                : current);
          })
          .catch(() => { /* best effort: the deadline still comes from the host */ });
      }, [notice && notice.repoRoot, notice && notice.hold && notice.hold.seen]);
      // Tick ~1Hz from the host's ABSOLUTE expiresAt. Whole seconds stay honest
      // between polls, and when the window closes we commit immediately rather
      // than letting the card sit at 0 until the next poll notices.
      React.useEffect(() => {
        if (!notice || !notice.hold || !notice.hold.expiresAt) return undefined;
        const timer = setInterval(() => {
          force();
          const current = noticeRef.current;
          if (!current || !current.hold) return;
          if (Date.now() >= Number(current.hold.expiresAt)) {
            const row = current;
            // Mark answered BEFORE dismissing: the 4s poll must not bring this
            // same hold back while the host is still writing the commit.
            answeredRef.current.add(holdKey(row));
            setNotice(null);
            void snapFetch(SNAP_API.commitHold, { repoRoot: row.repoRoot, action: 'commit' })
              .catch(() => { /* next poll reconciles if this raced a host-side commit */ });
          }
        }, 250);
        return () => clearInterval(timer);
      }, [notice && notice.hold && notice.hold.expiresAt]);
      const answerNotice = async (row, action) => {
        if (noticeBusy !== '') return;
        // Close first, then act: pressing 立即提交 must not leave the card hanging.
        // Mark answered so the poll cannot resurrect this hold mid-request.
        answeredRef.current.add(holdKey(row));
        setNotice(null);
        setNoticeBusy(action);
        try {
          await snapFetch(SNAP_API.commitHold, { repoRoot: row.repoRoot, action });
        } catch {
          // Next poll shows a NEW hold if the change is still pending; the just
          // answered one stays dismissed instead of flickering back.
        } finally {
          setNoticeBusy('');
        }
      };
      const [handoffBusy, setHandoffBusy] = React.useState('');
      const handoffBusyRef = React.useRef(false);
      const onHandoff = async () => {
        if (handoffBusyRef.current || sessionId === undefined || sessionId === null) return;
        handoffBusyRef.current = true;
        setHandoffBusy('handoff');
        setFlash('');
        try {
          if (workspaceService === null || typeof workspaceService.startSession !== 'function') {
            setFlash(t.handoffNoService);
            return;
          }
          const answer = await call(API.handoff, { sessionId: String(sessionId) });
          const prompt = answer && typeof answer.prompt === 'string' && answer.prompt !== ''
            ? answer.prompt
            : `交接（${String(sessionId)}）`;
          const workspaceId = answer?.workspace?.id;
          // `undefined` is a valid argument: the shell then resolves the workspace
          // from the current session, which is the same one this pill belongs to.
          workspaceService.startSession(workspaceId, { prompt });
          setFlash(t.handoffSent);
        } catch (error) {
          setFlash(`${t.handoffFailed}: ${error?.message ?? error}`);
        } finally {
          handoffBusyRef.current = false;
          setHandoffBusy('');
        }
      };
      const onClick = async () => {
        if (sending.current || sessionId === undefined || sessionId === null) return;
        sending.current = true;
        setBusy('resume');
        setFlash('');
        try {
          const text = state && typeof state.text === 'string' && state.text !== '' ? state.text : DEFAULT_TEXT;

          // Primary path: the composer's own submission pipeline, so the
          // transcript shows an ordinary user message.
          const direct = await submitAsUser(sessionId, text);
          if (direct.ok === true) {
            // A manual click on an IDLE session produces no stopped->running
            // edge, so the wasStopped effect below would never fire and the
            // pill would look inert. Acknowledge the send here instead; a click
            // that really did wake a stopped session is confirmed again by that
            // edge. The sent user message also reaches the host's own
            // `session/event` listener, which refills the budget and cancels any
            // armed auto-resume — so this path cannot double-send.
            setFlash(t.sent);
            await refresh();
            return;
          }
          // A real rejection (not "unavailable") is the answer: report it
          // instead of retrying down the fallback and doubling the attempt.
          if (direct.unavailable !== true) {
            setFlash(`${t.failed}${direct.error ? `：${direct.error}` : ''}`);
            return;
          }

          // Fallback for a profile whose client half cannot reach `sessions`:
          // the host route, which signs the message as this plugin.
          const result = await call(API.resume, { sessionId });
          if (result.ok === false) {
            setFlash(result.status === 'no-agent' ? t.noAgent : `${t.failed}${result.error ? `：${result.error}` : ''}`);
            return;
          }
          setFlash(t.sent);
          await refresh();
        } finally {
          sending.current = false;
          setBusy('');
        }
      };

      if (sessionId === undefined || sessionId === null) return null;

      const stopped = state ? state.stopped === true : false;
      const armed = state ? state.armed === true : false;
      const probing = state ? state.probing === true : false;
      const offline = state ? state.networkDown === true : !online;
      const budgetSpent = state ? (state.attempts >= state.maxAutoResumes && state.autoResume === true) : false;
      const secondsLeft = armed && state ? Math.max(0, Math.ceil((state.resumeAt - (state.now || Date.now())) / 1000)) : 0;

      let label = state && state.text ? state.text : t.resume;
      let tone = null;
      let title = t.tip;
      if (busy === 'resume') {
        label = t.resuming; tone = ACTIVE_STYLE; title = t.resuming;
      } else if (flash !== '') {
        label = flash; tone = DONE_STYLE; title = flash;
      } else if (armed) {
        label = t.armed(secondsLeft || 1); tone = ARMED_STYLE; title = label;
      } else if (stopped && offline) {
        label = probing ? t.probing : t.waitingNetwork; tone = ARMED_STYLE; title = t.tipOffline;
      } else if (budgetSpent && stopped) {
        label = t.budget; tone = null; title = t.budget;
      } else if (stopped) {
        tone = ACTIVE_STYLE; title = t.tip;
      } else {
        title = t.tipIdle;
      }

      const style = { ...PILL_STYLE, ...(tone === null ? null : tone) };
      /**
       * The handoff button's tooltip carries the destination, because "交接" alone
       * does not say WHICH workspace the new conversation will open in — and that
       * is the one thing a user can get wrong at a glance.
       */
      const handoffTitle = workspaceService === null
        ? t.handoffNoService
        : t.handoffTip;
      // `pill: false` means "no capsule" — drop the chrome, keep the affordance.
      // Mutating only the weight would silently disagree with the option name,
      // which is worse than not having the option.
      if (state && state.pill === false) {
        style.border = '0.5px solid transparent';
        style.background = 'transparent';
        style.padding = '0 4px';
      }

      return h('div', { style: { display: 'inline-flex', alignItems: 'center' }, 'data-dsh-continue-guard': NS },
        h('button', {
          type: 'button',
          onClick,
          title,
          'aria-label': title,
          disabled: busy !== '',
          'data-dsh-continue-guard-action': 'resume',
          style: { ...style, opacity: busy !== '' ? 0.7 : (stopped || armed || flash !== '' ? 1 : 0.72) },
        },
          h('span', { style: ICON_WRAP, 'aria-hidden': 'true' },
            busy === 'resume' || armed || probing ? h(SpinnerGlyph, null) : h(ResumeGlyph, null)),
          h('span', null, label),
          // The offline dot is deliberately secondary: the pill text already
          // says what is happening, and this keeps it honest when the host
          // reports a down network the browser cannot see (vpn / captive portal).
          offline && !armed ? h('span', {
            'aria-hidden': 'true',
            title: t.netDown,
            style: { width: 6, height: 6, borderRadius: '50%', background: 'var(--dsw-alias-brand-danger, #e05c5c)', display: 'inline-block' },
          }) : null,
        ),
        h('button', {
          type: 'button',
          onClick: onHandoff,
          title: handoffTitle,
          'aria-label': handoffTitle,
          disabled: busy !== '' || handoffBusy !== '',
          'data-dsh-continue-guard-action': 'handoff',
          style: {
            ...style,
            // Secondary affordance: same chrome, quieter weight. It must not read
            // as a second "continue" — the two do opposite things.
            marginLeft: 6,
            opacity: busy !== '' || handoffBusy !== '' ? 0.7 : 0.62,
          },
        },
          h('span', null, handoffBusy === 'handoff' ? t.handoffBusy : t.handoff),
        ),
        h('span', { style: HIDDEN, role: 'status', 'aria-live': 'polite' }, flash),
        notice === null ? null : h('div', {
          // Positioned rather than laid out: the notice has to float above whatever
          // the composer is doing, and the dock is an inline row.
          'data-dsh-continue-guard-notice': 'commit',
          style: {
            position: 'fixed',
            right: '18px',
            bottom: '96px',
            zIndex: 60,
            width: '300px',
            padding: '12px 14px',
            borderRadius: '10px',
            border: '0.5px solid var(--dsw-alias-border-l2,#4a4a4a)',
            background: 'var(--dsw-alias-bg-l2,#242424)',
            boxShadow: '0 8px 28px rgba(0,0,0,.35)',
            display: 'flex',
            flexDirection: 'column',
            gap: '6px',
          },
        },
          h('div', { style: { fontWeight: 600, fontSize: '13px' } }, t.noticeTitle),
          h('div', { style: { fontSize: '12px', wordBreak: 'break-all' } },
            notice.name || notice.repoRoot),
          h('div', { style: S.meta },
            `${notice.hold.files} ${t.noticeFiles} · +${notice.hold.added}/-${notice.hold.deleted} · ${notice.hold.lines} ${t.noticeLines}`,
            notice.hold.forced ? ` · ${t.noticeForced}` : ''),
          // Brief "what is about to be committed": the busiest directories and
          // their +/- counts. Best effort — a hold written by an older version
          // has no areas, in which case this line is simply absent.
          Array.isArray(notice.hold.areas) && notice.hold.areas.length > 0
            ? h('div', { style: { ...S.meta, lineHeight: '1.5' } },
              notice.hold.areas.slice(0, 4).map((area) =>
                h('div', { key: area.area, style: { display: 'flex', justifyContent: 'space-between', gap: '8px' } },
                  h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                    area.area),
                  h('span', { style: { flexShrink: 0, fontVariantNumeric: 'tabular-nums' } },
                    `${area.files} · +${area.added}/-${area.deleted}`))))
            : null,
          h('div', { style: { ...S.meta, color: 'var(--dsw-alias-warning-fg,#e0a83a)', fontVariantNumeric: 'tabular-nums', fontWeight: 600 } },
            t.noticeCountdown(Math.max(0, Math.ceil((Number(notice.hold.expiresAt) - Date.now()) / 1000)))),
          h('div', { style: S.meta }, t.noticeHint),
          h('div', { style: { display: 'flex', gap: '8px', marginTop: '2px' } },
            h('button', {
              type: 'button',
              'data-dsh-continue-guard-notice-action': 'postpone',
              disabled: noticeBusy !== '',
              style: S.btn,
              onClick: () => answerNotice(notice, 'postpone'),
            }, t.noticePostpone),
            h('button', {
              type: 'button',
              'data-dsh-continue-guard-notice-action': 'commit',
              disabled: noticeBusy !== '',
              style: S.btn,
              onClick: () => answerNotice(notice, 'commit'),
            }, t.noticeCommit),
          ),
        ),
      );
    }

    // ── the work-snapshot settings page ─────────────────────────────────────
    //
    // A second surface on the same plugin: the pill answers "resume this session",
    // the page answers "which repositories does this plugin snapshot, how big must
    // a change be, and which model names it". Both halves share the host routes.
    //
    // It lives in `settings.section` rather than the sidebar because it configures
    // something, and because a plugin that quietly commits to your repositories
    // must be findable in the place you look when something is wrong.

    const SNAP_API = {
      status: 'api/dsh-continue-guard/repos',
      add: 'api/dsh-continue-guard/reposAdd',
      remove: 'api/dsh-continue-guard/reposRemove',
      toggle: 'api/dsh-continue-guard/reposToggle',
      tick: 'api/dsh-continue-guard/tick',
      commit: 'api/dsh-continue-guard/commit',
      settings: 'api/dsh-continue-guard/settings',
      models: 'api/dsh-continue-guard/models',
      workspaces: 'api/dsh-continue-guard/workspaces',
      commitHold: 'api/dsh-continue-guard/commitHold',
    };

    const SNAP_COPY = {
      zh: {
        nav: '工作快照',
        title: '工作快照',
        subtitle: '按改动量自适应地把你的仓库提交成快照。装完默认关闭，打开之后才开始写提交。',
        master: '启用自动提交',
        masterHint: '关闭时既不统计也不提交；打开后按下面的门槛与节奏工作。',
        busy: '处理中…',
        model: '提交信息模型',
        modelAuto: '自动（按目录顺序逐个尝试）',
        modelHint: '与会话输入框旁的选择器是同一份目录。模型不可用时回落到模板，提交照常发生。',
        modelLlm: '让模型改写提交标题',
        modelUnavailable: '读不到模型目录，暂时只能自动挑选。',
        modelFailed: '这些 provider 没读出来：',
        gates: '提交门槛',
        minLines: '至少改动行数',
        minLinesHint: '新增 + 删除的行数合计。二进制文件没有行数，所以另有一条门槛。',
        minBinary: '至少二进制文件数',
        minBinaryHint: '贴图/模型/音频改动算 0 行，靠这一条才不会被行数门槛永远挡住。',
        quiet: '写入静默期（秒）',
        quietHint: '最新的改动文件必须静止这么久。Unity 保存场景要十几秒，抢在这之前提交会拿到半个文件。',
        maxDefer: '静默期最长等待（分钟）',
        maxDeferHint: '高频改动时最新文件永远「刚写过」。等满这么久就强制提交——否则一次也提交不了。0 = 关闭静默期。',
        forced: '强制提交',
        waitingFor: '已等',
        minutesShort: '分钟',
        rhythm: '节奏',
        minMinutes: '最短间隔（分钟）',
        maxMinutes: '最长间隔（分钟）',
        rhythmHint: '改动越大越接近最短间隔，越大越久。空转时按最长间隔。',
        repos: '仓库',
        addPlaceholder: '仓库根路径，例如 E:\\UnityHub\\First',
        add: '添加',
        initWith: '顺便 git init',
        fromWorkspace: '从工作区一键添加',
        fromWorkspaceHint: '这些就是左侧栏的工作区。「加入」之后，该目录按上面的门槛与节奏自动快照。',
        fromWorkspaceEmpty: '还没有工作区。',
        fromWorkspaceError: '读不到工作区列表',
        workspaceJoin: '加入',
        workspaceJoined: '已加入',
        workspaceSessions: '个会话',
        noRepos: '还没有仓库。添加一个后，它会按上面的门槛与节奏自动快照。',
        empty: '空',
        ownerDaemon: 'GitAutoManager 托管',
        ownerOther: '其他进程持锁',
        ownerPlugin: '本插件',
        pending: '待提交',
        branch: '分支',
        checkNow: '立即检查',
        commitNow: '立即提交',
        remove: '移除',
        enableRepo: '启用',
        history: '最近快照',
        noHistory: '还没有提交记录。',
        lines: '行',
        files: '个文件',
        lasterr: '错误',
        confirmRemove: '把这个仓库从列表里移除？（不会碰工作区）',
        settingsSaved: '已保存',
      },
      en: {
        nav: 'Work snapshots',
        title: 'Work snapshots',
        subtitle: 'Commits your repositories as snapshots, paced by how much changed. Off until you turn it on.',
        master: 'Enable automatic commits',
        masterHint: 'When off, nothing is measured and nothing is committed.',
        busy: 'Working…',
        model: 'Commit-message model',
        modelAuto: 'Auto (walk the catalogue in order)',
        modelHint: 'The same catalogue the composer lists. If the model fails, the template names the commit instead.',
        modelLlm: 'Let the model rewrite the subject',
        modelUnavailable: 'Model catalogue unreadable; only automatic picking is available.',
        modelFailed: 'These providers could not be read:',
        gates: 'Gates',
        minLines: 'Minimum changed lines',
        minLinesHint: 'Added + deleted. Binary files have no line count, hence the gate below.',
        minBinary: 'Minimum binary files',
        minBinaryHint: 'Art changes count as zero lines; without this they would never be snapshotted.',
        quiet: 'Write-quiet period (seconds)',
        quietHint: 'The newest changed file must sit still this long — saving a scene takes a while.',
        maxDefer: 'Longest wait past the quiet period (minutes)',
        maxDeferHint: 'Under constant editing the newest file is always "just written". After this long the commit goes out anyway — otherwise nothing would ever be committed. 0 disables the quiet gate.',
        forced: 'forced',
        waitingFor: 'waiting',
        minutesShort: 'min',
        rhythm: 'Rhythm',
        minMinutes: 'Shortest interval (minutes)',
        maxMinutes: 'Longest interval (minutes)',
        rhythmHint: 'Bigger changes shrink the interval; an idle tree waits the longest.',
        repos: 'Repositories',
        addPlaceholder: 'Repository root, e.g. E:\\UnityHub\\First',
        add: 'Add',
        initWith: 'git init if needed',
        fromWorkspace: 'Add from workspaces',
        fromWorkspaceHint: 'These are the workspaces in the left sidebar. Joining one snapshots that directory on the gates above.',
        fromWorkspaceEmpty: 'No workspaces yet.',
        fromWorkspaceError: 'Could not read the workspace list',
        workspaceJoin: 'Join',
        workspaceJoined: 'Joined',
        workspaceSessions: 'sessions',
        noRepos: 'No repositories yet. Add one and it will be snapshotted on the rhythm above.',
        empty: 'empty',
        ownerDaemon: 'Owned by GitAutoManager',
        ownerOther: 'Locked by another process',
        ownerPlugin: 'This plugin',
        pending: 'pending',
        branch: 'branch',
        checkNow: 'Check now',
        commitNow: 'Commit now',
        remove: 'Remove',
        enableRepo: 'Enabled',
        history: 'Recent snapshots',
        noHistory: 'No commits yet.',
        lines: 'lines',
        files: 'files',
        lasterr: 'error',
        confirmRemove: 'Remove this repository from the list? The work tree is not touched.',
        settingsSaved: 'Saved',
      },
    };

    function pickSnapCopy() {
      const lang = (typeof document !== 'undefined' && document.documentElement && document.documentElement.lang) || '';
      return lang.toLowerCase().startsWith('zh') ? SNAP_COPY.zh : SNAP_COPY.en;
    }

    /** Document-relative POST/GET through the same origin the page was served from. */
    async function snapFetch(path, body) {
      const response = await fetch(path, body === undefined
        ? { method: 'GET', cache: 'no-store' }
        : {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          cache: 'no-store',
        });
      const payload = await response.json().catch(() => null);
      if (payload === null) return { ok: false, error: `HTTP ${response.status}` };
      return payload;
    }

    const S = {
      page: { display: 'flex', flexDirection: 'column', gap: '14px', padding: '4px 2px 24px' },
      card: {
        border: '0.5px solid var(--dsw-alias-border-l1,#3a3a3a)',
        borderRadius: '10px',
        padding: '13px 15px',
        background: 'var(--dsw-alias-bg-l1,#1c1c1c)',
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
      },
      h2: { margin: 0, fontSize: '12.5px', fontWeight: 600, color: 'var(--dsw-alias-label-primary,#eee)' },
      row: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' },
      label: { fontSize: '12.5px', color: 'var(--dsw-alias-label-primary,#eee)' },
      hint: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary,#9a9a9a)', lineHeight: '1.5' },
      input: {
        flex: '1 1 220px',
        minWidth: 0,
        background: 'var(--dsw-alias-bg-l2,#141414)',
        color: 'var(--dsw-alias-label-primary,#eee)',
        border: '0.5px solid var(--dsw-alias-border-l1,#3a3a3a)',
        borderRadius: '7px',
        padding: '7px 9px',
        fontSize: '12.5px',
        fontFamily: 'inherit',
        outline: 'none',
      },
      num: { flex: '0 0 96px', width: '96px' },
      btn: {
        flex: 'none',
        cursor: 'pointer',
        borderRadius: '7px',
        border: '0.5px solid var(--dsw-alias-border-l1,#3a3a3a)',
        background: 'var(--dsw-alias-interactive-bg-hover,#2a2a2a)',
        color: 'var(--dsw-alias-label-primary,#eee)',
        fontSize: '12px',
        padding: '5px 11px',
        fontFamily: 'inherit',
      },
      btnDanger: {
        flex: 'none',
        cursor: 'pointer',
        borderRadius: '7px',
        border: '0.5px solid var(--dsw-alias-border-l1,#3a3a3a)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary,#9a9a9a)',
        fontSize: '12px',
        padding: '5px 9px',
        fontFamily: 'inherit',
      },
      repo: {
        display: 'flex',
        flexDirection: 'column',
        gap: '6px',
        padding: '10px 12px',
        borderRadius: '8px',
        background: 'var(--dsw-alias-bg-l2,#141414)',
        border: '0.5px solid var(--dsw-alias-border-l1,#3a3a3a)',
      },
      path: { fontSize: '12.5px', color: 'var(--dsw-alias-label-primary,#eee)', wordBreak: 'break-all' },
      meta: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary,#9a9a9a)' },
      warn: { fontSize: '11.5px', color: 'var(--dsw-alias-label-warn,#d8a13a)' },
      listItem: {
        display: 'flex',
        gap: '8px',
        fontSize: '11.5px',
        color: 'var(--dsw-alias-label-secondary,#9a9a9a)',
        borderBottom: '0.5px solid var(--dsw-alias-border-l1,#3a3a3a)',
        paddingBottom: '5px',
      },
    };

    function switchStyle(on) {
      return {
        position: 'relative', flex: 'none', width: '34px', height: '20px', padding: 0,
        border: 'none', borderRadius: '999px', cursor: 'pointer',
        background: on ? 'var(--dsw-alias-brand-primary,#4c8dff)' : 'var(--dsw-alias-border-l2,#4a4a4a)',
        transition: 'background .15s',
      };
    }
    function knobStyle(on) {
      return {
        position: 'absolute', top: '2px', left: on ? '16px' : '2px', width: '16px', height: '16px',
        borderRadius: '50%', background: 'var(--dsw-alias-bg-l1,#fff)', transition: 'left .15s',
      };
    }

    function SnapshotPage() {
      const t = React.useMemo(pickSnapCopy, []);
      const [status, setStatus] = React.useState(null);
      const [catalog, setCatalog] = React.useState(null);
      const [draft, setDraft] = React.useState(null);
      const [busy, setBusy] = React.useState('');
      const [notice, setNotice] = React.useState('');
      const [pathInput, setPathInput] = React.useState('');
      const [initOn, setInitOn] = React.useState(false);
      /**
       * The sidebar's own workspace list, plus where the host read it from.
       *
       * Loaded from the host, which reads `storages/workspace.json` — the same file
       * the sidebar renders. The `⋯` menu on a workspace row has no plugin extension
       * point, so one-click add/remove lives here instead, over the identical list.
       *
       * `null` means "still loading", `[]` means "loaded, genuinely empty", and the
       * `source` field explains the second case: a wrong DSH_HOME and "no workspaces
       * yet" must not read as the same sentence.
       */
      const [workspaceState, setWorkspaceState] = React.useState(null);

      const load = React.useCallback(async () => {
        const payload = await snapFetch(SNAP_API.status).catch((error) => ({ ok: false, error: String(error?.message ?? error) }));
        if (payload.ok === true) {
          setStatus(payload.value);
          setDraft(payload.value);
        } else {
          setNotice(payload.error ?? t.lasterr);
        }
      }, [t.lasterr]);

      const loadWorkspaces = React.useCallback(async () => {
        // A failure must NOT be rendered as an empty list: that is what made the
        // first version show "还没有工作区" while the store had 17 entries.
        try {
          const payload = await snapFetch(SNAP_API.workspaces);
          if (payload.ok !== true) {
            setWorkspaceState({ rows: [], source: null, error: String(payload.error ?? 'HTTP error') });
            return;
          }
          setWorkspaceState({
            rows: Array.isArray(payload.value?.workspaces) ? payload.value.workspaces : [],
            source: payload.value?.source ?? null,
            error: payload.value?.source?.error ?? null,
          });
        } catch (error) {
          setWorkspaceState({ rows: [], source: null, error: String(error?.message ?? error) });
        }
      }, []);

      React.useEffect(() => {
        void load();
        void loadWorkspaces();
        void snapFetch(SNAP_API.models)
          .then((payload) => setCatalog(payload.ok === true ? payload.value : { available: false, groups: [], failures: [] }))
          .catch(() => setCatalog({ available: false, groups: [], failures: [] }));
      }, [load, loadWorkspaces]);

      const act = React.useCallback(async (key, fn, after) => {
        setBusy(key);
        try {
          const payload = await fn();
          if (payload.ok !== true) setNotice(String(payload.error ?? ''));
          else setNotice(after ?? t.settingsSaved);
          await load();
          // Membership changed: the join buttons have to flip to 已加入.
          await loadWorkspaces();
        } catch (error) {
          setNotice(String(error?.message ?? error));
        } finally {
          setBusy('');
        }
      }, [load, loadWorkspaces, t.settingsSaved]);

      const save = React.useCallback((patch) => {
        const next = { ...(draft ?? {}), ...patch };
        setDraft(next);
        void act('save', () => snapFetch(SNAP_API.settings, patch));
      }, [act, draft]);

      if (draft === null) {
        return h('div', { style: S.page }, h('div', { style: S.hint }, busy === '' ? '…' : t.busy));
      }

      const rules = draft.rules ?? {};
      const interval = draft.interval ?? {};
      const repos = Array.isArray(draft.repos) ? draft.repos : [];
      const history = Array.isArray(draft.history) ? draft.history : [];

      const numberRow = (label, hint, value, min, max, onCommit) => h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
        h('div', { style: S.row },
          h('span', { style: { ...S.label, flex: '1 1 200px' } }, label),
          h('input', {
            style: { ...S.input, ...S.num },
            type: 'number', min, max, value,
            onChange: (event) => {
              const raw = event.target.value;
              setDraft({ ...draft, __pending: { ...(draft.__pending ?? {}), [label]: raw } });
            },
            onBlur: (event) => onCommit(Number(event.target.value)),
          }),
        ),
        hint === '' ? null : h('div', { style: S.hint }, hint),
      );

      return h('div', { style: S.page },
        h('div', null,
          h('div', { style: { ...S.h2, fontSize: '15px', marginBottom: '4px' } }, t.title),
          h('div', { style: S.hint }, t.subtitle),
        ),

        // ── master switch ──
        h('div', { style: S.card },
          h('div', { style: S.row },
            h('span', { style: { ...S.label, flex: '1 1 200px' } }, t.master),
            h('button', {
              type: 'button',
              style: switchStyle(draft.enabled === true),
              'aria-pressed': draft.enabled === true,
              disabled: busy !== '',
              onClick: () => save({ enabled: draft.enabled !== true }),
            }, h('span', { style: knobStyle(draft.enabled === true) })),
          ),
          h('div', { style: S.hint }, t.masterHint),
        ),

        // ── model ──
        h('div', { style: S.card },
          h('div', { style: S.h2 }, t.model),
          h('div', { style: S.row },
            h('select', {
              style: S.input,
              value: `${draft.model?.provider ?? ''}|${draft.model?.model ?? ''}`,
              disabled: busy !== '' || !catalog || catalog.available !== true,
              onChange: (event) => {
                const [provider, model] = String(event.target.value).split('|');
                save({ model: { provider: provider ?? '', model: model ?? '' } });
              },
            },
              h('option', { value: '|' }, t.modelAuto),
              ...((catalog?.groups ?? []).map((group) => h('optgroup', { label: group.name },
                ...group.models.map((model) => h('option', {
                  key: `${group.id}|${model.id}`,
                  value: `${group.id}|${model.id}`,
                }, model.name)),
              ))),
            ),
          ),
          h('div', { style: S.hint },
            !catalog || catalog.available !== true
              ? t.modelUnavailable
              : (catalog.failures ?? []).length > 0
                ? `${t.modelFailed} ${catalog.failures.map((row) => row.name || row.id).join('、')}`
                : t.modelHint),
          h('div', { style: S.row },
            h('span', { style: { ...S.label, flex: '1 1 200px' } }, t.modelLlm),
            h('button', {
              type: 'button',
              style: switchStyle(draft.messageLlm === true),
              'aria-pressed': draft.messageLlm === true,
              disabled: busy !== '',
              onClick: () => save({ messageLlm: draft.messageLlm !== true }),
            }, h('span', { style: knobStyle(draft.messageLlm === true) })),
          ),
        ),

        // ── gates ──
        h('div', { style: S.card },
          h('div', { style: S.h2 }, t.gates),
          numberRow(t.minLines, t.minLinesHint, rules.minChangedLines ?? 100, 0, 1000000,
            (value) => save({ rules: { minChangedLines: value } })),
          numberRow(t.minBinary, t.minBinaryHint, rules.minBinaryFiles ?? 1, 0, 1000,
            (value) => save({ rules: { minBinaryFiles: value } })),
          numberRow(t.quiet, t.quietHint, rules.writeQuietSeconds ?? 90, 0, 3600,
            (value) => save({ rules: { writeQuietSeconds: value } })),
          numberRow(t.maxDefer, t.maxDeferHint, rules.maxDeferMinutes ?? 15, 0, 1440,
            (value) => save({ rules: { maxDeferMinutes: value } })),
          numberRow(t.noticeSeconds, t.noticeHint2, rules.noticeSeconds ?? 10, 0, 600,
            (value) => save({ rules: { noticeSeconds: value } })),
        ),

        // ── rhythm ──
        h('div', { style: S.card },
          h('div', { style: S.h2 }, t.rhythm),
          numberRow(t.minMinutes, '', interval.minMinutes ?? 10, 1, 1440,
            (value) => save({ interval: { minMinutes: value } })),
          numberRow(t.maxMinutes, t.rhythmHint, interval.maxMinutes ?? 60, 1, 1440,
            (value) => save({ interval: { maxMinutes: value } })),
        ),

        // ── repositories ──
        h('div', { style: S.card },
          h('div', { style: S.h2 }, t.repos),
          repos.length === 0 ? h('div', { style: S.hint }, t.noRepos) : null,
          ...repos.map((repo) => {
            const owner = repo.owner?.by;
            const ownerText = owner === 'daemon' ? t.ownerDaemon
              : owner === 'plugin' ? t.ownerPlugin
                : owner === 'other' ? t.ownerOther : '';
            return h('div', { key: repo.repoRoot, style: S.repo },
              h('div', { style: S.path }, repo.name ? `${repo.name} · ${repo.repoRoot}` : repo.repoRoot),
              h('div', { style: S.meta },
                [
                  repo.branch ? `${t.branch} ${repo.branch}` : '',
                  repo.pending ? `${t.pending} ${repo.pending.files} ${t.files} · +${repo.pending.added}/-${repo.pending.deleted}` : t.empty,
                  ownerText ? `· ${ownerText}` : '',
                  repo.lastResult ? `· ${repo.lastResult.action}${repo.lastResult.reason ? `/${repo.lastResult.reason}` : ''}` : '',
                  // How long the current batch has been waiting is the answer to
                  // "why has nothing been committed" — surface it while it is high.
                  (repo.deferMinutes ?? 0) >= 1 ? `· ${t.waitingFor} ${repo.deferMinutes} ${t.minutesShort}` : '',
                  repo.lastResult?.detail ? `· ${repo.lastResult.detail}` : '',
                ].filter(Boolean).join('  '),
              ),
              repo.error !== '' ? h('div', { style: S.warn }, `${t.lasterr}: ${repo.error}`) : null,
              h('div', { style: S.row },
                h('button', {
                  type: 'button', style: S.btn, disabled: busy !== '',
                  onClick: () => act(`check:${repo.repoRoot}`, () => snapFetch(SNAP_API.tick, { only: repo.repoRoot })),
                }, t.checkNow),
                h('button', {
                  type: 'button', style: S.btn, disabled: busy !== '',
                  onClick: () => act(`commit:${repo.repoRoot}`, () => snapFetch(SNAP_API.commit, { repoRoot: repo.repoRoot })),
                }, t.commitNow),
                h('button', {
                  type: 'button', style: S.btn, disabled: busy !== '',
                  onClick: () => act(`toggle:${repo.repoRoot}`, () => snapFetch(SNAP_API.toggle, { repoRoot: repo.repoRoot, enabled: repo.enabled !== true })),
                }, `${t.enableRepo}: ${repo.enabled ? '✓' : '—'}`),
                h('button', {
                  type: 'button', style: S.btnDanger, disabled: busy !== '',
                  onClick: () => {
                    if (typeof window !== 'undefined' && typeof window.confirm === 'function' && !window.confirm(t.confirmRemove)) return;
                    void act(`remove:${repo.repoRoot}`, () => snapFetch(SNAP_API.remove, { repoRoot: repo.repoRoot }));
                  },
                }, t.remove),
              ),
            );
          }),
          h('div', { style: S.row },
            h('input', {
              style: S.input,
              placeholder: t.addPlaceholder,
              value: pathInput,
              onChange: (event) => setPathInput(event.target.value),
            }),
            h('label', { style: { ...S.meta, display: 'flex', alignItems: 'center', gap: '5px' } },
              h('input', { type: 'checkbox', checked: initOn, onChange: (event) => setInitOn(event.target.checked) }),
              t.initWith,
            ),
            h('button', {
              type: 'button', style: S.btn, disabled: busy !== '' || pathInput.trim() === '',
              onClick: () => act('add', () => snapFetch(SNAP_API.add, { repoRoot: pathInput.trim(), init: initOn }), t.settingsSaved),
            }, t.add),
          ),
        ),

        // ── add from the sidebar's workspaces ──
        //
        // The workspace row's `⋯` menu is shell-owned and has no plugin seat, so the
        // one-click add lives here — over the SAME list the sidebar renders, which is
        // what makes it feel like "the workspace I already have" rather than a path box.
        h('div', { style: S.card },
          h('div', { style: S.h2 }, t.fromWorkspace),
          h('div', { style: S.hint }, t.fromWorkspaceHint),
          workspaceState === null
            ? h('div', { style: S.hint }, '…')
            : workspaceState.error !== null && workspaceState.error !== undefined
              // A read failure is NOT "you have no workspaces". Say which file was
              // tried, so a wrong DSH_HOME is visible instead of silent.
              ? h('div', { style: S.warn },
                `${t.fromWorkspaceError}: ${workspaceState.error}`,
                workspaceState.source?.file ? `（${workspaceState.source.file}）` : '')
              : workspaceState.rows.length === 0
                ? h('div', { style: S.hint },
                  t.fromWorkspaceEmpty,
                  workspaceState.source?.file ? `（${workspaceState.source.file}）` : '')
                : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                  ...workspaceState.rows.map((ws) => h('div', {
                  key: ws.id || ws.path,
                  style: { ...S.repo, flexDirection: 'row', alignItems: 'center', gap: '10px', flexWrap: 'wrap' },
                },
                  h('div', { style: { flex: '1 1 240px', minWidth: 0 } },
                    h('div', { style: S.path }, ws.title),
                    h('div', { style: S.meta }, `${ws.path} · ${ws.sessions} ${t.workspaceSessions}`),
                  ),
                  ws.tracked
                    ? h('span', { style: { ...S.meta, flex: '0 0 auto' } }, t.workspaceJoined)
                    : h('button', {
                      type: 'button',
                      style: { ...S.btn, flex: '0 0 auto' },
                      disabled: busy !== '',
                      onClick: () => act(
                        `join:${ws.path}`,
                        () => snapFetch(SNAP_API.add, { repoRoot: ws.path }),
                        t.settingsSaved,
                      ),
                    }, t.workspaceJoin),
                )),
              ),
        ),

        // ── history ──
        h('div', { style: S.card },
          h('div', { style: S.h2 }, t.history),
          history.length === 0 ? h('div', { style: S.hint }, t.noHistory) : null,
          ...history.slice(0, 12).map((row, index) => h('div', {
            key: `${row.sha ?? index}`,
            style: S.listItem,
          },
            h('span', { style: { flex: '0 0 auto' } }, String(row.short ?? '')),
            h('span', { style: { flex: '1 1 auto', color: 'var(--dsw-alias-label-primary,#eee)' } }, String(row.subject ?? '')),
            row.forced === true ? h('span', { style: { flex: '0 0 auto', color: 'var(--dsw-alias-label-warn,#d8a13a)' } }, t.forced) : null,
            h('span', { style: { flex: '0 0 auto' } }, `+${row.added ?? 0}/-${row.deleted ?? 0}`),
          )),
        ),

        notice === '' ? null : h('div', { style: S.hint }, notice),
      );
    }


    /* ── session-bound auto triggers: panel anchored to the composer dock ────── */

    /** Fetch / post through the same document-relative routes the other surfaces use. */
    async function triggerCall(path, body) {
      try {
        const response = await fetch(path, body === undefined
          ? { credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' } }
          : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store' });
        const payload = await response.json().catch(() => null);
        if (payload === null) return { ok: false, error: `HTTP ${response.status}` };
        return payload;
      } catch (error) {
        return { ok: false, error: String(error?.message ?? error) };
      }
    }

    /**
     * The auto-trigger control shown in the composer dock next to the resume
     * pill. Collapsed it is one pill with the count of pending triggers; open it
     * lists this session's triggers (with kind, due time or retry state, and a
     * cancel action) above a small form that adds a timed or end-of-reply
     * trigger. The list is re-polled while open so a delivery/cancel shows up.
     */
    function TriggerPanel(props) {
      const t = React.useMemo(pickCopy, []);
      const sessionId = props.sessionId;
      const [open, setOpen] = React.useState(false);
      const [data, setData] = React.useState({ tasks: [], history: [], now: Date.now() });
      const [loadError, setLoadError] = React.useState('');
      const [notice, setNotice] = React.useState('');
      const [busy, setBusy] = React.useState('');
      const [kind, setKind] = React.useState('timer');
      const [after, setAfter] = React.useState('10');
      const [unit, setUnit] = React.useState('minutes');
      const [label, setLabel] = React.useState('');
      const [prompt, setPrompt] = React.useState('');

      const load = React.useCallback(async () => {
        if (sessionId === undefined || sessionId === null) return;
        const payload = await triggerCall(API.triggers);
        if (payload.ok === true && payload.value !== null && typeof payload.value === 'object') {
          const all = { tasks: Array.isArray(payload.value.tasks) ? payload.value.tasks : [], history: Array.isArray(payload.value.history) ? payload.value.history : [], now: Number(payload.value.now) || Date.now() };
          setData({ ...all, tasks: all.tasks.filter((task) => task.sessionId === sessionId), history: all.history.filter((row) => row.sessionId === sessionId) });
          setLoadError('');
        } else {
          setLoadError(String(payload.error ?? 'HTTP error'));
        }
      }, [sessionId]);

      React.useEffect(() => {
        void load();
        const timer = setInterval(() => { void load(); }, open ? 3000 : 15000);
        return () => clearInterval(timer);
      }, [load, open]);

      React.useEffect(() => {
        if (notice === '') return undefined;
        const timer = setTimeout(() => setNotice(''), 4000);
        return () => clearTimeout(timer);
      }, [notice]);

      if (sessionId === undefined || sessionId === null) return null;

      const tasks = data.tasks;
      const now = Number.isFinite(data.now) ? data.now : Date.now();
      const unitMs = unit === 'seconds' ? 1000 : unit === 'hours' ? 3600000 : 60000;

      const create = React.useCallback(async () => {
        if (busy !== '') return;
        setNotice('');
        if (prompt.trim() === '') { setNotice(t.trigNeedPrompt); return; }
        if (kind === 'timer') {
          const n = Number(after);
          if (!Number.isFinite(n) || n <= 0) { setNotice(t.trigNeedAfter); return; }
        }
        const body = { sessionId, kind, prompt: prompt.trim(), label: label.trim() };
        if (kind === 'timer') body.afterSeconds = Math.max(1, Math.round((Number(after) * unitMs) / 1000));
        setBusy('add');
        const payload = await triggerCall(API.triggersCreate, body);
        setBusy('');
        if (payload.ok === true) {
          setPrompt(''); setLabel(''); setNotice(t.trigAdded);
          await load();
        } else {
          setNotice(`${t.trigFailed}${payload.error ?? 'unknown'}`);
        }
      }, [busy, prompt, kind, after, unitMs, label, sessionId, t, load]);

      const cancel = React.useCallback(async (id) => {
        if (busy !== '') return;
        setBusy(id);
        const payload = await triggerCall(API.triggersCancel, { id, sessionId });
        setBusy('');
        if (payload.ok === true) { setNotice(t.trigCancelled); await load(); }
        else setNotice(`${t.trigFailed}${payload.error ?? 'unknown'}`);
      }, [busy, sessionId, t, load]);

      const count = tasks.length;
      const labelText = count > 0 ? t.trigWithCount(count) : t.trig;
      const formRow = { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' };
      const inputStyle = { ...S.input, flex: '1 1 160px', padding: '5px 8px', fontSize: '12px' };

      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', position: 'relative' }, 'data-dsh-continue-guard-triggers': NS },
        h('button', {
          type: 'button',
          title: t.trigTitle,
          'aria-label': t.trigTitle,
          'aria-expanded': open,
          'data-dsh-continue-guard-action': 'triggers',
          style: { ...PILL_STYLE, opacity: open || count > 0 ? 1 : 0.72, ...(count > 0 ? DONE_STYLE : null) },
          onClick: () => { setOpen(!open); setNotice(''); },
        },
          h('span', { 'aria-hidden': 'true' }, '⏱'),
          h('span', null, labelText),
        ),
        open ? h('div', {
          'data-dsh-continue-guard-trigger-panel': '',
          style: {
            position: 'fixed', right: '18px', bottom: '128px', zIndex: 60,
            width: '380px', maxWidth: 'calc(100vw - 24px)', maxHeight: '70vh', overflowY: 'auto',
            padding: '12px 14px', borderRadius: '10px',
            border: '0.5px solid var(--dsw-alias-border-l2,#4a4a4a)',
            background: 'var(--dsw-alias-bg-l2,#242424)',
            boxShadow: '0 8px 28px rgba(0,0,0,.35)',
            display: 'flex', flexDirection: 'column', gap: '10px',
            color: 'var(--dsw-alias-label-primary,#eee)', fontSize: '12px', lineHeight: '1.5',
          },
        },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
            h('strong', { style: { fontSize: '13px', flex: '1 1 auto' } }, t.trigPanelTitle),
            h('button', { type: 'button', style: S.btnDanger, onClick: () => { setOpen(false); setNotice(''); } }, t.trigClose),
          ),
          loadError !== '' ? h('div', { style: S.warn }, `${t.trigLoadFailed}${loadError}`) : null,
          tasks.length === 0
            ? h('div', { style: S.hint }, t.trigEmpty)
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
              ...tasks.map((task) => {
                const due = task.kind === 'timer' ? new Date(task.dueAt) : null;
                const soon = new Date();
                const dueText = due === null ? '' : `${t.trigDue}：${due.getFullYear()}-${String(due.getMonth() + 1).padStart(2, '0')}-${String(due.getDate()).padStart(2, '0')} ${String(due.getHours()).padStart(2, '0')}:${String(due.getMinutes()).padStart(2, '0')}:${String(due.getSeconds()).padStart(2, '0')}`;
                void soon;
                const retry = Number(task.notBefore) > now ? Math.max(1, Math.ceil((Number(task.notBefore) - now) / 1000)) : 0;
                return h('div', { key: task.id, 'data-dsh-continue-guard-trigger': task.id, style: { ...S.repo, gap: '4px' } },
                  h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center' } },
                    h('span', { style: { ...S.meta, flex: '0 0 auto' } }, task.kind === 'timer' ? t.trigKindTimer : t.trigKindTurnEnd),
                    h('span', { style: { ...S.path, flex: '1 1 auto', fontSize: '12px' } }, task.label ? task.label : (String(task.prompt).slice(0, 40) + (String(task.prompt).length > 40 ? '…' : ''))),
                    h('button', {
                      type: 'button', style: S.btnDanger, disabled: busy !== '',
                      'data-dsh-continue-guard-trigger-cancel': task.id,
                      onClick: () => { void cancel(task.id); },
                    }, busy === task.id ? t.trigCancelBusy : t.trigCancel),
                  ),
                  h('div', { style: S.hint }, `${dueText}${dueText !== '' ? ' · ' : ''}${String(task.prompt).slice(0, 120)}${String(task.prompt).length > 120 ? '…' : ''}`),
                  retry > 0 ? h('div', { style: S.warn }, `${t.trigRetryAfter(retry)}${task.lastError ? ` · ${task.lastError}` : ''}`) : null,
                );
              }),
            ),
          h('div', { style: { borderTop: '0.5px solid var(--dsw-alias-border-l1,#3a3a3a)', paddingTop: '8px', display: 'flex', flexDirection: 'column', gap: '6px' } },
            h('div', { style: formRow },
              h('span', { style: S.meta }, t.trigKind),
              h('button', {
                type: 'button', style: { ...S.btn, ...(kind === 'timer' ? ACTIVE_STYLE : null) }, 'aria-pressed': kind === 'timer',
                onClick: () => setKind('timer'),
              }, t.trigKindTimer),
              h('button', {
                type: 'button', style: { ...S.btn, ...(kind === 'turn_end' ? ACTIVE_STYLE : null) }, 'aria-pressed': kind === 'turn_end',
                onClick: () => setKind('turn_end'),
              }, t.trigKindTurnEnd),
            ),
            kind === 'timer' ? h('div', { style: formRow },
              h('span', { style: S.meta }, t.trigAfter),
              h('input', { style: { ...inputStyle, flex: '0 0 90px', width: '90px' }, type: 'number', min: 1, step: 1, value: after, placeholder: t.trigAfterPlaceholder, 'aria-label': t.trigAfter, onChange: (event) => setAfter(event.target.value) }),
              h('select', { style: { ...inputStyle, flex: '0 0 96px', width: '96px' }, value: unit, 'aria-label': t.trigUnit, onChange: (event) => setUnit(event.target.value) },
                h('option', { value: 'seconds' }, t.trigUnitSeconds),
                h('option', { value: 'minutes' }, t.trigUnitMinutes),
                h('option', { value: 'hours' }, t.trigUnitHours),
              ),
            ) : null,
            h('input', { style: inputStyle, type: 'text', value: label, placeholder: t.trigLabelPlaceholder, 'aria-label': t.trigLabel, onChange: (event) => setLabel(event.target.value) }),
            h('textarea', { style: { ...S.input, minHeight: '54px', resize: 'vertical', padding: '6px 8px', fontSize: '12px', fontFamily: 'inherit' }, value: prompt, placeholder: t.trigPromptPlaceholder, 'aria-label': t.trigPrompt, rows: 2, onChange: (event) => setPrompt(event.target.value) }),
            h('div', { style: formRow },
              h('button', { type: 'button', style: S.btn, disabled: busy !== '', 'data-dsh-continue-guard-trigger-add': '', onClick: () => { void create(); } }, busy === 'add' ? t.trigAdding : t.trigAdd),
              h('span', { style: { ...S.hint, flex: '1 1 auto' } }, t.trigTomato),
            ),
          ),
          notice === '' ? null : h('div', { style: S.hint, role: 'status', 'aria-live': 'polite' }, notice),
          data.history.length > 0 ? h('div', { style: { borderTop: '0.5px solid var(--dsw-alias-border-l1,#3a3a3a)', paddingTop: '6px' } },
            h('div', { style: { ...S.meta, marginBottom: '4px' } }, t.trigHistory),
            ...data.history.slice(0, 3).map((row, index) => h('div', { key: `${row.id}-${row.at}-${index}`, style: S.listItem },
              h('span', { style: { flex: '0 0 auto' } }, row.outcome === 'sent' ? t.trigSent : (t.trigSendFailed + (row.error ? '：' + row.error : ''))),
              h('span', { style: { flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, String(row.prompt ?? '').slice(0, 80)),
            )),
          ) : null,
        ) : null,
      );
    }

    /* ── full application restart pill (input-bar dock) ────────────────────── */

    /**
     * "Restart" pill on the composer dock. One click opens a small confirmation
     * card (not window.confirm, which is blocked/odd inside some Electron shells);
     * confirming POSTs restartApp with confirm:true and then polls the host's
     * restart status until the connection drops and returns, at which point it
     * reloads the page if the page itself stayed alive.
     */
    function RestartControl(props) {
      const t = React.useMemo(pickCopy, []);
      const [enabled, setEnabled] = React.useState(null);
      const [confirmOpen, setConfirmOpen] = React.useState(false);
      const [phase, setPhase] = React.useState('idle');
      const [error, setError] = React.useState('');

      const checkStatus = React.useCallback(async () => {
        try {
          const response = await fetch(API.restartStatus, { cache: 'no-store', credentials: 'same-origin', headers: { accept: 'application/json' } });
          const payload = response.ok ? await response.json().catch(() => null) : null;
          if (payload && payload.ok === true) {
            setEnabled(payload.value?.enabled !== false);
            if (payload.value?.status === 'restarting' || payload.value?.status === 'scheduled') setPhase('restarting');
            return payload.value;
          }
        } catch {
          /* host temporarily unreachable — expected during restart */
        }
        return null;
      }, []);

      React.useEffect(() => { void checkStatus(); }, [checkStatus]);

      React.useEffect(() => {
        if (phase !== 'restarting') return undefined;
        let alive = true;
        let sawDown = false;
        const timer = setInterval(async () => {
          try {
            const r = await fetch(API.restartStatus, { cache: 'no-store', credentials: 'same-origin' });
            const p = r.ok ? await r.json().catch(() => null) : null;
            if (sawDown && p && p.ok === true) {
              if (alive) window.location.reload();
            } else if (!r.ok || !p || !p.ok) {
              sawDown = true;
            }
          } catch {
            sawDown = true;
          }
        }, 2000);
        return () => { alive = false; clearInterval(timer); };
      }, [phase]);

      const onConfirm = React.useCallback(async () => {
        if (phase === 'restarting') return;
        setError('');
        setPhase('requesting');
        try {
          const response = await fetch(API.restartApp, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ confirm: true }),
            cache: 'no-store',
          });
          const payload = await response.json().catch(() => null);
          if (payload && payload.ok === true) {
            setConfirmOpen(false);
            setPhase('restarting');
          } else if (payload && payload.code === 'restart_in_progress') {
            setConfirmOpen(false);
            setPhase('restarting');
          } else {
            setPhase('idle');
            setError(String(payload?.error ?? `HTTP ${response.status}`));
          }
        } catch (err) {
          // A connection reset right after confirm means the host already exited.
          setConfirmOpen(false);
          setPhase('restarting');
        }
      }, [phase]);

      if (enabled !== true) return null;

      const busy = phase === 'restarting' || phase === 'requesting';
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', position: 'relative' }, 'data-dsh-continue-guard-restart': NS },
        h('button', {
          type: 'button',
          title: phase === 'restarting' ? t.restartReconnecting : t.restartTitle,
          'aria-label': phase === 'restarting' ? t.restartReconnecting : t.restartTitle,
          'aria-expanded': confirmOpen,
          disabled: busy,
          'data-dsh-continue-guard-action': 'restart',
          style: { ...PILL_STYLE, opacity: busy ? 0.7 : 0.72, ...(phase === 'restarting' ? ARMED_STYLE : null) },
          onClick: () => { setError(''); setConfirmOpen(!confirmOpen); },
        },
          h('svg', { viewBox: '0 0 16 16', width: 11, height: 11, fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', style: ICON_WRAP },
            h('path', { d: 'M13.5 8a5.5 5.5 0 1 1-1.6-3.9' }),
            h('path', { d: 'M13.6 2.5v2.8h-2.8' })),
          h('span', null, phase === 'restarting' ? t.restartReconnecting : phase === 'requesting' ? t.restartBusy : t.restart),
        ),
        confirmOpen && !busy ? h('div', {
          role: 'dialog',
          'aria-label': t.restartConfirmTitle,
          'data-dsh-continue-guard-restart-confirm': '',
          style: {
            position: 'fixed', right: '18px', bottom: '96px', zIndex: 70,
            width: '310px', padding: '12px 14px', borderRadius: '10px',
            border: '0.5px solid var(--dsw-alias-border-l2,#4a4a4a)',
            background: 'var(--dsw-alias-bg-l2,#242424)',
            boxShadow: '0 8px 28px rgba(0,0,0,.35)',
            display: 'flex', flexDirection: 'column', gap: '8px',
            color: 'var(--dsw-alias-label-primary,#eee)', fontSize: '12px', lineHeight: '1.5',
          },
        },
          h('div', { style: { fontWeight: 600, fontSize: '13px' } }, t.restartConfirmTitle),
          h('div', { style: S.hint }, t.restartConfirmBody),
          h('div', { style: { display: 'flex', gap: '8px', marginTop: '2px' } },
            h('button', {
              type: 'button', style: { ...S.btn, ...ARMED_STYLE }, 'data-dsh-continue-guard-restart-ok': '',
              onClick: () => { void onConfirm(); },
            }, t.restartConfirmOk),
            h('button', {
              type: 'button', style: S.btnDanger,
              onClick: () => setConfirmOpen(false),
            }, t.restartConfirmCancel),
          ),
          error !== '' ? h('div', { style: S.warn }, `${t.restartFailed}${error}`) : null,
        ) : null,
      );
    }

    const SNAPSHOT_SECTION_ID = `${NS}-snapshots`;
    /** Settings nav position: after 开机自启动 (66), before MCP 连接器 (80). */
    const SNAPSHOT_SECTION_ORDER = 68;

    return {
      inject: ['slots'],
      apply(ctx) {
        /**
         * Capture the real user-input surface.
         *
         * Deferred on purpose, twice over: a profile that never provides
         * `sessions` must still RENDER the pill (it falls back to the host
         * route), and a static dependency here would leave the whole client
         * plugin pending — the button would not appear at all. The disposer
         * clears the capture so a torn-down client cannot send into a dead
         * service.
         */
        ctx.inject(['sessions'], (scope) => {
          sessionsService = scope.sessions;
          ctx.effect(() => () => { sessionsService = null; });
        });
        // `uiWorkspace` is the same deferred shape: absent on a shell that has no
        // workspace layer, and the handoff button degrades to an explanatory tooltip
        // rather than disappearing.
        ctx.inject(['uiWorkspace'], (scope) => {
          workspaceService = scope.uiWorkspace;
          ctx.effect(() => () => { workspaceService = null; });
        });
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: NS,
          // The shell's own stats pill registers at 0 and dsh-live-token-stats at
          // 10; sit after both so nothing shipped gets pushed left.
          order: 12,
        }, ContinueButton));
        // Session-bound auto triggers: the pill + its floating management panel
        // ride the composer dock beside the continue pill. Registration failures
        // are contained so a slot mismatch never takes the main pill down.
        try {
          ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
            name: 'conversation.composer.dock',
            id: `${NS}-triggers`,
            order: 13,
          }, TriggerPanel));
        } catch (error) {
          console.error(`[${NS}] 自动触发面板注册失败：`, error);
        }
        try {
          ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
            name: 'conversation.composer.dock',
            id: `${NS}-restart`,
            order: 14,
          }, RestartControl));
        } catch (error) {
          console.error(`[${NS}] 重启按钮注册失败：`, error);
        }
        // The snapshot page must never take the pill down with it: a throw inside
        // the settings registration is caught so a host whose slot shape differs
        // still keeps the button.
        try {
          ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: SNAPSHOT_SECTION_ID,
            order: SNAPSHOT_SECTION_ORDER,
            label: () => pickSnapCopy().nav,
          }, SnapshotPage));
        } catch (error) {
          console.error(`[${NS}] 设置页注册失败：`, error);
        }
      },
    };
  },
});
