'use strict';
(() => {
  const root = document.documentElement;
  if (!window.gsap || !window.Draggable || !window.ScrollTrigger || !window.SplitText) {
    root.classList.remove('js');
    return;
  }
  gsap.registerPlugin(Draggable, ScrollTrigger, SplitText);

  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const finePointer = matchMedia('(hover: hover) and (pointer: fine)').matches;
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const clamp = gsap.utils.clamp;

  /* ---------------- Settings demo: minimal edge toggle ---------------- */
  const tuneMinimal = $('#tuneMinimal');
  if (tuneMinimal) tuneMinimal.addEventListener('change', () => { $('#tuneScreen').dataset.minimal = String(tuneMinimal.checked); });

  /* ---------------- Latest version label ---------------- */
  fetch('https://api.github.com/repos/CimanesDev/Fling/releases/latest')
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => { if (d && /^v\d/.test(d.tag_name)) $$('.version').forEach((v) => { v.textContent = d.tag_name; }); })
    .catch(() => {});

  /* ---------------- Nav ---------------- */
  const nav = $('.nav');
  ScrollTrigger.create({ start: 60, end: 'max', onToggle: (s) => nav.classList.toggle('scrolled', s.isActive) });
  $$('.nav-pill a').forEach((a) => {
    const target = $(a.getAttribute('href'));
    if (!target) return;
    ScrollTrigger.create({ trigger: target, start: 'top 55%', end: 'bottom 55%', refreshPriority: -1, onToggle: (s) => a.classList.toggle('is-on', s.isActive) });
  });

  /* ---------------- Edge catchers ---------------- */
  const catchers = {};
  for (const el of $$('.catcher')) {
    const side = el.dataset.side;
    catchers[side] = {
      el, side, dir: side === 'left' ? -1 : 1,
      ghost: $('.catch-ghost', el), card: $('.catch-card', el), done: $('.catch-done', el),
      file: $('.catch-file', el), doneFile: $('.catch-done-file', el),
      name: $('.catch-top strong', el).textContent,
      busy: null,
    };
  }
  const sides = Object.values(catchers);
  for (const c of sides) {
    gsap.set(c.ghost, { x: c.dir * 70 });
    gsap.set(c.card, { x: c.dir * 40, scale: 0.96 });
    gsap.set(c.done, { x: c.dir * 30, scale: 0.94 });
  }

  // p: 0 (far) .. 1 (touching the edge). hot: close enough to drop.
  function showCatcher(side, p, hot, name) {
    for (const c of sides) {
      if (c.busy) continue;
      const v = c.side === side ? p : 0;
      const isHot = c.side === side && hot;
      if (name && c.side === side) c.file.textContent = name;
      gsap.to(c.el, { '--glow': isHot ? 1 : v * 0.55, duration: 0.2, overwrite: 'auto' });
      gsap.to(c.ghost, { opacity: isHot ? 0 : clamp(0, 1, v * 1.7), x: c.dir * (1 - v) * 70, duration: 0.25, ease: 'power3.out', overwrite: 'auto' });
      gsap.to(c.card, { opacity: isHot ? 1 : 0, x: isHot ? 0 : c.dir * 40, scale: isHot ? 1 : 0.96, duration: isHot ? 0.35 : 0.2, ease: 'power3.out', overwrite: 'auto' });
    }
  }
  const hideCatchers = () => showCatcher(null, 0, false);

  /* ---------------- The deck ---------------- */
  const deck = $('#deck');
  const cards = $$('.file-card', deck);
  const status = $('#demoStatus');
  const mid = (cards.length - 1) / 2;
  const fan = (i) => { const o = i - mid; return { x: 0, y: Math.abs(o) * 7 + o * o * 3, rotation: o * 4.5 }; };
  const indexOf = (card) => cards.indexOf(card);
  let interacted = false;

  function settle(card, dur = 0.8) {
    const f = fan(indexOf(card));
    gsap.to(card, { ...f, scale: 1, opacity: 1, duration: reduce ? 0.01 : dur, ease: 'elastic.out(1, 0.7)', overwrite: 'auto' });
  }

  function neighbours(card, spread) {
    const i = indexOf(card);
    cards.forEach((other, j) => {
      if (other === card || other.classList.contains('is-dragging') || other.dataset.away) return;
      const f = fan(j);
      const push = spread ? Math.sign(j - i) * (26 - Math.min(2, Math.abs(j - i) - 1) * 10) : 0;
      gsap.to(other, { x: push, y: f.y, rotation: f.rotation, duration: 0.45, ease: 'power3.out', overwrite: 'auto' });
    });
  }

  const clientX = (e) => (e.changedTouches ? e.changedTouches[0].clientX : e.clientX);

  function throwTo(card, side) {
    const c = catchers[side];
    const name = card.dataset.name;
    card.dataset.away = '1';
    if (c.busy) c.busy.kill();
    c.file.textContent = name;
    c.doneFile.textContent = name;
    status.textContent = `Sent ${name} to ${c.name}. ${c.name} accepted it.`;

    const r = card.getBoundingClientRect();
    const vw = innerWidth;
    const travel = side === 'left' ? -(r.right + 60) : vw - r.left + 60;
    const now = gsap.getProperty(card, 'x');

    const tl = gsap.timeline({
      onComplete: () => {
        c.busy = null;
        delete card.dataset.away;
        const f = fan(indexOf(card));
        gsap.set(card, { x: 0, y: f.y + 140, rotation: f.rotation, scale: 0.9, opacity: 0 });
        gsap.to(card, { ...f, scale: 1, opacity: 1, duration: 0.9, ease: 'elastic.out(1, 0.75)' });
      },
    });
    c.busy = tl;
    // The catch card is up (or comes up, for keyboard throws), the file slides into it.
    tl.to(c.el, { '--glow': 1, duration: 0.2 }, 0)
      .to(c.ghost, { opacity: 0, duration: 0.15 }, 0)
      .to(c.card, { opacity: 1, x: 0, scale: 1, duration: 0.3, ease: 'power3.out' }, 0)
      .to(card, { x: now + travel, rotation: side === 'left' ? -18 : 18, scale: 0.6, opacity: 0, duration: 0.45, ease: 'power3.in' }, 0.05)
      .to(c.card, { scale: 1.04, duration: 0.12, ease: 'power2.out' }, 0.42)
      .to(c.card, { opacity: 0, scale: 0.94, x: c.dir * 12, duration: 0.22, ease: 'power2.in' }, 0.62)
      .fromTo(c.done, { opacity: 0, x: c.dir * 30, scale: 0.94 }, { opacity: 1, x: 0, scale: 1, duration: 0.45, ease: 'back.out(1.6)' }, 0.72)
      .fromTo($('.tick', c.done), { scale: 0.6, rotation: -30 }, { scale: 1, rotation: 0, duration: 0.5, ease: 'back.out(2.2)' }, 0.8)
      .to(c.el, { '--glow': 0, duration: 0.6 }, 1.3)
      .to(c.done, { opacity: 0, x: c.dir * 30, duration: 0.35, ease: 'power2.in' }, 2.4);
    if (reduce) tl.progress(1);
  }

  cards.forEach((card) => {
    if (finePointer) {
      card.addEventListener('pointerenter', () => {
        if (card.dataset.away || Draggable.get(card)?.isDragging) return;
        const f = fan(indexOf(card));
        gsap.to(card, { y: f.y - 26, rotation: f.rotation * 0.3, scale: 1.04, duration: 0.4, ease: 'power3.out', overwrite: 'auto' });
        neighbours(card, true);
      });
      card.addEventListener('pointerleave', () => {
        if (card.dataset.away || Draggable.get(card)?.isDragging) return;
        settle(card, 0.6);
        neighbours(card, false);
      });
    }
    // Keyboard: Enter or Space throws to the right-hand groupmate.
    card.addEventListener('click', (e) => { if (e.detail === 0 && !card.dataset.away) throwTo(card, 'right'); });
  });

  let rotTo = null;
  Draggable.create(cards, {
    type: 'x,y',
    zIndexBoost: true,
    minimumMovement: 4,
    onPress() {
      interacted = true;
      gsap.killTweensOf(this.target);
      rotTo = gsap.quickTo(this.target, 'rotation', { duration: 0.35, ease: 'power3.out' });
    },
    onDragStart() {
      this.target.classList.add('is-dragging');
      document.body.classList.add('dragging');
      gsap.to(this.target, { scale: 1.06, duration: 0.25, ease: 'power3.out' });
      neighbours(this.target, false);
      $('.try').classList.add('done');
    },
    onDrag() {
      const x = clientX(this.pointerEvent);
      const vw = innerWidth;
      const near = Math.min(340, vw * 0.3);
      const hotZone = Math.min(150, vw * 0.14);
      const dl = x, dr = vw - x;
      const side = dl < dr ? 'left' : 'right';
      const d = Math.min(dl, dr);
      const p = clamp(0, 1, 1 - d / near);
      this.side = d < hotZone ? side : null;
      showCatcher(side, p, Boolean(this.side), this.target.dataset.name);
      if (this.wasHot !== Boolean(this.side)) {
        this.wasHot = Boolean(this.side);
        gsap.to(this.target, { scale: this.wasHot ? 0.82 : 1.06, opacity: this.wasHot ? 0.85 : 1, duration: 0.3, ease: 'power3.out' });
      }
      rotTo(clamp(-16, 16, this.deltaX * 1.4));
    },
    onRelease() {
      const card = this.target;
      card.classList.remove('is-dragging');
      document.body.classList.remove('dragging');
      if (this.isDragging && this.side) {
        throwTo(card, this.side);
      } else {
        hideCatchers();
        gsap.set(card, { opacity: 1 });
        settle(card);
      }
      this.side = null;
      this.wasHot = false;
    },
    onClick() {
      // A plain click: hop, to say "pick me up".
      const card = this.target;
      const f = fan(indexOf(card));
      gsap.timeline().to(card, { y: f.y - 34, duration: 0.18, ease: 'power2.out' }).to(card, { y: f.y, duration: 0.6, ease: 'bounce.out' });
    },
  });
  // Grow the playground above the page while something is being dragged.
  const style = document.createElement('style');
  style.textContent = 'body.dragging .playground{z-index:50}body.dragging{cursor:grabbing}.try.done{opacity:0;transition:opacity .4s ease}';
  document.head.appendChild(style);

  /* ---------------- Intro ---------------- */
  cards.forEach((card) => gsap.set(card, fan(indexOf(card))));
  if (!reduce) {
    const title = SplitText.create('.hero-title', { type: 'words,chars', mask: 'words' });
    const intro = gsap.timeline({ defaults: { ease: 'power4.out' }, delay: 0.1 });
    intro
      .from('.nav > *', { y: -20, opacity: 0, duration: 0.7, stagger: 0.06 }, 0)
      .from('.chip', { y: 14, opacity: 0, duration: 0.7 }, 0.05)
      .from(title.chars, { yPercent: 110, duration: 0.9, stagger: 0.016 }, 0.1)
      .fromTo('.fling-word', { color: '#1d1611', '--sweep': 0 }, { color: '#e2560b', '--sweep': 1, duration: 0.6, ease: 'power3.out' }, 0.7)
      .from('.edge-mark', { scaleY: 0, opacity: 0, duration: 0.5, ease: 'back.out(3)' }, 0.75)
      .to('.edge-mark', { keyframes: { opacity: [1, 0.3, 1, 0.5, 1] }, duration: 0.5, ease: 'none' }, 1.15)
      .from('.hero-sub', { y: 18, opacity: 0, duration: 0.8 }, 0.55)
      .from('.hero-cta > *', { y: 16, opacity: 0, duration: 0.7, stagger: 0.07 }, 0.65)
      .from(cards, {
        y: 320, rotation: (i) => (i - mid) * 22, opacity: 0,
        duration: 1.2, ease: 'expo.out', stagger: { each: 0.07, from: 'center' },
      }, 0.7)
      .from('.try', { opacity: 0, y: 8, duration: 0.6 }, 1.5);

    // If nobody has touched a card after a while, the middle card leans toward an edge.
    gsap.delayedCall(4.2, () => {
      if (interacted) return;
      const card = cards[Math.round(mid)];
      const f = fan(Math.round(mid));
      gsap.timeline()
        .to(card, { x: 70, rotation: 10, y: f.y - 18, duration: 0.6, ease: 'power3.inOut' })
        .add(() => { if (!interacted) showCatcher('right', 0.55, false, card.dataset.name); }, 0.2)
        .to(card, { x: 0, rotation: f.rotation, y: f.y, duration: 0.9, ease: 'elastic.out(1, 0.6)' }, 1.3)
        .add(() => { if (!interacted) hideCatchers(); }, 1.3);
    });
  }

  /* ---------------- How it works: hover a step, the laptop follows ---------------- */
  const steps = $$('.h-step');
  const scenes = $$('.how .scene');
  const edge = $('.stage-edge');
  const seCard = $('.se-card');
  const mini = $('.scene-3 .mini-file');
  const screenW = () => $('.lt-screen').clientWidth;
  const HOLD = 5;
  let current = 0;
  let sceneTl = null;
  let timer = null;
  let stopped = false;   // a tap or click picks a step for good
  let hovering = false;
  let howVisible = false;

  function playScene(i) {
    if (sceneTl) sceneTl.kill();
    gsap.set(mini, { x: 0, rotation: 0, opacity: 1, scale: 1 });
    const tl = gsap.timeline();
    scenes.forEach((sc, j) => { if (j !== i) tl.to(sc, { autoAlpha: 0, y: j < i ? -16 : 16, duration: 0.25, ease: 'power2.in' }, 0); });
    tl.to(edge, { autoAlpha: 0, duration: 0.2 }, 0)
      .fromTo(scenes[i], { autoAlpha: 0, y: 16 }, { autoAlpha: 1, y: 0, duration: 0.45, ease: 'power3.out' }, 0.12);
    if (i === 0) {
      tl.from('.scene-1 .digits span', { yPercent: 70, opacity: 0, stagger: 0.04, duration: 0.45, ease: 'back.out(2)' }, 0.2);
    } else if (i === 1) {
      tl.from('.scene-2 .strip span', { scale: 0.7, opacity: 0, stagger: 0.12, duration: 0.45, ease: 'back.out(2)' }, 0.25)
        .to('.scene-2 .sb.primary', { scale: 0.92, duration: 0.14, yoyo: true, repeat: 1 }, 1.1);
    } else {
      tl.to(mini, { x: () => screenW() * 0.4, rotation: 8, duration: 0.8, ease: 'power3.inOut' }, 0.7)
        .fromTo(edge, { autoAlpha: 0 }, { autoAlpha: 1, duration: 0.25 }, 1.0)
        .fromTo(seCard, { x: 80, opacity: 0 }, { x: 0, opacity: 1, duration: 0.5, ease: 'back.out(1.4)' }, 1.05)
        .to(mini, { x: () => screenW() * 0.75, opacity: 0, scale: 0.7, duration: 0.45, ease: 'power2.in' }, 1.6);
    }
    sceneTl = tl;
    if (reduce) tl.progress(1);
  }

  function runTimer() {
    if (timer) timer.kill();
    timer = null;
    steps.forEach((s) => gsap.set($('.h-timer', s), { scaleX: 0 }));
    if (stopped || reduce || hovering || !howVisible) return;
    timer = gsap.to($('.h-timer', steps[current]), {
      scaleX: 1, duration: HOLD, ease: 'none',
      onComplete: () => select((current + 1) % steps.length),
    });
  }

  function select(i) {
    if (i !== current) {
      current = i;
      steps.forEach((s, j) => { s.classList.toggle('is-on', j === i); s.setAttribute('aria-selected', String(j === i)); });
      playScene(i);
    }
    runTimer();
  }

  steps.forEach((step, i) => {
    if (finePointer) step.addEventListener('pointerenter', () => select(i));
    step.addEventListener('focus', () => select(i));
    step.addEventListener('click', () => { stopped = true; select(i); });
  });
  const stepList = $('.how-steps');
  stepList.addEventListener('pointerenter', () => { hovering = true; runTimer(); });
  stepList.addEventListener('pointerleave', () => { hovering = false; runTimer(); });
  ScrollTrigger.create({
    trigger: '.how-body', start: 'top 80%', end: 'bottom 20%',
    onEnter: () => { if (!sceneTl) playScene(current); },
    onToggle: (s) => { howVisible = s.isActive; runTimer(); },
  });

  if (reduce) return;

  /* ---------------- Section headings: lines rise out of a mask ---------------- */
  $$('h2.split').forEach((h) => {
    const split = SplitText.create(h, { type: 'lines', mask: 'lines', autoSplit: true,
      onSplit: (self) => gsap.from(self.lines, {
        yPercent: 105, duration: 1.1, ease: 'power4.out', stagger: 0.1,
        scrollTrigger: { trigger: h, start: 'top 88%', once: true },
      }),
    });
    void split;
  });
  gsap.utils.toArray('.eyebrow').forEach((e) => gsap.from(e, { x: -16, opacity: 0, duration: 0.8, ease: 'power3.out', scrollTrigger: { trigger: e, start: 'top 90%', once: true } }));
  gsap.utils.toArray('.lead').forEach((e) => gsap.from(e, { y: 24, opacity: 0, duration: 1, ease: 'power3.out', scrollTrigger: { trigger: e, start: 'top 90%', once: true } }));

  // Hero drifts away as you scroll past it.
  gsap.to('.hero-copy', { yPercent: -18, opacity: 0.2, ease: 'none', scrollTrigger: { trigger: '.hero', start: 'top top', end: 'bottom top', scrub: true } });
  gsap.to('.playground', { y: -60, ease: 'none', scrollTrigger: { trigger: '.hero', start: 'center center', end: 'bottom top', scrub: true } });
  gsap.from('.how-stage', { y: 60, opacity: 0, duration: 1.1, ease: 'power3.out', scrollTrigger: { trigger: '.how-body', start: 'top 85%', once: true } });
  gsap.from('.how-steps li', { x: -24, opacity: 0, duration: 0.8, ease: 'power3.out', stagger: 0.08, scrollTrigger: { trigger: '.how-body', start: 'top 85%', once: true } });

  /* ---------------- Desk mat: a file loops between seats ---------------- */
  const mat = $('#mat');
  const flyer = $('#matFlyer');
  const flyLabel = $('b', flyer);
  const people = $$('.person', mat);
  const center = (el) => {
    const m = mat.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    return { x: r.left - m.left + r.width / 2 - 23, y: r.top - m.top + r.height / 2 - 28 };
  };
  const home = () => center($('.you-screen', mat));
  const deskLoop = gsap.timeline({ repeat: -1, paused: true });
  [['PDF', 0, '.you-edge.l'], ['PNG', 1, '.you-edge.r'], ['MP4', 2, '.you-edge.r']].forEach(([label, who, edge]) => {
    const person = people[who];
    const target = () => center($('.avatar', person));
    deskLoop
      .add(() => { flyLabel.textContent = label; })
      .set(flyer, { x: () => home().x, y: () => home().y + 18, scale: 0.6, rotation: 0, opacity: 0 })
      .to(flyer, { opacity: 1, scale: 1, y: () => home().y, duration: 0.45, ease: 'back.out(2)' })
      .to(mat.querySelector(edge), { opacity: 1, duration: 0.25 }, '+=0.15')
      .to(flyer, {
        keyframes: {
          x: [() => home().x, () => (home().x + target().x) / 2, () => target().x],
          y: [() => home().y, () => Math.min(home().y, target().y) - 70, () => target().y],
          easeEach: 'none',
        },
        rotation: who === 0 ? -12 : 12, duration: 0.9, ease: 'power2.inOut',
      }, '<0.1')
      .to(mat.querySelector(edge), { opacity: 0, duration: 0.4 }, '<0.5')
      .add(() => person.classList.add('hit'), '>-0.05')
      .to(flyer, { scale: 0.4, opacity: 0, duration: 0.3, ease: 'power2.in' }, '<')
      .add(() => person.classList.remove('hit'), '+=0.6')
      .to({}, { duration: 0.35 });
  });
  ScrollTrigger.create({
    trigger: mat, start: 'top 85%', end: 'bottom 10%',
    onToggle: (s) => (s.isActive ? deskLoop.play() : deskLoop.pause()),
    onRefresh: () => deskLoop.invalidate(),
  });
  gsap.from('.seat .person', { scale: 0.85, opacity: 0, y: 20, duration: 0.7, ease: 'back.out(1.8)', stagger: 0.1, scrollTrigger: { trigger: mat, start: 'top 75%', once: true } });
  gsap.from('.you-lap', { y: 40, opacity: 0, duration: 1, ease: 'power3.out', scrollTrigger: { trigger: mat, start: 'top 75%', once: true } });
  gsap.from('.extras-list li', { y: 26, opacity: 0, duration: 0.8, ease: 'power3.out', stagger: 0.1, scrollTrigger: { trigger: '.extras-list', start: 'top 88%', once: true } });
  gsap.from('.tune', { y: 50, opacity: 0, duration: 1, ease: 'power3.out', scrollTrigger: { trigger: '.tune', start: 'top 88%', once: true } });
  gsap.from('.desk-notes li', { y: 26, opacity: 0, duration: 0.8, ease: 'power3.out', stagger: 0.1, scrollTrigger: { trigger: '.desk-notes', start: 'top 92%', once: true } });

  /* ---------------- Safety: the statement lights up word by word ---------------- */
  const statement = SplitText.create('.big-statement', { type: 'words', wordsClass: 'word' });
  gsap.fromTo(statement.words, { opacity: 0.14 }, {
    opacity: 1, stagger: 0.1, ease: 'none',
    scrollTrigger: { trigger: '.big-statement', start: 'top 78%', end: 'bottom 42%', scrub: true },
  });
  gsap.from('.rules > div', { y: 40, opacity: 0, duration: 0.9, ease: 'power3.out', stagger: 0.1, scrollTrigger: { trigger: '.rules', start: 'top 88%', once: true } });

  /* ---------------- Small things: screenshots drift in with parallax ---------------- */
  gsap.from('.shot-lib', { y: 90, rotation: -3, opacity: 0, duration: 1.2, ease: 'power3.out', scrollTrigger: { trigger: '.little', start: 'top 80%', once: true } });
  gsap.from('.shot-note', { x: 80, y: 60, rotation: 6, opacity: 0, duration: 1.2, ease: 'back.out(1.3)', delay: 0.25, scrollTrigger: { trigger: '.little', start: 'top 80%', once: true } });
  gsap.to('.shot-note', { y: -50, ease: 'none', scrollTrigger: { trigger: '.little', start: 'top bottom', end: 'bottom top', scrub: true } });
  gsap.from('.little-list li', { x: 30, opacity: 0, duration: 0.8, ease: 'power3.out', stagger: 0.08, scrollTrigger: { trigger: '.little-list', start: 'top 88%', once: true } });

  /* ---------------- Download block ---------------- */
  gsap.from('.get-inner', { y: 80, opacity: 0, duration: 1.1, ease: 'power3.out', scrollTrigger: { trigger: '.get', start: 'top 85%', once: true } });
  const getTitle = SplitText.create('.get-title', { type: 'chars', mask: 'chars' });
  gsap.from(getTitle.chars, { yPercent: 110, rotation: 8, duration: 1, ease: 'power4.out', stagger: 0.05, scrollTrigger: { trigger: '.get', start: 'top 60%', once: true } });
  gsap.from('.get-steps li', { y: 40, opacity: 0, duration: 0.9, ease: 'power3.out', stagger: 0.1, scrollTrigger: { trigger: '.get-steps', start: 'top 92%', once: true } });

  /* ---------------- FAQ + footer ---------------- */
  gsap.from('.faq details', { y: 24, opacity: 0, duration: 0.7, ease: 'power3.out', stagger: 0.06, scrollTrigger: { trigger: '.faq-list', start: 'top 88%', once: true } });
  const footWord = SplitText.create('.foot-word', { type: 'chars' });
  gsap.from(footWord.chars, { yPercent: 40, duration: 1, ease: 'power3.out', stagger: 0.05, scrollTrigger: { trigger: '.foot', start: 'top 95%', once: true } });
})();
