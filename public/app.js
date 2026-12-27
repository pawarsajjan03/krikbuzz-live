(() => {
  const MATCH_ID = 'demo';
  const MAX_DOM_BALLS = 100;
  const BACKOFF_MS = [1000, 2000, 4000, 8000, 10000];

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
    ws: null,
    selectedBucket: null,
    nextPred: null,
    bannerTimer: null,
    lastAskQuestion: '',
    speakAnswers: false,
    listening: false,
    recognition: null,
    offlineMode: false,
    activeView: 'live',
    scInnings: null,
    lastScFetch: 0,
    scTimer: null,
    commentaryFilter: 'all',
  };

  const VIEWS = ['live', 'scorecard', 'predict', 'chat', 'ask'];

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
      // Ignore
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
      // Ignore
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

  // Five-view hash routing (#live, #scorecard, #predict, #chat, #ask)
  function switchView(target, { updateHash = true } = {}) {
    const view = VIEWS.includes(target) ? target : 'live';
    state.activeView = view;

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
          const entry = entries[0];
          setCompact(!entry.isIntersecting && window.scrollY > 40);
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

  // Scoreboard & Over Chips (server-authoritative only)
  function chipMeta(ball) {
    if (ball.isWicket) return { label: 'W', cls: 'chip chip-wicket' };
    if (!ball.isLegal) return { label: ball.runs === 0 ? 'Wd' : 'Nb', cls: 'chip chip-extra' };
    if (ball.runs === 0) return { label: '•', cls: 'chip chip-dot' };
    if (ball.runs === 4) return { label: '4', cls: 'chip chip-four' };
    if (ball.runs === 6) return { label: '6', cls: 'chip chip-six' };
    return { label: String(ball.runs), cls: 'chip chip-run' };
  }

  function renderOverChips(animateLast = false) {
    const container = $('over-chips');
    container.textContent = '';
    if (!state.score) return;

    const { cycle, innings, over } = state.score;
    const overBalls = state.balls.filter(
      (b) => (b.cycle ?? 1) === cycle && b.innings === innings && b.over === over
    );

    const slots = Math.max(6, overBalls.length);
    for (let i = 0; i < slots; i += 1) {
      if (i < overBalls.length) {
        const meta = chipMeta(overBalls[i]);
        const isLast = animateLast && i === overBalls.length - 1;
        container.appendChild(el('span', `${meta.cls}${isLast ? ' chip-pop' : ''}`, meta.label));
      } else {
        container.appendChild(el('span', 'chip', ''));
      }
    }
  }

  function renderScoreboard(animateLastChip = false) {
    const s = state.score;
    if (!s) return;

    if (s.title) $('match-title').textContent = s.title;
    if (s.venue) $('match-venue').textContent = s.venue;
    if (s.format) $('match-format').textContent = s.format;
    if (s.toss) {
      $('toss-line').textContent = s.toss;
      $('toss-line').classList.remove('hidden');
    }

    $('innings-badge').textContent = s.battingTeam
      ? `${s.battingTeam} · Inn ${s.innings}`
      : `Innings ${s.innings}`;
    $('score-runs-wkts').textContent = `${s.runs}/${s.wickets}`;
    $('score-overs').textContent = s.overs;
    $('score-rr').textContent = Number(s.runRate || 0).toFixed(2);

    const compactTeams = s.battingTeam && s.bowlingTeam
      ? `${s.battingTeam} vs ${s.bowlingTeam}`
      : (s.title || 'Krikbuzz Live');
    $('compact-teams').textContent = compactTeams;
    $('compact-score').textContent = `${s.runs}/${s.wickets}`;
    $('compact-overs').textContent = s.overs;
    $('compact-rr').textContent = Number(s.runRate || 0).toFixed(2);

    const chaseEl = $('chase-status');
    if (s.innings === 2 && s.chaseStatus) {
      const parts = [s.chaseStatus];
      if (s.target !== null && s.target !== undefined) parts.push(`Target ${s.target}`);
      if (s.requiredRunRate !== null && s.requiredRunRate !== undefined) {
        parts.push(`RRR ${Number(s.requiredRunRate).toFixed(2)}`);
      }
      chaseEl.textContent = parts.join(' · ');
      chaseEl.classList.remove('hidden');
    } else {
      chaseEl.classList.add('hidden');
    }

    const hasCrease = Boolean(s.striker || s.nonStriker || s.bowler);
    $('crease-bar').classList.toggle('hidden', !hasCrease);
    if (hasCrease) {
      $('crease-striker').textContent = s.striker ? `${s.striker.name}*` : '-';
      $('crease-striker-stat').textContent = s.striker
        ? `${s.striker.runs} (${s.striker.balls})`
        : '';
      $('crease-nonstriker').textContent = s.nonStriker ? s.nonStriker.name : '-';
      $('crease-nonstriker-stat').textContent = s.nonStriker
        ? `${s.nonStriker.runs} (${s.nonStriker.balls})`
        : '';
      $('crease-bowler').textContent = s.bowler ? s.bowler.name : '-';
      $('crease-bowler-stat').textContent = s.bowler
        ? `${s.bowler.wickets}/${s.bowler.runs} (${s.bowler.overs})`
        : '';
      $('crease-pship').textContent = s.partnership
        ? `${s.partnership.runs} (${s.partnership.balls})`
        : '0 (0)';
    }

    const legalInOver = (s.legalBalls || 0) % 6;
    const displayBalls = legalInOver === 0 && (s.legalBalls || 0) > 0 && state.balls.length > 0 ? 6 : legalInOver;
    $('over-progress').style.width = `${(displayBalls / 6) * 100}%`;
    $('over-progress-label').textContent = `${displayBalls}/6 balls`;

    renderOverChips(animateLastChip);
  }

  function showEventBanner(ball) {
    let text = '';
    let cls = '';
    if (ball.isWicket) { text = 'WICKET!'; cls = 'banner-wicket'; }
    else if (ball.isLegal && ball.runs === 6) { text = 'SIX!'; cls = 'banner-six'; }
    else if (ball.isLegal && ball.runs === 4) { text = 'FOUR!'; cls = 'banner-four'; }
    if (!text) return;

    const banner = $('event-banner');
    banner.textContent = text;
    banner.className = `event-banner ${cls}`;
    clearTimeout(state.bannerTimer);
    state.bannerTimer = setTimeout(() => banner.classList.add('hidden'), 3000);
  }

  function applyServerScore(nextScore) {
    if (!nextScore) return;
    const prev = state.score;
    const changedPeriod =
      prev &&
      (prev.cycle !== nextScore.cycle ||
        prev.innings !== nextScore.innings ||
        prev.over !== nextScore.over);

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

    renderScoreboard(true);
    if (state.token && changedPeriod) loadPredictionState();
  }

  function saveSnapshot(matchesData, ballsData) {
    try {
      if (matchesData) localStorage.setItem('krikbuzz_saved_matches', JSON.stringify(matchesData));
      if (ballsData) localStorage.setItem('krikbuzz_saved_balls', JSON.stringify(ballsData));
      localStorage.setItem('krikbuzz_saved_at', new Date().toISOString());
    } catch {
      // Ignore storage quota / privacy mode errors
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
        : 'Offline. Reconnecting...';
      banner.classList.remove('hidden');
      setStatus('Offline', 'status-offline', true);
    } else {
      banner.textContent = 'You are offline. Reconnecting...';
      banner.classList.add('hidden');
    }

    // Disable interactive write/AI forms while offline
    $('pred-submit').disabled = isOffline || Boolean(state.nextPred?.prediction) || !state.selectedBucket;
    document.querySelectorAll('.bucket-tile').forEach((t) => {
      t.disabled = isOffline || Boolean(state.nextPred?.prediction);
    });
    $('chat-input').disabled = isOffline;
    $('chat-submit').disabled = isOffline;
    $('ask-input').disabled = isOffline;
    $('ask-submit').disabled = isOffline;

    if (isOffline) {
      const fb = $('pred-feedback');
      fb.textContent = 'Offline — predictions resume when back online.';
      fb.className = 'inline-msg msg-error-bg';
      const cfb = $('chat-feedback');
      cfb.textContent = 'Offline — chat resumes when back online.';
      cfb.classList.remove('hidden');
    } else {
      const cfb = $('chat-feedback');
      if (cfb.textContent.startsWith('Offline')) cfb.classList.add('hidden');
      const fb = $('pred-feedback');
      if (fb.textContent.startsWith('Offline')) fb.classList.add('hidden');
    }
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

    let version = 'v2';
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
      .catch(() => {
        // Non-fatal
      });
  }

  async function fetchServerScore() {
    try {
      const res = await fetch('/api/matches');
      if (!res.ok) return;
      const data = await res.json();
      saveSnapshot(data, null);
      const match = (data.matches || []).find((m) => m.id === MATCH_ID);
      if (match && match.score) {
        applyServerScore({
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
        });
      }
    } catch {
      // Non-fatal
    }
  }

  // Kept as no-op alias if called externally; view routing handled by switchView()
  function wireBrandHome() {
    const brand = document.querySelector('.brand-wrap');
    if (brand) {
      brand.addEventListener('click', (e) => {
        e.preventDefault();
        switchView('live');
      });
    }
  }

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
    $('perf-scope').textContent = `Innings ${data.innings}`;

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

  function createBatSvg() {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '12');
    svg.setAttribute('height', '12');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M3 13l7.5-7.5M9.5 4.5l2-2 2 2-2 2');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '2');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('fill', 'none');
    svg.appendChild(path);
    return svg;
  }

  function renderScorecard(data) {
    $('sc-loading').classList.add('hidden');
    $('sc-error').classList.add('hidden');

    $('sc-inn-1').setAttribute('aria-pressed', String(data.innings === 1));
    $('sc-inn-2').setAttribute('aria-pressed', String(data.innings === 2));
    $('sc-batting-caption').textContent = data.battingTeam
      ? `Batting — ${data.battingTeam}`
      : 'Batting';
    $('sc-bowling-caption').textContent = data.bowlingTeam
      ? `Bowling — ${data.bowlingTeam}`
      : 'Bowling';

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

    const batBody = $('sc-batting-body');
    batBody.textContent = '';
    for (const b of data.batting) {
      const tr = el('tr', b.name === strikerName && !b.out ? 'is-striker' : '');
      const nameTd = el('td');
      const wrap = el('div', 'batter-cell');
      const nameRow = el('span', 'batter-name-row');
      nameRow.appendChild(document.createTextNode(b.name));
      if (b.name === strikerName && !b.out) {
        const ic = el('span', 'striker-icon');
        ic.appendChild(createBatSvg());
        nameRow.appendChild(ic);
      }
      const dism = el('span', `dismissal-txt${b.out ? '' : ' is-not-out'}`, b.dismissal);
      wrap.append(nameRow, dism);
      nameTd.appendChild(wrap);

      tr.append(
        nameTd,
        el('td', 'num tabular', b.runs),
        el('td', 'num tabular', b.balls),
        el('td', 'num tabular', b.fours),
        el('td', 'num tabular', b.sixes),
        el('td', 'num tabular', Number(b.strikeRate || 0).toFixed(2))
      );
      batBody.appendChild(tr);
    }

    $('sc-extras').textContent = `${data.extras.total} (Wd ${data.extras.wides}, Nb ${data.extras.noBalls})`;
    $('sc-total').textContent = `${data.total.runs}/${data.total.wickets} (${data.total.overs} ov, RR ${Number(data.total.runRate || 0).toFixed(2)})`;

    const bowlBody = $('sc-bowling-body');
    bowlBody.textContent = '';
    for (const bw of data.bowling) {
      const tr = el('tr');
      tr.append(
        el('td', '', bw.name),
        el('td', 'num tabular', bw.overs),
        el('td', 'num tabular', bw.runs),
        el('td', 'num tabular', bw.wickets),
        el('td', 'num tabular', Number(bw.economy || 0).toFixed(2))
      );
      bowlBody.appendChild(tr);
    }

    if (data.fallOfWickets && data.fallOfWickets.length > 0) {
      $('sc-fow-wrap').classList.remove('hidden');
      $('sc-fow').textContent = data.fallOfWickets
        .map((f) => `${f.wicket}-${f.runs} (${f.batsman}, ${f.over})`)
        .join('  •  ');
    } else {
      $('sc-fow-wrap').classList.add('hidden');
    }
  }

  async function loadScorecard({ innings = null, cycle = null, silent = false } = {}) {
    if (!silent) {
      $('sc-loading').classList.remove('hidden');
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
      if (!innings || innings === state.score?.innings) {
        renderTopPerformers(data);
      }
      renderScorecard(data);
    } catch {
      clearTimeout(state.perfTimer);
      state.perfTimer = null;
      if (!$('perf-loading').classList.contains('hidden')) {
        $('perf-loading').classList.add('hidden');
        $('perf-error').classList.remove('hidden');
      }
      if (!silent) {
        $('sc-loading').classList.add('hidden');
        $('sc-content').classList.add('hidden');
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

  function matchesFilter(node, filter) {
    if (filter === 'all') return true;
    return node.dataset.event === filter;
  }

  function applyCommentaryFilter(filter) {
    state.commentaryFilter = filter;
    document.querySelectorAll('.filter-chip').forEach((chip) => {
      chip.setAttribute('aria-pressed', String(chip.dataset.filter === filter));
    });
    document.querySelectorAll('#ball-feed .ball-card').forEach((node) => {
      node.classList.toggle('hidden', !matchesFilter(node, filter));
    });
  }

  function renderSummary(summary) {
    if (!summary || !Array.isArray(summary.highlights) || summary.highlights.length === 0) {
      return;
    }
    $('summary-scope').textContent = `Innings ${summary.innings}`;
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

  // Feed
  function createBallNode(ball, isNew) {
    let evCls = '';
    if (ball.isWicket) evCls = ' ev-wicket';
    else if (!ball.isLegal) evCls = ' ev-extra';
    else if (ball.runs === 6) evCls = ' ev-six';
    else if (ball.runs === 4) evCls = ' ev-four';

    const li = el('li', `ball-card${evCls}${isNew ? ' is-new' : ''}`);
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
    meta.appendChild(el('span', '', `${ball.bowler} to ${ball.batsman}`));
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
      node.classList.remove('comm-fade');
      void node.offsetWidth;
      node.classList.add('comm-fade');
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
      if (normalized.commentary) {
        updateCommentaryInDom(seq, normalized.commentary);
      }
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
    const prevLatest = feed.querySelector('.latest-tag:not(.hidden)');
    if (prevLatest) prevLatest.classList.add('hidden');

    const node = createBallNode(normalized, isLive);
    node.querySelector('.latest-tag')?.classList.remove('hidden');
    feed.prepend(node);

    while (feed.children.length > MAX_DOM_BALLS) {
      feed.removeChild(feed.lastElementChild);
    }

    renderOverChips(isLive);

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

  async function loadInitialMatch() {
    $('match-loading').classList.remove('hidden');
    $('feed-loading').classList.remove('hidden');
    $('match-error').classList.add('hidden');

    try {
      const [matchesRes, ballsRes] = await Promise.all([
        fetch('/api/matches'),
        fetch(`/api/matches/${MATCH_ID}/balls?last=100`),
      ]);
      if (!matchesRes.ok || !ballsRes.ok) throw new Error('Load failed');

      const [matchesData, ballsData] = await Promise.all([matchesRes.json(), ballsRes.json()]);
      saveSnapshot(matchesData, ballsData);
      const match = (matchesData.matches || []).find((m) => m.id === MATCH_ID);
      if (match && match.score) {
        applyServerScore({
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
        });
      }

      $('match-loading').classList.add('hidden');
      $('feed-loading').classList.add('hidden');
      $('scoreboard-box').classList.remove('hidden');

      if (!ballsData.balls || ballsData.balls.length === 0) {
        $('balls-empty').classList.remove('hidden');
      } else {
        for (const ball of ballsData.balls) appendBallIncremental(ball, false);
      }

      renderScoreboard(false);
      setOfflineMode(false);
      connectWebSocket();
    } catch {
      const snap = loadSnapshot();
      $('match-loading').classList.add('hidden');
      $('feed-loading').classList.add('hidden');

      if (snap.matchesData || snap.ballsData) {
        const match = (snap.matchesData?.matches || []).find((m) => m.id === MATCH_ID);
        if (match && match.score) {
          applyServerScore({
            ...match.score,
            cycle: match.currentCycle ?? match.score.cycle ?? 1,
            innings: match.currentInnings ?? match.score.innings ?? 1,
            over: match.currentOver ?? match.score.over ?? 0,
          });
        }
        $('scoreboard-box').classList.remove('hidden');
        for (const ball of snap.ballsData?.balls || []) {
          appendBallIncremental(ball, false);
        }
        renderScoreboard(false);
        setOfflineMode(true, snap.savedAt);
        connectWebSocket();
      } else {
        $('match-error').classList.remove('hidden');
      }
    }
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
      if (state.token) loadPredictionState();
    });

    ws.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }

      if (msg.type === 'ball') {
        appendBallIncremental(msg, true);
      } else if (msg.type === 'score') {
        applyServerScore(msg);
        scheduleScorecardRefresh();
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
        if (state.token) loadPredictionState();
      } else if (msg.type === 'chat') {
        appendChatMessage(msg);
      } else if (msg.type === 'summary') {
        renderSummary(msg);
      }
    });

    ws.addEventListener('close', () => {
      setStatus('Reconnecting...', 'status-reconnecting', true);
      const delay = BACKOFF_MS[Math.min(state.reconnectAttempt, BACKOFF_MS.length - 1)];
      state.reconnectAttempt += 1;
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = setTimeout(connectWebSocket, delay);
    });
  }

  // Predictions
  async function loadPredictionState() {
    if (!state.token) return;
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
            'Innings ending. Predictions reopen during the next innings';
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
          $('pred-next-label').textContent = hasPred
            ? `Innings ${next.innings} · ${overText} · Locked in: ${next.prediction.bucket}`
            : `Innings ${next.innings} · ${overText}`;

          if (hasPred) {
            fb.textContent = `Locked in: ${next.prediction.bucket}`;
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
        if (!predictions || predictions.length === 0) {
          $('pred-mine-empty').classList.remove('hidden');
        } else {
          $('pred-mine-empty').classList.add('hidden');
          for (const p of predictions.slice(0, 5)) {
            const li = el('li');
            const label = el(
              'span',
              'tabular',
              `Inn ${p.innings}, Over ${p.over + 1} (${p.over}.1–${p.over}.6) · ${p.bucket}`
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
      // Non-fatal
    }
  }

  // Leaderboard (full top 10 in Predict, compact top 5 in Live)
  function populateLeaderboardList(listEl, rows, limit) {
    listEl.textContent = '';
    for (const row of rows.slice(0, limit)) {
      const isMe = state.user && row.name === state.user.name;
      const li = el('li', isMe ? 'is-me' : '');
      const left = el('div', 'lb-left');
      left.append(
        el('span', 'lb-rank tabular', String(row.rank)),
        el('span', 'lb-avatar', initials(row.name)),
        el('span', '', row.name)
      );
      li.append(left, el('strong', 'tabular', `${row.points} pts`));
      listEl.appendChild(li);
    }
  }

  function renderLeaderboard(rows) {
    $('lb-loading').classList.add('hidden');
    $('lb-error').classList.add('hidden');
    $('lb-retry').classList.add('hidden');

    const safeRows = rows || [];
    const list = $('lb-list');
    const top5List = $('lb-top5-list');

    if (safeRows.length === 0) {
      list.textContent = '';
      top5List.textContent = '';
      $('lb-empty').classList.remove('hidden');
      $('lb-top5-empty').classList.remove('hidden');
      return;
    }

    $('lb-empty').classList.add('hidden');
    $('lb-top5-empty').classList.add('hidden');
    populateLeaderboardList(list, safeRows, 10);
    populateLeaderboardList(top5List, safeRows, 5);
  }

  async function loadLeaderboard() {
    $('lb-loading').classList.remove('hidden');
    $('lb-error').classList.add('hidden');
    try {
      const res = await fetch(`/api/matches/${MATCH_ID}/leaderboard`);
      if (!res.ok) throw new Error('Failed');
      const data = await res.json();
      renderLeaderboard(data.leaderboard || []);
    } catch {
      $('lb-loading').classList.add('hidden');
      $('lb-error').classList.remove('hidden');
      $('lb-retry').classList.remove('hidden');
    }
  }

  // Chat
  function appendChatMessage(msg) {
    $('chat-empty').classList.add('hidden');
    const list = $('chat-list');
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 48;

    const isMe = state.user && msg.name === state.user.name;
    const li = el('li', `chat-bubble${isMe ? ' is-me' : ''}`);
    li.append(
      el('div', 'chat-head', `${msg.name} · ${relativeTime(msg.createdAt)}`),
      document.createTextNode(msg.text)
    );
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

  // Ask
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
          // Ignore speech synthesis errors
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
        speakToggle.textContent = state.speakAnswers ? 'Speak on' : 'Speak off';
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
    rec.addEventListener('end', () => {
      if (state.listening) setListening(false, '');
    });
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
      try {
        rec.start();
      } catch {
        setListening(false, 'Could not start microphone. Try again.');
      }
    });
  }

  // Wire events
  $('theme-toggle').addEventListener('click', toggleTheme);
  $('open-auth-btn').addEventListener('click', () => openAuthDialog('login'));
  $('pred-signin-btn').addEventListener('click', () => openAuthDialog('login'));
  $('chat-signin-btn').addEventListener('click', () => openAuthDialog('login'));
  $('close-auth-btn').addEventListener('click', () => $('auth-dialog').close());
  $('tab-login').addEventListener('click', () => setAuthMode('login'));
  $('tab-signup').addEventListener('click', () => setAuthMode('signup'));

  $('avatar-btn').addEventListener('click', () => {
    const menu = $('account-menu');
    const open = menu.classList.toggle('hidden');
    $('avatar-btn').setAttribute('aria-expanded', String(!open));
  });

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
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft' && e.key !== 'Home' && e.key !== 'End') return;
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
      $('pred-submit').disabled = Boolean(state.nextPred?.prediction);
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
        fb.textContent = res.status === 409 ? 'Already predicted for this over.' : data.error || 'Over is locked.';
        showToast(fb.textContent, true);
      } else {
        fb.classList.add('msg-success-bg');
        fb.textContent = `Locked in: ${state.selectedBucket}`;
        showToast(`Locked in: ${state.selectedBucket}`);
      }
      await loadPredictionState();
    } catch {
      showToast('Network error saving prediction', true);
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

  document.querySelectorAll('.ask-chip').forEach((chip) => {
    chip.addEventListener('click', () => sendAsk(chip.dataset.q));
  });
  $('ask-form').addEventListener('submit', (e) => {
    e.preventDefault();
    sendAsk($('ask-input').value);
  });
  $('ask-retry').addEventListener('click', () => sendAsk(state.lastAskQuestion));

  $('match-retry').addEventListener('click', loadInitialMatch);
  $('sc-retry').addEventListener('click', () => loadScorecard({ innings: state.scInnings }));
  $('perf-retry').addEventListener('click', () => {
    $('perf-error').classList.add('hidden');
    $('perf-loading').classList.remove('hidden');
    loadScorecard({ innings: state.score?.innings ?? 1 });
  });
  $('lb-retry').addEventListener('click', loadLeaderboard);
  $('chat-retry').addEventListener('click', loadChat);

  wireBrandHome();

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
  registerServiceWorker();
  loadAuth();
  updateAuthUI();
  loadInitialMatch();
  loadScorecard({ silent: true });
  loadLatestSummary();
  loadLeaderboard();
  loadChat();
})();
