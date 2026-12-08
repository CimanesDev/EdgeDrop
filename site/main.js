'use strict';
document.documentElement.classList.add('js');

// Reveal blocks as they scroll into view.
const reveal = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (entry.isIntersecting) { entry.target.classList.add('in'); reveal.unobserve(entry.target); }
  }
}, { rootMargin: '0px 0px -10% 0px' });
document.querySelectorAll('.reveal').forEach((element) => reveal.observe(element));

// Show the latest version number from GitHub when it's reachable.
fetch('https://api.github.com/repos/CimanesDev/EdgeDrop/releases/latest')
  .then((response) => (response.ok ? response.json() : null))
  .then((release) => {
    if (!release?.tag_name) return;
    document.querySelectorAll('.version').forEach((element) => { element.textContent = release.tag_name; });
  })
  .catch(() => {});

// Hero: a file leaves your laptop for the right neighbour, then the left one.
(() => {
  const gsap = window.gsap;
  if (!gsap || !window.MotionPathPlugin) return;
  gsap.registerPlugin(window.MotionPathPlugin);
  gsap.matchMedia().add('(prefers-reduced-motion: no-preference)', () => {
    const $ = (id) => document.getElementById(id);
    const caption = $('heroCaption');
    const edge = (side) => document.querySelector(`.page-edge[data-side="${side}"]`);
    gsap.from(['.hero-copy > *'], { y: 14, opacity: 0, duration: .7, ease: 'power3.out', stagger: .07 });
    gsap.from(['#lapLeft', '#lapMe', '#lapRight'], { y: 16, opacity: 0, duration: .8, ease: 'power3.out', stagger: .1, delay: .1 });
    gsap.set(['#paper', '#check'], { transformOrigin: '50% 50%' });
    gsap.set('#check', { scale: .5 });
    gsap.set(['.glow'], { transformOrigin: '50% 50%' });

    const trip = (side, name, landing) => {
      const path = side === 'right' ? '#trailRight' : '#trailLeft';
      const outGlow = side === 'right' ? '#glowMeRight' : '#glowMeLeft';
      const inGlow = side === 'right' ? '#glowRight' : '#glowLeft';
      const motion = (start, end) => ({ path, align: path, alignOrigin: [.5, .5], start, end });
      return gsap.timeline()
        .call(() => { caption.textContent = `Sending to ${name}, on your ${side}`; })
        .fromTo(outGlow, { opacity: 0, scaleY: .5 }, { opacity: 1, scaleY: 1, duration: .35, ease: 'power2.out' })
        .fromTo('#paper', { opacity: 0, scale: .5, rotation: 0 },
          { opacity: 1, scale: 1, duration: .35, ease: 'back.out(2)', motionPath: motion(0, 0) }, '<')
        .to(edge(side), { opacity: 1, duration: .25 }, '<.15')
        .to('#paper', { duration: 1.15, ease: 'power2.inOut', rotation: side === 'right' ? 16 : -16, motionPath: motion(0, 1) })
        .to(path, { strokeDashoffset: side === 'right' ? -54 : 54, duration: 1.15, ease: 'none' }, '<')
        .to([outGlow, edge(side)], { opacity: 0, duration: .45 }, '<.3')
        .to(inGlow, { opacity: 1, duration: .2 }, '>-.3')
        .to('#paper', { scale: .4, opacity: 0, duration: .22, ease: 'power2.in' })
        .set('#check', { x: landing[0], y: landing[1] }, '<')
        .to('#check', { opacity: 1, scale: 1, duration: .45, ease: 'back.out(2.4)' }, '<.05')
        .call(() => { caption.textContent = `${name} accepted it`; })
        .to(['#check', inGlow], { opacity: 0, duration: .35 }, '+=1')
        .set('#check', { scale: .5 });
    };
    const loop = gsap.timeline({ repeat: -1, repeatDelay: .4, delay: .9 })
      .add(trip('right', 'Alex', [551, 132]))
      .add(trip('left', 'Mia', [89, 132]), '+=.5');
    const hero = document.querySelector('.hero');
    const watch = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) return loop.play();
      loop.pause();
      gsap.set('.page-edge', { opacity: 0 });
    });
    watch.observe(hero);
    return () => { loop.kill(); watch.disconnect(); };
  });
})();
