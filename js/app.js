'use strict';

(function () {
  const SPEAKER = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="square" stroke-linejoin="miter" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4V5Z"/><path d="M15 9a4 4 0 0 1 0 6M18 5a9 9 0 0 1 0 14"/></svg>';
  const CHECK = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="square" stroke-linejoin="miter" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>';
  const SEARCH_ICON = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="m16 16 5 5"/></svg>';

  const DB = window.LocalDB;
  const synth = window.speechSynthesis;
  let voices = [];
  let speaking = null;
  let runToken = 0;
  let queueActive = false;
  let heldUtterance = null;
  let speechWatchdog = null;
  let googleVoiceFailed = false;

  // Live state synchronized with LocalDB (localStorage + linked progress.json)
  let known = new Set();
  let showZh = false;
  let audioRate = 0.85;
  let levelFilter = 'ALL';
  let showGuide = false;

  function hydrateFromDB() {
    const st = DB.getState();
    known = new Set(st.mastered || []);
    showZh = Boolean(st.preferences && st.preferences.showZh);
    audioRate = (st.preferences && typeof st.preferences.audioRate === 'number') ? st.preferences.audioRate : 0.85;
  }

  function persistToDB() {
    const st = DB.getState();
    st.mastered = [...known];
    st.preferences.showZh = showZh;
    st.preferences.audioRate = audioRate;
    DB.commit();
  }

  function recordQuizResult(lessonId, mode, score, total) {
    const st = DB.getState();
    st.quizHistory.push({
      lesson: lessonId,
      mode,
      score,
      total,
      at: new Date().toISOString()
    });
    if (st.quizHistory.length > 200) st.quizHistory = st.quizHistory.slice(-200);
    persistToDB();
  }

  hydrateFromDB();

  function itemKey(lessonId, groupId, idx) {
    return `${lessonId}:${groupId}-${idx}`;
  }

  function lessonItems(lesson) {
    return lesson.groups.flatMap(g =>
      g.items.map((a, i) => ({
        key: itemKey(lesson.id, g.id, i),
        id: `${g.id}-${i}`,
        group: g.id,
        fr: a[0],
        en: a[1],
        zh: a[2] || '',
        gender: a[3] || ''
      }))
    );
  }

  function countKnownForLesson(lesson) {
    const items = lessonItems(lesson);
    let n = 0;
    for (const w of items) if (known.has(w.key)) n++;
    return { known: n, total: items.length };
  }

  function norm(s) {
    return s.normalize('NFC').toLowerCase().replace(/[’‘]/g, "'").replace(/[.?!]/g, '').replace(/\s+/g, ' ').trim();
  }

  function el(tag, clazz, text, parent) {
    const node = document.createElement(tag);
    if (clazz) node.className = clazz;
    if (text !== undefined && text !== null) node.textContent = text;
    if (parent) parent.append(node);
    return node;
  }

  function btn(text, clazz, fn, label) {
    const b = document.createElement('button');
    b.className = clazz;
    b.type = 'button';
    b.textContent = text;
    b.onclick = fn;
    if (label) b.setAttribute('aria-label', label);
    return b;
  }

  function iconBtn(html, clazz, fn, label) {
    const b = btn('', clazz, fn, label);
    b.innerHTML = html;
    b.title = label;
    return b;
  }

  function langToggleButton(onChange) {
    const b = btn(showZh ? '✓ 中文' : '+ 中文', 'lang-toggle' + (showZh ? ' active' : ''), () => {
      showZh = !showZh;
      persistToDB();
      onChange();
    }, 'Toggle Chinese translation');
    b.setAttribute('aria-pressed', String(showZh));
    return b;
  }

  function appendDBControls(container, compact = false) {
    const st = DB.getStatus();
    if (st.mode === 'linked') {
      const badge = el('span', 'db-badge', null, container);
      el('span', 'db-dot', '', badge);
      badge.append(document.createTextNode(st.name));
      if (!compact) {
        container.append(btn('Unlink', 'db-btn', () => DB.unlink(), 'Unlink local database file'));
      }
    } else if (st.mode === 'reconnect') {
      container.append(btn(`Reconnect ${st.name}`, 'db-btn accent', () => DB.reconnect(), 'Reconnect local database file'));
    } else if (st.mode === 'unlinked') {
      container.append(btn('Link DB', 'db-btn', () => DB.linkExisting(), 'Link existing progress.json file'));
      if (!compact) {
        container.append(btn('New DB', 'db-btn', () => DB.createNew(), 'Create new progress.json file'));
      }
    } else {
      if (!compact) {
        container.append(btn('Import DB', 'db-btn', () => DB.importFile(), 'Import progress.json'));
        container.append(btn('Export DB', 'db-btn', () => DB.exportFile(), 'Export progress.json'));
      }
    }
  }

  function voiceRank(v) {
    const n = (v.name || '').toLowerCase();
    let score = 0;
    if (/google/.test(n)) score = 4;
    else if (/neural|natural|premium|enhanced|studio/.test(n)) score = 3;
    else if (/audrey|aurélie|aurelie|denise|henri|thomas/.test(n)) score = 1;
    if (v.localService) score += 0.5;
    return score;
  }

  function updateVoices() {
    if (!synth) return;
    // Strictly Metropolitan France French (fr-FR) only — never fr-CA
    voices = synth.getVoices().filter(v => /^fr[-_]FR$/i.test(v.lang));
    voices.sort((a, b) => voiceRank(b) - voiceRank(a));
  }
  if (synth) {
    updateVoices();
    synth.addEventListener('voiceschanged', updateVoices);
  }

  function setStatus(t) {
    const node = document.getElementById('audioStatus');
    if (node) node.textContent = t || '';
  }

  function markSpeaking(id) {
    speaking = id;
    document.querySelectorAll('[data-speak-id]').forEach(x => {
      x.classList.toggle('speaking', x.dataset.speakId === id);
    });
  }

  function clearWatchdog() {
    if (speechWatchdog) {
      clearTimeout(speechWatchdog);
      speechWatchdog = null;
    }
  }

  function stopAudio(silent = false) {
    runToken++;
    queueActive = false;
    clearWatchdog();
    if (synth) synth.cancel();
    heldUtterance = null;
    markSpeaking(null);
    const stopBtn = document.getElementById('stop');
    const playBtn = document.getElementById('playAll');
    if (stopBtn) stopBtn.disabled = true;
    if (playBtn) playBtn.disabled = false;
    if (!silent) setStatus('');
  }

  function pickVoice(startIdx) {
    for (let i = startIdx; i < voices.length; i++) {
      const v = voices[i];
      if (googleVoiceFailed && /google/i.test(v.name || '') && !v.localService) continue;
      return { voice: v, idx: i };
    }
    return { voice: null, idx: voices.length };
  }

  function speakText(text, speakId, token, onEnd, startIdx = 0) {
    if (!synth) {
      setStatus('Audio unavailable');
      return;
    }
    if (!voices.length) updateVoices();
    clearWatchdog();

    const clean = text.replace(/^\s*[—–-]\s*/, '').trim();
    const { voice: selected, idx: usedIdx } = pickVoice(startIdx);
    const u = new SpeechSynthesisUtterance(clean);
    heldUtterance = u;
    u.lang = 'fr-FR';
    u.rate = audioRate;
    if (selected) {
      u.voice = selected;
      u.lang = 'fr-FR';
    }

    let started = false;
    let settled = false;
    const stopBtn = document.getElementById('stop');
    const playBtn = document.getElementById('playAll');

    const tryFallback = () => {
      if (settled || token !== runToken) return false;
      clearWatchdog();
      if (selected && /google/i.test(selected.name || '') && !selected.localService) {
        googleVoiceFailed = true;
      }
      const next = pickVoice(usedIdx + 1);
      if (next.voice) {
        settled = true;
        synth.cancel();
        speakText(text, speakId, token, onEnd, next.idx);
        return true;
      }
      return false;
    };

    markSpeaking(speakId);
    if (stopBtn) stopBtn.disabled = false;
    setStatus(clean.length > 36 ? clean.slice(0, 36) + '…' : clean);

    u.onstart = () => {
      if (token !== runToken) return;
      started = true;
      clearWatchdog();
    };

    u.onend = () => {
      if (settled || token !== runToken) return;
      settled = true;
      clearWatchdog();
      heldUtterance = null;
      markSpeaking(null);
      if (onEnd) onEnd();
      else {
        if (stopBtn) stopBtn.disabled = true;
        setStatus('');
      }
    };

    u.onerror = () => {
      if (settled || token !== runToken) return;
      if (!started && tryFallback()) return;
      settled = true;
      clearWatchdog();
      heldUtterance = null;
      queueActive = false;
      markSpeaking(null);
      if (stopBtn) stopBtn.disabled = true;
      if (playBtn) playBtn.disabled = false;
      setStatus('Audio playback unavailable');
    };

    if (selected && !selected.localService) {
      speechWatchdog = setTimeout(() => {
        if (!started && !settled && token === runToken) {
          tryFallback();
        }
      }, 1800);
    }

    synth.speak(u);
  }

  function speak(text, speakId) {
    stopAudio(true);
    speakText(text, speakId, runToken, null);
  }

  function shuffled(items) {
    const list = [...items];
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [list[i], list[j]] = [list[j], list[i]];
    }
    return list;
  }

  function visualFor(lesson, w, quiz = false) {
    const vis = lesson.visual;
    if (!vis || !vis.groups.includes(w.group)) return null;

    const visual = btn('', 'visual-button' + (quiz ? ' quiz-image' : ''), () => speak(w.fr, w.key), quiz ? 'Play pronunciation' : 'Pronounce ' + w.fr);

    if (w.group !== vis.diagramGroup) {
      const offset = vis.groupOffsets[w.group] || 0;
      const index = offset + Number(w.id.split('-').pop());
      const cols = vis.spriteX.length - 1;
      const x = index % cols;
      const y = Math.floor(index / cols);
      const x0 = vis.spriteX[x] + 2;
      const y0 = vis.spriteY[y] + 2;
      const ww = vis.spriteX[x + 1] - vis.spriteX[x] - 4;
      const hh = vis.spriteY[y + 1] - vis.spriteY[y] - 4;
      const totalW = vis.spriteX[vis.spriteX.length - 1];
      const totalH = vis.spriteY[vis.spriteY.length - 1];

      const photo = el('span', 'photo-tile', '', visual);
      photo.style.backgroundImage = `url("${vis.sprite}")`;
      photo.style.aspectRatio = `${ww}/${hh}`;
      photo.style.backgroundSize = `${(totalW / ww) * 100}% ${(totalH / hh) * 100}%`;
      photo.style.backgroundPosition = `${(x0 / (totalW - ww)) * 100}% ${(y0 / (totalH - hh)) * 100}%`;
      photo.setAttribute('role', 'img');
      photo.setAttribute('aria-label', quiz ? 'Vocabulary image' : w.en);

      if (vis.genderMarks && vis.genderMarks[w.fr]) {
        el('span', 'gender-symbol', vis.genderMarks[w.fr], visual);
      }
    } else {
      const scene = el('span', 'position-scene', '', visual);
      const ref = el('span', 'reference-box', '', scene);
      const ball = el('span', 'orange-ball', '', scene);
      scene.setAttribute('role', 'img');
      scene.setAttribute('aria-label', quiz ? 'Preposition diagram' : w.en);

      const cfg = (vis.positions && vis.positions[w.fr]) || [50, 50];
      ball.style.left = cfg[0] + '%';
      ball.style.top = cfg[1] + '%';
      if (w.fr === 'dans') {
        ref.style.background = 'var(--paper)';
        ref.style.border = '3px solid var(--ink)';
      }
      if (w.fr === 'derrière') {
        ball.style.zIndex = '1';
        ball.style.top = '35%';
      }
      if (w.fr === 'devant') {
        ball.style.zIndex = '4';
        ball.style.width = '17%';
        ball.style.top = '66%';
        ball.style.boxShadow = '0 0 0 2px var(--paper)';
      }
      if (w.fr === 'à gauche de' || w.fr === 'à droite de') {
        el('span', 'scene-direction ' + (w.fr === 'à gauche de' ? 'left' : 'right'), '', scene);
      }
      if (w.fr === 'entre') {
        ref.style.left = '13%';
        ref.style.width = '23%';
        const other = el('span', 'reference-box', '', scene);
        other.style.left = '64%';
        other.style.width = '23%';
      }
    }

    const mark = el('span', 'visual-overlay', '', visual);
    mark.innerHTML = SPEAKER;
    mark.setAttribute('aria-hidden', 'true');
    return visual;
  }

  // ---------------- Directory View ----------------
  function renderDirectory() {
    stopAudio(true);
    const manifest = window.COURSE_MANIFEST;
    document.title = showZh ? `${manifest.title} — ${manifest.zhTitle}` : `${manifest.title} — Interactive French`;

    const root = document.getElementById('app');
    root.replaceChildren();

    const levels = [...new Set(manifest.units.map(u => u.level).filter(Boolean))];
    const visibleUnits = (levelFilter !== 'ALL' && levels.includes(levelFilter))
      ? manifest.units.filter(u => u.level === levelFilter)
      : manifest.units;

    let totalWords = 0;
    let totalKnown = 0;
    let totalLessons = 0;
    for (const unit of visibleUnits) {
      for (const meta of unit.lessons) {
        const lesson = window.LESSONS[meta.id];
        if (!lesson) continue;
        totalLessons++;
        const stats = countKnownForLesson(lesson);
        totalWords += stats.total;
        totalKnown += stats.known;
      }
    }
    const pct = totalWords ? Math.round((100 * totalKnown) / totalWords) : 0;

    const header = el('header', '', null, root);
    const hGrid = el('div', 'shell header-grid', null, header);
    const hLeft = el('div', '', null, hGrid);
    el('div', 'eyebrow', manifest.eyebrow, hLeft);
    el('h1', '', manifest.title, hLeft);
    el('p', 'subtitle', showZh && manifest.zhSubtitle ? `${manifest.subtitle} · ${manifest.zhSubtitle}` : manifest.subtitle, hLeft);

    const kpi = el('div', 'kpi', null, hGrid);
    el('div', 'kpi-label', 'Progression', kpi);
    const kVal = el('div', 'kpi-value', null, kpi);
    el('b', '', String(totalKnown).padStart(2, '0'), kVal);
    el('span', '', ` / ${totalWords}`, kVal);
    const prog = el('div', 'progress', null, kpi);
    const fill = el('div', '', null, prog);
    fill.style.width = pct + '%';

    const main = el('main', 'shell', null, root);

    if (levels.length > 1) {
      const lBar = el('div', 'level-bar', null, main);
      const lTabs = el('div', 'tabs', null, lBar);
      const levelMeta = manifest.levelLabels || {};
      const opts = ['ALL', ...levels];
      for (const lv of opts) {
        const count = manifest.units
          .filter(u => lv === 'ALL' || u.level === lv)
          .reduce((acc, u) => acc + u.lessons.filter(m => window.LESSONS[m.id]).length, 0);
        const label = lv === 'ALL'
          ? `All (${count})`
          : `${levelMeta[lv] || lv} (${count})`;
        lTabs.append(btn(label, levelFilter === lv ? 'active' : '', () => {
          levelFilter = lv;
          renderDirectory();
        }));
      }
      const gLabel = showZh ? '教材指南' : 'Curriculum Guide';
      lBar.append(btn(showGuide ? `− ${gLabel}` : `+ ${gLabel}`, 'guide-toggle' + (showGuide ? ' active' : ''), () => {
        showGuide = !showGuide;
        renderDirectory();
      }));
    }

    const bar = el('div', 'dir-actions', null, main);
    const statsEl = el('div', 'dir-stats', null, bar);
    statsEl.innerHTML = `<span>LESSONS <strong>${totalLessons}</strong></span><span>ITEMS <strong>${totalWords}</strong></span><span>MASTERED <strong>${pct}%</strong></span>`;
    const barRight = el('div', 'dir-controls', null, bar);
    appendDBControls(barRight, false);
    barRight.append(langToggleButton(renderDirectory));
    if (totalKnown > 0) {
      barRight.append(btn('Reset', 'btn ghost', () => {
        if (confirm('Clear mastered progress across all lessons?')) {
          known.clear();
          persistToDB();
          renderDirectory();
        }
      }));
    }

    if (showGuide) {
      const guides = [
        {
          cover: 'assets/covers/taxi-a1.jpg',
          level: 'A1 · FOUNDATION (36 LESSONS)',
          title: 'Le Nouveau Taxi! 1',
          desc: 'Built for beginners to establish Metropolitan French pronunciation, noun gender, and core tenses (present, imperative, passé composé, imparfait, future) through everyday dialogues.',
          zh: '适合零基础建立标准法语语音语感、名词性数与基础时态框架（现在时、命令式、复合过去时、未完成过去时与将来时），通过高频日常对话稳步进阶。'
        },
        {
          cover: 'assets/covers/taxi-a2.jpg',
          level: 'A2 · ELEMENTARY (27 LESSONS)',
          title: 'Le Nouveau Taxi! 2',
          desc: 'Bridges survival French to independent expression: object pronouns, relative clauses, conditionnel présent, and narrative past tenses across city life, health, work, and travel.',
          zh: '衔接基础与独立表达：系统掌握宾语代词、关系代词、条件式现在时与过去叙事时态，覆盖城市生活、健康、职场与旅行场景。'
        },
        {
          cover: 'assets/covers/taxi-b1.jpg',
          level: 'B1 · INTERMEDIATE (18 LESSONS)',
          title: 'Le Nouveau Taxi! 3',
          desc: 'Develops structured argumentation and nuance—cause, consequence, hypothesis, and subjunctive—through authentic topics in European society, culture, and urban change.',
          zh: '训练清晰论证与语态层次（因果、假设、虚拟式与复杂句衔接），围绕欧洲社会、文化、城市变迁与代际议题展开深度学习。'
        },
        {
          cover: 'assets/covers/alter-ego-b2.jpg',
          level: 'B2 · UPPER-INTERMEDIATE (32 LESSONS)',
          title: 'Alter Ego+ 4 (B2)',
          desc: 'Designed for independent learners tackling authentic social debates—identity, health, migration, cities, work, culture, Francophonie—with advanced subjunctive, passive, and DELF B2 rhetoric.',
          zh: '围绕当代法语社会议题（身份、医疗、迁徙、城市、职场、感官艺术、法语世界与未来展望），系统训练虚拟式、被动语态、让步从句与 DELF B2 思辨表达。'
        }
      ];
      const gGrid = el('section', 'guide-grid', null, main);
      for (const g of guides) {
        const card = el('article', 'guide-card', null, gGrid);
        const img = document.createElement('img');
        img.className = 'guide-cover';
        img.src = g.cover;
        img.alt = g.title;
        card.append(img);
        const body = el('div', '', null, card);
        el('div', 'guide-level', g.level, body);
        el('h3', 'guide-title', g.title, body);
        el('p', 'guide-desc', g.desc, body);
        if (showZh) el('p', 'guide-desc-zh', g.zh, body);
      }
      const steps = [
        { num: '01 · VOCABULARY', title: showZh ? '听音辨词 · Vocab' : 'Vocab & Audio', text: showZh ? '先听标准法语（fr-FR）发音，熟悉词性与核心表达。' : 'Listen to fr-FR audio and inspect noun gender and core usage.' },
        { num: '02 · RECALL', title: showZh ? '遮盖回忆 · Recall' : 'Active Recall', text: showZh ? '遮盖释义回忆词义，点击卡片标记掌握进度。' : 'Hide translations, test recall, and mark mastered items.' },
        { num: '03 · QUIZ', title: showZh ? '拼写默写 · Quiz' : 'Dictation Quiz', text: showZh ? '强化重音符号（é/è/ê/ç）与冠词拼写准确度。' : 'Verify accents (é/è/ê/ç), articles, and spelling accuracy.' },
        { num: '04 · TEXT & GRAMMAR', title: showZh ? '跟读与语法 · Dialogues' : 'Dialogues & Grammar', text: showZh ? '整段连读训练语流，结合六人称变位表与语法例句巩固。' : 'Shadow full dialogues and review 6-form verb conjugations.' }
      ];
      const mGrid = el('section', 'guide-method', null, main);
      for (const st of steps) {
        const box = el('div', 'guide-step', null, mGrid);
        el('div', 'guide-step-num', st.num, box);
        el('h4', 'guide-step-title', st.title, box);
        el('p', 'guide-step-text', st.text, box);
      }
    }

    for (const unit of visibleUnits) {
      const sec = el('section', 'unit-block', null, main);
      const uHead = el('div', 'unit-head', null, sec);
      const uLeft = el('div', 'unit-head-left', null, uHead);
      el('span', 'unit-num', unit.code, uLeft);
      el('h2', '', unit.title, uLeft);

      let uKnown = 0;
      let uTotal = 0;
      for (const meta of unit.lessons) {
        const l = window.LESSONS[meta.id];
        if (!l) continue;
        const st = countKnownForLesson(l);
        uKnown += st.known;
        uTotal += st.total;
      }
      const uLabel = showZh && unit.zh ? `${unit.en} · ${unit.zh}` : unit.en;
      el('span', 'unit-meta', `${uLabel} · ${uKnown} / ${uTotal}`, uHead);

      const list = el('div', 'lesson-list', null, sec);
      for (const meta of unit.lessons) {
        const lesson = window.LESSONS[meta.id];
        if (!lesson) continue;
        const st = countKnownForLesson(lesson);
        const lPct = st.total ? Math.round((100 * st.known) / st.total) : 0;

        const row = el('a', 'lesson-row', null, list);
        row.href = `#/lesson/${lesson.id}`;

        el('div', 'lesson-code', lesson.code, row);

        const info = el('div', 'lesson-info', null, row);
        const titleLine = el('div', 'lesson-title-line', null, info);
        el('span', 'lesson-title', lesson.title, titleLine);
        if (lesson.visual) el('span', 'tag accent', 'Visual', titleLine);
        if (lesson.dialogues && lesson.dialogues.length) el('span', 'tag', 'Dialogues', titleLine);
        if (lesson.grammar && lesson.grammar.length) el('span', 'tag', 'Grammar', titleLine);
        el('div', 'lesson-summary', lesson.summary, info);
        if (showZh && lesson.zhSummary) el('div', 'lesson-summary-zh', lesson.zhSummary, info);

        const pCol = el('div', 'lesson-progress-col', null, row);
        const pText = el('div', 'lesson-progress-text', null, pCol);
        pText.innerHTML = `<span><b>${String(st.known).padStart(2, '0')}</b> / ${st.total}</span><span>${lPct}%</span>`;
        const lBar = el('div', 'lesson-bar', null, pCol);
        const lFill = el('div', '', null, lBar);
        lFill.style.width = lPct + '%';

        el('div', 'lesson-arrow', '→', row);
      }
    }
  }

  // ---------------- Lesson View ----------------
  function renderLesson(lessonId) {
    stopAudio(true);
    const lesson = window.LESSONS[lessonId];
    if (!lesson) {
      window.location.hash = '#/';
      return;
    }

    const flatLessons = window.COURSE_MANIFEST.units.flatMap(u => u.lessons);
    const idx = flatLessons.findIndex(l => l.id === lessonId);
    const prevMeta = idx > 0 ? flatLessons[idx - 1] : null;
    const nextMeta = idx >= 0 && idx < flatLessons.length - 1 ? flatLessons[idx + 1] : null;

    document.title = `${lesson.title} — ${lesson.code}`;
    const all = lessonItems(lesson);
    const hasVisualLesson = Boolean(lesson.visual);
    const hasDialogues = Boolean(lesson.dialogues && lesson.dialogues.length);
    const hasGrammar = Boolean(lesson.grammar && lesson.grammar.length);

    let mode = hasVisualLesson ? 'picture' : 'study';
    let category = 'all';
    let quiz = [];
    let qIndex = 0;
    let score = 0;
    let answered = false;

    const pictureMode = () => mode === 'picture' || mode === 'photoQuiz';
    const quizMode = () => mode === 'quiz' || mode === 'photoQuiz';
    const hasVisualItem = w => hasVisualLesson && lesson.visual.groups.includes(w.group);

    const root = document.getElementById('app');
    root.replaceChildren();

    // Top subnav
    const subnav = el('nav', 'subnav', null, root);
    const subInner = el('div', 'shell subnav-inner', null, subnav);
    const backLink = el('a', 'nav-link', '← Index', subInner);
    backLink.href = '#/';

    const navRight = el('div', 'nav-pager', null, subInner);
    const prevLink = el('a', 'nav-link' + (prevMeta ? '' : ' disabled'), prevMeta ? `← ${prevMeta.code}` : '← Prev', navRight);
    if (prevMeta) prevLink.href = `#/lesson/${prevMeta.id}`;
    const nextLink = el('a', 'nav-link' + (nextMeta ? '' : ' disabled'), nextMeta ? `${nextMeta.code} →` : 'Next →', navRight);
    if (nextMeta) nextLink.href = `#/lesson/${nextMeta.id}`;
    const dbSlot = el('span', 'dir-controls', null, navRight);
    const zhToggleSlot = el('span', '', null, navRight);

    // Header
    const header = el('header', '', null, root);
    const hGrid = el('div', 'shell header-grid', null, header);
    const hLeft = el('div', '', null, hGrid);
    el('div', 'eyebrow', lesson.eyebrow, hLeft);
    el('h1', '', lesson.title, hLeft);
    const subtitleEl = el('p', 'subtitle', '', hLeft);

    const kpi = el('div', 'kpi', null, hGrid);
    el('div', 'kpi-label', 'Maîtrisé', kpi);
    const kVal = el('div', 'kpi-value', null, kpi);
    const knownCountEl = el('b', '', '00', kVal);
    const totalCountEl = el('span', '', ` / ${all.length}`, kVal);
    const prog = el('div', 'progress', null, kpi);
    const progFill = el('div', '', null, prog);

    const main = el('main', 'shell', null, root);

    // Toolbar
    const toolbar = el('section', 'toolbar', null, main);
    const row1 = el('div', 'toolbar-row', null, toolbar);
    const tabsWrap = el('div', 'tabs', null, row1);

    const tabDefs = [];
    if (hasVisualLesson) {
      tabDefs.push(['picture', 'Pictures'], ['photoQuiz', 'Photo Quiz']);
    }
    tabDefs.push(['study', 'Vocabulary'], ['recall', 'Recall'], ['quiz', 'Quiz']);
    if (hasDialogues) {
      tabDefs.push(['dialogue', 'Dialogues']);
    }
    if (hasGrammar) {
      tabDefs.push(['grammar', 'Grammar']);
    }

    const tabButtons = new Map();
    for (const [m, label] of tabDefs) {
      const b = btn(label, m === mode ? 'active' : '', () => {
        if (mode === m) return;
        stopAudio(true);
        mode = m;
        if (pictureMode() && category !== 'all' && category !== 'unknown' && !lesson.visual.groups.includes(category)) {
          category = 'all';
        }
        if (quizMode()) startQuiz();
        else renderView();
      });
      tabsWrap.append(b);
      tabButtons.set(m, b);
    }

    const searchWrap = el('div', 'search', null, row1);
    searchWrap.innerHTML = SEARCH_ICON;
    const searchInput = document.createElement('input');
    searchInput.id = 'search';
    searchInput.setAttribute('aria-label', 'Search vocabulary');
    searchWrap.append(searchInput);

    const row2 = el('div', 'toolbar-row audio-bar', null, toolbar);
    const rateLabel = el('label', '', 'Speed ', row2);
    const rateInput = document.createElement('input');
    rateInput.type = 'range';
    rateInput.min = '0.55';
    rateInput.max = '1.15';
    rateInput.step = '0.05';
    rateInput.value = String(audioRate);
    const rateVal = el('span', 'mono-val', audioRate.toFixed(2) + '×', null);
    rateLabel.append(rateInput, rateVal);
    rateInput.oninput = () => {
      audioRate = Number(rateInput.value);
      rateVal.textContent = audioRate.toFixed(2) + '×';
      persistToDB();
    };

    const statusEl = el('span', 'audio-status', '', row2);
    statusEl.id = 'audioStatus';
    el('span', 'spacer', '', row2);

    const playBtn = btn('▶ Play All', 'btn', playAll);
    playBtn.id = 'playAll';
    const stopBtn = btn('■ Stop', 'btn ghost', () => stopAudio());
    stopBtn.id = 'stop';
    stopBtn.disabled = true;
    const resetBtn = btn('Reset', 'btn ghost', () => {
      if (confirm('Clear mastered progress for this lesson?')) {
        for (const w of all) known.delete(w.key);
        persistToDB();
        if (quizMode()) startQuiz();
        else renderView();
      }
    });
    row2.append(playBtn, stopBtn, resetBtn);

    const catNav = el('nav', 'categories', null, main);
    const contentEl = el('div', '', null, main);

    function syncChrome() {
      dbSlot.replaceChildren();
      appendDBControls(dbSlot, true);
      zhToggleSlot.replaceChildren(langToggleButton(() => {
        syncChrome();
        renderView();
      }));
      subtitleEl.textContent = showZh && lesson.zhSubtitle ? `${lesson.subtitle} · ${lesson.zhSubtitle}` : lesson.subtitle;
      searchInput.placeholder = showZh ? 'Search Français / English / 中文' : 'Search Français / English';
    }

    function filtered() {
      const s = norm(searchInput.value);
      return all.filter(w => {
        const hay = showZh ? `${w.fr} ${w.en} ${w.zh}` : `${w.fr} ${w.en}`;
        return (!pictureMode() || hasVisualItem(w)) &&
          (category === 'all' || category === w.group || (category === 'unknown' && !known.has(w.key))) &&
          (!s || norm(hay).includes(s));
      });
    }

    function updateKPI() {
      const n = all.filter(w => known.has(w.key)).length;
      knownCountEl.textContent = String(n).padStart(2, '0');
      totalCountEl.textContent = ` / ${all.length}`;
      progFill.style.width = all.length ? `${(100 * n) / all.length}%` : '0%';
    }

    function setKnown(w, yes) {
      if (yes) known.add(w.key);
      else known.delete(w.key);
      persistToDB();
      updateKPI();
      if (!quizMode()) renderView();
    }

    function playAll() {
      stopAudio(true);
      const token = runToken;

      if (mode === 'dialogue' && hasDialogues) {
        const lines = lesson.dialogues.flatMap((d, di) =>
          d.lines.map((ln, li) => ({ text: ln[0], id: `${lesson.id}:dlg-${di}-${li}` }))
        );
        if (!lines.length) return;
        queueActive = true;
        playBtn.disabled = true;
        function nextLine(i) {
          if (token !== runToken || !queueActive) return;
          if (i === lines.length) {
            queueActive = false; playBtn.disabled = false; stopBtn.disabled = true; setStatus(''); return;
          }
          const node = document.querySelector(`[data-speak-id="${lines[i].id}"]`);
          if (node) node.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          speakText(lines[i].text, lines[i].id, token, () => setTimeout(() => nextLine(i + 1), 550));
        }
        nextLine(0);
        return;
      }

      const items = filtered();
      if (!items.length) return;
      queueActive = true;
      playBtn.disabled = true;
      function next(i) {
        if (token !== runToken || !queueActive) return;
        if (i === items.length) {
          queueActive = false; playBtn.disabled = false; stopBtn.disabled = true; setStatus(''); return;
        }
        if (!quizMode()) {
          const node = document.querySelector(`[data-speak-id="${items[i].key}"]`);
          if (node) node.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
        speakText(items[i].fr, items[i].key, token, () => setTimeout(() => next(i + 1), 500));
      }
      next(0);
    }

    function renderCategories() {
      catNav.replaceChildren();
      if (mode === 'dialogue' || mode === 'grammar') {
        catNav.style.display = 'none';
        return;
      }
      catNav.style.display = 'flex';
      const cats = [
        ['all', 'All'],
        ...lesson.groups
          .filter(g => !pictureMode() || lesson.visual.groups.includes(g.id))
          .map(g => [g.id, showZh && g.zh ? `${g.en} · ${g.zh}` : g.en]),
        ['unknown', 'Unmastered']
      ];
      for (const [id, label] of cats) {
        const b = btn(label, 'chip' + (category === id ? ' active' : ''), () => {
          stopAudio(true);
          category = id;
          if (quizMode()) startQuiz();
          else renderView();
        });
        b.setAttribute('aria-pressed', String(category === id));
        catNav.append(b);
      }
    }

    function renderCards() {
      contentEl.replaceChildren();
      const items = filtered();
      if (!items.length) {
        el('div', 'empty', 'No matching items', contentEl);
        return;
      }
      for (const g of lesson.groups) {
        const list = items.filter(w => w.group === g.id);
        if (!list.length) continue;
        const sec = el('section', 'section', null, contentEl);
        const head = el('div', 'section-head', null, sec);
        const left = el('div', 'section-head-left', null, head);
        el('span', 'section-num', g.num, left);
        el('h2', '', g.title, left);
        const metaText = showZh && g.zh ? `${g.en} · ${g.zh} · ${list.length}` : `${g.en} · ${list.length}`;
        el('span', 'section-meta', metaText, head);

        const grid = el('div', 'word-grid' + (mode === 'picture' ? ' picture-grid' : ''), null, sec);
        for (const w of list) {
          const card = el('article', 'word' + (mode === 'picture' ? ' visual' : '') + (speaking === w.key ? ' speaking' : ''), null, grid);
          card.dataset.speakId = w.key;
          if (mode === 'picture') {
            const visual = visualFor(lesson, w);
            if (visual) card.append(visual);
          }
          const body = el('div', 'word-body', null, card);
          const mainCol = el('div', 'word-main', null, body);
          const top = el('div', 'word-top', null, mainCol);
          const fr = btn(w.fr, 'french', () => speak(w.fr, w.key), 'Pronounce ' + w.fr);
          fr.lang = 'fr';
          top.append(fr);

          const conj = w.gender === 'v' && lesson.conjugations && lesson.conjugations[w.fr];
          let conjPanel = null;
          if (conj && mode !== 'recall') {
            const cBtn = btn('v. ▾', 'conj-toggle', () => {
              if (!conjPanel) return;
              const open = conjPanel.hidden;
              conjPanel.hidden = !open;
              cBtn.classList.toggle('open', open);
              cBtn.textContent = open ? 'v. ▴' : 'v. ▾';
              cBtn.setAttribute('aria-expanded', String(open));
            }, 'Toggle verb conjugation');
            cBtn.setAttribute('aria-expanded', 'false');
            top.append(cBtn);
          } else if (w.gender && mode !== 'recall') {
            el('span', 'gender ' + w.gender, w.gender + '.', top);
          }

          const meanings = el('div', mode === 'recall' ? 'hidden-meaning' : '', null, mainCol);
          el('div', 'english', w.en, meanings);
          if (showZh && w.zh) el('div', 'chinese', w.zh, meanings);
          if (w.gender && mode === 'recall') el('span', 'gender ' + w.gender, w.gender + '.', meanings);
          if (conj && mode !== 'recall') {
            conjPanel = el('div', 'conj-panel', null, mainCol);
            conjPanel.hidden = true;
            conj.forms.forEach(([pron, form], ci) => {
              const spoken = pron.endsWith('’') ? `${pron}${form}` : `${pron.split('/')[0].trim()} ${form}`;
              const cell = btn('', 'conj-cell', () => speak(spoken, `${w.key}:c${ci}`), `Pronounce ${spoken}`);
              el('span', 'conj-pron', pron, cell);
              el('span', 'conj-form', form, cell);
              conjPanel.append(cell);
            });
          }
          if (mode === 'recall') {
            const rev = btn('Show meaning', 'reveal-btn', () => {
              const open = card.classList.toggle('reveal');
              rev.textContent = open ? 'Hide meaning' : 'Show meaning';
            });
            mainCol.append(rev);
          }

          const tools = el('div', 'tools', null, body);
          if (mode !== 'picture') tools.append(iconBtn(SPEAKER, 'icon-btn', () => speak(w.fr, w.key), 'Pronounce ' + w.fr));
          const isKnown = known.has(w.key);
          const k = iconBtn(CHECK, 'icon-btn known-btn' + (isKnown ? ' known' : ''), () => setKnown(w, !isKnown), isKnown ? 'Unmark mastered' : 'Mark mastered');
          k.setAttribute('aria-pressed', String(isKnown));
          tools.append(k);
        }
      }
    }

    function renderDialogues() {
      contentEl.replaceChildren();
      if (!hasDialogues) {
        el('div', 'empty', 'No dialogues in this lesson', contentEl);
        return;
      }
      const s = norm(searchInput.value);
      lesson.dialogues.forEach((d, di) => {
        const lines = d.lines.filter(ln => {
          const hay = showZh ? `${ln[0]} ${ln[1] || ''} ${ln[2] || ''}` : `${ln[0]} ${ln[1] || ''}`;
          return !s || norm(hay).includes(s);
        });
        if (!lines.length) return;
        const sec = el('section', 'section', null, contentEl);
        const head = el('div', 'section-head', null, sec);
        const left = el('div', 'section-head-left', null, head);
        el('span', 'section-num', String(di + 1).padStart(2, '0'), left);
        el('h2', '', d.title, left);
        el('span', 'section-meta', `${lines.length} lines`, head);

        const card = el('div', 'dialogue-card', null, sec);
        lines.forEach((ln, li) => {
          const id = `${lesson.id}:dlg-${di}-${li}`;
          const row = el('div', 'dialogue-line' + (speaking === id ? ' speaking' : ''), null, card);
          row.dataset.speakId = id;
          const textCol = el('div', '', null, row);
          const frBtn = btn(ln[0], 'dialogue-fr', () => speak(ln[0], id), 'Pronounce');
          frBtn.lang = 'fr';
          textCol.append(frBtn);
          if (ln[1]) el('div', 'dialogue-en', ln[1], textCol);
          if (showZh && ln[2]) el('div', 'dialogue-zh', ln[2], textCol);
          row.append(iconBtn(SPEAKER, 'icon-btn', () => speak(ln[0], id), 'Pronounce'));
        });
      });
    }

    function renderGrammar() {
      contentEl.replaceChildren();
      if (!hasGrammar) {
        el('div', 'empty', 'No grammar notes in this lesson', contentEl);
        return;
      }
      const s = norm(searchInput.value);
      lesson.grammar.forEach((g, gi) => {
        const hay = `${g.title} ${g.en || ''} ${g.zh || ''} ${g.note || ''} ${g.zhNote || ''}`;
        if (s && !norm(hay).includes(s)) return;
        const sec = el('section', 'section', null, contentEl);
        const head = el('div', 'section-head', null, sec);
        const left = el('div', 'section-head-left', null, head);
        el('span', 'section-num', g.num, left);
        el('h2', '', g.title, left);
        el('span', 'section-meta', showZh && g.zh ? `${g.en} · ${g.zh}` : g.en, head);

        const card = el('div', 'grammar-card', null, sec);
        if (g.note) el('p', 'grammar-note', g.note, card);
        if (showZh && g.zhNote) el('p', 'grammar-note-zh', g.zhNote, card);

        if (g.table) {
          const tbl = el('table', 'grammar-table', null, card);
          const thead = el('thead', '', null, tbl);
          const hr = el('tr', '', null, thead);
          for (const h of g.table.headers) el('th', '', h, hr);
          const tbody = el('tbody', '', null, tbl);
          for (const row of g.table.rows) {
            const tr = el('tr', '', null, tbody);
            for (const cell of row) el('td', '', cell, tr);
          }
        }

        if (g.examples && g.examples.length) {
          const exWrap = el('div', 'grammar-examples', null, card);
          g.examples.forEach((ex, ei) => {
            const id = `${lesson.id}:grm-${gi}-${ei}`;
            const row = el('div', 'dialogue-line' + (speaking === id ? ' speaking' : ''), null, exWrap);
            row.dataset.speakId = id;
            const textCol = el('div', '', null, row);
            const frBtn = btn(ex[0], 'dialogue-fr', () => speak(ex[0], id), 'Pronounce');
            frBtn.lang = 'fr';
            textCol.append(frBtn);
            if (ex[1]) el('div', 'dialogue-en', ex[1], textCol);
            if (showZh && ex[2]) el('div', 'dialogue-zh', ex[2], textCol);
            row.append(iconBtn(SPEAKER, 'icon-btn', () => speak(ex[0], id), 'Pronounce'));
          });
        }
      });
    }

    function startQuiz() {
      quiz = shuffled(filtered());
      qIndex = 0;
      score = 0;
      answered = false;
      renderView();
    }

    function renderQuiz() {
      contentEl.replaceChildren();
      if (!quiz.length) {
        el('div', 'empty', 'No items available for quiz', contentEl);
        return;
      }
      const box = el('section', 'quiz-box', null, contentEl);
      if (qIndex === quiz.length) {
        const top = el('div', 'quiz-top', null, box);
        el('span', '', 'COMPLETE', top);
        el('span', '', Math.round((100 * score) / quiz.length) + '%', top);
        el('h2', 'quiz-question', `${score} / ${quiz.length}`, box);
        box.append(btn('Practice Again', 'btn primary', startQuiz));
        return;
      }
      const w = quiz[qIndex];
      const top = el('div', 'quiz-top', null, box);
      el('span', '', `${String(qIndex + 1).padStart(2, '0')} / ${String(quiz.length).padStart(2, '0')}`, top);
      const sc = el('span', '', null, top);
      sc.innerHTML = `SCORE <strong>${score}</strong>`;

      if (mode === 'photoQuiz') {
        const visual = visualFor(lesson, w, true);
        if (visual) box.append(visual);
        el('div', 'quiz-hint', w.gender === 'm' || w.gender === 'f' ? 'Type in French (with article)' : 'Type the preposition in French', box);
      } else {
        el('h2', 'quiz-question', w.en, box);
        const hintParts = [];
        if (showZh && w.zh) hintParts.push(w.zh);
        if (w.gender === 'm' || w.gender === 'f') hintParts.push('with article');
        if (hintParts.length) el('div', 'quiz-hint', hintParts.join(' · '), box);
      }

      const input = document.createElement('input');
      input.id = 'answerInput';
      input.placeholder = 'Écrivez en français…';
      input.setAttribute('aria-label', 'Type answer in French');
      input.autocomplete = 'off';
      input.autocapitalize = 'none';
      input.spellcheck = false;
      box.append(input);

      const actions = el('div', 'quiz-actions', null, box);
      const feedback = el('div', 'feedback', null, box);
      feedback.hidden = true;
      actions.append(btn('Check', 'btn primary', () => grade(false)));
      actions.append(btn('Show Answer', 'btn', () => grade(true)));

      function grade(skip) {
        if (answered) return;
        if (!skip && !input.value.trim()) { input.focus(); return; }
        answered = true;
        const correct = !skip && norm(input.value) === norm(w.fr);
        if (correct) { score++; setKnown(w, true); }
        input.disabled = true;
        feedback.hidden = false;
        feedback.classList.toggle('bad', !correct);
        feedback.replaceChildren();
        el('div', 'feedback-label', correct ? 'CORRECT' : 'RÉPONSE', feedback);
        el('strong', '', w.fr, feedback);
        if (mode === 'photoQuiz') {
          el('div', 'feedback-sub', showZh && w.zh ? `${w.en} · ${w.zh}` : w.en, feedback);
        }
        feedback.append(iconBtn(SPEAKER, 'icon-btn', () => speak(w.fr, w.key), 'Pronounce'));
        actions.replaceChildren(btn(qIndex + 1 === quiz.length ? 'View Results' : 'Next →', 'btn primary', () => {
          qIndex++;
          answered = false;
          if (qIndex === quiz.length) {
            recordQuizResult(lesson.id, mode, score, quiz.length);
          }
          renderQuiz();
        }));
        speak(w.fr, w.key);
      }

      input.addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); grade(false); }
      });
      input.focus({ preventScroll: true });
    }

    function renderView() {
      renderCategories();
      updateKPI();
      for (const [m, b] of tabButtons.entries()) {
        b.classList.toggle('active', mode === m);
        b.setAttribute('aria-pressed', String(mode === m));
      }
      if (mode === 'dialogue') renderDialogues();
      else if (mode === 'grammar') renderGrammar();
      else if (quizMode()) renderQuiz();
      else renderCards();
    }

    searchInput.addEventListener('input', () => {
      stopAudio(true);
      if (quizMode()) startQuiz();
      else renderView();
    });

    syncChrome();
    renderView();
  }

  // ---------------- Router ----------------
  function route() {
    const hash = window.location.hash || '#/';
    const m = hash.match(/^#\/lesson\/([a-z0-9-]+)$/i);
    if (m && window.LESSONS[m[1]]) {
      renderLesson(m[1]);
    } else {
      renderDirectory();
    }
    window.scrollTo(0, 0);
  }

  DB.onChange(() => {
    hydrateFromDB();
    route();
  });

  window.addEventListener('hashchange', route);
  window.addEventListener('pagehide', () => { if (synth) synth.cancel(); });
  route();
  DB.init();
})();
