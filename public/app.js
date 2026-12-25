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
    lastSeq: 0,
    reconnectAttempt: 0,
    ws: null,
    selectedBucket: null,
    nextPred: null,
  };

  const $ = (id) => document.getElementById(id);

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function loadAuth() {
    try {
      state.token = localStorage.getItem('krikbuzz_token');
      const rawUser = localStorage.getItem('krikbuzz_user');
      state.user = rawUser ? JSON.parse(rawUser) : null;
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
      // Ignore storage errors in restricted contexts
    }
  }

  function setStatus(label, cls) {
    const badge = $('ws-status');
    badge.textContent = label;
    badge.className = `status-badge ${cls}`;
  }

  function authHeaders() {
    return state.token ? { Authorization: `Bearer ${state.token}` } : {};
  }

  function updateAuthUI() {
    const loggedIn = Boolean(state.token && state.user);
    $('auth-form').classList.toggle('hidden', loggedIn);
    $('auth-tabs').classList.toggle('hidden', loggedIn);
    $('auth-logged-in').classList.toggle('hidden', !loggedIn);
    if (loggedIn) {
      $('auth-user-name').textContent = state.user.name || state.user.email;
    }

    $('pred-login-prompt').classList.toggle('hidden', loggedIn);
    $('pred-body').classList.toggle('hidden', !loggedIn);
    $('chat-login-prompt').classList.toggle('hidden', loggedIn);
    $('chat-form').classList.toggle('hidden', !loggedIn);

    if (loggedIn) {
      loadPredictionState();
    }
  }

  function setAuthMode(mode) {
    state.mode = mode;
    const isSignup = mode === 'signup';
    $('tab-login').setAttribute('aria-pressed', String(!isSignup));
    $('tab-signup').setAttribute('aria-pressed', String(isSignup));
    $('signup-name-row').classList.toggle('hidden', !isSignup);
    $('auth-submit').textContent = isSignup ? 'Create Account' : 'Log In';
    $('auth-error').classList.add('hidden');
  }

  function formatChipLabel(ball) {
    if (ball.isWicket) return 'W';
    if (!ball.isLegal) return ball.runs === 0 ? 'Wd' : `Nb+${ball.runs}`;
    if (ball.runs === 0) return '•';
    return String(ball.runs);
  }

  function renderOverChips() {
    const chipsContainer = $('over-chips');
    chipsContainer.textContent = '';
    if (!state.score) return;

    const { cycle, innings, over } = state.score;
    const overBalls = state.balls.filter(
      (b) => (b.cycle ?? 1) === cycle && b.innings === innings && b.over === over
    );

    for (const b of overBalls) {
      let cls = 'chip';
      if (b.isWicket) cls += ' chip-wicket';
      else if (b.isLegal && (b.runs === 4 || b.runs === 6)) cls += ' chip-boundary';
      chipsContainer.appendChild(el('span', cls, formatChipLabel(b)));
    }
  }

  function renderScoreboard() {
    const s = state.score;
    if (!s) return;

    $('match-scope').textContent = `Innings ${s.innings} • Cycle ${s.cycle ?? 1}`;
    $('score-runs-wkts').textContent = `${s.runs}/${s.wickets}`;
    $('score-overs').textContent = `${s.overs} ov`;
    $('score-rr').textContent = Number(s.runRate || 0).toFixed(2);
    renderOverChips();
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
    };

    renderScoreboard();

    if (state.token && changedPeriod) {
      loadPredictionState();
    }
  }

  async function fetchServerScore() {
    try {
      const res = await fetch('/api/matches');
      if (!res.ok) return;
      const data = await res.json();
      const match = (data.matches || []).find((m) => m.id === MATCH_ID);
      if (match && match.score) {
        applyServerScore({
          ...match.score,
          cycle: match.currentCycle ?? match.score.cycle ?? 1,
          innings: match.currentInnings ?? match.score.innings ?? 1,
          over: match.currentOver ?? match.score.over ?? 0,
        });
      }
    } catch {
      // Non-fatal; WS score events will update
    }
  }

  function createBallNode(ball) {
    const li = el('li', 'ball-item');
    li.dataset.seq = String(ball.seq);

    const top = el('div', 'ball-top');
    const left = el('span', '', `${ball.over}.${ball.ball} • ${ball.bowler} to ${ball.batsman}`);
    const rightText = ball.isWicket
      ? 'WICKET'
      : !ball.isLegal
        ? `${ball.runs === 0 ? 'Wide' : 'No-ball'} (+${ball.runs + ball.extras})`
        : `${ball.runs} run${ball.runs === 1 ? '' : 's'}`;
    const right = el('span', '', rightText);
    top.append(left, right);

    const comm = el('p', 'ball-commentary', ball.commentary || 'Commentary incoming...');
    li.append(top, comm);
    return li;
  }

  function appendBallIncremental(ball, announce = true) {
    if (state.seenSeqs.has(ball.seq)) return;
    state.seenSeqs.add(ball.seq);
    if (ball.seq > state.lastSeq) state.lastSeq = ball.seq;

    const prevBall = state.balls.length > 0 ? state.balls[state.balls.length - 1] : null;
    state.balls.push(ball);
    if (state.balls.length > MAX_DOM_BALLS) {
      state.balls.shift();
    }

    $('balls-empty').classList.add('hidden');
    const feed = $('ball-feed');
    feed.prepend(createBallNode(ball));
    while (feed.children.length > MAX_DOM_BALLS) {
      feed.removeChild(feed.lastElementChild);
    }

    renderOverChips();

    if (announce) {
      $('latest-ball-live').textContent =
        `Over ${ball.over}.${ball.ball}, ${ball.bowler} to ${ball.batsman}, ${ball.runs + ball.extras} runs${ball.isWicket ? ', wicket' : ''}.`;
    }

    if (
      state.token &&
      prevBall &&
      (ball.cycle !== prevBall.cycle ||
        ball.innings !== prevBall.innings ||
        ball.over !== prevBall.over)
    ) {
      loadPredictionState();
    }
  }

  async function loadInitialBalls() {
    $('match-loading').classList.remove('hidden');
    $('match-error').classList.add('hidden');

    try {
      const [matchesRes, ballsRes] = await Promise.all([
        fetch('/api/matches'),
        fetch(`/api/matches/${MATCH_ID}/balls?last=100`),
      ]);
      if (!matchesRes.ok || !ballsRes.ok) throw new Error('Failed');

      const [matchesData, ballsData] = await Promise.all([
        matchesRes.json(),
        ballsRes.json(),
      ]);

      const match = (matchesData.matches || []).find((m) => m.id === MATCH_ID);
      if (match && match.score) {
        applyServerScore({
          ...match.score,
          cycle: match.currentCycle ?? match.score.cycle ?? 1,
          innings: match.currentInnings ?? match.score.innings ?? 1,
          over: match.currentOver ?? match.score.over ?? 0,
        });
      }

      $('match-loading').classList.add('hidden');
      $('scoreboard-box').classList.remove('hidden');

      if (ballsData.balls.length === 0) {
        $('balls-empty').classList.remove('hidden');
      } else {
        for (const ball of ballsData.balls) {
          appendBallIncremental(ball, false);
        }
      }

      renderScoreboard();
      connectWebSocket();
    } catch {
      $('match-loading').classList.add('hidden');
      $('match-error').classList.remove('hidden');
    }
  }

  function connectWebSocket() {
    if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${window.location.host}/ws?matchId=${MATCH_ID}&since=${state.lastSeq}`;
    const ws = new WebSocket(url);
    state.ws = ws;

    ws.addEventListener('open', () => {
      state.reconnectAttempt = 0;
      setStatus('Live', 'status-live');
      fetchServerScore();
    });

    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg.type === 'ball') {
        appendBallIncremental(msg, true);
      } else if (msg.type === 'score') {
        applyServerScore(msg);
      } else if (msg.type === 'commentary') {
        const node = document.querySelector(`#ball-feed [data-seq="${msg.seq}"] .ball-commentary`);
        if (node) node.textContent = msg.text;
      } else if (msg.type === 'leaderboard') {
        renderLeaderboard(msg.leaderboard || []);
        if (state.token) loadPredictionState();
      } else if (msg.type === 'chat') {
        appendChatMessage(msg);
      }
    });

    ws.addEventListener('close', () => {
      setStatus('Reconnecting...', 'status-reconnecting');
      const delay = BACKOFF_MS[Math.min(state.reconnectAttempt, BACKOFF_MS.length - 1)];
      state.reconnectAttempt += 1;
      setTimeout(connectWebSocket, delay);
    });
  }

  function renderLeaderboard(rows) {
    $('lb-loading').classList.add('hidden');
    $('lb-error').classList.add('hidden');
    $('lb-retry').classList.add('hidden');

    const list = $('lb-list');
    list.textContent = '';

    if (!rows || rows.length === 0) {
      $('lb-empty').classList.remove('hidden');
      return;
    }

    $('lb-empty').classList.add('hidden');
    for (const row of rows.slice(0, 10)) {
      const li = el('li');
      li.append(
        el('span', '', `#${row.rank} ${row.name}`),
        el('strong', '', `${row.points} pts`)
      );
      list.appendChild(li);
    }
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

  async function loadPredictionState() {
    if (!state.token) return;
    try {
      const [nextRes, mineRes] = await Promise.all([
        fetch(`/api/matches/${MATCH_ID}/predictions/next`, { headers: authHeaders() }),
        fetch(`/api/matches/${MATCH_ID}/predictions/mine`, { headers: authHeaders() }),
      ]);

      if (nextRes.ok) {
        const next = await nextRes.json();
        state.nextPred = next;
        $('pred-next-label').textContent = next.prediction
          ? `Innings ${next.innings}, Over ${next.over + 1}: Predicted "${next.prediction.bucket}"`
          : `Predict runs for Innings ${next.innings}, Over ${next.over + 1}`;
        $('pred-submit').disabled = Boolean(next.prediction) || !state.selectedBucket;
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
            const pts = p.points_awarded === null ? 'Pending' : `${p.points_awarded} pts`;
            li.append(
              el('span', '', `Inn ${p.innings}, Ov ${p.over + 1} (${p.bucket})`),
              el('strong', '', pts)
            );
            list.appendChild(li);
          }
        }
      }
    } catch {
      // Non-fatal
    }
  }

  function appendChatMessage(msg) {
    $('chat-empty').classList.add('hidden');
    const list = $('chat-list');
    const nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;

    const li = el('li', 'chat-item');
    const author = el('strong', '', `${msg.name}: `);
    const body = document.createTextNode(msg.text);
    li.append(author, body);
    list.appendChild(li);

    if (nearBottom) {
      list.scrollTop = list.scrollHeight;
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
      }
    } catch {
      $('chat-loading').classList.add('hidden');
      $('chat-error').classList.remove('hidden');
      $('chat-retry').classList.remove('hidden');
    }
  }

  // Event listeners
  $('tab-login').addEventListener('click', () => setAuthMode('login'));
  $('tab-signup').addEventListener('click', () => setAuthMode('signup'));

  $('auth-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('auth-error');
    errEl.classList.add('hidden');

    const email = $('auth-email').value.trim();
    const password = $('auth-password').value;
    const name = $('auth-name').value.trim();
    const endpoint = state.mode === 'signup' ? '/api/auth/signup' : '/api/auth/login';
    const payload = state.mode === 'signup' ? { email, password, name } : { email, password };

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        errEl.textContent = data.error || 'Authentication failed';
        errEl.classList.remove('hidden');
        return;
      }
      saveAuth(data.token, data.user);
      updateAuthUI();
    } catch {
      errEl.textContent = 'Network error. Please try again.';
      errEl.classList.remove('hidden');
    }
  });

  $('logout-btn').addEventListener('click', () => {
    saveAuth(null, null);
    updateAuthUI();
  });

  document.querySelectorAll('.btn-bucket').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.selectedBucket = btn.dataset.bucket;
      document.querySelectorAll('.btn-bucket').forEach((b) => {
        b.setAttribute('aria-pressed', String(b === btn));
      });
      $('pred-submit').disabled = Boolean(state.nextPred?.prediction);
    });
  });

  $('pred-submit').addEventListener('click', async () => {
    if (!state.nextPred || !state.selectedBucket) return;
    const fb = $('pred-feedback');
    fb.classList.add('hidden');

    try {
      const res = await fetch(`/api/matches/${MATCH_ID}/predictions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders(),
        },
        body: JSON.stringify({
          innings: state.nextPred.innings,
          over: state.nextPred.over,
          bucket: state.selectedBucket,
        }),
      });
      const data = await res.json();
      fb.classList.remove('hidden', 'msg-error', 'msg-success');

      if (!res.ok) {
        fb.classList.add('msg-error');
        fb.textContent =
          res.status === 409
            ? 'You already predicted this over.'
            : data.error || 'Over is locked.';
        await loadPredictionState();
        return;
      }

      fb.classList.add('msg-success');
      fb.textContent = `Prediction saved for Over ${state.nextPred.over + 1}!`;
      await loadPredictionState();
    } catch {
      fb.classList.remove('hidden', 'msg-success');
      fb.classList.add('msg-error');
      fb.textContent = 'Network error saving prediction.';
    }
  });

  $('chat-input').addEventListener('input', (e) => {
    $('chat-counter').textContent = `${e.target.value.length}/300`;
  });

  $('chat-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('chat-input');
    const submit = $('chat-submit');
    const fb = $('chat-feedback');
    const text = input.value.trim();
    if (!text) return;

    fb.classList.add('hidden');
    input.disabled = true;
    submit.disabled = true;

    try {
      const res = await fetch(`/api/matches/${MATCH_ID}/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders(),
        },
        body: JSON.stringify({ text }),
      });
      const data = await res.json();
      if (!res.ok) {
        fb.textContent =
          res.status === 429
            ? 'Slow down! You can send up to 5 messages per 10 seconds.'
            : res.status === 422
              ? `Message blocked: ${data.reason || 'Inappropriate content'}`
              : data.error || 'Failed to send message';
        fb.classList.remove('hidden');
      } else {
        input.value = '';
        $('chat-counter').textContent = '0/300';
      }
    } catch {
      fb.textContent = 'Network error sending message.';
      fb.classList.remove('hidden');
    } finally {
      input.disabled = false;
      submit.disabled = false;
      input.focus();
    }
  });

  $('ask-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const question = $('ask-input').value.trim();
    if (!question) return;

    $('ask-loading').classList.remove('hidden');
    $('ask-error').classList.add('hidden');
    $('ask-answer').classList.add('hidden');

    try {
      const res = await fetch(`/api/matches/${MATCH_ID}/ask`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders(),
        },
        body: JSON.stringify({ question }),
      });
      const data = await res.json();
      $('ask-loading').classList.add('hidden');

      if (!res.ok) {
        $('ask-error').textContent = data.error || 'Could not answer question.';
        $('ask-error').classList.remove('hidden');
        return;
      }

      $('ask-answer').textContent = data.answer;
      $('ask-answer').classList.remove('hidden');
    } catch {
      $('ask-loading').classList.add('hidden');
      $('ask-error').textContent = 'Network error. Please try again.';
      $('ask-error').classList.remove('hidden');
    }
  });

  $('match-retry').addEventListener('click', loadInitialBalls);
  $('lb-retry').addEventListener('click', loadLeaderboard);
  $('chat-retry').addEventListener('click', loadChat);

  // Boot
  loadAuth();
  updateAuthUI();
  loadInitialBalls();
  loadLeaderboard();
  loadChat();
})();
