document.addEventListener('DOMContentLoaded', async function() {
    const toggle = document.getElementById('recordToggle');
    const downloadBtn = document.getElementById('downloadBtn');
    const downloadBtnText = document.getElementById('downloadBtnText');
    const tileGrid = document.getElementById('tileGrid');
    const statusText = document.getElementById('statusText');
    const canvasContainer = document.getElementById('canvasContainer');
    const xhrDropdown = document.getElementById('xhrDropdown');
    const xhrToolbar = document.getElementById('xhrToolbar');
    const copyUrlsBtn = document.getElementById('copyUrlsBtn');
    const xhrList = document.getElementById('xhr-list');
    const tileCountBadge = document.getElementById('tileCountBadge');

    // Start SVG fetch immediately without blocking storage reads or tile downloads
    const svgUrl = 'https://www.archion.de/typo3conf/ext/archion_sitepackage/Resources/Public/Images/archion_logo_teaser_search.svg';
    const svgPromise = fetchSvg(svgUrl).then(prepareSvg).catch(() => null);

    // Single batched storage read
    const { isRecording = false, xhrData = [] } = await chrome.storage.local.get(['isRecording', 'xhrData']);
    toggle.checked = isRecording;

    toggle.addEventListener('change', () => {
        const recording = toggle.checked;
        chrome.storage.local.set({ isRecording: recording });
        chrome.runtime.sendMessage({ type: 'RECORDING_TOGGLE', isRecording: recording });
    });

    // Deduplicate tiles once and pre-parse x, y coordinates
    const allTiles = xhrData.flatMap(data => data.tiles || []);
    const uniqueTiles = Array.from(new Map(allTiles.map(t => [t.tile, t])).values()).map(t => {
        const [x, y] = t.tile.split(',').map(Number);
        return { ...t, x, y };
    });

    tileCountBadge.textContent = uniqueTiles.length;

    if (uniqueTiles.length > 0) {
        xhrToolbar.hidden = false;
    }

    // Copy raw tile URLs (one per line) to clipboard
    let copyTimeout = null;
    copyUrlsBtn.addEventListener('click', async () => {
        if (uniqueTiles.length === 0) return;
        try {
            await navigator.clipboard.writeText(uniqueTiles.map(t => t.fullUrl).join('\n'));
            copyUrlsBtn.textContent = 'Copied';
            clearTimeout(copyTimeout);
            copyTimeout = setTimeout(() => {
                copyUrlsBtn.textContent = 'Copy All URLs';
            }, 1500);
        } catch (err) {
            console.error('Failed to copy URLs:', err);
        }
    });

    // Lazy-render XHR list only when user opens the dropdown
    let xhrRendered = false;
    xhrDropdown.addEventListener('toggle', () => {
        if (xhrDropdown.open && !xhrRendered) {
            if (uniqueTiles.length === 0) {
                xhrList.textContent = 'No tiles captured yet.';
            } else {
                const frag = document.createDocumentFragment();
                for (const tile of uniqueTiles) {
                    const item = document.createElement('div');
                    item.classList.add('xhr-item');
                    item.title = tile.fullUrl;
                    item.textContent = `[${tile.tile}] ${tile.fullUrl}`;
                    frag.appendChild(item);
                }
                xhrList.appendChild(frag);
            }
            xhrRendered = true;
        }
    });

    // Populate 5x5 progress grid placeholders
    const numTiles = 25;
    const gridTiles = [];
    const gridFrag = document.createDocumentFragment();
    for (let i = 0; i < numTiles; i++) {
        const tile = document.createElement('div');
        tile.classList.add('tile-placeholder');
        gridFrag.appendChild(tile);
        gridTiles.push(tile);
    }
    tileGrid.appendChild(gridFrag);

    const canvas = document.createElement('canvas');
    canvas.width = 0;
    canvas.height = 0;
    const ctx = canvas.getContext('2d', { alpha: false });

    // Always clickable; exports whatever is currently drawn on the canvas
    let isEncoding = false;
    downloadBtn.addEventListener('click', async () => {
        if (isEncoding || canvas.width === 0 || canvas.height === 0) return;

        isEncoding = true;
        const prevText = downloadBtnText.textContent;
        downloadBtnText.textContent = 'Encoding PNG...';

        const filename = await getArchivalFilename();

        canvas.toBlob(blob => {
            if (blob) {
                const url = URL.createObjectURL(blob);
                const link = document.createElement('a');
                link.download = filename;
                link.href = url;
                link.click();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
            }
            downloadBtnText.textContent = prevText;
            isEncoding = false;
        }, 'image/png');
    });

    if (uniqueTiles.length === 0) {
        const emptyMsg = document.createElement('div');
        emptyMsg.className = 'empty-preview';
        emptyMsg.textContent = 'No image stitched yet.';
        canvasContainer.appendChild(emptyMsg);
        return;
    }

    canvasContainer.appendChild(canvas);
    statusText.textContent = `Stitching 0 / ${uniqueTiles.length} tiles...`;

    let svgData = null;
    svgPromise.then(data => { svgData = data; });

    let loadedCount = 0;
    let failedCount = 0;
    let lastProgress = 0;

    function updateProgressGrid(targetProgress) {
        if (!svgData) return;
        for (let i = lastProgress; i < targetProgress; i++) {
            const tileSvg = svgData.svg.cloneNode(true);
            tileSvg.setAttribute('viewBox', svgData.positions[i].viewBox);
            tileSvg.setAttribute('width', '100%');
            tileSvg.setAttribute('height', '100%');
            tileSvg.setAttribute('preserveAspectRatio', 'none');
            tileSvg.style.display = 'block';

            gridTiles[i].classList.add('tile-loaded');
            gridTiles[i].replaceChildren(tileSvg);
        }
        lastProgress = targetProgress;
    }

    try {
        // --- PHASE 1: Probe key tiles to lock in exact canvas dimensions & overlap ---
        const maxX = Math.max(...uniqueTiles.map(t => t.x));
        const maxY = Math.max(...uniqueTiles.map(t => t.y));

        const probeSet = new Set([
            uniqueTiles.find(t => t.x === 0),
            uniqueTiles.find(t => t.x > 0 && t.x < maxX),
            uniqueTiles.find(t => t.y === 0),
            uniqueTiles.find(t => t.y > 0 && t.y < maxY),
            uniqueTiles.find(t => t.x === maxX),
            uniqueTiles.find(t => t.y === maxY)
        ].filter(Boolean));

        const probeResults = await Promise.all(
            Array.from(probeSet).map(async tile => ({
                ...tile,
                bitmap: await loadBitmapWithRetry(tile.fullUrl)
            }))
        );

        const col0Tile = probeResults.find(t => t.x === 0);
        const interiorXTile = probeResults.find(t => t.x > 0 && t.x < maxX);
        const row0Tile = probeResults.find(t => t.y === 0);
        const interiorYTile = probeResults.find(t => t.y > 0 && t.y < maxY);
        const lastColTile = probeResults.find(t => t.x === maxX);
        const lastRowTile = probeResults.find(t => t.y === maxY);

        let overlap = 0;
        let step = col0Tile ? col0Tile.bitmap.width : 256;

        if (col0Tile && interiorXTile && interiorXTile.bitmap.width > col0Tile.bitmap.width) {
            overlap = interiorXTile.bitmap.width - col0Tile.bitmap.width;
            step = col0Tile.bitmap.width - overlap;
        } else if (row0Tile && interiorYTile && interiorYTile.bitmap.height > row0Tile.bitmap.height) {
            overlap = interiorYTile.bitmap.height - row0Tile.bitmap.height;
            step = row0Tile.bitmap.height - overlap;
        }

        canvas.width = (maxX === 0 ? 0 : maxX * step - overlap) + lastColTile.bitmap.width;
        canvas.height = (maxY === 0 ? 0 : maxY * step - overlap) + lastRowTile.bitmap.height;

        function drawTile(x, y, bitmap) {
            const drawX = x === 0 ? 0 : x * step - overlap;
            const drawY = y === 0 ? 0 : y * step - overlap;
            ctx.drawImage(bitmap, drawX, drawY);
            bitmap.close();

            loadedCount++;
            statusText.textContent = `Stitching ${loadedCount} / ${uniqueTiles.length} tiles...`;
            updateProgressGrid(Math.floor((loadedCount / uniqueTiles.length) * numTiles));
        }

        for (const { x, y, bitmap } of probeResults) {
            drawTile(x, y, bitmap);
        }

        // --- PHASE 2: Stream remaining tiles directly onto the canvas ---
        const queue = uniqueTiles.filter(t => !probeSet.has(t));

        const workers = Array.from({ length: 8 }, async () => {
            while (queue.length > 0) {
                const tile = queue.shift();
                try {
                    const bitmap = await loadBitmapWithRetry(tile.fullUrl);
                    drawTile(tile.x, tile.y, bitmap);
                } catch (err) {
                    failedCount++;
                    console.warn(`Failed tile [${tile.tile}]:`, err);
                }
            }
        });

        await Promise.all(workers);

        if (!svgData) svgData = await svgPromise;
        updateProgressGrid(numTiles);

        statusText.textContent = failedCount > 0
            ? `Ready (${failedCount} tiles failed) · ${canvas.width} × ${canvas.height} px`
            : `Ready · ${canvas.width} × ${canvas.height} px`;
        downloadBtn.classList.remove('not-ready');
    } catch (err) {
        console.error('Stitching failed:', err);
        statusText.textContent = 'Tile fetch failed — reload the Archion page and try again';
    }
});

async function getArchivalFilename() {
    try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (tab?.title) {
            const clean = tab.title
                .replace(/\s*[-|–]\s*Archion.*$/i, '')
                .replace(/[<>:"/\\|?*]+/g, '')
                .trim()
                .replace(/\s+/g, '_');
            if (clean) return `${clean}.png`;
        }
    } catch (_) {}
    return 'archion-image.png';
}

async function fetchSvg(url) {
    const response = await fetch(url);
    const text = await response.text();
    return new DOMParser().parseFromString(text, 'image/svg+xml').querySelector('svg');
}

function prepareSvg(svg) {
    const gridWidth = 5;
    const gridHeight = 5;
    const [vx, vy, vWidth, vHeight] = svg.getAttribute('viewBox').split(' ').map(Number);
    const paddingFactor = 0.3;
    const paddingX = (vWidth * paddingFactor) / 2;
    const paddingY = (vHeight * paddingFactor) / 2;
    const paddedX = vx - paddingX;
    const paddedY = vy - paddingY;
    const paddedWidth = vWidth + 2 * paddingX;
    const paddedHeight = vHeight + 2 * paddingY;
    const svgTileWidth = paddedWidth / gridWidth;
    const svgTileHeight = paddedHeight / gridHeight;

    svg.setAttribute('viewBox', `${paddedX} ${paddedY} ${paddedWidth} ${paddedHeight}`);

    const positions = [];
    for (let row = 0; row < gridHeight; row++) {
        for (let col = 0; col < gridWidth; col++) {
            positions.push({
                viewBox: `${paddedX + col * svgTileWidth} ${paddedY + row * svgTileHeight} ${svgTileWidth} ${svgTileHeight}`
            });
        }
    }
    return { svg, positions };
}

async function loadBitmapWithRetry(url, retries = 2) {
    for (let attempt = 0; attempt <= retries; attempt++) {
        try {
            const response = await fetch(url, { credentials: 'include' });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const blob = await response.blob();
            return await createImageBitmap(blob);
        } catch (err) {
            if (attempt === retries) throw err;
            await new Promise(r => setTimeout(r, 300 * (attempt + 1)));
        }
    }
}