'use strict';
// Motion with GSAP. Everything here is decoration on top of a working UI:
// if GSAP is missing or the system asks for reduced motion, nothing moves.
(() => {
  const gsap = window.gsap;
  if (!gsap) return;
  if (window.MotionPathPlugin) gsap.registerPlugin(window.MotionPathPlugin);
  const media = gsap.matchMedia();
  const ease = 'power3.out';

  media.add('(prefers-reduced-motion: no-preference)', () => {
    // ---- Setup: a file lifts off one laptop, arcs over and lands on the next.
    const art = document.getElementById('heroArt');
    let hero;
    if (art) {
      const q = (id) => document.getElementById(id);
      gsap.from(['.setup-intro h1', '.setup-intro .lede', '.desk-figure', '.steps li'], {
        y: 10, opacity: 0, duration: .6, ease, stagger: .07, clearProps: 'all'
      });
      gsap.from('.setup-form', { y: 14, opacity: 0, duration: .7, ease, delay: .12, clearProps: 'all' });
      gsap.from(['#heroLeft', '#heroRight'], { y: 10, opacity: 0, duration: .7, ease, stagger: .12 });
      gsap.set(q('heroPaper'), { opacity: 0, transformOrigin: '50% 50%' });
      gsap.set(q('heroCheck'), { opacity: 0, scale: .5, transformOrigin: '50% 50%' });
      gsap.set([q('heroGlow'), q('heroGlowIn')], { transformOrigin: '50% 50%' });
      hero = gsap.timeline({ repeat: -1, repeatDelay: .7, delay: .8 })
        .fromTo(q('heroGlow'), { scaleY: .5, opacity: .35 }, { scaleY: 1, opacity: 1, duration: .35, ease: 'power2.out' })
        .fromTo(q('heroPaper'), { opacity: 0, scale: .55 },
          { opacity: 1, scale: 1, duration: .35, ease: 'back.out(2)',
            motionPath: { path: '#heroTrail', align: '#heroTrail', alignOrigin: [.5, .5], start: 0, end: 0 } }, '<')
        .to(q('heroPaper'), {
          duration: 1.15, ease: 'power2.inOut', rotation: 14,
          motionPath: { path: '#heroTrail', align: '#heroTrail', alignOrigin: [.5, .5], start: 0, end: 1 }
        })
        .to(q('heroTrail'), { strokeDashoffset: -48, duration: 1.15, ease: 'none' }, '<')
        .to(q('heroGlow'), { opacity: .35, scaleY: .5, duration: .4 }, '<.2')
        .to(q('heroGlowIn'), { opacity: 1, duration: .2 }, '>-.25')
        .to(q('heroPaper'), { scale: .4, opacity: 0, rotation: 0, duration: .25, ease: 'power2.in' })
        .to(q('heroCheck'), { opacity: 1, scale: 1, duration: .45, ease: 'back.out(2.4)' }, '<.05')
        .to([q('heroCheck'), q('heroGlowIn')], { opacity: 0, duration: .35, ease: 'power1.out' }, '+=.9')
        .set(q('heroCheck'), { scale: .5 });
      // Only animate while the setup screen is on show.
      const setup = document.getElementById('setup');
      new MutationObserver(() => (setup.hidden ? hero.pause() : hero.play())).observe(setup, { attributes: true, attributeFilter: ['hidden'] });
    }

    // ---- The group code settles in digit by digit when it appears or changes.
    const onCode = ({ detail: box }) => {
      gsap.fromTo(box.children, { yPercent: 55, opacity: 0, rotationX: -75 },
        { yPercent: 0, opacity: 1, rotationX: 0, duration: .5, ease: 'back.out(1.7)', stagger: .045, clearProps: 'transform' });
    };

    // ---- A new screen on the laptop rises in.
    const onMode = () => {
      gsap.fromTo('.me-screen > :not([hidden])', { y: 8, opacity: 0 }, { y: 0, opacity: 1, duration: .4, ease, clearProps: 'all' });
    };

    // ---- A file flies between your laptop and a groupmate's card.
    const desk = document.getElementById('desk');
    const flyer = document.getElementById('flyer');
    const centerOf = (element) => {
      const box = element.getBoundingClientRect();
      const base = desk.getBoundingClientRect();
      return { x: box.left - base.left + box.width / 2, y: box.top - base.top + box.height / 2 };
    };
    const fly = (from, to, name, done) => {
      if (!from || !to || desk.offsetParent === null) return;
      paintMark(document.getElementById('flyerMark'), name);
      const a = centerOf(from);
      const b = centerOf(to);
      const lift = Math.min(a.y, b.y) - Math.max(60, Math.abs(a.x - b.x) * .28);
      gsap.killTweensOf(flyer);
      gsap.set(flyer, { x: a.x - 18, y: a.y - 22, opacity: 0, scale: .6, rotation: 0 });
      gsap.timeline({ onComplete: done })
        .to(flyer, { opacity: 1, scale: 1, duration: .18, ease: 'power2.out' })
        .to(flyer, {
          duration: .75, ease: 'power2.inOut', rotation: (b.x > a.x ? 1 : -1) * 12,
          motionPath: { path: [{ x: a.x - 18, y: a.y - 22 }, { x: (a.x + b.x) / 2 - 18, y: lift - 22 }, { x: b.x - 18, y: b.y - 22 }], curviness: 1.25 }
        }, '<.05')
        .to(flyer, { opacity: 0, scale: .5, duration: .2, ease: 'power2.in' });
    };
    const bump = (element) => element && gsap.fromTo(element, { scale: 1 },
      { scale: 1.045, duration: .16, yoyo: true, repeat: 1, ease: 'power2.out', clearProps: 'transform' });
    const onSend = ({ detail }) => {
      const card = document.querySelector(`.person[data-person="${CSS.escape(detail.to)}"]`);
      fly(document.querySelector('.me-screen'), card, detail.file.name, () => bump(card));
    };
    const onOffer = ({ detail }) => {
      const card = document.querySelector(`.person[data-person="${CSS.escape(detail.from)}"]`);
      requestAnimationFrame(() => {
        const tray = document.getElementById('incomingCard');
        fly(card, tray, detail.file.name, () => bump(tray));
      });
    };
    document.addEventListener('fling:code', onCode);
    document.addEventListener('fling:mode', onMode);
    document.addEventListener('fling:send', onSend);
    document.addEventListener('fling:offer', onOffer);
    return () => {
      hero?.kill();
      document.removeEventListener('fling:code', onCode);
      document.removeEventListener('fling:mode', onMode);
      document.removeEventListener('fling:send', onSend);
      document.removeEventListener('fling:offer', onOffer);
    };
  });
})();
