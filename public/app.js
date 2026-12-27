(() => {
  const MATCH_ID = 'demo';
  const MAX_DOM_BALLS = 100;
  const BACKOFF_MS = [1000, 2000, 4000, 8000, 10000];
  const VIEWS = ['live', 'scorecard', 'analysis', 'predict', 'chat', 'ask'];
  const VIEW_TITLES = {
    live: 'Live - Krikbuzz Live',
    scorecard: 'Scorecard - Krikbuzz Live',
    analysis: 'Analysis - Krikbuzz Live',
    predict: 'Predict - Krikbuzz Live',
    chat: 'Chat - Krikbuzz Live',
    ask: 'Ask - Krikbuzz Live',
  };
  const TEAM_NAMES = {
    1: 'India',
    2: 'Australia',
  };

  const state = {
    mode: 'login',
    token: null,
    user: null,
    balls: [],
    score: null,
    seenSeqs: new Set(),
    pendingCommentary: new Map(),
    lastSeq: 0,
    reconnectAttempt: 0,
    reconnectTimer: null,
    wasDisconnected: false,
    replayMissedCount: 0,
    replayToastTimer: null,
    ws: null,
    selectedBucket: null,
    nextPred: null,
    pendingPredKeys: new Set(),
    bannerTimer: null,
    lastAskQuestion: '',
    speakAnswers: false,
    listening: false,
    recognition: null,
    offlineMode: false,
    activeView: 'live',
    scInnings: null,
    scRequestId: 0,
    lastScFetch: 0,
    scTimer: null,
    anInnings: null,
    anRequestId: 0,
    lastAnFetch: 0,
    anTimer: null,
    perfTimer: null,
    bowlerMaidens: new Map(),
    inn1TotalLine: null,
    inn1FetchedForCycle: null,
    lastChatSender: null,
    commentaryFilter: 'all',
    wicketAlerts: false,
    pendingWicketBall: null,
    swRegistration: null,
    announcedMilestones: new Set(),
    lastBowlerSeen: null,
    lastRunsWktsKey: '',
    powerplayText: null,
  };

  const $ = (id) => document.getElementById(id);

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function initials(name) {
    return (name || 'FN')
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((p) => p[0] || '')
      .join('')
      .toUpperCase();
  }

  function relativeTime(iso) {
    const diff = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
    if (diff < 15) return 'just now';
    if (diff < 60) return `${diff}s`;
    const mins = Math.floor(diff / 60);
    if (mins < 60) return `${mins}m`;
    return `${Math.floor(mins / 60)}h`;
  }

  function showToast(message, isError = false) {
    const t = el('div', `toast ${isError ? 'toast-err' : 'toast-ok'}`, message);
    $('toast-container').appendChild(t);
    setTimeout(() => t.remove(), 4000);
  }

  // Theme
  function initTheme() {
    try {
      const saved = localStorage.getItem('krikbuzz_theme');
      if (saved === 'light' || saved === 'dark') {
        document.documentElement.setAttribute('data-theme', saved);
      }
    } catch {
      // Ignore storage error
    }
  }

  function toggleTheme() {
    const cur = document.documentElement.getAttribute('data-theme');
    const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    const next = cur ? (cur === 'dark' ? 'light' : 'dark') : prefersDark ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try {
      localStorage.setItem('krikbuzz_theme', next);
    } catch {
      // Ignore storage error
    }
  }

  // Auth storage
  function loadAuth() {
    try {
      state.token = localStorage.getItem('krikbuzz_token');
      const raw = localStorage.getItem('krikbuzz_user');
      state.user = raw ? JSON.parse(raw) : null;
    } catch {
      state.token = null;
      state.user = null;
    }
  }

  function saveAuth(token, user) {
    state.token = token;
    state.user = user;
    try {
      if (token) {
        localStorage.setItem('krikbuzz_token', token);
        localStorage.setItem('krikbuzz_user', JSON.stringify(user));
      } else {
        localStorage.removeItem('krikbuzz_token');
        localStorage.removeItem('krikbuzz_user');
      }
    } catch {
      // Ignore storage error
    }
  }

  function authHeaders() {
    return state.token ? { Authorization: `Bearer ${state.token}` } : {};
  }

  function updateAuthUI() {
    const loggedIn = Boolean(state.token && state.user);
    $('open-auth-btn').classList.toggle('hidden', loggedIn);
    $('account-wrap').classList.toggle('hidden', !loggedIn);
    if (loggedIn) {
      $('avatar-initials').textContent = initials(state.user.name);
      $('account-name').textContent = state.user.name || 'Fan';
    } else {
      $('account-menu').classList.add('hidden');
      state.pendingPredKeys.clear();
    }

    $('pred-login-prompt').classList.toggle('hidden', loggedIn);
    $('pred-body').classList.toggle('hidden', !loggedIn);
    $('chat-login-prompt').classList.toggle('hidden', loggedIn);
    $('chat-form').classList.toggle('hidden', !loggedIn);

    if (loggedIn) loadPredictionState();
  }

  function openAuthDialog(mode = 'login') {
    setAuthMode(mode);
    const dlg = $('auth-dialog');
    if (typeof dlg.showModal === 'function') dlg.showModal();
    $('auth-email').focus();
  }

  function setAuthMode(mode) {
    state.mode = mode;
    const isSignup = mode === 'signup';
    $('auth-dialog-title').textContent = isSignup ? 'Create account' : 'Sign in';
    $('tab-login').setAttribute('aria-pressed', String(!isSignup));
    $('tab-signup').setAttribute('aria-pressed', String(isSignup));
    $('signup-name-row').classList.toggle('hidden', !isSignup);
    $('auth-submit').textContent = isSignup ? 'Create account' : 'Log in';
    $('auth-error').classList.add('hidden');
  }

  function setStatus(label, cls, showOffline) {
    $('ws-status').className = `live-pill ${cls}`;
    $('ws-status-text').textContent = label;
    $('offline-banner').classList.toggle('hidden', !showOffline);
  }

  // Five-view hash routing
  function readInitialView() {
    const hashView = window.location.hash.replace(/^#/, '').toLowerCase();
    if (VIEWS.includes(hashView)) return hashView;
    try {
      const saved = localStorage.getItem('krikbuzz_view');
      if (VIEWS.includes(saved)) return saved;
    } catch {
      // Ignore storage error
    }
    return 'live';
  }

  function switchView(target, { updateHash = true } = {}) {
    const view = VIEWS.includes(target) ? target : 'live';
    state.activeView = view;
    document.title = VIEW_TITLES[view] || 'Krikbuzz Live';

    document.querySelectorAll('.view-tab, .nav-tab').forEach((tab) => {
      const selected = tab.dataset.view === view;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
    });

    document.querySelectorAll('.view-panel').forEach((panel) => {
      panel.classList.toggle('hidden', panel.dataset.view !== view);
    });

    if (updateHash && window.location.hash !== `#${view}`) {
      try {
        history.replaceState(null, '', `#${view}`);
      } catch {
        window.location.hash = `#${view}`;
      }
    }

    try {
      localStorage.setItem('krikbuzz_view', view);
    } catch {
      // Ignore storage error
    }

    if (view === 'scorecard') {
      loadScorecard({ innings: state.scInnings ?? state.score?.innings ?? 1 });
    } else if (view === 'analysis') {
      loadAnalysis({ innings: state.anInnings ?? state.score?.innings ?? 1 });
    }
  }

  function setupStickyCompactBand() {
    const band = $('match-band');
    const compact = $('compact-band');
    if (!band || !compact) return;

    const setCompact = (show) => {
      compact.classList.toggle('hidden', !show);
      compact.setAttribute('aria-hidden', String(!show));
    };

    if ('IntersectionObserver' in window) {
      const observer = new IntersectionObserver(
        (entries) => {
          setCompact(!entries[0].isIntersecting && window.scrollY > 40);
        },
        { rootMargin: '-48px 0px 0px 0px', threshold: 0 }
      );
      observer.observe(band);
    } else {
      window.addEventListener(
        'scroll',
        () => setCompact(window.scrollY > band.offsetHeight),
        { passive: true }
      );
    }
  }

  // Ball chips
  function chipMeta(ball) {
    if (ball.isWicket) return { label: 'W', cls: 'chip chip-wicket' };
    if (!ball.isLegal) return { label: ball.runs === 0 ? 'Wd' : 'Nb', cls: 'chip chip-extra' };
    if (ball.runs === 0) return { label: '•', cls: 'chip chip-dot' };
    if (ball.runs === 4) return { label: '4', cls: 'chip chip-four' };
    if (ball.runs === 6) return { label: '6', cls: 'chip chip-six' };
    return { label: String(ball.runs), cls: 'chip chip-run' };
  }

  function renderChipStrip(container, balls, padToSix = false) {
    container.textContent = '';
    const slots = padToSix ? Math.max(6, balls.length) : balls.length;
    for (let i = 0; i < slots; i += 1) {
      if (i < balls.length) {
        const meta = chipMeta(balls[i]);
        container.appendChild(el('span', meta.cls, meta.label));
      } else {
        container.appendChild(el('span', 'chip', ''));
      }
    }
  }

  function renderOverChips() {
    if (!state.score) return;
    const { cycle, innings, over } = state.score;
    const overBalls = state.balls.filter(
      (b) => (b.cycle ?? 1) === cycle && b.innings === innings && b.over === over
    );
    $('this-over-num').textContent = `Over ${over + 1}`;
    renderChipStrip($('over-chips'), overBalls, true);
    renderChipStrip($('chat-last-6'), state.balls.slice(-6), false);
  }

  async function ensureInnings1Line(cycle) {
    if (!cycle || state.inn1FetchedForCycle === cycle) return;
    state.inn1FetchedForCycle = cycle;
    try {
      const res = await fetch(`/api/matches/${MATCH_ID}/scorecard?innings=1&cycle=${cycle}`);
      if (!res.ok) return;
      const data = await res.json();
      const team = data.battingTeam || TEAM_NAMES[1];
      state.inn1TotalLine = `${team} ${data.total.runs}/${data.total.wickets} (${data.total.overs})`;
      renderScoreboard();
    } catch {
      state.inn1FetchedForCycle = null;
    }
  }

  function renderScoreboard() {
    const s = state.score;
    if (!s) return;

    if (s.title) $('match-title').textContent = s.title;
    if (s.venue) $('match-venue').textContent = s.venue;
    if (s.format) $('match-format').textContent = `${s.format} - Simulated feed - no real match data`;
    if (s.toss) {
      $('toss-line').textContent = s.toss;
      $('toss-line').classList.remove('hidden');
    }

    const bandEl = $('match-band');
    if (bandEl) bandEl.dataset.battingTeam = String(s.innings || 1);
    $('innings-badge').textContent = `Inn ${s.innings}`;
    const ppEl = $('band-pp-chip');
    if (state.powerplayText) {
      ppEl.textContent = state.powerplayText;
      ppEl.classList.remove('hidden');
    }

    const lastResEl = $('last-result');
    if (s.lastResult) {
      lastResEl.textContent = `Last match: ${s.lastResult}`;
      lastResEl.classList.remove('hidden');
    } else {
      lastResEl.classList.add('hidden');
    }

    const battingName = s.battingTeam || TEAM_NAMES[s.innings] || 'Batting';
    const otherName = s.bowlingTeam || (s.innings === 1 ? TEAM_NAMES[2] : TEAM_NAMES[1]);
    $('batting-team-name').textContent = battingName;
    const scoreEl = $('score-runs-wkts');
    const scoreKey = `${s.runs}/${s.wickets}`;
    if (state.lastRunsWktsKey && state.lastRunsWktsKey !== scoreKey) {
      scoreEl.classList.remove('score-tick');
      void scoreEl.offsetWidth;
      scoreEl.classList.add('score-tick');
    }
    state.lastRunsWktsKey = scoreKey;
    scoreEl.textContent = scoreKey;
    $('score-overs').textContent = s.overs;
    $('score-rr').textContent = Number(s.runRate || 0).toFixed(2);

    // Compact sticky bar + Chat live strip
    $('compact-teams').textContent = `${battingName} vs ${otherName}`;
    $('compact-score').textContent = `${s.runs}/${s.wickets}`;
    $('compact-overs').textContent = s.overs;
    $('compact-rr').textContent = Number(s.runRate || 0).toFixed(2);
    $('chat-live-score').textContent = `${battingName} ${s.runs}/${s.wickets} (${s.overs} ov · RR ${Number(s.runRate || 0).toFixed(2)})`;

    // Other team line & chase status
    if (s.innings === 1) {
      $('other-team-line').textContent = `${otherName} yet to bat`;
      $('chase-status').classList.add('hidden');
    } else {
      ensureInnings1Line(s.cycle);
      $('other-team-line').textContent = state.inn1TotalLine || `${otherName} innings 1 complete`;
      const chaseEl = $('chase-status');
      if (s.chaseStatus) {
        let line = s.chaseStatus;
        if (s.target !== null && s.target !== undefined) {
          line = line.replace(new RegExp(`^${battingName}\\s+need`, 'i'), 'Need');
          line += ` - target ${s.target}`;
        }
        if (s.requiredRunRate !== null && s.requiredRunRate !== undefined) {
          line += ` - RRR ${Number(s.requiredRunRate).toFixed(2)}`;
        }
        chaseEl.textContent = line;
        chaseEl.classList.remove('hidden');
      } else {
        chaseEl.classList.add('hidden');
      }
    }

    // Middle zone: At the crease table
    $('crease-striker').textContent = s.striker ? `${s.striker.name}*` : '-';
    $('crease-striker-r').textContent = s.striker ? String(s.striker.runs) : '0';
    $('crease-striker-b').textContent = s.striker ? String(s.striker.balls) : '0';
    $('crease-nonstriker').textContent = s.nonStriker ? s.nonStriker.name : '-';
    $('crease-nonstriker-r').textContent = s.nonStriker ? String(s.nonStriker.runs) : '0';
    $('crease-nonstriker-b').textContent = s.nonStriker ? String(s.nonStriker.balls) : '0';
    const pRuns = s.partnership?.runs ?? 0;
    const pBalls = s.partnership?.balls ?? 0;
    $('crease-pship').textContent = `Partnership ${pRuns} (${pBalls})`;

    // Right zone: Bowler figures (overs-maidens-runs-wickets)
    if (s.bowler) {
      const maidens = state.bowlerMaidens.get(s.bowler.name) ?? 0;
      $('crease-bowler').textContent = s.bowler.name;
      $('crease-bowler-fig').textContent = `${s.bowler.overs}-${maidens}-${s.bowler.runs}-${s.bowler.wickets}`;
    }

    const legalInOver = (s.legalBalls || 0) % 6;
    const displayBalls = legalInOver === 0 && (s.legalBalls || 0) > 0 && state.balls.length > 0 ? 6 : legalInOver;
    $('over-progress').style.width = `${(displayBalls / 6) * 100}%`;

    renderOverChips();
  }

  function showMomentBanner(text, cls = 'banner-info') {
    const banner = $('event-banner');
    banner.textContent = text;
    banner.className = `event-banner ${cls}`;
    clearTimeout(state.bannerTimer);
    state.bannerTimer = setTimeout(() => banner.classList.add('hidden'), 4000);
  }

  function showEventBanner(ball) {
    if (ball.isWicket) {
      const outName = ball.dismissedBatsman || ball.batsman || 'Batter';
      const how = ball.dismissalText || `b ${ball.bowler}`;
      const batStats =
        state.score?.striker?.name === outName
          ? state.score.striker
          : state.score?.nonStriker?.name === outName
            ? state.score.nonStriker
            : null;
      const fig = batStats ? `, ${batStats.runs} (${batStats.balls})` : '';
      showMomentBanner(`WICKET - ${outName} ${how}${fig}`, 'banner-wicket');
      return;
    }
    if (ball.isLegal && ball.runs === 6) {
      showMomentBanner('SIX!', 'banner-six');
    } else if (ball.isLegal && ball.runs === 4) {
      showMomentBanner('FOUR!', 'banner-four');
    }
  }

  function checkMomentsFromScore(nextScore, prev) {
    if (!nextScore) return;
    const cycle = nextScore.cycle ?? 1;
    const inn = nextScore.innings ?? 1;

    for (const bat of [nextScore.striker, nextScore.nonStriker]) {
      if (!bat || !bat.name) continue;
      if (bat.runs >= 100) {
        const key = `${cycle}:${inn}:${bat.name}:100`;
        if (!state.announcedMilestones.has(key)) {
          state.announcedMilestones.add(key);
          const msg = `HUNDRED - ${bat.name} ${bat.runs} (${bat.balls})`;
          showMomentBanner(msg, 'banner-milestone');
          $('latest-ball-live').textContent = msg;
        }
      } else if (bat.runs >= 50) {
        const key = `${cycle}:${inn}:${bat.name}:50`;
        if (!state.announcedMilestones.has(key)) {
          state.announcedMilestones.add(key);
          const msg = `FIFTY - ${bat.name} ${bat.runs} (${bat.balls})`;
          showMomentBanner(msg, 'banner-milestone');
          $('latest-ball-live').textContent = msg;
        }
      }
    }

    const bowlerName = nextScore.bowler?.name || null;
    if (
      bowlerName &&
      state.lastBowlerSeen &&
      state.lastBowlerSeen !== bowlerName &&
      prev &&
      prev.innings === inn &&
      prev.cycle === cycle
    ) {
      const msg = `New bowler - ${bowlerName}`;
      showMomentBanner(msg, 'banner-info');
      $('latest-ball-live').textContent = msg;
    }
    if (bowlerName) state.lastBowlerSeen = bowlerName;
  }

  function applyServerScore(nextScore) {
    if (!nextScore) return;
    const prev = state.score;
    const changedPeriod =
      prev &&
      (prev.cycle !== nextScore.cycle ||
        prev.innings !== nextScore.innings ||
        prev.over !== nextScore.over);

    if (prev && prev.cycle !== (nextScore.cycle ?? 1)) {
      state.inn1TotalLine = null;
      state.inn1FetchedForCycle = null;
      state.bowlerMaidens.clear();
    }

    state.score = {
      cycle: nextScore.cycle ?? 1,
      innings: nextScore.innings ?? 1,
      over: nextScore.over ?? 0,
      runs: nextScore.runs ?? 0,
      wickets: nextScore.wickets ?? 0,
      overs: nextScore.overs ?? '0.0',
      runRate: nextScore.runRate ?? 0,
      legalBalls: nextScore.legalBalls ?? 0,
      title: nextScore.title ?? prev?.title ?? null,
      venue: nextScore.venue ?? prev?.venue ?? null,
      format: nextScore.format ?? prev?.format ?? null,
      toss: nextScore.toss ?? prev?.toss ?? null,
      battingTeam: nextScore.battingTeam ?? prev?.battingTeam ?? null,
      bowlingTeam: nextScore.bowlingTeam ?? prev?.bowlingTeam ?? null,
      striker: nextScore.striker !== undefined ? nextScore.striker : (prev?.striker ?? null),
      nonStriker: nextScore.nonStriker !== undefined ? nextScore.nonStriker : (prev?.nonStriker ?? null),
      bowler: nextScore.bowler !== undefined ? nextScore.bowler : (prev?.bowler ?? null),
      partnership: nextScore.partnership !== undefined ? nextScore.partnership : (prev?.partnership ?? null),
      lastResult: nextScore.lastResult !== undefined ? nextScore.lastResult : (prev?.lastResult ?? null),
      target:
        nextScore.innings === 1
          ? null
          : nextScore.target !== undefined
            ? nextScore.target
            : (prev?.target ?? null),
      requiredRunRate:
        nextScore.innings === 1
          ? null
          : nextScore.requiredRunRate !== undefined
            ? nextScore.requiredRunRate
            : (prev?.requiredRunRate ?? null),
      ballsRemaining:
        nextScore.innings === 1
          ? null
          : nextScore.ballsRemaining !== undefined
            ? nextScore.ballsRemaining
            : (prev?.ballsRemaining ?? null),
      chaseStatus:
        nextScore.innings === 1
          ? null
          : nextScore.chaseStatus !== undefined
            ? nextScore.chaseStatus
            : (prev?.chaseStatus ?? null),
    };

    renderScoreboard();
    checkMomentsFromScore(state.score, prev);
    if (state.token && changedPeriod) loadPredictionState();
  }

  function mapMatchToScore(match) {
    return {
      ...match.score,
      cycle: match.currentCycle ?? match.score.cycle ?? 1,
      innings: match.currentInnings ?? match.score.innings ?? 1,
      over: match.currentOver ?? match.score.over ?? 0,
      title: match.title,
      venue: match.venue,
      format: match.format,
      toss: match.toss,
      battingTeam: match.battingTeam,
      bowlingTeam: match.bowlingTeam,
      striker: match.striker,
      nonStriker: match.nonStriker,
      bowler: match.bowler,
      partnership: match.partnership,
      target: match.target,
      requiredRunRate: match.requiredRunRate,
      ballsRemaining: match.ballsRemaining,
      chaseStatus: match.chaseStatus,
      lastResult: match.lastResult,
    };
  }

  // Offline snapshot
  function saveSnapshot(matchesData, ballsData) {
    try {
      if (matchesData) localStorage.setItem('krikbuzz_saved_matches', JSON.stringify(matchesData));
      if (ballsData) localStorage.setItem('krikbuzz_saved_balls', JSON.stringify(ballsData));
      localStorage.setItem('krikbuzz_saved_at', new Date().toISOString());
    } catch {
      // Ignore storage error
    }
  }

  function loadSnapshot() {
    try {
      const m = localStorage.getItem('krikbuzz_saved_matches');
      const b = localStorage.getItem('krikbuzz_saved_balls');
      const at = localStorage.getItem('krikbuzz_saved_at');
      return {
        matchesData: m ? JSON.parse(m) : null,
        ballsData: b ? JSON.parse(b) : null,
        savedAt: at || null,
      };
    } catch {
      return { matchesData: null, ballsData: null, savedAt: null };
    }
  }

  function setOfflineMode(isOffline, savedAt = null) {
    state.offlineMode = isOffline;
    const banner = $('offline-banner');
    if (isOffline) {
      const timeLabel = savedAt
        ? new Date(savedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        : null;
      banner.textContent = timeLabel
        ? `Offline. Showing saved scores from ${timeLabel}`
        : 'Reconnecting...';
      banner.classList.remove('hidden');
      setStatus('Offline', 'status-offline', true);
    } else {
      banner.textContent = 'Reconnecting...';
      banner.classList.add('hidden');
    }

    const locked = Boolean(state.nextPred?.prediction) || state.nextPred?.available === false;
    $('pred-submit').disabled = isOffline || locked || !state.selectedBucket;
    document.querySelectorAll('.bucket-tile').forEach((t) => {
      t.disabled = isOffline || locked;
    });
    $('chat-input').disabled = isOffline;
    $('chat-submit').disabled = isOffline;
    $('ask-input').disabled = isOffline;
    $('ask-submit').disabled = isOffline;
  }

  async function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;

    const hadController = Boolean(navigator.serviceWorker.controller);
    let reloadedForSw = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloadedForSw) return;
      reloadedForSw = true;
      window.location.reload();
    });

    let version = 'v3';
    try {
      const res = await fetch('/version.json', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        if (data?.version) version = String(data.version);
      }
    } catch {
      // Use fallback version
    }

    navigator.serviceWorker
      .register(`/sw.js?v=${encodeURIComponent(version)}`)
      .then((reg) => {
        state.swRegistration = reg;
      })
      .catch(() => {});
  }

  // Client-only wicket alerts (while app is open in background)
  function loadWicketAlertPref() {
    try {
      state.wicketAlerts = localStorage.getItem('krikbuzz_wicket_alerts') === 'true';
    } catch {
      state.wicketAlerts = false;
    }
    syncWicketAlertUI();
  }

  function saveWicketAlertPref(enabled) {
    state.wicketAlerts = Boolean(enabled);
    try {
      localStorage.setItem('krikbuzz_wicket_alerts', String(state.wicketAlerts));
    } catch {
      // Ignore storage error
    }
    syncWicketAlertUI();
  }

  function syncWicketAlertUI(message = '') {
    const btn = $('wicket-alerts-toggle');
    const msgEl = $('wicket-alerts-msg');
    if (!btn || !msgEl) return;
    const supported = 'Notification' in window;
    btn.classList.toggle('hidden', !supported);
    btn.setAttribute('aria-checked', String(state.wicketAlerts));
    btn.textContent = `Alert me on wickets: ${state.wicketAlerts ? 'On' : 'Off'}`;
    if (message) {
      msgEl.textContent = message;
      msgEl.classList.remove('hidden');
    } else {
      msgEl.classList.add('hidden');
    }
  }

  async function toggleWicketAlerts() {
    if (!('Notification' in window)) {
      syncWicketAlertUI('Notifications are not supported in this browser.');
      return;
    }

    if (state.wicketAlerts) {
      saveWicketAlertPref(false);
      syncWicketAlertUI('Wicket alerts turned off.');
      return;
    }

    let perm = Notification.permission;
    if (perm === 'default') {
      try {
        perm = await Notification.requestPermission();
      } catch {
        perm = 'denied';
      }
    }

    if (perm !== 'granted') {
      saveWicketAlertPref(false);
      syncWicketAlertUI('Notifications are blocked. You can allow them in browser settings anytime.');
      return;
    }

    saveWicketAlertPref(true);
    syncWicketAlertUI('Alerts active while this tab stays open in the background.');
  }

  function maybeNotifyWicket(ball, score) {
    if (!state.wicketAlerts || !ball?.isWicket) return;
    if (!document.hidden && document.visibilityState !== 'hidden') return;
    if (!('Notification' in window) || Notification.permission !== 'granted') return;

    const outName = ball.dismissedBatsman || ball.batsman || 'Batter';
    const how = ball.dismissalText || `b ${ball.bowler}`;
    const scoreTxt = score ? `${score.runs}/${score.wickets}` : '';
    const title = scoreTxt ? `WICKET! ${outName} ${how} - ${scoreTxt}` : `WICKET! ${outName} ${how}`;
    const options = {
      body: 'Krikbuzz Live',
      tag: `wicket-${ball.seq}`,
      icon: '/icon.svg',
      silent: true,
    };

    try {
      if (typeof navigator.vibrate === 'function') {
        navigator.vibrate([120, 60, 120]);
      }
    } catch {
      // Ignore vibrate error
    }

    const showViaSw = (reg) => {
      if (reg && typeof reg.showNotification === 'function') {
        reg.showNotification(title, options).catch(() => {});
        return true;
      }
      return false;
    };

    if (showViaSw(state.swRegistration)) return;
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.ready
        .then((reg) => { showViaSw(reg); })
        .catch(() => {});
    }
  }

  async function fetchServerScore() {
    try {
      const res = await fetch('/api/matches');
      if (!res.ok) return;
      const data = await res.json();
      saveSnapshot(data, null);
      const match = (data.matches || []).find((m) => m.id === MATCH_ID);
      if (match && match.score) applyServerScore(mapMatchToScore(match));
    } catch {
      // Non-fatal
    }
  }

  // Scorecard (keyed in-place row updates — zero duplicate rows!)
  function renderTopPerformers(data) {
    clearTimeout(state.perfTimer);
    state.perfTimer = null;
    $('perf-loading').classList.add('hidden');
    $('perf-error').classList.add('hidden');

    if (!data || (!data.batting?.length && !data.bowling?.length)) {
      $('perf-grid').classList.add('hidden');
      $('perf-empty').classList.remove('hidden');
      return;
    }

    $('perf-empty').classList.add('hidden');
    $('perf-scope').textContent = data.battingTeam || `Innings ${data.innings}`;

    const bestBat = [...(data.batting || [])].sort((a, b) => b.runs - a.runs || a.balls - b.balls)[0];
    const bestBowl = [...(data.bowling || [])].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs)[0];

    if (bestBat) {
      $('perf-bat-avatar').textContent = initials(bestBat.name);
      $('perf-bat-name').textContent = bestBat.name;
      $('perf-bat-stat').textContent = `${bestBat.runs} (${bestBat.balls}b)`;
    }
    if (bestBowl) {
      $('perf-bowl-avatar').textContent = initials(bestBowl.name);
      $('perf-bowl-name').textContent = bestBowl.name;
      $('perf-bowl-stat').textContent = `${bestBowl.wickets}/${bestBowl.runs} (${bestBowl.overs})`;
    }
    $('perf-grid').classList.remove('hidden');
  }

  function updateBatterRowInPlace(tr, b, isStriker) {
    tr.className = isStriker ? 'is-striker' : '';
    const nameNode = tr.querySelector('.batter-name-txt');
    const dismNode = tr.querySelector('.dismissal-txt');
    if (nameNode) nameNode.textContent = isStriker ? `${b.name}*` : b.name;
    if (dismNode) {
      dismNode.textContent = b.dismissal;
      dismNode.className = `dismissal-txt${b.out ? '' : ' is-not-out'}`;
    }
    const nums = tr.querySelectorAll('td.num');
    if (nums.length >= 5) {
      nums[0].textContent = String(b.runs);
      nums[1].textContent = String(b.balls);
      nums[2].textContent = String(b.fours);
      nums[3].textContent = String(b.sixes);
      nums[4].textContent = Number(b.strikeRate || 0).toFixed(2);
    }
  }

  function createBatterRow(key, b, isStriker) {
    const tr = el('tr', isStriker ? 'is-striker' : '');
    tr.dataset.batter = key;
    const nameTd = el('td');
    const wrap = el('div', 'batter-cell');
    const nameSpan = el('span', 'batter-name-row batter-name-txt', isStriker ? `${b.name}*` : b.name);
    const dismSpan = el('span', `dismissal-txt${b.out ? '' : ' is-not-out'}`, b.dismissal);
    wrap.append(nameSpan, dismSpan);
    nameTd.appendChild(wrap);
    tr.append(
      nameTd,
      el('td', 'num tabular', b.runs),
      el('td', 'num tabular', b.balls),
      el('td', 'num tabular', b.fours),
      el('td', 'num tabular', b.sixes),
      el('td', 'num tabular', Number(b.strikeRate || 0).toFixed(2))
    );
    return tr;
  }

  function renderScorecard(data) {
    $('sc-loading').classList.add('hidden');
    $('sc-error').classList.add('hidden');

    $('sc-inn-1').setAttribute('aria-pressed', String(data.innings === 1));
    $('sc-inn-2').setAttribute('aria-pressed', String(data.innings === 2));
    $('sc-inn-1').textContent = TEAM_NAMES[1];
    $('sc-inn-2').textContent = TEAM_NAMES[2];
    $('sc-batting-caption').textContent = data.battingTeam ? `Batting - ${data.battingTeam}` : 'Batting';
    $('sc-bowling-caption').textContent = data.bowlingTeam ? `Bowling - ${data.bowlingTeam}` : 'Bowling';

    // Cache maidens for current innings bowler display
    if (
      state.score &&
      data.innings === state.score.innings &&
      data.cycle === state.score.cycle &&
      Array.isArray(data.bowling)
    ) {
      for (const bw of data.bowling) {
        state.bowlerMaidens.set(bw.name, bw.maidens ?? 0);
      }
      renderScoreboard();
    }

    if (!data.batting || data.batting.length === 0) {
      $('sc-content').classList.add('hidden');
      $('sc-empty').classList.remove('hidden');
      return;
    }

    $('sc-empty').classList.add('hidden');
    $('sc-content').classList.remove('hidden');

    const lastBall = data.currentOver?.length ? data.currentOver[data.currentOver.length - 1] : null;
    const isCurrentInnings =
      state.score &&
      data.innings === state.score.innings &&
      data.cycle === state.score.cycle;
    const strikerName =
      !data.complete
        ? (isCurrentInnings && state.score.striker?.name) || lastBall?.batsman || null
        : null;

    // Deduplicate & reconcile batting rows in place keyed by trimmed batter name
    const batBody = $('sc-batting-body');
    const existingBat = new Map();
    for (const row of [...batBody.children]) {
      const k = row.dataset.batter;
      if (!k || existingBat.has(k)) row.remove();
      else existingBat.set(k, row);
    }

    const seenBat = new Set();
    const dedupedBat = [];
    for (const b of data.batting) {
      const key = String(b.name || '').trim();
      if (!key || seenBat.has(key)) continue;
      seenBat.add(key);
      dedupedBat.push({ key, data: b });
    }

    dedupedBat.forEach(({ key, data: b }, idx) => {
      const isStriker = key === strikerName && !b.out;
      let tr = existingBat.get(key);
      if (tr) {
        updateBatterRowInPlace(tr, b, isStriker);
        existingBat.delete(key);
      } else {
        tr = createBatterRow(key, b, isStriker);
      }
      if (batBody.children[idx] !== tr) {
        batBody.insertBefore(tr, batBody.children[idx] || null);
      }
    });
    for (const stale of existingBat.values()) stale.remove();

    // Yet to bat line (from server additive field)
    const ytbEl = $('sc-yet-to-bat');
    if (Array.isArray(data.yetToBat) && data.yetToBat.length > 0) {
      ytbEl.textContent = `Yet to bat: ${data.yetToBat.join(', ')}`;
      ytbEl.classList.remove('hidden');
    } else {
      ytbEl.classList.add('hidden');
    }

    $('sc-extras').textContent = `${data.extras.total} (Wd ${data.extras.wides}, Nb ${data.extras.noBalls})`;
    $('sc-total').textContent = `${data.total.runs}/${data.total.wickets} (${data.total.overs} ov, RR ${Number(data.total.runRate || 0).toFixed(2)})`;

    // Reconcile bowling rows in place keyed by trimmed bowler name
    const bowlBody = $('sc-bowling-body');
    const existingBowl = new Map();
    for (const row of [...bowlBody.children]) {
      const k = row.dataset.bowler;
      if (!k || existingBowl.has(k)) row.remove();
      else existingBowl.set(k, row);
    }

    const seenBowl = new Set();
    const dedupedBowl = [];
    for (const bw of data.bowling || []) {
      const key = String(bw.name || '').trim();
      if (!key || seenBowl.has(key)) continue;
      seenBowl.add(key);
      dedupedBowl.push({ key, data: bw });
    }

    dedupedBowl.forEach(({ key, data: bw }, idx) => {
      let tr = existingBowl.get(key);
      if (tr) {
        tr.children[0].textContent = bw.name;
        tr.children[1].textContent = bw.overs;
        tr.children[2].textContent = String(bw.runs);
        tr.children[3].textContent = String(bw.wickets);
        tr.children[4].textContent = Number(bw.economy || 0).toFixed(2);
        existingBowl.delete(key);
      } else {
        tr = el('tr');
        tr.dataset.bowler = key;
        tr.append(
          el('td', '', bw.name),
          el('td', 'num tabular', bw.overs),
          el('td', 'num tabular', bw.runs),
          el('td', 'num tabular', bw.wickets),
          el('td', 'num tabular', Number(bw.economy || 0).toFixed(2))
        );
      }
      if (bowlBody.children[idx] !== tr) {
        bowlBody.insertBefore(tr, bowlBody.children[idx] || null);
      }
    });
    for (const stale of existingBowl.values()) stale.remove();

    if (data.fallOfWickets && data.fallOfWickets.length > 0) {
      $('sc-fow-wrap').classList.remove('hidden');
      $('sc-fow').textContent = data.fallOfWickets
        .map((f) => `${f.wicket}-${f.runs} (${f.batsman}, ${f.over})`)
        .join(' · ');
    } else {
      $('sc-fow-wrap').classList.add('hidden');
    }
  }

  async function loadScorecard({ innings = null, cycle = null, silent = false } = {}) {
    const reqId = ++state.scRequestId;
    const hasContent = !$('sc-content').classList.contains('hidden');
    if (!silent && !hasContent) {
      $('sc-loading').classList.remove('hidden');
      $('sc-error').classList.add('hidden');
    } else if (!silent) {
      $('sc-error').classList.add('hidden');
    }

    if (!$('perf-loading').classList.contains('hidden') && !state.perfTimer) {
      state.perfTimer = setTimeout(() => {
        state.perfTimer = null;
        if (!$('perf-loading').classList.contains('hidden')) {
          $('perf-loading').classList.add('hidden');
          $('perf-error').classList.remove('hidden');
        }
      }, 5000);
    }

    const qs = new URLSearchParams();
    if (innings) qs.set('innings', String(innings));
    if (cycle) qs.set('cycle', String(cycle));
    const url = `/api/matches/${MATCH_ID}/scorecard${qs.toString() ? `?${qs}` : ''}`;

    try {
      state.lastScFetch = Date.now();
      const res = await fetch(url);
      if (!res.ok) throw new Error('Failed');
      const data = await res.json();
      if (reqId !== state.scRequestId) return;
      renderTopPerformers(data);
      renderScorecard(data);
    } catch {
      if (reqId !== state.scRequestId) return;
      clearTimeout(state.perfTimer);
      state.perfTimer = null;
      if (!$('perf-loading').classList.contains('hidden')) {
        $('perf-loading').classList.add('hidden');
        $('perf-error').classList.remove('hidden');
      }
      if (!silent) {
        $('sc-loading').classList.add('hidden');
        if (!hasContent) $('sc-content').classList.add('hidden');
        $('sc-error').classList.remove('hidden');
      }
    }
  }

  function scheduleScorecardRefresh() {
    const elapsed = Date.now() - state.lastScFetch;
    const wait = Math.max(0, 2000 - elapsed);
    if (state.scTimer) return;
    state.scTimer = setTimeout(() => {
      state.scTimer = null;
      loadScorecard({ innings: state.scInnings, silent: true });
    }, wait);
  }

  // Analysis view (inline SVG charts computed from SQL, never AI)
  function svgEl(tag, attrs = {}, text = null) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    if (text !== null) node.textContent = String(text);
    return node;
  }

  function teamColorVar(innings) {
    return innings === 2 ? 'var(--team-b)' : 'var(--team-a)';
  }

  function renderOversChart(data) {
    const svg = $('an-overs-svg');
    const tbody = $('an-overs-tbody');
    svg.textContent = '';
    tbody.textContent = '';

    const overs = data.overs || [];
    const maxRuns = Math.max(12, ...overs.map((o) => o.runs));
    const padL = 36;
    const padR = 14;
    const padT = 22;
    const padB = 28;
    const plotW = 600 - padL - padR;
    const plotH = 220 - padT - padB;
    const barCount = Math.max(overs.length, 6);
    const step = plotW / barCount;
    const barW = Math.max(8, Math.min(28, step * 0.68));
    const fill = teamColorVar(data.innings);

    for (const frac of [0, 0.5, 1]) {
      const y = padT + plotH * (1 - frac);
      svg.appendChild(svgEl('line', { x1: padL, y1: y, x2: 600 - padR, y2: y, stroke: 'var(--border)', 'stroke-width': 1 }));
      svg.appendChild(svgEl('text', { x: padL - 6, y: y + 4, 'text-anchor': 'end', fill: 'var(--muted)', 'font-size': 12 }, Math.round(maxRuns * frac)));
    }

    overs.forEach((ov, idx) => {
      const h = (ov.runs / maxRuns) * plotH;
      const x = padL + idx * step + (step - barW) / 2;
      const y = padT + plotH - h;
      svg.appendChild(svgEl('rect', {
        x, y, width: barW, height: Math.max(2, h), rx: 3,
        fill: ov.inProgress ? 'var(--surface-2)' : fill,
        stroke: ov.inProgress ? fill : 'none',
        'stroke-width': ov.inProgress ? 2 : 0,
        'stroke-dasharray': ov.inProgress ? '4 2' : 'none',
      }));
      if (ov.wickets > 0) {
        svg.appendChild(svgEl('circle', { cx: x + barW / 2, cy: Math.max(10, y - 7), r: 4, fill: 'var(--wicket)' }));
      }
      svg.appendChild(svgEl('text', { x: x + barW / 2, y: 220 - 8, 'text-anchor': 'middle', fill: 'var(--muted)', 'font-size': 12 }, ov.over));

      const tr = el('tr');
      tr.append(
        el('td', 'tabular', `${ov.over}${ov.inProgress ? '*' : ''}`),
        el('td', 'num tabular', ov.runs),
        el('td', 'num tabular', ov.wickets),
        el('td', 'num tabular', ov.legalBalls),
        el('td', '', ov.bowler || '-')
      );
      tbody.appendChild(tr);
    });

    const maxOv = overs.reduce((best, o) => (o.runs > (best?.runs ?? -1) ? o : best), null);
    const capText = maxOv
      ? `${data.battingTeam}: highest over was Over ${maxOv.over} with ${maxOv.runs} runs. Red dots mark wickets; dashed bar is in progress.`
      : 'No completed overs yet.';
    $('an-overs-cap').textContent = capText;
    svg.setAttribute('aria-label', capText);
  }

  function renderWormChart(data) {
    const svg = $('an-worm-svg');
    const legend = $('an-worm-legend');
    const tbody = $('an-worm-tbody');
    svg.textContent = '';
    legend.textContent = '';
    tbody.textContent = '';

    const sel = data.worm?.selected || [];
    const oth = data.worm?.other || [];
    const maxRuns = Math.max(
      20,
      data.target || 0,
      ...sel.map((p) => p.cumulativeRuns),
      ...oth.map((p) => p.cumulativeRuns)
    );
    const maxBalls = Math.max(36, 120, ...sel.map((p) => p.legalBall), ...oth.map((p) => p.legalBall));
    const padL = 38;
    const padR = 14;
    const padT = 18;
    const padB = 28;
    const plotW = 600 - padL - padR;
    const plotH = 230 - padT - padB;
    const xOf = (b) => padL + (b / maxBalls) * plotW;
    const yOf = (r) => padT + plotH - (r / maxRuns) * plotH;

    for (const frac of [0, 0.5, 1]) {
      const y = padT + plotH * (1 - frac);
      svg.appendChild(svgEl('line', { x1: padL, y1: y, x2: 600 - padR, y2: y, stroke: 'var(--border)', 'stroke-width': 1 }));
      svg.appendChild(svgEl('text', { x: padL - 6, y: y + 4, 'text-anchor': 'end', fill: 'var(--muted)', 'font-size': 12 }, Math.round(maxRuns * frac)));
    }
    for (const ov of [0, 5, 10, 15, 20]) {
      const x = xOf(ov * 6);
      svg.appendChild(svgEl('text', { x, y: 230 - 8, 'text-anchor': 'middle', fill: 'var(--muted)', 'font-size': 12 }, `${ov} ov`));
    }

    if (data.innings === 2 && data.target) {
      const ty = yOf(data.target);
      svg.appendChild(svgEl('line', { x1: padL, y1: ty, x2: 600 - padR, y2: ty, stroke: 'var(--muted)', 'stroke-dasharray': '5 4', 'stroke-width': 1.5 }));
      svg.appendChild(svgEl('text', { x: 600 - padR, y: Math.max(12, ty - 4), 'text-anchor': 'end', fill: 'var(--muted)', 'font-size': 10 }, `Target ${data.target}`));
    }

    const drawLine = (pts, color, dashed) => {
      if (pts.length < 2) return;
      const d = pts.map((p) => `${xOf(p.legalBall).toFixed(1)},${yOf(p.cumulativeRuns).toFixed(1)}`).join(' ');
      svg.appendChild(svgEl('polyline', {
        points: d,
        fill: 'none',
        stroke: color,
        'stroke-width': 2.5,
        'stroke-dasharray': dashed ? '6 4' : 'none',
      }));
      for (const p of pts) {
        if (p.wicket) {
          svg.appendChild(svgEl('circle', { cx: xOf(p.legalBall), cy: yOf(p.cumulativeRuns), r: 3.5, fill: 'var(--wicket)' }));
        }
      }
    };

    const selColor = teamColorVar(data.innings);
    const othColor = teamColorVar(data.innings === 2 ? 1 : 2);
    if (oth.length > 1) drawLine(oth, othColor, true);
    drawLine(sel, selColor, false);

    const addLegend = (label, color, dashed) => {
      const item = el('span', 'legend-item');
      const sw = el('span', `legend-swatch${dashed ? ' is-dashed' : ''}`);
      if (dashed) sw.style.borderTopColor = color;
      else sw.style.background = color;
      item.append(sw, document.createTextNode(label));
      legend.appendChild(item);
    };
    addLegend(`${data.battingTeam || 'Selected'} (solid)`, selColor, false);
    if (oth.length > 1) addLegend(`${data.otherTeam || 'Other'} (dashed)`, othColor, true);

    const sampleOvers = Math.max(1, Math.ceil(Math.max(sel.at(-1)?.legalBall || 0, oth.at(-1)?.legalBall || 0) / 6));
    for (let ov = 1; ov <= sampleOvers; ov += 1) {
      const targetBall = ov * 6;
      const sPt = [...sel].reverse().find((p) => p.legalBall <= targetBall);
      const oPt = [...oth].reverse().find((p) => p.legalBall <= targetBall);
      const tr = el('tr');
      tr.append(
        el('td', 'tabular', ov),
        el('td', 'num tabular', sPt ? sPt.cumulativeRuns : '-'),
        el('td', 'num tabular', oPt && oth.length > 1 ? oPt.cumulativeRuns : '-')
      );
      tbody.appendChild(tr);
    }

    const cap = `${data.battingTeam} reached ${data.total.runs}/${data.total.wickets} in ${data.total.overs} overs.`;
    $('an-worm-cap').textContent = cap;
    svg.setAttribute('aria-label', cap);
  }

  function renderRatesChart(data) {
    const svg = $('an-rates-svg');
    const legend = $('an-rates-legend');
    const tbody = $('an-rates-tbody');
    svg.textContent = '';
    legend.textContent = '';
    tbody.textContent = '';

    const rates = data.rates || [];
    const maxRate = Math.max(
      10,
      ...rates.map((r) => Math.max(r.runRate || 0, r.requiredRunRate || 0))
    );
    const maxOv = Math.max(rates.length, 6);
    const padL = 36;
    const padR = 14;
    const padT = 18;
    const padB = 28;
    const plotW = 600 - padL - padR;
    const plotH = 210 - padT - padB;
    const xOf = (ov) => padL + ((ov - 1) / Math.max(1, maxOv - 1)) * plotW;
    const yOf = (val) => padT + plotH - (val / maxRate) * plotH;

    for (const frac of [0, 0.5, 1]) {
      const y = padT + plotH * (1 - frac);
      svg.appendChild(svgEl('line', { x1: padL, y1: y, x2: 600 - padR, y2: y, stroke: 'var(--border)', 'stroke-width': 1 }));
      svg.appendChild(svgEl('text', { x: padL - 6, y: y + 4, 'text-anchor': 'end', fill: 'var(--muted)', 'font-size': 11 }, (maxRate * frac).toFixed(0)));
    }
    for (const r of rates) {
      svg.appendChild(svgEl('text', { x: xOf(r.over), y: 210 - 10, 'text-anchor': 'middle', fill: 'var(--muted)', 'font-size': 10 }, r.over));
      const tr = el('tr');
      tr.append(
        el('td', 'tabular', r.over),
        el('td', 'num tabular', Number(r.runRate || 0).toFixed(2)),
        el('td', 'num tabular', r.requiredRunRate === null ? '-' : Number(r.requiredRunRate).toFixed(2))
      );
      tbody.appendChild(tr);
    }

    const color = teamColorVar(data.innings);
    if (rates.length >= 1) {
      const crrPts = rates.map((r) => `${xOf(r.over).toFixed(1)},${yOf(r.runRate || 0).toFixed(1)}`).join(' ');
      if (rates.length > 1) {
        svg.appendChild(svgEl('polyline', { points: crrPts, fill: 'none', stroke: color, 'stroke-width': 2.5 }));
      }
      for (const r of rates) {
        svg.appendChild(svgEl('circle', { cx: xOf(r.over), cy: yOf(r.runRate || 0), r: 3, fill: color }));
      }
      const rrrList = rates.filter((r) => r.requiredRunRate !== null);
      if (rrrList.length > 1) {
        const rrrPts = rrrList.map((r) => `${xOf(r.over).toFixed(1)},${yOf(r.requiredRunRate).toFixed(1)}`).join(' ');
        svg.appendChild(svgEl('polyline', {
          points: rrrPts, fill: 'none', stroke: 'var(--muted)', 'stroke-width': 2, 'stroke-dasharray': '5 4',
        }));
      }
    }

    const addLegend = (label, c, dashed) => {
      const item = el('span', 'legend-item');
      const sw = el('span', `legend-swatch${dashed ? ' is-dashed' : ''}`);
      if (dashed) sw.style.borderTopColor = c;
      else sw.style.background = c;
      item.append(sw, document.createTextNode(label));
      legend.appendChild(item);
    };
    addLegend('Current RR (solid)', color, false);
    if (data.innings === 2 && data.target) addLegend('Required RR (dashed)', 'var(--muted)', true);

    const lastR = rates.at(-1);
    const cap = lastR
      ? `Current run rate ${Number(lastR.runRate).toFixed(2)}${lastR.requiredRunRate !== null ? `, required run rate ${Number(lastR.requiredRunRate).toFixed(2)}` : ''}.`
      : 'Run rate chart starts after the first over.';
    $('an-rates-cap').textContent = cap;
    svg.setAttribute('aria-label', cap);
  }

  function renderPartnershipsChart(data) {
    const list = $('an-part-list');
    const tbody = $('an-part-tbody');
    list.textContent = '';
    tbody.textContent = '';

    const parts = data.partnerships || [];
    const maxRuns = Math.max(10, ...parts.map((p) => p.runs));
    const fill = teamColorVar(data.innings);

    for (const p of parts) {
      const names = (p.batters || []).filter(Boolean).join(' & ');
      const row = el('div', 'part-row');
      const meta = el('div', 'part-meta tabular');
      meta.append(
        el('span', '', `${p.wicket ? `Wkt ${p.wicket}: ` : 'Unbroken: '}${names}`),
        el('strong', '', `${p.runs} (${p.balls})`)
      );
      const track = el('div', 'part-track');
      const bar = el('div', 'part-fill');
      bar.style.width = `${Math.max(2, (p.runs / maxRuns) * 100)}%`;
      bar.style.background = fill;
      track.appendChild(bar);
      row.append(meta, track);
      list.appendChild(row);

      const tr = el('tr');
      tr.append(
        el('td', 'tabular', p.wicket ?? 'Unbroken'),
        el('td', '', names),
        el('td', 'num tabular', p.runs),
        el('td', 'num tabular', p.balls)
      );
      tbody.appendChild(tr);
    }

    const best = parts.reduce((b, p) => (p.runs > (b?.runs ?? -1) ? p : b), null);
    const pCap = best
      ? `Highest stand: ${(best.batters || []).join(' & ')} (${best.runs} off ${best.balls}). Extras count once in the active stand.`
      : 'No partnerships yet.';
    $('an-part-cap').textContent = pCap;
    list.setAttribute('aria-label', pCap);
  }

  function renderAnalysis(data) {
    $('an-loading').classList.add('hidden');
    $('an-error').classList.add('hidden');
    $('an-inn-1').setAttribute('aria-pressed', String(data.innings === 1));
    $('an-inn-2').setAttribute('aria-pressed', String(data.innings === 2));

    const pp = data.powerplay;
    if (pp) {
      const ppLabel = `Powerplay ${pp.runs}/${pp.wickets}${pp.complete ? '' : ' (live)'}`;
      $('an-powerplay-chip').textContent = ppLabel;
      $('an-powerplay-chip').classList.remove('hidden');
      if (!state.score || (data.innings === state.score.innings && data.cycle === state.score.cycle)) {
        state.powerplayText = ppLabel;
        $('band-pp-chip').textContent = ppLabel;
        $('band-pp-chip').classList.remove('hidden');
      }
    }

    if (!data.overs || data.overs.length === 0) {
      $('an-content').classList.add('hidden');
      $('an-empty').classList.remove('hidden');
      return;
    }

    $('an-empty').classList.add('hidden');
    $('an-content').classList.remove('hidden');
    renderOversChart(data);
    renderWormChart(data);
    renderRatesChart(data);
    renderPartnershipsChart(data);
  }

  async function loadAnalysis({ innings = null, silent = false } = {}) {
    const reqId = ++state.anRequestId;
    const hasContent = !$('an-content').classList.contains('hidden');
    if (!silent && !hasContent) {
      $('an-loading').classList.remove('hidden');
      $('an-error').classList.add('hidden');
    } else if (!silent) {
      $('an-error').classList.add('hidden');
    }

    const qs = new URLSearchParams();
    if (innings) qs.set('innings', String(innings));
    const url = `/api/matches/${MATCH_ID}/analysis${qs.toString() ? `?${qs}` : ''}`;

    try {
      state.lastAnFetch = Date.now();
      const res = await fetch(url);
      if (!res.ok) throw new Error('Failed');
      const data = await res.json();
      if (reqId !== state.anRequestId) return;
      renderAnalysis(data);
    } catch {
      if (reqId !== state.anRequestId) return;
      if (!silent) {
        $('an-loading').classList.add('hidden');
        if (!hasContent) $('an-content').classList.add('hidden');
        $('an-error').classList.remove('hidden');
      }
    }
  }

  function scheduleAnalysisRefresh() {
    const elapsed = Date.now() - state.lastAnFetch;
    const wait = Math.max(0, 2000 - elapsed);
    if (state.anTimer) return;
    state.anTimer = setTimeout(() => {
      state.anTimer = null;
      if (state.activeView === 'analysis') {
        loadAnalysis({ innings: state.anInnings, silent: true });
      }
    }, wait);
  }

  // Previous innings summary
  function renderSummary(summary) {
    if (!summary || !Array.isArray(summary.highlights) || summary.highlights.length === 0) {
      return;
    }
    const teamName = TEAM_NAMES[summary.innings] || `Innings ${summary.innings}`;
    $('summary-scope').textContent = teamName;
    const list = $('summary-list');
    list.textContent = '';
    for (const h of summary.highlights.slice(0, 3)) {
      list.appendChild(el('li', '', h));
    }
    $('summary-card').classList.remove('hidden');
  }

  async function loadLatestSummary() {
    try {
      const res = await fetch(`/api/matches/${MATCH_ID}/summaries?limit=1`);
      if (!res.ok) return;
      const data = await res.json();
      if (data.summaries && data.summaries.length > 0) {
        renderSummary(data.summaries[0]);
      }
    } catch {
      // Non-fatal
    }
  }

  // Live commentary feed with over dividers + Jump to latest
  function matchesFilter(node, filter) {
    if (filter === 'all') return true;
    if (node.dataset.divider === 'true') return filter === 'all';
    return node.dataset.event === filter;
  }

  function applyCommentaryFilter(filter) {
    state.commentaryFilter = filter;
    document.querySelectorAll('.filter-chip').forEach((chip) => {
      chip.setAttribute('aria-pressed', String(chip.dataset.filter === filter));
    });
    document.querySelectorAll('#ball-feed > li').forEach((node) => {
      node.classList.toggle('hidden', !matchesFilter(node, filter));
    });
  }

  function computeOverSummaryText(cycle, innings, over) {
    const overBalls = state.balls.filter(
      (b) => (b.cycle ?? 1) === cycle && b.innings === innings && b.over === over
    );
    if (overBalls.length === 0) return null;
    const runs = overBalls.reduce((sum, b) => sum + Number(b.runs || 0) + Number(b.extras || 0), 0);
    const wickets = overBalls.filter((b) => b.isWicket).length;
    const bowlerName = overBalls[overBalls.length - 1].bowler;
    const bowlerWkts = overBalls.filter(
      (b) => b.isWicket && !/^run\s+out\b/i.test(String(b.dismissalText || ''))
    ).length;
    const legalInOver = overBalls.filter((b) => b.isLegal).length;
    const maidens = legalInOver >= 6 && runs === 0 ? 1 : 0;
    const ovStr = `${Math.floor(legalInOver / 6)}${legalInOver % 6 ? `.${legalInOver % 6}` : ''}`;
    return `End of over ${over + 1} - ${runs} run${runs === 1 ? '' : 's'} - ${wickets} wicket${wickets === 1 ? '' : 's'} - ${bowlerName} ${ovStr}-${maidens}-${runs}-${bowlerWkts}`;
  }

  function maybeInsertOverDivider(feed, ball, beforeNode) {
    if (!ball.isLegal || ball.ball !== 6) return;
    const key = `${ball.cycle ?? 1}:${ball.innings}:${ball.over}`;
    if (feed.querySelector(`[data-over-end="${key}"]`)) return;
    const summaryText = computeOverSummaryText(ball.cycle ?? 1, ball.innings, ball.over);
    if (!summaryText) return;
    const divider = el('li', 'over-divider tabular', summaryText);
    divider.dataset.overEnd = key;
    divider.dataset.divider = 'true';
    if (!matchesFilter(divider, state.commentaryFilter)) {
      divider.classList.add('hidden');
    }
    feed.insertBefore(divider, beforeNode);
  }

  function createBallNode(ball) {
    let evCls = '';
    if (ball.isWicket) evCls = ' ev-wicket';
    else if (!ball.isLegal) evCls = ' ev-extra';
    else if (ball.runs === 6) evCls = ' ev-six';
    else if (ball.runs === 4) evCls = ' ev-four';

    const li = el('li', `ball-card${evCls}`);
    li.dataset.seq = String(ball.seq);
    li.dataset.event = ball.isWicket
      ? 'wickets'
      : ball.isLegal && ball.runs === 4
        ? 'fours'
        : ball.isLegal && ball.runs === 6
          ? 'sixes'
          : 'other';
    if (!matchesFilter(li, state.commentaryFilter)) {
      li.classList.add('hidden');
    }

    const top = el('div', 'ball-top');
    const meta = el('div', 'ball-meta');
    meta.appendChild(el('span', 'over-badge tabular', `${ball.over}.${ball.ball}`));
    if (!ball.isLegal) {
      meta.appendChild(el('span', 'extra-tag', ball.runs === 0 ? 'Wd' : 'Nb'));
    }
    meta.appendChild(el('span', 'ball-outcome', `${ball.bowler} to ${ball.batsman}`));
    meta.appendChild(el('span', 'latest-tag hidden', 'Latest'));

    const totalExtra = Number(ball.runs || 0) + Number(ball.extras || 0);
    const runLabel = ball.isWicket
      ? 'WICKET'
      : !ball.isLegal
        ? ball.runs === 0
          ? (totalExtra === 1 ? 'Wd · 1 extra' : `Wd + ${totalExtra}`)
          : `Nb + ${totalExtra}`
        : `${ball.runs} run${ball.runs === 1 ? '' : 's'}`;
    const badgeCls = !ball.isLegal ? 'runs-badge badge-extra tabular' : 'runs-badge tabular';
    top.append(meta, el('span', badgeCls, runLabel));

    const comm = el('p', 'ball-commentary', ball.commentary || 'Commentary coming up...');
    li.append(top, comm);
    return li;
  }

  function updateCommentaryInDom(seq, text) {
    const ball = state.balls.find((b) => Number(b.seq) === seq);
    if (ball) ball.commentary = text;
    const node = document.querySelector(`#ball-feed [data-seq="${seq}"] .ball-commentary`);
    if (node) {
      node.textContent = text;
      state.pendingCommentary.delete(seq);
      return true;
    }
    return false;
  }

  function appendBallIncremental(ball, isLive = true) {
    const seq = Number(ball?.seq);
    if (!Number.isInteger(seq)) return;
    const normalized = { ...ball, seq };

    const feed = $('ball-feed');
    const existingEl = feed.querySelector(`[data-seq="${seq}"]`);
    if (state.seenSeqs.has(seq) || existingEl) {
      state.seenSeqs.add(seq);
      if (normalized.commentary) updateCommentaryInDom(seq, normalized.commentary);
      return;
    }

    state.seenSeqs.add(seq);
    if (seq > state.lastSeq) state.lastSeq = seq;

    if (!normalized.commentary && state.pendingCommentary.has(seq)) {
      normalized.commentary = state.pendingCommentary.get(seq);
      state.pendingCommentary.delete(seq);
    }

    const prevBall = state.balls.length > 0 ? state.balls[state.balls.length - 1] : null;
    state.balls.push(normalized);
    if (state.balls.length > MAX_DOM_BALLS) state.balls.shift();

    $('balls-empty').classList.add('hidden');
    $('feed-error').classList.add('hidden');
    const prevLatest = feed.querySelector('.latest-tag:not(.hidden)');
    if (prevLatest) prevLatest.classList.add('hidden');

    const node = createBallNode(normalized);
    node.querySelector('.latest-tag')?.classList.remove('hidden');
    feed.prepend(node);
    maybeInsertOverDivider(feed, normalized, node);

    while (feed.querySelectorAll('[data-seq]').length > MAX_DOM_BALLS) {
      feed.removeChild(feed.lastElementChild);
    }

    renderOverChips();

    if (isLive) {
      showEventBanner(normalized);
      $('latest-ball-live').textContent =
        `Over ${normalized.over}.${normalized.ball}, ${normalized.bowler} to ${normalized.batsman}, ${normalized.runs + normalized.extras} runs${normalized.isWicket ? ', wicket' : ''}.`;
    }

    if (
      state.token &&
      prevBall &&
      (normalized.cycle !== prevBall.cycle || normalized.innings !== prevBall.innings || normalized.over !== prevBall.over)
    ) {
      loadPredictionState();
    }
  }

  // Instant first paint from localStorage snapshot with "Updating..." label
  function paintCachedSnapshotFirst() {
    const snap = loadSnapshot();
    if (!snap.matchesData && !snap.ballsData) return;
    const match = (snap.matchesData?.matches || []).find((m) => m.id === MATCH_ID);
    if (match && match.score) applyServerScore(mapMatchToScore(match));
    if (snap.ballsData?.balls?.length) {
      for (const ball of snap.ballsData.balls) appendBallIncremental(ball, false);
    }
    $('match-loading').classList.add('hidden');
    $('feed-loading').classList.add('hidden');
    $('scoreboard-box').classList.remove('hidden');
    $('updating-pill').classList.remove('hidden');
  }

  async function shareMatchScore() {
    const s = state.score;
    const battingName = s?.battingTeam || 'Krikbuzz Live';
    const baseText = s
      ? `${battingName} ${s.runs}/${s.wickets} (${s.overs})${s.chaseStatus ? ` - ${s.chaseStatus}` : ''} (simulated), Krikbuzz Live`
      : 'Krikbuzz Live - simulated live cricket scores';
    const url = window.location.href;
    const shareText = `${baseText} ${url}`;

    if (typeof navigator.share === 'function') {
      try {
        await navigator.share({ title: 'Krikbuzz Live', text: baseText, url });
        return;
      } catch (err) {
        if (err?.name === 'AbortError') return;
      }
    }

    try {
      await navigator.clipboard.writeText(shareText);
      showToast('Score copied to clipboard.');
    } catch {
      showToast('Could not copy score right now.', true);
    }
  }

  async function loadInitialMatch() {
    const hadCached = !$('scoreboard-box').classList.contains('hidden');
    if (!hadCached) {
      $('match-loading').classList.remove('hidden');
      $('feed-loading').classList.remove('hidden');
    }
    $('match-error').classList.add('hidden');
    $('feed-error').classList.add('hidden');

    try {
      const [matchesRes, ballsRes] = await Promise.all([
        fetch('/api/matches'),
        fetch(`/api/matches/${MATCH_ID}/balls?last=100`),
      ]);
      if (!matchesRes.ok || !ballsRes.ok) throw new Error('Load failed');

      const [matchesData, ballsData] = await Promise.all([matchesRes.json(), ballsRes.json()]);
      saveSnapshot(matchesData, ballsData);
      const match = (matchesData.matches || []).find((m) => m.id === MATCH_ID);
      if (match && match.score) applyServerScore(mapMatchToScore(match));

      $('updating-pill').classList.add('hidden');
      $('match-loading').classList.add('hidden');
      $('feed-loading').classList.add('hidden');
      $('scoreboard-box').classList.remove('hidden');

      if (!ballsData.balls || ballsData.balls.length === 0) {
        $('balls-empty').classList.remove('hidden');
      } else {
        for (const ball of ballsData.balls) appendBallIncremental(ball, false);
      }

      renderScoreboard();
      setOfflineMode(false);
      connectWebSocket();
    } catch {
      const snap = loadSnapshot();
      $('match-loading').classList.add('hidden');
      $('feed-loading').classList.add('hidden');

      if (snap.matchesData || snap.ballsData) {
        const match = (snap.matchesData?.matches || []).find((m) => m.id === MATCH_ID);
        if (match && match.score) applyServerScore(mapMatchToScore(match));
        $('scoreboard-box').classList.remove('hidden');
        for (const ball of snap.ballsData?.balls || []) appendBallIncremental(ball, false);
        renderScoreboard();
        setOfflineMode(true, snap.savedAt);
        connectWebSocket();
      } else {
        $('match-error').classList.remove('hidden');
        $('feed-error').classList.remove('hidden');
      }
    }
  }

  function scheduleReplayToast() {
    clearTimeout(state.replayToastTimer);
    state.replayToastTimer = setTimeout(() => {
      if (state.replayMissedCount > 0) {
        const n = state.replayMissedCount;
        showToast(`Caught up: ${n} ball${n === 1 ? '' : 's'} you missed`);
      }
      state.replayMissedCount = 0;
      state.wasDisconnected = false;
    }, 900);
  }

  function connectWebSocket() {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
    if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${window.location.host}/ws?matchId=${MATCH_ID}&since=${state.lastSeq}`);
    state.ws = ws;

    ws.addEventListener('open', () => {
      state.reconnectAttempt = 0;
      setOfflineMode(false);
      setStatus('Live', 'status-live', false);
      fetchServerScore();
      loadScorecard({ innings: state.scInnings, silent: true });
      loadAnalysis({ innings: state.anInnings, silent: true });
      if (state.token) loadPredictionState();
      if (state.wasDisconnected) {
        state.replayMissedCount = 0;
        scheduleReplayToast();
      }
    });

    ws.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }

      if (msg.type === 'ball') {
        const seq = Number(msg.seq);
        const isNew = Number.isInteger(seq) && !state.seenSeqs.has(seq);
        appendBallIncremental(msg, true);
        if (isNew && msg.isWicket) {
          state.pendingWicketBall = msg;
        }
        if (isNew && state.wasDisconnected) {
          state.replayMissedCount += 1;
          scheduleReplayToast();
        }
      } else if (msg.type === 'score') {
        applyServerScore(msg);
        if (state.pendingWicketBall) {
          maybeNotifyWicket(state.pendingWicketBall, state.score);
          state.pendingWicketBall = null;
        }
        scheduleScorecardRefresh();
        scheduleAnalysisRefresh();
      } else if (msg.type === 'commentary') {
        const seq = Number(msg.seq);
        if (Number.isInteger(seq) && typeof msg.text === 'string') {
          const updated = updateCommentaryInDom(seq, msg.text);
          if (!updated) {
            state.pendingCommentary.set(seq, msg.text);
            if (state.pendingCommentary.size > 50) {
              const firstKey = state.pendingCommentary.keys().next().value;
              state.pendingCommentary.delete(firstKey);
            }
          }
        }
      } else if (msg.type === 'leaderboard') {
        renderLeaderboard(msg.leaderboard || []);
        if (state.token) loadPredictionState({ announceScored: true });
      } else if (msg.type === 'chat') {
        appendChatMessage(msg);
      } else if (msg.type === 'summary') {
        renderSummary(msg);
      }
    });

    ws.addEventListener('close', () => {
      state.wasDisconnected = true;
      setStatus('Reconnecting...', 'status-reconnecting', true);
      const delay = BACKOFF_MS[Math.min(state.reconnectAttempt, BACKOFF_MS.length - 1)];
      state.reconnectAttempt += 1;
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = setTimeout(connectWebSocket, delay);
    });
  }

  // Predictions
  function getOverTotalRuns(cycle, innings, over) {
    const overBalls = state.balls.filter(
      (b) => (b.cycle ?? 1) === cycle && b.innings === innings && b.over === over
    );
    if (overBalls.length === 0) return null;
    return overBalls.reduce((sum, b) => sum + Number(b.runs || 0) + Number(b.extras || 0), 0);
  }

  async function loadPredictionState({ announceScored = false } = {}) {
    if (!state.token) return;
    $('pred-error').classList.add('hidden');
    try {
      const [nextRes, mineRes] = await Promise.all([
        fetch(`/api/matches/${MATCH_ID}/predictions/next`, { headers: authHeaders() }),
        fetch(`/api/matches/${MATCH_ID}/predictions/mine`, { headers: authHeaders() }),
      ]);

      if (nextRes.ok) {
        const next = await nextRes.json();
        const prevKey =
          state.nextPred && state.nextPred.available !== false
            ? `${state.nextPred.cycle}:${state.nextPred.innings}:${state.nextPred.over}`
            : null;
        const newKey =
          next.available !== false
            ? `${next.cycle}:${next.innings}:${next.over}`
            : null;

        state.nextPred = next;
        const submitBtn = $('pred-submit');
        const fb = $('pred-feedback');

        if (next.available === false) {
          $('pred-next-label').textContent =
            'Innings ending. Calls reopen during the next innings.';
          document.querySelectorAll('.bucket-tile').forEach((tile) => {
            tile.disabled = true;
            tile.setAttribute('aria-pressed', 'false');
          });
          submitBtn.classList.add('hidden');
          submitBtn.disabled = true;
        } else {
          submitBtn.classList.remove('hidden');
          const hasPred = Boolean(next.prediction);

          if (!hasPred && newKey !== prevKey) {
            state.selectedBucket = null;
            document.querySelectorAll('.bucket-tile').forEach((tile) => {
              tile.setAttribute('aria-pressed', 'false');
            });
            if (!state.offlineMode) fb.classList.add('hidden');
          }

          const overText = `Over ${next.over + 1} (balls ${next.over}.1 to ${next.over}.6)`;
          $('pred-next-label').textContent = `Innings ${next.innings} · ${overText}`;

          if (hasPred) {
            fb.textContent = `Your call: ${next.prediction.bucket} - waiting for the over`;
            fb.className = 'inline-msg msg-success-bg';
          }

          document.querySelectorAll('.bucket-tile').forEach((tile) => {
            tile.disabled = hasPred || state.offlineMode;
            if (hasPred) {
              tile.setAttribute('aria-pressed', String(tile.dataset.bucket === next.prediction.bucket));
            }
          });
          submitBtn.disabled = hasPred || state.offlineMode || !state.selectedBucket;
        }
      }

      if (mineRes.ok) {
        const { predictions } = await mineRes.json();
        const list = $('pred-mine-list');
        list.textContent = '';

        const nextPending = new Set();
        for (const p of predictions || []) {
          const pKey = `${p.cycle ?? 1}:${p.innings}:${p.over}`;
          if (p.points_awarded === null) {
            nextPending.add(pKey);
          } else if (announceScored && state.pendingPredKeys.has(pKey)) {
            const runs = getOverTotalRuns(p.cycle ?? 1, p.innings, p.over);
            const runText = runs !== null ? ` gave ${runs} run${runs === 1 ? '' : 's'}` : ' scored';
            showToast(`Over ${p.over + 1}${runText}. You called ${p.bucket}: +${p.points_awarded}.`);
          }
        }
        state.pendingPredKeys = nextPending;

        if (!predictions || predictions.length === 0) {
          $('pred-mine-empty').classList.remove('hidden');
        } else {
          $('pred-mine-empty').classList.add('hidden');
          for (const p of predictions.slice(0, 5)) {
            const li = el('li');
            const label = el(
              'span',
              'tabular',
              `Inn ${p.innings}, Over ${p.over + 1} (${p.over}.1-${p.over}.6) · ${p.bucket}`
            );
            const ptsCls =
              p.points_awarded === 10
                ? 'pts-chip pts-10'
                : p.points_awarded === 3
                  ? 'pts-chip pts-3'
                  : p.points_awarded === 0
                    ? 'pts-chip pts-0'
                    : 'pts-pending';
            const ptsTxt = p.points_awarded === null ? 'Pending' : `+${p.points_awarded}`;
            li.append(label, el('span', ptsCls, ptsTxt));
            list.appendChild(li);
          }
        }
      }
    } catch {
      $('pred-error').classList.remove('hidden');
    }
  }

  // Standings (Top 5 in Live, full Rank/Name/Pts/Calls table in Predict)
  function renderLeaderboard(rows) {
    $('lb-loading').classList.add('hidden');
    $('lb-error').classList.add('hidden');
    $('lb-retry').classList.add('hidden');

    const safeRows = rows || [];
    const tableWrap = $('lb-table-wrap');
    const fullBody = $('lb-list');
    const top5List = $('lb-top5-list');
    fullBody.textContent = '';
    top5List.textContent = '';

    if (safeRows.length === 0) {
      tableWrap.classList.add('hidden');
      $('lb-empty').classList.remove('hidden');
      $('lb-top5-empty').classList.remove('hidden');
      return;
    }

    $('lb-empty').classList.add('hidden');
    $('lb-top5-empty').classList.add('hidden');
    tableWrap.classList.remove('hidden');

    for (const row of safeRows.slice(0, 10)) {
      const isMe = state.user && row.name === state.user.name;
      const tr = el('tr', isMe ? 'is-me' : '');
      tr.append(
        el('td', 'tabular', row.rank),
        el('td', '', row.name),
        el('td', 'num tabular', row.points),
        el('td', 'num tabular', row.predictions ?? 0)
      );
      fullBody.appendChild(tr);
    }

    for (const row of safeRows.slice(0, 5)) {
      const isMe = state.user && row.name === state.user.name;
      const li = el('li', isMe ? 'is-me' : '');
      const left = el('div', 'lb-left');
      left.append(
        el('span', 'lb-rank tabular', String(row.rank)),
        el('span', 'lb-avatar', initials(row.name)),
        el('span', '', row.name)
      );
      li.append(left, el('strong', 'tabular', `${row.points} pts`));
      top5List.appendChild(li);
    }
  }

  async function loadLeaderboard() {
    $('lb-loading').classList.remove('hidden');
    $('lb-error').classList.add('hidden');
    $('lb-retry').classList.add('hidden');
    try {
      const res = await fetch(`/api/matches/${MATCH_ID}/leaderboard`);
      if (!res.ok) throw new Error('Failed');
      const data = await res.json();
      renderLeaderboard(data.leaderboard || []);
    } catch {
      $('lb-loading').classList.add('hidden');
      $('lb-table-wrap').classList.add('hidden');
      $('lb-error').classList.remove('hidden');
      $('lb-retry').classList.remove('hidden');
    }
  }

  // Chat (grouped by consecutive sender, initials avatar, relative time)
  function appendChatMessage(msg) {
    $('chat-empty').classList.add('hidden');
    const list = $('chat-list');
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 48;

    const isMe = state.user && msg.name === state.user.name;
    const isGrouped = state.lastChatSender === msg.name;
    state.lastChatSender = msg.name;

    const li = el('li', `chat-row${isMe ? ' is-me' : ''}${isGrouped ? ' is-grouped' : ''}`);
    const av = el('span', 'chat-avatar', initials(msg.name));
    av.setAttribute('aria-hidden', 'true');
    const bubble = el('div', 'chat-bubble');
    bubble.append(
      el('div', 'chat-head', `${msg.name} · ${relativeTime(msg.createdAt)}`),
      document.createTextNode(msg.text)
    );
    li.append(av, bubble);
    list.appendChild(li);

    if (nearBottom) {
      list.scrollTop = list.scrollHeight;
      $('chat-new-btn').classList.add('hidden');
    } else {
      $('chat-new-btn').classList.remove('hidden');
    }
  }

  async function loadChat() {
    $('chat-loading').classList.remove('hidden');
    $('chat-error').classList.add('hidden');
    $('chat-retry').classList.add('hidden');
    try {
      const res = await fetch(`/api/matches/${MATCH_ID}/chat?limit=50`);
      if (!res.ok) throw new Error('Failed');
      const { messages } = await res.json();
      $('chat-loading').classList.add('hidden');
      const list = $('chat-list');
      list.textContent = '';
      state.lastChatSender = null;
      if (!messages || messages.length === 0) {
        $('chat-empty').classList.remove('hidden');
      } else {
        for (const m of messages) appendChatMessage(m);
        list.scrollTop = list.scrollHeight;
        $('chat-new-btn').classList.add('hidden');
      }
    } catch {
      $('chat-loading').classList.add('hidden');
      $('chat-error').classList.remove('hidden');
      $('chat-retry').classList.remove('hidden');
    }
  }

  // Ask the match
  async function sendAsk(question) {
    const q = question.trim();
    if (!q) return;
    state.lastAskQuestion = q;
    $('ask-input').value = q;
    $('ask-loading').classList.remove('hidden');
    $('ask-error').classList.add('hidden');
    $('ask-answer-card').classList.add('hidden');

    try {
      const res = await fetch(`/api/matches/${MATCH_ID}/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ question: q }),
      });
      const data = await res.json();
      $('ask-loading').classList.add('hidden');

      if (!res.ok) {
        $('ask-error-text').textContent = data.error || 'Could not answer right now.';
        $('ask-error').classList.remove('hidden');
        return;
      }

      const card = $('ask-answer-card');
      const isRefusal = /can't answer that/i.test(data.answer || '');
      card.classList.toggle('is-refusal', isRefusal);
      $('ask-answer').textContent = data.answer;
      card.classList.remove('hidden');

      if (state.speakAnswers && 'speechSynthesis' in window && data.answer) {
        try {
          window.speechSynthesis.cancel();
          window.speechSynthesis.speak(new SpeechSynthesisUtterance(data.answer));
        } catch {
          // Ignore speech error
        }
      }
    } catch {
      $('ask-loading').classList.add('hidden');
      $('ask-error-text').textContent = 'Network error. Please retry.';
      $('ask-error').classList.remove('hidden');
    }
  }

  function setupVoiceAsk() {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    const micBtn = $('ask-mic-btn');
    const voiceStatus = $('ask-voice-status');
    const speakToggle = $('ask-speak-toggle');

    if ('speechSynthesis' in window) {
      speakToggle.classList.remove('hidden');
      speakToggle.addEventListener('click', () => {
        state.speakAnswers = !state.speakAnswers;
        speakToggle.setAttribute('aria-pressed', String(state.speakAnswers));
        speakToggle.textContent = `Read answers aloud: ${state.speakAnswers ? 'On' : 'Off'}`;
        if (!state.speakAnswers) {
          try { window.speechSynthesis.cancel(); } catch {}
        }
      });
    }

    if (!SpeechRec) return;

    micBtn.classList.remove('hidden');
    const rec = new SpeechRec();
    rec.lang = 'en-IN';
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    state.recognition = rec;

    const setListening = (active, statusText = '') => {
      state.listening = active;
      micBtn.classList.toggle('is-listening', active);
      micBtn.setAttribute('aria-label', active ? 'Stop listening' : 'Ask by voice');
      if (statusText) {
        voiceStatus.textContent = statusText;
        voiceStatus.classList.remove('hidden');
      } else {
        voiceStatus.classList.add('hidden');
      }
    };

    rec.addEventListener('start', () => setListening(true, 'Listening...'));
    rec.addEventListener('end', () => { if (state.listening) setListening(false, ''); });
    rec.addEventListener('result', (event) => {
      const transcript = event.results?.[0]?.[0]?.transcript?.trim();
      setListening(false, '');
      if (transcript) {
        $('ask-input').value = transcript;
        sendAsk(transcript);
      } else {
        setListening(false, 'No speech detected. Try again.');
      }
    });
    rec.addEventListener('error', (event) => {
      const code = event.error;
      const msg =
        code === 'not-allowed' || code === 'service-not-allowed'
          ? 'Microphone permission denied. Allow mic access in your browser settings.'
          : code === 'no-speech'
            ? 'No speech heard. Tap the mic and try again.'
            : 'Voice input failed. You can type your question instead.';
      setListening(false, msg);
    });

    micBtn.addEventListener('click', () => {
      if (state.listening) {
        try { rec.stop(); } catch {}
        setListening(false, '');
        return;
      }
      try { rec.start(); } catch {
        setListening(false, 'Could not start microphone. Try again.');
      }
    });
  }

  // Event wiring
  $('share-btn').addEventListener('click', shareMatchScore);
  $('theme-toggle').addEventListener('click', toggleTheme);
  $('open-auth-btn').addEventListener('click', () => openAuthDialog('login'));
  $('pred-signin-btn').addEventListener('click', () => openAuthDialog('login'));
  $('chat-signin-btn').addEventListener('click', () => openAuthDialog('login'));
  $('close-auth-btn').addEventListener('click', () => $('auth-dialog').close());
  $('tab-login').addEventListener('click', () => setAuthMode('login'));
  $('tab-signup').addEventListener('click', () => setAuthMode('signup'));

  $('avatar-btn').addEventListener('click', () => {
    const menu = $('account-menu');
    const closed = menu.classList.toggle('hidden');
    $('avatar-btn').setAttribute('aria-expanded', String(!closed));
  });

  $('wicket-alerts-toggle').addEventListener('click', toggleWicketAlerts);

  $('logout-btn').addEventListener('click', () => {
    saveAuth(null, null);
    updateAuthUI();
    showToast('Logged out');
  });

  const wireTabList = (selector) => {
    const tabs = [...document.querySelectorAll(selector)];
    tabs.forEach((tab, idx) => {
      tab.addEventListener('click', (e) => {
        e.preventDefault();
        switchView(tab.dataset.view);
      });
      tab.addEventListener('keydown', (e) => {
        if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) return;
        e.preventDefault();
        let nextIdx = idx;
        if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
        else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
        else if (e.key === 'Home') nextIdx = 0;
        else if (e.key === 'End') nextIdx = tabs.length - 1;
        tabs[nextIdx].focus();
        switchView(tabs[nextIdx].dataset.view);
      });
    });
  };
  wireTabList('.view-tab');
  wireTabList('.nav-tab');

  document.querySelectorAll('[data-view-jump]').forEach((link) => {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      switchView(link.dataset.viewJump);
    });
  });

  const brandLink = document.querySelector('.brand-wrap');
  if (brandLink) {
    brandLink.addEventListener('click', (e) => {
      e.preventDefault();
      switchView('live');
    });
  }

  window.addEventListener('hashchange', () => {
    const hashView = window.location.hash.replace(/^#/, '').toLowerCase();
    if (VIEWS.includes(hashView) && hashView !== state.activeView) {
      switchView(hashView, { updateHash: false });
    }
  });

  $('auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('auth-error');
    errEl.classList.add('hidden');
    const email = $('auth-email').value.trim();
    const password = $('auth-password').value;
    const name = $('auth-name').value.trim();
    const endpoint = state.mode === 'signup' ? '/api/auth/signup' : '/api/auth/login';
    const body = state.mode === 'signup' ? { email, password, name } : { email, password };

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) {
        errEl.textContent = data.error || 'Authentication failed';
        errEl.classList.remove('hidden');
        return;
      }
      saveAuth(data.token, data.user);
      updateAuthUI();
      $('auth-dialog').close();
      showToast(`Welcome, ${data.user.name}!`);
    } catch {
      errEl.textContent = 'Network error. Try again.';
      errEl.classList.remove('hidden');
    }
  });

  document.querySelectorAll('.bucket-tile').forEach((tile) => {
    tile.addEventListener('click', () => {
      if (tile.disabled) return;
      state.selectedBucket = tile.dataset.bucket;
      document.querySelectorAll('.bucket-tile').forEach((b) => {
        b.setAttribute('aria-pressed', String(b === tile));
      });
      $('pred-submit').disabled = Boolean(state.nextPred?.prediction) || state.offlineMode;
    });
  });

  $('pred-submit').addEventListener('click', async () => {
    if (!state.nextPred || !state.selectedBucket) return;
    const fb = $('pred-feedback');
    fb.classList.add('hidden');
    $('pred-spinner').classList.remove('hidden');
    $('pred-submit').disabled = true;

    try {
      const res = await fetch(`/api/matches/${MATCH_ID}/predictions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({
          innings: state.nextPred.innings,
          over: state.nextPred.over,
          bucket: state.selectedBucket,
        }),
      });
      const data = await res.json();
      fb.classList.remove('hidden', 'msg-error-bg', 'msg-success-bg');

      if (!res.ok) {
        fb.classList.add('msg-error-bg');
        fb.textContent = res.status === 409 ? 'Already called this over.' : data.error || 'Over is locked.';
        showToast(fb.textContent, true);
      } else {
        fb.classList.add('msg-success-bg');
        fb.textContent = `Your call: ${state.selectedBucket} - waiting for the over`;
        showToast(`Your call: ${state.selectedBucket}`);
      }
      await loadPredictionState();
    } catch {
      showToast('Network error saving call', true);
    } finally {
      $('pred-spinner').classList.add('hidden');
    }
  });

  $('chat-input').addEventListener('input', (e) => {
    const len = e.target.value.length;
    const counter = $('chat-counter');
    counter.textContent = `${len}/300`;
    counter.className = `char-counter tabular${len >= 300 ? ' max' : len >= 280 ? ' warn' : ''}`;
  });

  $('chat-new-btn').addEventListener('click', () => {
    const list = $('chat-list');
    list.scrollTop = list.scrollHeight;
    $('chat-new-btn').classList.add('hidden');
  });

  $('chat-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('chat-input');
    const fb = $('chat-feedback');
    const text = input.value.trim();
    if (!text) return;

    fb.classList.add('hidden');
    input.disabled = true;
    $('chat-submit').disabled = true;

    try {
      const res = await fetch(`/api/matches/${MATCH_ID}/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ text }),
      });
      const data = await res.json();
      if (!res.ok) {
        fb.textContent =
          res.status === 429
            ? 'Slow down a little'
            : res.status === 422
              ? 'That message was blocked'
              : data.error || 'Could not send message';
        fb.classList.remove('hidden');
      } else {
        input.value = '';
        $('chat-counter').textContent = '0/300';
        $('chat-counter').className = 'char-counter tabular';
      }
    } catch {
      showToast('Network error sending message', true);
    } finally {
      input.disabled = false;
      $('chat-submit').disabled = false;
      input.focus();
    }
  });

  $('ball-feed').addEventListener('scroll', () => {
    const feed = $('ball-feed');
    $('feed-jump-btn').classList.toggle('hidden', feed.scrollTop <= 80);
  });
  $('feed-jump-btn').addEventListener('click', () => {
    $('ball-feed').scrollTo({ top: 0, behavior: 'smooth' });
    $('feed-jump-btn').classList.add('hidden');
  });

  document.querySelectorAll('.ask-chip').forEach((chip) => {
    chip.addEventListener('click', () => sendAsk(chip.dataset.q));
  });
  $('ask-form').addEventListener('submit', (e) => {
    e.preventDefault();
    sendAsk($('ask-input').value);
  });
  $('ask-retry').addEventListener('click', () => sendAsk(state.lastAskQuestion));

  $('match-retry').addEventListener('click', loadInitialMatch);
  $('feed-retry').addEventListener('click', loadInitialMatch);
  $('pred-retry').addEventListener('click', () => loadPredictionState());
  $('sc-retry').addEventListener('click', () => loadScorecard({ innings: state.scInnings }));
  $('an-retry').addEventListener('click', () => loadAnalysis({ innings: state.anInnings }));
  document.querySelectorAll('[data-an-innings]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const inn = Number(btn.dataset.anInnings);
      state.anInnings = inn;
      loadAnalysis({ innings: inn });
    });
  });
  document.querySelectorAll('[data-toggle-table]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const wrap = $(btn.dataset.toggleTable);
      if (!wrap) return;
      const nowHidden = wrap.classList.toggle('hidden');
      btn.setAttribute('aria-expanded', String(!nowHidden));
      btn.textContent = nowHidden ? 'Show as table' : 'Hide table';
    });
  });
  $('perf-retry').addEventListener('click', () => {
    $('perf-error').classList.add('hidden');
    $('perf-loading').classList.remove('hidden');
    loadScorecard({ innings: state.score?.innings ?? 1 });
  });
  $('lb-retry').addEventListener('click', loadLeaderboard);
  $('chat-retry').addEventListener('click', loadChat);

  document.querySelectorAll('[data-sc-innings]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const inn = Number(btn.dataset.scInnings);
      state.scInnings = inn;
      loadScorecard({ innings: inn });
    });
  });

  document.querySelectorAll('.filter-chip').forEach((chip) => {
    chip.addEventListener('click', () => applyCommentaryFilter(chip.dataset.filter));
  });

  window.addEventListener('offline', () => {
    const snap = loadSnapshot();
    setOfflineMode(true, snap.savedAt);
  });

  window.addEventListener('online', () => {
    setOfflineMode(false);
    connectWebSocket();
    fetchServerScore();
  });

  // Boot
  initTheme();
  switchView(readInitialView());
  setupStickyCompactBand();
  setupVoiceAsk();
  loadWicketAlertPref();
  registerServiceWorker();
  loadAuth();
  updateAuthUI();
  paintCachedSnapshotFirst();
  loadInitialMatch();
  loadScorecard({ silent: true });
  loadAnalysis({ silent: true });
  loadLatestSummary();
  loadLeaderboard();
  loadChat();
})();
