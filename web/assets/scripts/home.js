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
