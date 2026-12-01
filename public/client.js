// Bouche-Trou — client (téléphone / navigateur)
(() => {
  const socket = io();
  const $app = document.getElementById('app');
  const $toast = document.getElementById('toast');
  const $conn = document.getElementById('conn');
  const $roomTag = document.getElementById('roomTag');

  // ---------- Identité ----------
  // sessionStorage : un onglet = un joueur, et on garde sa place si on recharge la page.
  const store = {
    get(k) { try { return sessionStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { v == null ? sessionStorage.removeItem(k) : sessionStorage.setItem(k, v); } catch {} },
    getName() { try { return localStorage.getItem('bt_name') || ''; } catch { return ''; } },
    setName(v) { try { localStorage.setItem('bt_name', v); } catch {} },
  };
  let playerId = store.get('bt_pid');
  if (!playerId) {
    playerId = Math.random().toString(36).slice(2) + Date.now().toString(36);
    store.set('bt_pid', playerId);
  }

  let S = null;          // dernier état reçu du serveur
  let renderedKey = '';  // pour ne pas effacer ce qu'on tape à chaque mise à jour
  let deadline = 0;      // heure locale de fin de la phase en cours
  let duration = 1;

  // ---------- Aides ----------
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function toast(msg) {
    $toast.textContent = msg;
    $toast.classList.remove('hidden');
    clearTimeout(toast.t);
    toast.t = setTimeout(() => $toast.classList.add('hidden'), 3000);
  }

  // Phrase avec les trous remplis (parts) ou affichés comme des blancs numérotés
  function sentence(text, parts) {
    const segs = text.split('___');
    let html = '';
    segs.forEach((seg, i) => {
      html += esc(seg);
      if (i < segs.length - 1) {
        if (parts) html += `<mark>${esc(parts[i] || '…')}</mark>`;
        else html += `<span class="blank">${segs.length > 2 ? i + 1 : '?'}</span>`;
      }
    });
    return html;
  }

  const me = () => S.players.find((p) => p.id === S.me);
  const isHost = () => S.hostId === S.me;
  const byScore = () => [...S.players].sort((a, b) => b.score - a.score);
  const MODE_LABEL = { trash: 'Trash 🔥', soft: 'Tranquille 😇', mix: 'Mix 🎲' };

  function roundHead() {
    const x2 = S.isFinalRound ? ' <span class="x2">· POINTS x2</span>' : '';
    return `
      <div class="round-head">
        <div class="round-label">Manche ${S.round}/${S.settings.rounds}${x2}</div>
        <div class="timer" id="timer"></div>
      </div>
      <div class="timerbar"><div id="timerbar"></div></div>`;
  }

  function shareLink() {
    return `${location.origin}/?code=${S.code}`;
  }

  // ---------- Écrans ----------
  function viewHome() {
    const urlCode = new URLSearchParams(location.search).get('code') || '';
    const name = esc(store.getName());
    $roomTag.classList.add('hidden');
    $app.innerHTML = `
      <div class="hero">
        <h1>Complète.<br>Fais rire.<br>Gagne.</h1>
        <p>Une phrase à trous, 60 secondes pour écrire la pire connerie possible, puis tout le monde vote pour la plus drôle.</p>
      </div>
      <div class="card">
        <label for="name">Ton pseudo</label>
        <input id="name" type="text" maxlength="16" placeholder="Ex : Gégé" value="${name}" autocomplete="off" />
        ${urlCode ? `
          <button class="btn" id="joinUrl">Rejoindre la partie ${esc(urlCode.toUpperCase())}</button>
          <div class="or">ou</div>
          <button class="btn ghost" id="create">Créer une nouvelle partie</button>
        ` : `
          <button class="btn" id="create">Créer une partie</button>
          <div class="or">ou rejoindre avec un code</div>
          <div class="row">
            <input id="code" class="code-input" type="text" maxlength="4" placeholder="ABCD" autocomplete="off" />
          </div>
          <button class="btn alt" id="join">Rejoindre</button>
        `}
      </div>`;

    const getName = () => {
      const n = document.getElementById('name').value.trim();
      if (!n) { toast('Choisis un pseudo !'); return null; }
      store.setName(n);
      return n;
    };
    document.getElementById('create').onclick = () => {
      const n = getName(); if (n) socket.emit('create', { name: n, playerId });
    };
    const join = (code) => {
      const n = getName(); if (!n) return;
      if (!code || code.length !== 4) return toast('Le code fait 4 lettres.');
      socket.emit('join', { code, name: n, playerId });
    };
    const $join = document.getElementById('join');
    if ($join) {
      const $code = document.getElementById('code');
      $join.onclick = () => join($code.value.trim().toUpperCase());
      $code.onkeydown = (e) => { if (e.key === 'Enter') $join.click(); };
    }
    const $joinUrl = document.getElementById('joinUrl');
    if ($joinUrl) $joinUrl.onclick = () => join(urlCode.toUpperCase());
  }

  function viewLobby() {
    const host = isHost();
    const online = S.players.filter((p) => p.connected).length;
    const missing = Math.max(0, S.minPlayers - online);
    const seg = (key, options) => options.map(([v, label]) =>
      `<button data-k="${key}" data-v="${v}" class="${S.settings[key] === v ? 'on' : ''}" ${host ? '' : 'disabled'}>${label}</button>`
    ).join('');

    $app.innerHTML = `
      <div class="card center">
        <h3>Code de la partie</h3>
        <div class="code-big">${esc(S.code)}</div>
        <button class="btn alt" id="share">📲 Partager le lien</button>
      </div>
      <div class="card">
        <h3>Joueurs (${S.players.length})</h3>
        <ul class="players">
          ${S.players.map((p) => `
            <li class="${p.connected ? '' : 'off'}">
              <span class="${p.id === S.me ? 'me' : ''}">${esc(p.name)}${p.id === S.me ? ' (toi)' : ''}</span>
              ${p.id === S.hostId ? '<span class="badge host">👑 Hôte</span>' : p.connected ? '' : '<span class="badge">déco</span>'}
            </li>`).join('')}
        </ul>
      </div>
      <div class="card">
        <h3>Réglages ${host ? '' : '<span class="muted">(choisis par l\'hôte)</span>'}</h3>
        <div class="setting">
          <label>Mode</label>
          <div class="seg">${seg('mode', [['trash', 'Trash 🔥'], ['mix', 'Mix 🎲'], ['soft', 'Tranquille 😇']])}</div>
        </div>
        <div class="setting">
          <label>Nombre de manches</label>
          <div class="seg">${seg('rounds', [[3, '3'], [5, '5'], [10, '10']])}</div>
          <small>60 s pour écrire · 7 s de vote par phrase · 🔥 +100 · 😐 0 · 💩 −50 · dernière manche x2</small>
        </div>
      </div>
      ${host
        ? `<button class="btn" id="start" ${missing ? 'disabled' : ''}>${missing ? `Encore ${missing} joueur${missing > 1 ? 's' : ''} minimum…` : '🚀 Lancer la partie'}</button>`
        : `<div class="waiting"><div class="big-emoji">⏳</div><p class="muted">L'hôte va lancer la partie…</p></div>`}
      <button class="btn ghost" id="leave">Quitter</button>`;

    document.getElementById('share').onclick = async () => {
      const url = shareLink();
      if (navigator.share) {
        try { await navigator.share({ title: 'Bouche-Trou', text: `Viens jouer à Bouche-Trou ! Code : ${S.code}`, url }); return; } catch {}
      }
      try { await navigator.clipboard.writeText(url); toast('Lien copié !'); }
      catch { prompt('Copie ce lien :', url); }
    };
    $app.querySelectorAll('.seg button').forEach((b) => {
      b.onclick = () => {
        const k = b.dataset.k;
        socket.emit('settings', { [k]: k === 'rounds' ? Number(b.dataset.v) : b.dataset.v });
      };
    });
    const $start = document.getElementById('start');
    if ($start) $start.onclick = () => socket.emit('start');
    document.getElementById('leave').onclick = leave;
  }

  function viewWriting() {
    const p = S.prompt;
    if (S.myAnswer) {
      $app.innerHTML = `
        ${roundHead()}
        <div class="card"><div class="sentence">${sentence(p.text, S.myAnswer)}</div></div>
        <div class="waiting"><div class="big-emoji">😏</div><p><b>Réponse envoyée !</b><br><span class="muted">On attend les autres…</span></p></div>
        <div class="card"><h3>Qui a répondu</h3><div class="chips" id="chips"></div></div>`;
      updateChips('answered');
      return;
    }
    const fields = Array.from({ length: p.blanks }, (_, i) => `
      <div class="field">
        ${p.blanks > 1 ? `<label for="a${i}">Trou ${i + 1}</label>` : ''}
        <input id="a${i}" type="text" maxlength="${S.maxAnswer}" placeholder="${i === 0 ? 'Ta connerie ici…' : 'Et là…'}" autocomplete="off" enterkeyhint="${i === p.blanks - 1 ? 'send' : 'next'}" />
        <div class="counter" id="c${i}">0/${S.maxAnswer}</div>
      </div>`).join('');

    $app.innerHTML = `
      ${roundHead()}
      <div class="prompt">${sentence(p.text)}</div>
      <div class="card">
        ${fields}
        <div class="preview sentence" id="preview">${sentence(p.text, [])}</div>
        <button class="btn" id="send">Envoyer 🚀</button>
      </div>
      <div class="card"><h3>Qui a répondu</h3><div class="chips" id="chips"></div></div>`;

    const inputs = Array.from({ length: p.blanks }, (_, i) => document.getElementById('a' + i));
    const refresh = () => {
      document.getElementById('preview').innerHTML = sentence(p.text, inputs.map((x) => x.value.trim()));
      inputs.forEach((x, i) => { document.getElementById('c' + i).textContent = `${x.value.length}/${S.maxAnswer}`; });
    };
    inputs.forEach((x, i) => {
      x.oninput = refresh;
      x.onkeydown = (e) => {
        if (e.key !== 'Enter') return;
        if (i < inputs.length - 1) inputs[i + 1].focus(); else document.getElementById('send').click();
      };
    });
    document.getElementById('send').onclick = () => {
      const parts = inputs.map((x) => x.value.trim());
      const empty = parts.findIndex((t) => !t);
      if (empty !== -1) { inputs[empty].focus(); return toast(p.blanks > 1 ? `Remplis le trou ${empty + 1} !` : 'Écris quelque chose !'); }
      socket.emit('answer', parts);
    };
    inputs[0].focus();
    updateChips('answered');
  }

  function updateChips(flag) {
    const el = document.getElementById('chips');
    if (!el) return;
    el.innerHTML = S.players.filter((p) => p.connected).map((p) =>
      `<span class="chip ${p[flag] ? 'done' : ''}">${p[flag] ? '✓ ' : ''}${esc(p.name)}</span>`).join('');
  }

  const VOTES = [['fire', '🔥', 'Excellent'], ['meh', '😐', 'Bof'], ['poop', '💩', 'Nul']];

  function tallyHTML(t) {
    return `<div class="tally">${VOTES.map(([k, e]) => `<span class="t-${k}">${e} ${t[k]}</span>`).join('')}</div>`;
  }

  function viewReveal() {
    const r = S.reveal;
    const p = S.prompt;
    let bottom;
    if (r.phase === 'tally') {
      const banger = r.tally.fire >= 2 && r.tally.meh === 0 && r.tally.poop === 0;
      bottom = `${tallyHTML(r.tally)}${banger ? '<div class="banger">BANGER 🔥🔥🔥</div>' : ''}`;
    } else if (r.mine) {
      bottom = '<div class="mine-msg">🤫 C\'est la tienne.<br><span class="muted">Garde ton sérieux…</span></div>';
    } else {
      bottom = `<div class="vote-btns">${VOTES.map(([k, e, label]) => `
        <button class="vote-btn v-${k} ${r.myVote === k ? 'on' : ''} ${r.myVote && r.myVote !== k ? 'off' : ''}" data-k="${k}">
          <span class="ve">${e}</span><span class="vl">${label}</span>
        </button>`).join('')}</div>`;
    }
    $app.innerHTML = `
      <div class="round-head">
        <div class="round-label">Phrase ${r.index + 1}/${r.total}${S.isFinalRound ? ' <span class="x2">· x2</span>' : ''}</div>
        <div class="timer" id="timer"></div>
      </div>
      <div class="timerbar"><div id="timerbar"></div></div>
      <div class="reveal-card ${r.phase === 'tally' ? 'done' : ''}">
        <div class="sentence big">${sentence(p.text, r.parts)}</div>
      </div>
      ${bottom}
      ${r.phase === 'vote' ? `<p class="center muted">${r.votedCount}/${r.eligibleCount} ont voté</p>` : ''}`;
    $app.querySelectorAll('.vote-btn').forEach((b) => {
      b.onclick = () => socket.emit('vote', b.dataset.k);
    });
  }

  function scoreboardHTML() {
    return `<ul class="scoreboard">${byScore().map((p, i) => `
      <li><span><span class="rank">${i + 1}.</span>${esc(p.name)}${p.id === S.me ? ' <span class="muted">(toi)</span>' : ''}</span><span class="pts">${p.score}</span></li>`).join('')}
    </ul>`;
  }

  const signed = (n) => (n > 0 ? '+' : '') + n;

  function viewResults() {
    const last = S.round >= S.settings.rounds;
    const res = S.results.length === 0
      ? '<div class="card center"><p>Personne n\'a répondu… Bande de lâches. 🐔</p></div>'
      : S.results.map((r, i) => `
        <div class="result ${r.points > 0 && r.points === S.results[0].points ? 'win' : ''}">
          <div class="sentence">${sentence(r.promptText, r.parts)}</div>
          <div class="result-foot">
            <span class="author">${r.points > 0 && r.points === S.results[0].points ? '🏆 ' : ''}${esc(r.authorName)}${r.banger ? '<span class="unanimous">BANGER</span>' : ''}</span>
            <span class="pts ${r.points < 0 ? 'neg' : ''}">${signed(r.points)}</span>
          </div>
          ${tallyHTML(r)}
        </div>`).join('');

    $app.innerHTML = `
      <div class="round-head"><div class="round-label">Fin de la manche ${S.round}/${S.settings.rounds}</div></div>
      ${res}
      <div class="card"><h3>Classement</h3>${scoreboardHTML()}</div>
      ${isHost()
        ? `<button class="btn" id="next">${last ? '🎬 Voir le best-of' : 'Manche suivante →'}</button>`
        : `<p class="center muted">On attend que l'hôte lance la suite… 👑</p>`}`;
    const $next = document.getElementById('next');
    if ($next) $next.onclick = () => socket.emit('next');
  }

  function viewBestof() {
    const { item, index, total } = S.bestof;
    const title = item.kind === 'flop'
      ? '💩 Le flop de la partie'
      : item.rank === 1 ? '👑 La meilleure phrase de la partie' : `🏅 Numéro ${item.rank}`;
    $app.innerHTML = `
      <div class="round-head">
        <div class="round-label">Best-of · ${index + 1}/${total}</div>
        <div class="timer" id="timer"></div>
      </div>
      <div class="timerbar"><div id="timerbar"></div></div>
      <h2 class="center bestof-title ${item.kind}">${title}</h2>
      <div class="reveal-card done">
        <div class="sentence big">${sentence(item.promptText, item.parts)}</div>
      </div>
      <p class="center bestof-author">${item.kind === 'flop' ? 'Signé' : 'Par'} <b>${esc(item.authorName)}</b>${item.banger ? ' <span class="unanimous">BANGER</span>' : ''}</p>
      ${tallyHTML(item)}
      ${isHost() ? `<button class="btn ghost" id="next">${index + 1 < total ? 'Suivant →' : 'Voir le podium 🏆'}</button>` : ''}`;
    const $next = document.getElementById('next');
    if ($next) $next.onclick = () => socket.emit('next');
  }

  function viewFinal() {
    const ranked = byScore();
    const [a, b, c] = ranked;
    const step = (p, cls, n) => p ? `
      <div class="step ${cls}">
        ${n === 1 ? '<div class="crown">👑</div>' : ''}
        <div class="name">${esc(p.name)}</div>
        <div class="score">${p.score} pts</div>
        <div class="block">${n}</div>
      </div>` : '<div class="step"></div>';
    const winnerIsMe = a && a.id === S.me;
    $app.innerHTML = `
      <div class="hero">
        <h1>${winnerIsMe ? 'T\'as gagné ! 🎉' : `${esc(a ? a.name : '?')} gagne !`}</h1>
        <p>${winnerIsMe ? 'Le roi des conneries, c\'est toi.' : 'Les autres, vous ferez mieux la prochaine fois.'}</p>
      </div>
      <div class="podium">${step(b, 'p2', 2)}${step(a, 'p1', 1)}${step(c, 'p3', 3)}</div>
      <div class="card"><h3>Classement final</h3>${scoreboardHTML()}</div>
      ${isHost()
        ? '<button class="btn" id="again">🔁 Rejouer avec la même bande</button>'
        : '<p class="center muted">L\'hôte peut relancer une partie…</p>'}
      <button class="btn ghost" id="leave">Quitter</button>`;
    const $again = document.getElementById('again');
    if ($again) $again.onclick = () => socket.emit('playAgain');
    document.getElementById('leave').onclick = leave;
  }

  // ---------- Rendu ----------
  function render() {
    if (!S) { renderedKey = 'home'; return viewHome(); }
    $roomTag.textContent = S.code;
    $roomTag.classList.remove('hidden');

    let key = `${S.state}:${S.round}`;
    if (S.state === 'writing') key += ':' + (S.myAnswer ? 1 : 0);
    if (S.state === 'reveal') key += `:${S.reveal.index}:${S.reveal.phase}:${S.reveal.myVote}:${S.reveal.votedCount}`;
    if (S.state === 'bestof') key += ':' + S.bestof.index;

    // Pendant l'écriture, on ne reconstruit pas l'écran (sinon le texte tapé serait effacé)
    if (key === renderedKey && S.state === 'writing') { updateChips('answered'); return; }
    renderedKey = key;

    ({ lobby: viewLobby, writing: viewWriting, reveal: viewReveal, results: viewResults, bestof: viewBestof, final: viewFinal })[S.state]();
    tick();
  }

  function tick() {
    const $t = document.getElementById('timer');
    const $b = document.getElementById('timerbar');
    if (!$t || !S) return;
    const left = Math.max(0, deadline - Date.now());
    const sec = Math.ceil(left / 1000);
    $t.textContent = sec + 's';
    $t.classList.toggle('hurry', S.state === 'writing' ? sec <= 10 : S.state === 'reveal' && S.reveal.phase === 'vote' && sec <= 3);
    if ($b) $b.style.width = (100 * left / duration) + '%';
  }
  setInterval(tick, 250);

  function leave() {
    socket.emit('leave');
    S = null;
    store.set('bt_code', null);
    history.replaceState(null, '', '/');
    render();
  }

  // ---------- Socket ----------
  socket.on('connect', () => {
    $conn.classList.add('hidden');
    const code = store.get('bt_code');
    if (code) socket.emit('join', { code, name: store.getName(), playerId });
  });
  socket.on('disconnect', () => $conn.classList.remove('hidden'));

  socket.on('state', (s) => {
    const wasNull = !S;
    S = s;
    // le serveur a pu nous rendre une ancienne place (même pseudo) : on adopte son identifiant
    if (s.me && s.me !== playerId) { playerId = s.me; store.set('bt_pid', playerId); }
    deadline = Date.now() + s.remaining;
    duration = s.phaseDuration || 1;
    store.set('bt_code', s.code);
    if (wasNull) history.replaceState(null, '', `/?code=${s.code}`);
    render();
  });

  socket.on('errorMsg', (msg) => {
    toast(msg);
    // La partie n'existe plus : retour à l'accueil
    if (!S && store.get('bt_code') && /existe pas/.test(msg)) {
      store.set('bt_code', null);
      history.replaceState(null, '', '/');
      render();
    }
  });

  setTimeout(() => { if (!socket.connected) $conn.classList.remove('hidden'); }, 1500);
  render();
})();
