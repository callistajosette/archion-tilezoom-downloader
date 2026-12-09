/**
 * Fetch processed XHR response bodies to display in pop-up
 */
document.addEventListener('DOMContentLoaded', function() {
    const listElement = document.getElementById('xhr-list');

    chrome.storage.local.get(['xhrData'], function(result) {
        const xhrData = result.xhrData || [];
        xhrData.forEach(data => {
            if (data.tiles) {
                data.tiles.forEach(tile => {
                    const item = document.createElement('div');
                    item.classList.add('xhr-item');
                    item.textContent = `Tile: ${tile.tile}, URL: ${tile.fullUrl}`;
                    listElement.appendChild(item);
                });
            }
        });
    });
});

/**
 * Toggle recording on/off
 */
document.addEventListener('DOMContentLoaded', function() {
    const toggle = document.getElementById('recordToggle');

    chrome.storage.local.get(['isRecording'], function(result) {
        toggle.checked = result.isRecording || false;
    });

    toggle.addEventListener('change', function() {
        const isRecording = toggle.checked;
        chrome.storage.local.set({ isRecording });
        chrome.runtime.sendMessage({ type: 'RECORDING_TOGGLE', isRecording });
    });
});

/**
 * Reconstruct original image
 */
document.addEventListener('DOMContentLoaded', async function() {
    const listElement = document.getElementById('imageDropdown');
    const downloadBtn = document.getElementById('downloadBtn');
    const tileGrid = document.createElement('div');

    // Setup 5x5 progress grid
    const gridHeight = 5;
    const gridWidth = 5;
    const numTiles = gridHeight * gridWidth;

    tileGrid.id = 'tileGrid';
    tileGrid.style.display = 'grid';
    tileGrid.style.gridTemplateColumns = `repeat(${gridWidth}, 1fr)`;
    tileGrid.style.gridTemplateRows = `repeat(${gridHeight}, 1fr)`;
    tileGrid.style.gap = '2px';
    tileGrid.style.width = '300px';
    tileGrid.style.height = '300px';
    document.body.insertBefore(tileGrid, listElement);

    // Fetch and split Archion SVG logo for progress indicator
    const svgUrl = 'https://www.archion.de/typo3conf/ext/archion_sitepackage/Resources/Public/Images/archion_logo_teaser_search.svg';
    const svg = await fetchSvg(svgUrl);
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

    const svgTilePositions = [];
    for (let row = 0; row < gridHeight; row++) {
        for (let col = 0; col < gridWidth; col++) {
            const tileX = paddedX + col * svgTileWidth;
            const tileY = paddedY + row * svgTileHeight;
            svgTilePositions.push({
                viewBox: `${tileX} ${tileY} ${svgTileWidth} ${svgTileHeight}`
            });
        }
    }

    const gridTiles = [];
    for (let i = 0; i < numTiles; i++) {
        const tile = document.createElement('div');
        tile.classList.add('tile-placeholder');
        tile.style.width = '100%';
        tile.style.height = '100%';
        tile.style.background = '#b0c4de';
        tile.style.borderRadius = '4px';
        tile.style.transition = 'background 0.3s ease-in-out';
        tileGrid.appendChild(tile);
        gridTiles.push(tile);
    }

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    listElement.appendChild(canvas);

    chrome.storage.local.get(['xhrData'], async function(result) {
        const xhrData = result.xhrData || [];
        const allTiles = xhrData.flatMap(data => data.tiles || []);
        if (allTiles.length === 0) return;

        // Deduplicate tiles by "x,y" coordinate
        const uniqueTiles = Array.from(
            new Map(allTiles.map(tile => [tile.tile, tile])).values()
        );

        // Load all tiles in parallel (8 at a time) so we know exact natural dimensions
        const loaded = [];
        const queue = [...uniqueTiles];
        let loadedCount = 0;
        let lastProgress = 0;

        const workers = Array.from({ length: 8 }, async () => {
            while (queue.length > 0) {
                const tile = queue.shift();
                const img = await loadImage(tile.fullUrl);
                const [x, y] = tile.tile.split(',').map(Number);
                loaded.push({ x, y, img });

                loadedCount++;
                const progress = Math.floor((loadedCount / uniqueTiles.length) * numTiles);
                for (let i = lastProgress; i < progress; i++) {
                    const tileSvg = svg.cloneNode(true);
                    tileSvg.setAttribute('viewBox', svgTilePositions[i].viewBox);
                    tileSvg.setAttribute('width', '100%');
                    tileSvg.setAttribute('height', '100%');
                    tileSvg.setAttribute('preserveAspectRatio', 'none');
                    tileSvg.style.display = 'block';

                    gridTiles[i].classList.add('tile-loaded');
                    gridTiles[i].replaceChildren(tileSvg);
                }
                lastProgress = progress;
            }
        });

        await Promise.all(workers);

        // Determine grid bounds
        const maxX = Math.max(...loaded.map(t => t.x));
        const maxY = Math.max(...loaded.map(t => t.y));

        // Detect DeepZoom tile overlap & grid step automatically from col 0 vs interior tiles
        const col0Tile = loaded.find(t => t.x === 0);
        const interiorXTile = loaded.find(t => t.x > 0 && t.x < maxX);
        const row0Tile = loaded.find(t => t.y === 0);
        const interiorYTile = loaded.find(t => t.y > 0 && t.y < maxY);

        let overlap = 0;
        let step = col0Tile ? col0Tile.img.naturalWidth : 256;

        if (col0Tile && interiorXTile && interiorXTile.img.naturalWidth > col0Tile.img.naturalWidth) {
            overlap = interiorXTile.img.naturalWidth - col0Tile.img.naturalWidth;
            step = col0Tile.img.naturalWidth - overlap;
        } else if (row0Tile && interiorYTile && interiorYTile.img.naturalHeight > row0Tile.img.naturalHeight) {
            overlap = interiorYTile.img.naturalHeight - row0Tile.img.naturalHeight;
            step = row0Tile.img.naturalHeight - overlap;
        }

        // Compute exact full-image dimensions from the rightmost and bottommost tiles
        const lastColTile = loaded.find(t => t.x === maxX);
        const lastRowTile = loaded.find(t => t.y === maxY);

        const totalWidth = (maxX === 0 ? 0 : maxX * step - overlap) + lastColTile.img.naturalWidth;
        const totalHeight = (maxY === 0 ? 0 : maxY * step - overlap) + lastRowTile.img.naturalHeight;

        canvas.width = totalWidth;
        canvas.height = totalHeight;
        ctx.clearRect(0, 0, canvas.width, canvas.height);

        // Draw every tile at exact 1:1 native pixels (zero stretching, zero seams)
        for (const { x, y, img } of loaded) {
            const drawX = x === 0 ? 0 : x * step - overlap;
            const drawY = y === 0 ? 0 : y * step - overlap;
            ctx.drawImage(img, drawX, drawY);
        }

        downloadBtn.disabled = false;
    });
});

// Fetch and parse the SVG logo
async function fetchSvg(url) {
    const response = await fetch(url);
    const text = await response.text();
    const parser = new DOMParser();
    return parser.parseFromString(text, 'image/svg+xml').querySelector('svg');
}

// Load a single tile image
function loadImage(url) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.crossOrigin = 'Anonymous';
        img.onload = () => resolve(img);
        img.onerror = reject;
        img.src = url;
    });
}

/**
 * Download reconstructed image via Blob (avoids main-thread Base64 freeze)
 */
document.addEventListener('DOMContentLoaded', function() {
    const downloadBtn = document.getElementById('downloadBtn');
    downloadBtn.addEventListener('click', function() {
        const canvas = document.querySelector('canvas');
        if (!canvas) return;

        canvas.toBlob(blob => {
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.download = 'constructed-image.png';
            link.href = url;
            link.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        }, 'image/png');
    });
});