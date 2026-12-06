'use strict';

const walkthrough = document.querySelector('.walkthrough-tabs');
const tabs = Array.from(walkthrough.querySelectorAll('button'));
const panels = tabs.map(tab => document.getElementById(tab.getAttribute('aria-controls')));

function selectTab(index) {
    tabs.forEach((tab, position) => {
        const selected = position === index;
        tab.setAttribute('aria-selected', String(selected));
        tab.tabIndex = selected ? 0 : -1;
        panels[position].hidden = !selected;
    });
}

walkthrough.setAttribute('role', 'tablist');
tabs.forEach((tab, index) => {
    tab.setAttribute('role', 'tab');
    panels[index].setAttribute('role', 'tabpanel');
    panels[index].setAttribute('aria-labelledby', tab.id);
    panels[index].tabIndex = 0;
    tab.addEventListener('click', () => selectTab(index));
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
    });
});

function linkedPanel() {
    return panels.findIndex(panel => location.hash === '#' + panel.id);
}

selectTab(Math.max(0, linkedPanel()));
walkthrough.hidden = false;
window.addEventListener('hashchange', () => {
    const index = linkedPanel();
    if (index === -1) return;
    selectTab(index);
    panels[index].scrollIntoView();
});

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
        for (let line = 0; line < 28; line++) {
            const baseline = 36 + line * height * 0.84 / 28;
            const alpha = 0.035 + 0.055 * (0.5 + 0.5 * Math.sin(line * 0.5 + phase * 0.4));
            context.beginPath();
            context.strokeStyle = `rgba(255, 255, 255, ${alpha.toFixed(3)})`;
            for (let x = 0; x <= width; x += 10) {
                const y = baseline + 24 * Math.sin(x * 0.004 + line * 0.22 + phase) + 12 * Math.sin(x * 0.009 + line * 0.4 - phase * 0.6);
                if (x) context.lineTo(x, y); else context.moveTo(x, y);
            }
            context.stroke();
        }
    };

    const tick = () => {
        phase += 0.008;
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
