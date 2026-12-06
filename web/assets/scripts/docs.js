'use strict';

(() => {
    const toc = document.querySelector('.docs-toc');
    if (!toc) return;
    if (matchMedia('(max-width: 920px)').matches) toc.open = false;

    const links = Array.from(toc.querySelectorAll('a[href^="#"]'));
    const sections = Array.from(document.querySelectorAll('.docs-section[id]'));
    if (!links.length || !sections.length) return;

    if (CSS.supports('scroll-target-group: auto')) {
        const syncAriaCurrent = () => {
            const current = toc.querySelector('a:target-current');
            for (const link of links) {
                link.setAttribute('aria-current', link === current ? 'true' : 'false');
            }
        };
        syncAriaCurrent();
        document.addEventListener('scrollend', syncAriaCurrent, { passive: true });
        return;
    }

    const observer = new IntersectionObserver(entries => {
        for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const id = entry.target.getAttribute('id');
            for (const link of links) {
                const isActive = link.getAttribute('href') === `#${id}`;
                link.classList.toggle('target-current', isActive);
                link.setAttribute('aria-current', String(isActive));
            }
        }
    }, { rootMargin: '-25% 0px -65% 0px', threshold: 0 });

    for (const section of sections) observer.observe(section);
})();
