'use strict';

const currentPath = location.pathname.replace(/\.html$/, '').replace(/\/$/, '') || '/';
for (const link of document.querySelectorAll('.site-nav a')) {
    if (link.getAttribute('href') === currentPath) link.setAttribute('aria-current', 'page');
}

const menu = document.querySelector('.mobile-menu');
if (menu) {
    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || !menu.open) return;
        menu.open = false;
        menu.querySelector('summary').focus();
    });
    document.addEventListener('pointerdown', event => {
        if (menu.open && !menu.contains(event.target)) menu.open = false;
    });
}

const releaseStatus = document.querySelector('[data-release-status]');
if (releaseStatus) {
    const ASSET_MATCHERS = {
        'win-exe': /windows-x64-setup\.exe$/i,
        'win-zip': /windows-x64\.zip$/i,
        'linux-deb': /\.deb$/i,
        'linux-appimage': /\.AppImage$/i,
        'linux-tar': /linux-x64\.tar\.gz$/i,
        checksums: /^SHA256SUMS\.txt$/i,
    };
    const formatSize = bytes => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

    const applyRelease = (tag, assetsByKey) => {
        for (const link of document.querySelectorAll('[data-download]')) {
            const asset = assetsByKey[link.dataset.download];
            if (!asset?.url) continue;
            link.href = asset.url;
            const size = link.querySelector('[data-size]');
            if (size && typeof asset.size === 'number') {
                size.textContent = formatSize(asset.size);
            }
        }
        releaseStatus.textContent = `Latest release: ${tag} — direct downloads from GitHub.`;
    };

    releaseStatus.textContent = 'Checking the latest release for downloads…';
    fetch('/api/release', { signal: AbortSignal.timeout(10000) })
        .then(response => {
            if (!response.ok) throw new Error('API unavailable');
            return response.json();
        })
        .then(release => {
            if (!release?.tag || !release?.assets) throw new Error('Invalid API payload');
            applyRelease(release.tag, release.assets);
        })
        .catch(() =>
            fetch('https://api.github.com/repos/wisc-team/wisc-launcher/releases/latest', {
                headers: { Accept: 'application/vnd.github+json' },
                signal: AbortSignal.timeout(10000),
            })
                .then(response => {
                    if (!response.ok) throw new Error('GitHub API unavailable');
                    return response.json();
                })
                .then(release => {
                    const list = Array.isArray(release.assets) ? release.assets : [];
                    const mapped = {};
                    for (const [key, matcher] of Object.entries(ASSET_MATCHERS)) {
                        const item = list.find(asset => matcher.test(asset.name));
                        if (item?.browser_download_url) {
                            mapped[key] = { url: item.browser_download_url, size: item.size };
                        }
                    }
                    applyRelease(release.tag_name, mapped);
                })
                .catch(() => {
                    releaseStatus.textContent = 'Live release details are unavailable. Use the links to view the latest published files on GitHub.';
                })
        );
}
                if (size && Number.isFinite(asset.size)) {
                    size.textContent = new Intl.NumberFormat(undefined, {
                        style: 'unit', unit: 'megabyte', maximumFractionDigits: 1,
                    }).format(asset.size / 1_000_000);
                }
                link.hidden = false;
            }

            for (const platform of document.querySelectorAll('[data-platform]')) {
                const note = platform.querySelector('[data-download-note]');
                note.hidden = Boolean(platform.querySelector('[data-download]:not([hidden])'));
                if (!note.hidden) {
                    note.textContent = 'This release has no packaged build for this platform. Check earlier releases or run Wisc from source.';
                }
            }

            const portableNote = document.querySelector('[data-portable-note]');
            portableNote.hidden = Boolean(release.assets.portable);
            if (!portableNote.hidden) portableNote.textContent = 'This release has no portable Windows ZIP.';

            const published = new Date(release.publishedAt || NaN);
            const version = 'Latest release ' + release.tag;
            releaseStatus.textContent = Number.isNaN(published.getTime())
                ? version
                : version + ' · ' + new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' }).format(published);
        })
        .catch(() => {
            releaseStatus.textContent = 'Individual downloads are temporarily unavailable here. Use the GitHub release link above.';
        });
}
