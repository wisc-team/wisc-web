'use strict';

const walkthrough = document.querySelector('.walkthrough-tabs');
if (walkthrough) {
    const tabs = Array.from(walkthrough.querySelectorAll('button'));
    const panels = tabs.map(tab =>
        document.querySelector(`[role="tabpanel"][aria-labelledby="${tab.id}"]`)
    );

    function selectTab(index) {
        tabs.forEach((tab, position) => {
            const selected = position === index;
            tab.setAttribute('aria-selected', String(selected));
            tab.toggleAttribute('focusgroupstart', selected);
            tab.tabIndex = selected ? 0 : -1;
            const panel = panels[position];
            if (!panel) return;
            if (selected) {
                panel.removeAttribute('hidden');
                panel.tabIndex = 0;
            } else {
                panel.setAttribute('hidden', 'until-found');
                panel.removeAttribute('tabindex');
            }
        });
    }

    walkthrough.setAttribute('role', 'tablist');
    tabs.forEach((tab, index) => {
        tab.setAttribute('role', 'tab');
        const panel = panels[index];
        if (panel) {
            panel.addEventListener('beforematch', () => selectTab(index));
        }
        tab.addEventListener('click', () => {
            selectTab(index);
            tab.scrollIntoView({ block: 'nearest', inline: 'nearest', container: 'nearest' });
        });
        tab.addEventListener('keydown', event => {
            let next;
            switch (event.key) {
                case 'ArrowLeft': next = (index + tabs.length - 1) % tabs.length; break;
                case 'ArrowRight': next = (index + 1) % tabs.length; break;
                case 'Home': next = 0; break;
                case 'End': next = tabs.length - 1; break;
                default: return;
            }
            event.preventDefault();
            selectTab(next);
            tabs[next].focus();
            tabs[next].scrollIntoView({ block: 'nearest', inline: 'nearest', container: 'nearest' });
        });
    });

    function linkedPanel() {
        return panels.findIndex(panel => panel && location.hash === '#' + panel.id);
    }

    selectTab(Math.max(0, linkedPanel()));
    walkthrough.hidden = false;
    window.addEventListener('hashchange', () => {
        const index = linkedPanel();
        if (index === -1) return;
        selectTab(index);
        panels[index].scrollIntoView();
    });
}

const hero = document.querySelector('.home-hero');
const canvas = document.getElementById('bg');
if (hero && canvas) {
    const context = canvas.getContext('2d');
    const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
    let width = 0;
    let height = 0;
    let phase = 0;
    let rafId = 0;

    const resize = () => {
        const ratio = Math.min(devicePixelRatio || 1, 2);
        width = hero.clientWidth;
        height = hero.clientHeight;
        canvas.width = width * ratio;
        canvas.height = height * ratio;
        context.setTransform(ratio, 0, 0, ratio, 0, 0);
    };

    const drawWaves = () => {
        if (!width || !height) return;
        context.clearRect(0, 0, width, height);
        context.lineWidth = 1;
        for (let line = 0; line < 24; line++) {
            const baseline = 28 + line * height * 0.72 / 24;
            const alpha = 0.03 + 0.045 * (0.5 + 0.5 * Math.sin(line * 0.5 + phase * 0.4));
            context.beginPath();
            context.strokeStyle = `rgba(255, 255, 255, ${alpha.toFixed(3)})`;
            for (let x = 0; x <= width; x += 12) {
                const y = baseline + 20 * Math.sin(x * 0.004 + line * 0.22 + phase) + 10 * Math.sin(x * 0.009 + line * 0.4 - phase * 0.6);
                if (x) context.lineTo(x, y); else context.moveTo(x, y);
            }
            context.stroke();
        }
    };

    const tick = () => {
        phase += 0.007;
        drawWaves();
        rafId = requestAnimationFrame(tick);
    };

    new ResizeObserver(() => {
        resize();
        drawWaves();
    }).observe(hero);

    resize();
    drawWaves();
    if (!reducedMotion) rafId = requestAnimationFrame(tick);
}

const slogan = document.querySelector('.hero-title-col h1, .hero-copy h1');
if (hero && slogan && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const rawText = slogan.textContent.trim();
    if (rawText) {
        slogan.setAttribute('aria-label', rawText);
        slogan.textContent = '';

        const chars = [];
        const tokens = rawText.split(/(\s+)/);
        for (const token of tokens) {
            if (/^\s+$/.test(token)) {
                slogan.appendChild(document.createTextNode(' '));
            } else if (token) {
                const wordEl = document.createElement('span');
                wordEl.className = 'slogan-word';
                wordEl.setAttribute('aria-hidden', 'true');
                for (const ch of token) {
                    const charEl = document.createElement('span');
                    charEl.className = 'slogan-char';
                    charEl.textContent = ch;
                    wordEl.appendChild(charEl);
                    chars.push({ el: charEl, cx: 0, cy: 0, active: false });
                }
                slogan.appendChild(wordEl);
            }
        }

        const measureChars = () => {
            for (let i = 0; i < chars.length; i++) {
                const item = chars[i];
                const prev = item.el.style.transform;
                if (prev) item.el.style.transform = '';
                const r = item.el.getBoundingClientRect();
                item.cx = r.left + r.width * 0.5 + scrollX;
                item.cy = r.top + r.height * 0.5 + scrollY;
                if (prev) item.el.style.transform = prev;
            }
        };

        const resetChars = () => {
            for (let i = 0; i < chars.length; i++) {
                if (chars[i].active) {
                    chars[i].active = false;
                    chars[i].el.style.transform = '';
                    chars[i].el.style.opacity = '';
                }
            }
        };

        const radius = 95;
        let lastX = null;
        let lastY = null;
        let rafPending = false;
        let latestX = 0;
        let latestY = 0;

        const updateWind = () => {
            rafPending = false;
            const px = latestX + scrollX;
            const py = latestY + scrollY;
            const windX = lastX !== null ? Math.max(-18, Math.min(18, latestX - lastX)) : 0;
            const windY = lastY !== null ? Math.max(-18, Math.min(18, latestY - lastY)) : 0;
            lastX = latestX;
            lastY = latestY;

            for (let i = 0; i < chars.length; i++) {
                const item = chars[i];
                const dx = item.cx - px;
                const dy = item.cy - py;
                const dist = Math.hypot(dx, dy);
                if (dist < radius) {
                    const falloff = 1 - dist / radius;
                    const push = falloff * falloff * 32;
                    const nx = dist ? dx / dist : 0;
                    const ny = dist ? dy / dist : -1;
                    const tx = nx * push + windX * falloff * 1.6;
                    const ty = ny * push + windY * falloff * 1.6;
                    const rot = (nx * 16 + windX * 0.8) * falloff;
                    item.el.style.transform = `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0) rotate(${rot.toFixed(1)}deg)`;
                    item.el.style.opacity = String((1 - falloff * 0.35).toFixed(2));
                    item.active = true;
                } else if (item.active) {
                    item.active = false;
                    item.el.style.transform = '';
                    item.el.style.opacity = '';
                }
            }
        };

        hero.addEventListener('pointermove', event => {
            if (event.pointerType === 'touch') return;
            latestX = event.clientX;
            latestY = event.clientY;
            if (!rafPending) {
                rafPending = true;
                requestAnimationFrame(updateWind);
            }
        }, { passive: true });

        hero.addEventListener('pointerleave', () => {
            lastX = null;
            lastY = null;
            resetChars();
        });

        document.fonts.ready.then(measureChars);
        new ResizeObserver(measureChars).observe(slogan);
    }
}

if (matchMedia('(prefers-reduced-motion: no-preference)').matches && matchMedia('(pointer: fine)').matches) {
    for (const frame of document.querySelectorAll('.walkthrough-preview')) {
        let tiltPending = false;
        let px = 0.5;
        let py = 0.5;

        const applyTilt = () => {
            tiltPending = false;
            const rx = (0.5 - py) * 4;
            const ry = (px - 0.5) * 4.5;
            frame.style.transform = `perspective(1200px) rotateX(${rx.toFixed(2)}deg) rotateY(${ry.toFixed(2)}deg)`;
            frame.style.setProperty('--sheen-x', `${(px * 100).toFixed(1)}%`);
            frame.style.setProperty('--sheen-y', `${(py * 100).toFixed(1)}%`);
            frame.style.setProperty('--sheen-opacity', '1');
        };

        frame.addEventListener('pointermove', event => {
            if (event.pointerType === 'touch') return;
            const rect = frame.getBoundingClientRect();
            if (!rect.width || !rect.height) return;
            px = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
            py = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
            if (!tiltPending) {
                tiltPending = true;
                requestAnimationFrame(applyTilt);
            }
        }, { passive: true });

        frame.addEventListener('pointerleave', () => {
            frame.style.transform = '';
            frame.style.setProperty('--sheen-opacity', '0');
        });
    }
}
