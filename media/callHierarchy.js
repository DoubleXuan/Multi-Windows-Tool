(function () {
    'use strict';

    const vscode = acquireVsCodeApi();

    // =========================================================
    //  Constants
    // =========================================================
    const COL_GAP = 78;
    const ROW_GAP = 14;
    const SUBTREE_GAP = 24;
    const LEVEL_GAP = 68;
    const SIBLING_GAP = 18;
    const SUBTREE_H_GAP = 28;
    const BTN_CLEARANCE = 18;
    const MAX_VISIBLE_LINES = 6;
    const MAX_BATCH_EXPAND_NODES = 32;
    const MAX_ROOT_HISTORY = 50;
    // Blank space reachable around the graph when scrolling (the end side clears the floating controls)
    const SCROLL_MARGIN_START = 24;
    const SCROLL_MARGIN_END = 48;
    const MIN_THUMB_SIZE = 28;
    const DEFAULT_SCALE = 0.8;
    const MIN_SCALE = 0.2;
    const MAX_SCALE = 2.4;

    // =========================================================
    //  Application State
    // =========================================================
    const state = {
        prefs: {
            viewMode: 'graph',
            direction: 'incoming',
            orientation: 'horizontal',
            edgeStyle: 'orthogonal',
            showFileName: true
        },
        generation: 0,
        uidSeq: 0,
        reqSeq: 0,
        root: null,
        rootHistory: [], // stack of { id, simpleName }
        nodeIndex: new Map(), // uid -> root | GraphNode
        hiddenUids: new Set(),
        hiddenSymbols: new Set(),
        pendingExpands: new Map(), // reqId -> { uid, side, generation, anchorUid, remainingDepth, batchCounter }

        // Graph viewport transform
        panX: 0,
        panY: 0,
        scale: 1,
        hasUserInteracted: false,
        awaitingFirstFrame: false,
        needsFrame: false, // framing was skipped because the graph had no size
        needsLayout: false, // cards were measured while the graph had no size

        // Interaction state
        selectedUid: null,
        hoveredUid: null,
        searchQuery: '',
        searchMatches: [],
        searchIndex: -1,

        // Layout cache
        visibleNodes: [], // array of { uid, node, x, y, w, h, side, depth }
        visibleEdges: [], // array of { key, parentUid, childUid, side, ... }
        bounds: { minX: 0, minY: 0, maxX: 0, maxY: 0 }
    };

    // =========================================================
    //  DOM References
    // =========================================================
    const el = {
        btnBack: document.getElementById('btn-back'),
        btnLock: document.getElementById('btn-lock'),
        rootTitleIcon: document.getElementById('root-title-icon'),
        toolbarTitle: document.getElementById('toolbar-title'),
        toolbarSubtitle: document.getElementById('toolbar-subtitle'),

        searchBox: document.getElementById('search-box'),
        searchInput: document.getElementById('search-input'),
        searchCount: document.getElementById('search-count'),
        searchClear: document.getElementById('search-clear'),

        dirBtns: document.querySelectorAll('[data-dir]'),
        viewBtns: document.querySelectorAll('[data-view]'),
        graphTools: document.getElementById('graph-tools'),
        btnOrientation: document.getElementById('btn-orientation'),
        btnEdgeStyle: document.getElementById('btn-edge-style'),
        btnToggleFile: document.getElementById('btn-toggle-file'),
        btnExportSvg: document.getElementById('btn-export-svg'),

        graphView: document.getElementById('graph-view'),
        graphWorld: document.getElementById('graph-world'),
        edgesSvg: document.getElementById('edges-svg'),
        nodesLayer: document.getElementById('nodes-layer'),
        scrollbarX: document.getElementById('scrollbar-x'),
        scrollbarY: document.getElementById('scrollbar-y'),
        treeView: document.getElementById('tree-view'),
        treeRoot: document.getElementById('tree-root'),

        statusNodeCount: document.getElementById('status-node-count'),
        btnRestoreHidden: document.getElementById('btn-restore-hidden'),
        hiddenCountText: document.getElementById('hidden-count-text'),

        btnZoomOut: document.getElementById('btn-zoom-out'),
        btnZoomReset: document.getElementById('btn-zoom-reset'),
        btnZoomIn: document.getElementById('btn-zoom-in'),
        btnCenterRoot: document.getElementById('btn-center-root'),
        btnFitView: document.getElementById('btn-fit-view'),

        contextMenu: document.getElementById('context-menu')
    };

    // =========================================================
    //  Extension Message Handling
    // =========================================================
    window.addEventListener('message', (event) => {
        const msg = event.data;
        if (!msg) return;

        switch (msg.command) {
            case 'init':
                if (msg.prefs) {
                    state.prefs = { ...state.prefs, ...msg.prefs };
                }
                panelId = msg.panelId;
                setLocked(msg.locked);
                if (!restoreSnapshot(msg.root.id)) {
                    applyPrefsToUI();
                    setupRoot(msg.root, false);
                }
                break;

            case 'setRoot':
                setupRoot(msg.root, Boolean(msg.pushHistory));
                break;

            case 'lockState':
                setLocked(msg.locked);
                break;

            case 'expandResult':
                handleExpandResult(msg);
                break;
        }
    });

    // =========================================================
    //  Snapshot (survives webview reloads, e.g. moving to a new window)
    // =========================================================
    const pageId = Math.random().toString(36).slice(2, 8);
    let panelId = null;
    let snapshotTimer = null;

    function scheduleSnapshot() {
        if (snapshotTimer !== null) return;
        snapshotTimer = setTimeout(() => {
            snapshotTimer = null;
            if (!state.root) return;
            vscode.setState({
                panelId,
                prefs: state.prefs,
                root: state.root,
                rootHistory: state.rootHistory,
                uidSeq: state.uidSeq,
                hiddenUids: [...state.hiddenUids],
                hiddenSymbols: [...state.hiddenSymbols],
                selectedUid: state.selectedUid,
                panX: state.panX,
                panY: state.panY,
                scale: state.scale,
                hasUserInteracted: state.hasUserInteracted,
                needsFrame: state.needsFrame
            });
        }, 250);
    }

    function restoreSnapshot(currentRootId) {
        const saved = vscode.getState();
        if (!saved || !saved.root || saved.panelId !== panelId) return false;

        state.prefs = { ...state.prefs, ...saved.prefs };
        state.rootHistory = Array.isArray(saved.rootHistory) ? saved.rootHistory : [];
        state.hiddenSymbols = new Set(Array.isArray(saved.hiddenSymbols) ? saved.hiddenSymbols : []);
        // The root changed after the snapshot was taken: keep history and filters, rebuild the graph
        if (saved.root.backendId !== currentRootId) return false;

        state.root = saved.root;
        state.uidSeq = saved.uidSeq;
        state.hiddenUids = new Set(Array.isArray(saved.hiddenUids) ? saved.hiddenUids : []);
        state.selectedUid = saved.selectedUid;
        state.panX = saved.panX;
        state.panY = saved.panY;
        state.scale = saved.scale;
        state.hasUserInteracted = saved.hasUserInteracted;
        state.needsFrame = saved.needsFrame;

        // Requests in flight before the reload are lost, so clear their loading flags
        const indexNode = (node) => {
            state.nodeIndex.set(node.uid, node);
            const branches = node.isRoot ? [node.incoming, node.outgoing] : [node];
            for (const branch of branches) {
                branch.loading = false;
                branch.children.forEach(indexNode);
            }
        };
        indexNode(state.root);

        applyPrefsToUI();
        updateRootHeader();
        renderAll();
        if (!state.hasUserInteracted) autoFrameGraph();

        const missing = getActiveSides().filter((side) => !state.root[side].loaded && !state.root[side].error);
        state.awaitingFirstFrame = missing.length > 0;
        missing.forEach((side) => requestExpand('ROOT', side, { anchorUid: null, remainingDepth: 1 }));
        return true;
    }

    // =========================================================
    //  Root & Node Tree Initialization
    // =========================================================
    function updateRootHeader() {
        const root = state.root;
        el.rootTitleIcon.className = `codicon ${root.kindIcon} title-icon`;
        el.toolbarTitle.textContent = root.simpleName;
        el.toolbarTitle.title = `${root.name}\n${root.detail}`;
        el.toolbarSubtitle.textContent = root.detail;
        el.toolbarSubtitle.title = root.detail;
        updateBackButton();
    }

    function updateBackButton() {
        const prev = state.rootHistory[state.rootHistory.length - 1];
        el.btnBack.disabled = !prev;
        el.btnBack.title = prev ? `返回: ${prev.simpleName}` : '返回上一个根节点';
    }

    function createBranchState() {
        return {
            error: null,
            loaded: false,
            loading: false,
            expanded: false,
            children: []
        };
    }

    function setupRoot(rootPayload, pushHistory) {
        if (pushHistory && state.root) {
            state.rootHistory.push({
                id: state.root.backendId,
                simpleName: state.root.simpleName
            });
            if (state.rootHistory.length > MAX_ROOT_HISTORY) state.rootHistory.shift();
        }

        state.generation += 1;
        state.pendingExpands.clear();
        state.nodeIndex.clear();
        state.hiddenUids.clear();
        // hiddenSymbols is kept: the root changes often while following the cursor
        state.selectedUid = null;
        state.hoveredUid = null;
        state.hasUserInteracted = false;
        state.awaitingFirstFrame = false;
        state.needsFrame = state.prefs.viewMode !== 'graph';

        const rootNode = {
            uid: 'ROOT',
            isRoot: true,
            backendId: rootPayload.id,
            symbolKey: rootPayload.symbolKey,
            name: rootPayload.name,
            simpleName: rootPayload.simpleName || rootPayload.name,
            kindIcon: rootPayload.kindIcon || 'codicon-symbol-method',
            detail: rootPayload.detail || '',
            fileName: rootPayload.fileName || '',
            defLocation: rootPayload.defLocation,
            callSites: [],
            incoming: createBranchState(),
            outgoing: createBranchState(),
            x: 0,
            y: 0,
            w: 0,
            h: 0
        };

        state.root = rootNode;
        state.nodeIndex.set('ROOT', rootNode);

        updateRootHeader();
        vscode.postMessage({
            command: 'retain',
            rootId: rootNode.backendId,
            historyIds: state.rootHistory.map((h) => h.id)
        });

        renderAll();
        autoFrameGraph();

        // Automatically expand 1st level for active direction(s), just like Source Insight
        const sides = getActiveSides();
        state.awaitingFirstFrame = true;
        sides.forEach((side) => requestExpand('ROOT', side, { anchorUid: null, remainingDepth: 1 }));
    }

    function getActiveSides() {
        if (state.prefs.direction === 'incoming') return ['incoming'];
        if (state.prefs.direction === 'outgoing') return ['outgoing'];
        return ['incoming', 'outgoing'];
    }

    function getBranch(node, side) {
        return node.isRoot ? node[side] : node;
    }

    function getAncestorSymbolMap(uid) {
        const map = new Map();
        let cur = state.nodeIndex.get(uid);
        while (cur) {
            if (!map.has(cur.symbolKey)) {
                map.set(cur.symbolKey, cur.uid);
            }
            if (cur.isRoot) break;
            cur = state.nodeIndex.get(cur.parentUid);
        }
        return map;
    }

    function isNodeHidden(node) {
        if (!node || node.isRoot) return false;
        return state.hiddenUids.has(node.uid) || state.hiddenSymbols.has(node.symbolKey);
    }

    function getVisibleChildren(node, side) {
        const branch = getBranch(node, side);
        if (!branch || !branch.expanded || !branch.children) return [];
        return branch.children.filter((c) => !isNodeHidden(c));
    }

    // =========================================================
    //  Expand / Collapse Engine
    // =========================================================
    function toggleExpand(uid, side) {
        const node = state.nodeIndex.get(uid);
        if (!node) return;
        if (!node.isRoot && node.isRecursive) return;

        const branch = getBranch(node, side);
        if (!branch || branch.loading) return;

        state.hasUserInteracted = true;

        if (branch.expanded) {
            branch.expanded = false;
            renderAll({ anchorUid: uid });
        } else if (branch.loaded) {
            branch.expanded = true;
            renderAll({ anchorUid: uid });
        } else {
            requestExpand(uid, side, { anchorUid: uid, remainingDepth: 1 });
        }
    }

    function requestExpand(uid, side, options) {
        const node = state.nodeIndex.get(uid);
        if (!node) return;
        if (!node.isRoot && node.isRecursive) return;

        const branch = getBranch(node, side);
        if (!branch || branch.loading) return;

        const opts = options || {};
        const remainingDepth = opts.remainingDepth || 1;
        const batchCounter = opts.batchCounter || { count: 0 };

        if (branch.loaded) {
            branch.expanded = true;
            if (remainingDepth > 1 && branch.children.length > 0) {
                for (const child of branch.children) {
                    if (batchCounter.count >= MAX_BATCH_EXPAND_NODES) break;
                    if (!child.isRecursive && !isNodeHidden(child)) {
                        batchCounter.count += 1;
                        requestExpand(child.uid, side, {
                            anchorUid: opts.anchorUid,
                            remainingDepth: remainingDepth - 1,
                            batchCounter
                        });
                    }
                }
            }
            renderAll({ anchorUid: opts.anchorUid });
            return;
        }

        branch.loading = true;
        branch.error = null;
        renderAll({ anchorUid: opts.anchorUid });

        const reqId = `req_${pageId}_${++state.reqSeq}`;
        state.pendingExpands.set(reqId, {
            uid,
            side,
            generation: state.generation,
            anchorUid: opts.anchorUid || null,
            remainingDepth,
            batchCounter
        });

        vscode.postMessage({
            command: 'expand',
            id: node.backendId,
            direction: side,
            requestId: reqId
        });
    }

    function handleExpandResult(msg) {
        const req = state.pendingExpands.get(msg.requestId);
        if (!req) return;
        state.pendingExpands.delete(msg.requestId);

        if (req.generation !== state.generation) return;

        const parent = state.nodeIndex.get(req.uid);
        if (!parent) return;

        const branch = getBranch(parent, req.side);
        if (!branch) return;

        branch.loading = false;

        // Keep the branch unloaded on failure so it is not mistaken for a leaf and can be retried
        if (msg.error) {
            branch.error = String(msg.error);
            renderAll({ anchorUid: req.anchorUid });
            settleInitialExpand();
            return;
        }

        branch.loaded = true;

        const ancestors = getAncestorSymbolMap(req.uid);
        const parentDepth = parent.isRoot ? 0 : parent.depth;
        const rawChildren = Array.isArray(msg.children) ? msg.children : [];

        branch.children = rawChildren.map((item) => {
            const uid = `u_${++state.uidSeq}`;
            const recTargetUid = ancestors.get(item.symbolKey) || null;
            const childNode = {
                uid,
                isRoot: false,
                backendId: item.id,
                parentUid: req.uid,
                side: req.side,
                depth: parentDepth + 1,
                symbolKey: item.symbolKey,
                name: item.name,
                simpleName: item.simpleName || item.name,
                kindIcon: item.kindIcon || 'codicon-symbol-method',
                detail: item.detail || '',
                fileName: item.fileName || '',
                defLocation: item.defLocation,
                callSites: Array.isArray(item.callSites) ? item.callSites : [],
                isRecursive: Boolean(recTargetUid),
                recursiveTargetUid: recTargetUid,
                error: null,
                loaded: false,
                loading: false,
                expanded: false,
                linesExpanded: false,
                children: [],
                x: 0,
                y: 0,
                w: 0,
                h: 0
            };
            state.nodeIndex.set(uid, childNode);
            return childNode;
        });

        branch.expanded = branch.children.length > 0;

        // Batch expand further levels if requested via context menu
        if (req.remainingDepth > 1 && branch.children.length > 0) {
            for (const child of branch.children) {
                if (req.batchCounter.count >= MAX_BATCH_EXPAND_NODES) break;
                if (!child.isRecursive && !isNodeHidden(child)) {
                    req.batchCounter.count += 1;
                    requestExpand(child.uid, req.side, {
                        anchorUid: req.anchorUid,
                        remainingDepth: req.remainingDepth - 1,
                        batchCounter: req.batchCounter
                    });
                }
            }
        }

        renderAll({ anchorUid: req.anchorUid });

        settleInitialExpand();
    }

    // Auto-frame smoothly once initial 1st-level expansion settles
    function settleInitialExpand() {
        if (!state.awaitingFirstFrame || getActiveSides().some((side) => state.root[side].loading)) return;
        state.awaitingFirstFrame = false;
        if (!state.hasUserInteracted) autoFrameGraph();
    }

    function collapseSubtree(uid, side) {
        const node = state.nodeIndex.get(uid);
        if (!node) return;
        const collapseRec = (n, s) => {
            const b = getBranch(n, s);
            if (!b) return;
            b.expanded = false;
            if (b.children) {
                b.children.forEach((c) => collapseRec(c, s));
            }
        };
        if (node.isRoot && !side) {
            collapseRec(node, 'incoming');
            collapseRec(node, 'outgoing');
        } else {
            collapseRec(node, side || node.side);
        }
        state.hasUserInteracted = true;
        renderAll({ anchorUid: uid });
    }

    // =========================================================
    //  Render Orchestrator (Graph + Tree)
    // =========================================================
    function renderAll(options) {
        if (!state.root) return;
        const opts = options || {};

        if (state.prefs.viewMode === 'graph') {
            renderGraph(opts.anchorUid || null);
        } else {
            renderTreeView();
        }
        updateHiddenIndicator();
        applySearchHighlight(false);
        scheduleSnapshot();
    }

    // =========================================================
    //  Graph Layout & Rendering (HTML Cards + SVG Wires)
    // =========================================================
    function renderGraph(anchorUid) {
        const root = state.root;
        if (!root) return;

        // Snapshot anchor screen position BEFORE layout changes
        let oldAnchorX = null;
        let oldAnchorY = null;
        if (anchorUid && state.nodeIndex.has(anchorUid)) {
            const anchorNode = state.nodeIndex.get(anchorUid);
            if (typeof anchorNode.x === 'number' && typeof anchorNode.y === 'number') {
                oldAnchorX = anchorNode.x;
                oldAnchorY = anchorNode.y;
            }
        }

        const isHoriz = state.prefs.orientation === 'horizontal';
        const dir = state.prefs.direction;

        // 1. Collect all visible nodes and render DOM cards first so we can measure exact unscaled sizes
        const visibleList = [];
        const frag = document.createDocumentFragment();

        const rootEntry = { uid: 'ROOT', node: root, side: 'root', depth: 0 };
        visibleList.push(rootEntry);
        const rootEl = createNodeCardElement(root, null);
        rootEntry.el = rootEl;
        frag.appendChild(rootEl);

        const collectBranch = (parentNode, side, visualDir) => {
            const children = getVisibleChildren(parentNode, side);
            for (const child of children) {
                const entry = {
                    uid: child.uid,
                    node: child,
                    side,
                    visualDir,
                    depth: child.depth
                };
                visibleList.push(entry);
                const cardEl = createNodeCardElement(child, visualDir);
                entry.el = cardEl;
                frag.appendChild(cardEl);
                collectBranch(child, side, visualDir);
            }
        };

        if (dir === 'incoming') {
            collectBranch(root, 'incoming', +1);
        } else if (dir === 'outgoing') {
            collectBranch(root, 'outgoing', +1);
        } else {
            collectBranch(root, 'incoming', -1);
            collectBranch(root, 'outgoing', +1);
        }

        el.nodesLayer.innerHTML = '';
        el.nodesLayer.appendChild(frag);

        // 2. Measure true unscaled DOM width & height (offsetWidth/offsetHeight ignore CSS scale!)
        for (const entry of visibleList) {
            entry.node.w = entry.el.offsetWidth;
            entry.node.h = entry.el.offsetHeight;
        }
        state.needsLayout = root.w === 0;

        // 3. Deterministic Column-Aligned Tidy Tree Layout
        root.x = 0;
        root.y = 0;

        const edges = [];

        layoutGraph(root, dir, edges, isHoriz);

        const axes = Object.values(scrollAxes);
        const wasPinned = axes.map(isAxisPinned); // judged against the previous bounds

        // 4. Position DOM nodes & compute global bounds
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;

        for (const entry of visibleList) {
            const n = entry.node;
            const rx = Math.round(n.x);
            const ry = Math.round(n.y);
            n.x = rx;
            n.y = ry;
            entry.el.style.left = `${rx}px`;
            entry.el.style.top = `${ry}px`;

            if (rx < minX) minX = rx;
            if (ry < minY) minY = ry;
            if (rx + n.w > maxX) maxX = rx + n.w;
            if (ry + n.h > maxY) maxY = ry + n.h;
        }

        state.visibleNodes = visibleList;
        state.visibleEdges = edges;
        state.bounds = { minX, minY, maxX, maxY };

        // 5. Render SVG connectors
        renderSvgEdges(edges);

        // 6. Viewport anchor preservation (keeps clicked node frozen under cursor!)
        if (anchorUid && oldAnchorX !== null && oldAnchorY !== null) {
            const anchorNode = state.nodeIndex.get(anchorUid);
            if (anchorNode && visibleList.some((v) => v.uid === anchorUid)) {
                state.panX += (oldAnchorX - anchorNode.x) * state.scale;
                state.panY += (oldAnchorY - anchorNode.y) * state.scale;
                axes.forEach((axis, i) => clampPanToContent(axis, wasPinned[i]));
            }
        }
        applyWorldTransform();

        // 7. Reapply active path highlighting & status count
        updateActivePathHighlight();
        el.statusNodeCount.textContent = `${visibleList.length} 个节点`;
    }

    /**
     * Levels form aligned columns (horizontal) or rows (vertical). Across the levels, every
     * node sits at the midpoint of its first and last child.
     */
    function layoutGraph(root, dir, edges, isHoriz) {
        // "main" runs from level to level, "cross" runs along the siblings of a level
        const main = isHoriz ? 'x' : 'y';
        const mainSize = isHoriz ? 'w' : 'h';
        const cross = isHoriz ? 'y' : 'x';
        const crossSize = isHoriz ? 'h' : 'w';
        const levelGap = isHoriz ? COL_GAP : LEVEL_GAP;
        const siblingGap = isHoriz ? ROW_GAP : SIBLING_GAP;
        const subtreeGap = isHoriz ? SUBTREE_GAP : SUBTREE_H_GAP;

        const centerOf = (n) => n[cross] + n[crossSize] / 2;
        const midpointOf = (kids) => (centerOf(kids[0]) + centerOf(kids[kids.length - 1])) / 2;

        const layoutSide = (side, visualDir) => {
            const kidsOf = (n) => getVisibleChildren(n, side);
            const topChildren = kidsOf(root);
            if (topChildren.length === 0) return;

            // Step A: level coordinates from the largest node of each level
            const levelSize = [];
            const measure = (nodes) => {
                for (const n of nodes) {
                    levelSize[n.depth] = Math.max(levelSize[n.depth] || 0, n[mainSize]);
                    measure(kidsOf(n));
                }
            };
            measure(topChildren);

            // Near edge of each level: left/top when growing forward, right/bottom when growing backward
            const levelCoord = [0, visualDir > 0 ? root[mainSize] + levelGap : -levelGap];
            for (let d = 2; d < levelSize.length; d++) {
                levelCoord[d] = levelCoord[d - 1] + visualDir * (levelSize[d - 1] + levelGap);
            }

            // Step B: stack subtrees along the cross axis, centring each parent on its children
            const shift = (nodes, delta) => {
                for (const n of nodes) {
                    n[cross] += delta;
                    shift(kidsOf(n), delta);
                }
            };
            const placeSiblings = (nodes, start) => {
                let end = start;
                nodes.forEach((n, i) => {
                    if (i > 0) {
                        const nextToSubtree = kidsOf(nodes[i - 1]).length > 0 || kidsOf(n).length > 0;
                        end += nextToSubtree ? subtreeGap : siblingGap;
                    }
                    end = placeSubtree(n, end);
                });
                return end;
            };
            const placeSubtree = (n, start) => {
                n[main] = visualDir > 0 ? levelCoord[n.depth] : levelCoord[n.depth] - n[mainSize];
                const kids = kidsOf(n);
                if (kids.length === 0) {
                    n[cross] = start;
                    return start + n[crossSize];
                }
                let end = placeSiblings(kids, start);
                n[cross] = midpointOf(kids) - n[crossSize] / 2;
                // A parent larger than its children must not stick out into the previous sibling
                const overflow = start - n[cross];
                if (overflow > 0) {
                    shift([n], overflow);
                    end += overflow;
                }
                return Math.max(end, n[cross] + n[crossSize]);
            };
            placeSiblings(topChildren, 0);
            shift(topChildren, centerOf(root) - midpointOf(topChildren));

            // Step C: edges, once all positions are final
            const emitEdges = (parent) => {
                for (const child of kidsOf(parent)) {
                    const busCoord = levelCoord[child.depth] - visualDir * levelGap * 0.46;
                    edges.push(buildEdgeRecord(parent, child, side, visualDir, isHoriz, busCoord));
                    emitEdges(child);
                }
            };
            emitEdges(root);
        };

        if (dir === 'both') {
            layoutSide('incoming', -1);
            layoutSide('outgoing', +1);
        } else {
            layoutSide(dir, +1);
        }
    }

    /**
     * Computes exact edge start/end coordinates so the arrowhead ALWAYS points
     * Caller -> Callee and never collides with the [+]/[-] toggle button.
     */
    function buildEdgeRecord(parentNode, childNode, side, visualDir, isHoriz, busCoord) {
        let px, py, cx, cy;

        if (isHoriz) {
            py = parentNode.y + parentNode.h / 2;
            cy = childNode.y + childNode.h / 2;
            if (visualDir > 0) {
                px = parentNode.x + parentNode.w + BTN_CLEARANCE;
                cx = childNode.x;
            } else {
                px = parentNode.x - BTN_CLEARANCE;
                cx = childNode.x + childNode.w;
            }
        } else {
            px = parentNode.x + parentNode.w / 2;
            cx = childNode.x + childNode.w / 2;
            if (visualDir > 0) {
                py = parentNode.y + parentNode.h + BTN_CLEARANCE;
                cy = childNode.y;
            } else {
                py = parentNode.y - BTN_CLEARANCE;
                cy = childNode.y + childNode.h;
            }
        }

        // Execution call direction:
        // - outgoing: parent calls child  => path starts at parent, ends at child (arrow at child)
        // - incoming: child calls parent  => path starts at child, ends at parent (arrow at parent)
        const arrowAtChild = side === 'outgoing';
        const x1 = arrowAtChild ? px : cx;
        const y1 = arrowAtChild ? py : cy;
        const x2 = arrowAtChild ? cx : px;
        const y2 = arrowAtChild ? cy : py;

        return {
            key: `${parentNode.uid}->${childNode.uid}`,
            parentUid: parentNode.uid,
            childUid: childNode.uid,
            side,
            isHoriz,
            busCoord,
            x1,
            y1,
            x2,
            y2
        };
    }

    function buildEdgePathD(edge, style) {
        const { x1, y1, x2, y2, busCoord, isHoriz } = edge;

        if (style === 'bezier') {
            if (isHoriz) {
                const dx = Math.max(24, Math.abs(x2 - x1) * 0.48);
                const dir = x2 >= x1 ? 1 : -1;
                return `M ${x1} ${y1} C ${x1 + dir * dx} ${y1}, ${x2 - dir * dx} ${y2}, ${x2} ${y2}`;
            } else {
                const dy = Math.max(24, Math.abs(y2 - y1) * 0.48);
                const dir = y2 >= y1 ? 1 : -1;
                return `M ${x1} ${y1} C ${x1} ${y1 + dir * dy}, ${x2} ${y2 - dir * dy}, ${x2} ${y2}`;
            }
        }

        // Source Insight style clean rounded orthogonal bus
        if (isHoriz) {
            if (Math.abs(y2 - y1) < 1) {
                return `M ${x1} ${y1} L ${x2} ${y2}`;
            }
            const bx = busCoord;
            const r = Math.min(7, Math.abs(y2 - y1) / 2, Math.abs(bx - x1) / 2, Math.abs(x2 - bx) / 2);
            const sx1 = Math.sign(bx - x1) || 1;
            const sy = Math.sign(y2 - y1) || 1;
            const sx2 = Math.sign(x2 - bx) || 1;
            return (
                `M ${x1} ${y1} ` +
                `L ${bx - sx1 * r} ${y1} ` +
                `Q ${bx} ${y1} ${bx} ${y1 + sy * r} ` +
                `L ${bx} ${y2 - sy * r} ` +
                `Q ${bx} ${y2} ${bx + sx2 * r} ${y2} ` +
                `L ${x2} ${y2}`
            );
        } else {
            if (Math.abs(x2 - x1) < 1) {
                return `M ${x1} ${y1} L ${x2} ${y2}`;
            }
            const by = busCoord;
            const r = Math.min(7, Math.abs(x2 - x1) / 2, Math.abs(by - y1) / 2, Math.abs(y2 - by) / 2);
            const sy1 = Math.sign(by - y1) || 1;
            const sx = Math.sign(x2 - x1) || 1;
            const sy2 = Math.sign(y2 - by) || 1;
            return (
                `M ${x1} ${y1} ` +
                `L ${x1} ${by - sy1 * r} ` +
                `Q ${x1} ${by} ${x1 + sx * r} ${by} ` +
                `L ${x2 - sx * r} ${by} ` +
                `Q ${x2} ${by} ${x2} ${by + sy2 * r} ` +
                `L ${x2} ${y2}`
            );
        }
    }

    function renderSvgEdges(edges) {
        const svgNS = 'http://www.w3.org/2000/svg';
        const svg = el.edgesSvg;
        svg.innerHTML = '';

        // Define crisp non-scaling arrowheads
        const defs = document.createElementNS(svgNS, 'defs');
        const markerDefs = [
            { id: 'arrow-incoming', color: 'var(--caller-edge)' },
            { id: 'arrow-incoming-active', color: 'var(--caller-edge-active)' },
            { id: 'arrow-outgoing', color: 'var(--callee-edge)' },
            { id: 'arrow-outgoing-active', color: 'var(--callee-edge-active)' }
        ];

        for (const m of markerDefs) {
            const marker = document.createElementNS(svgNS, 'marker');
            marker.setAttribute('id', m.id);
            marker.setAttribute('viewBox', '0 0 10 10');
            marker.setAttribute('refX', '9.5');
            marker.setAttribute('refY', '5');
            marker.setAttribute('markerWidth', '7.5');
            marker.setAttribute('markerHeight', '7.5');
            marker.setAttribute('orient', 'auto');
            marker.setAttribute('markerUnits', 'userSpaceOnUse');

            const tip = document.createElementNS(svgNS, 'path');
            tip.setAttribute('d', 'M 0.5 1.5 L 9.5 5 L 0.5 8.5 L 2.5 5 Z');
            tip.style.fill = m.color;
            marker.appendChild(tip);
            defs.appendChild(marker);
        }
        svg.appendChild(defs);

        const frag = document.createDocumentFragment();
        for (const edge of edges) {
            const pathEl = document.createElementNS(svgNS, 'path');
            const d = buildEdgePathD(edge, state.prefs.edgeStyle);
            pathEl.setAttribute('d', d);
            pathEl.setAttribute('class', `edge-path edge-${edge.side}`);
            pathEl.setAttribute('marker-end', `url(#arrow-${edge.side})`);
            pathEl.dataset.edgeKey = edge.key;
            pathEl.dataset.side = edge.side;
            edge.pathEl = pathEl;
            frag.appendChild(pathEl);
        }
        svg.appendChild(frag);
    }

    // =========================================================
    //  Node Card DOM Construction
    // =========================================================
    function createNodeCardElement(node, visualDir) {
        const card = document.createElement('div');
        card.dataset.uid = node.uid;

        const classes = ['graph-node'];
        if (node.isRoot) {
            classes.push('node-root');
        } else {
            classes.push(`node-${node.side}`);
            if (node.isRecursive) classes.push('node-recursive');
        }
        if (state.selectedUid === node.uid) classes.push('is-selected');
        card.className = classes.join(' ');

        const tooltipLines = [node.name];
        if (node.detail) tooltipLines.push(node.detail);
        if (!node.isRoot && node.callSites.length > 0) {
            const lineList = node.callSites.map((s) => `L${s.line}`).join(', ');
            tooltipLines.push(`调用点 (${node.callSites.length}): ${lineList}`);
        }
        card.title = tooltipLines.join('\n');

        // Header row
        const header = document.createElement('div');
        header.className = 'node-header';

        const icon = document.createElement('span');
        icon.className = `codicon ${node.kindIcon} node-kind-icon`;
        header.appendChild(icon);

        const nameSpan = document.createElement('span');
        nameSpan.className = 'node-name';
        nameSpan.textContent = node.simpleName;
        header.appendChild(nameSpan);

        if (!node.isRoot && node.isRecursive) {
            const recBadge = document.createElement('span');
            recBadge.className = 'node-badge badge-recursive';
            recBadge.textContent = '↺ 递归';
            recBadge.title = '递归/循环调用：点击定位到祖先节点';
            recBadge.addEventListener('click', (e) => {
                e.stopPropagation();
                if (node.recursiveTargetUid) {
                    focusAndFlashNode(node.recursiveTargetUid);
                }
            });
            header.appendChild(recBadge);
        } else if (!node.isRoot && node.callSites.length > 1) {
            const countBadge = document.createElement('span');
            countBadge.className = `node-badge ${node.side === 'incoming' ? 'badge-count-in' : 'badge-count-out'}`;
            countBadge.textContent = `×${node.callSites.length}`;
            countBadge.title = `共 ${node.callSites.length} 处调用`;
            header.appendChild(countBadge);
        }

        card.appendChild(header);

        // File subtitle row
        if (node.fileName || (!node.isRoot && node.callSites.length === 1)) {
            const fileRow = document.createElement('div');
            fileRow.className = 'node-file';

            const fileSpan = document.createElement('span');
            fileSpan.className = 'node-file-name';
            fileSpan.textContent = node.fileName || '';
            fileRow.appendChild(fileSpan);

            if (!node.isRoot && node.callSites.length === 1) {
                const site = node.callSites[0];
                const singleLine = document.createElement('span');
                singleLine.className = 'node-single-line';
                // For callees the call line lives in the caller's file, not in the file shown here
                singleLine.textContent = node.side === 'incoming' ? `:${site.line}` : `调用于 L${site.line}`;
                singleLine.title = `跳转到调用行 line ${site.line}`;
                singleLine.addEventListener('click', (e) => {
                    e.stopPropagation();
                    openLocation(site);
                });
                fileRow.appendChild(singleLine);
            }

            card.appendChild(fileRow);
        }

        // Multiple clickable call-line chips
        if (!node.isRoot && node.callSites.length > 1) {
            const linesBox = document.createElement('div');
            linesBox.className = 'node-lines';

            const limit = node.linesExpanded ? node.callSites.length : MAX_VISIBLE_LINES;
            const visibleSites = node.callSites.slice(0, limit);

            for (const site of visibleSites) {
                const chip = document.createElement('button');
                chip.type = 'button';
                chip.className = 'line-chip';
                chip.textContent = `L${site.line}`;
                chip.title = `跳转到调用点 line ${site.line}`;
                chip.addEventListener('click', (e) => {
                    e.stopPropagation();
                    selectNode(node.uid);
                    openLocation(site);
                });
                linesBox.appendChild(chip);
            }

            if (node.callSites.length > MAX_VISIBLE_LINES) {
                const moreBtn = document.createElement('button');
                moreBtn.type = 'button';
                moreBtn.className = 'line-chip line-chip-more';
                const remaining = node.callSites.length - MAX_VISIBLE_LINES;
                moreBtn.textContent = node.linesExpanded ? '收起' : `+${remaining}`;
                moreBtn.title = node.linesExpanded ? '收起多余行号' : `显示其余 ${remaining} 处调用行号`;
                moreBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    node.linesExpanded = !node.linesExpanded;
                    state.hasUserInteracted = true;
                    renderAll({ anchorUid: node.uid });
                });
                linesBox.appendChild(moreBtn);
            }

            card.appendChild(linesBox);
        }

        // Real [+]/[-] toggle button(s) on outer border(s)
        const isHoriz = state.prefs.orientation === 'horizontal';
        if (node.isRoot) {
            const dir = state.prefs.direction;
            if (dir === 'incoming') {
                appendToggleButtonIfNeeded(card, node, 'incoming', isHoriz ? 'pos-right' : 'pos-bottom');
            } else if (dir === 'outgoing') {
                appendToggleButtonIfNeeded(card, node, 'outgoing', isHoriz ? 'pos-right' : 'pos-bottom');
            } else {
                appendToggleButtonIfNeeded(card, node, 'incoming', isHoriz ? 'pos-left' : 'pos-top');
                appendToggleButtonIfNeeded(card, node, 'outgoing', isHoriz ? 'pos-right' : 'pos-bottom');
            }
        } else if (!node.isRecursive) {
            const posClass = isHoriz
                ? visualDir > 0
                    ? 'pos-right'
                    : 'pos-left'
                : visualDir > 0
                  ? 'pos-bottom'
                  : 'pos-top';
            appendToggleButtonIfNeeded(card, node, node.side, posClass);
        }

        // Card interaction events
        card.addEventListener('click', (e) => {
            if (e.target.closest('button') || e.target.closest('.badge-recursive')) return;
            e.stopPropagation();
            hideContextMenu();
            selectNode(node.uid);
            openPrimaryLocation(node);
        });

        card.addEventListener('dblclick', (e) => {
            if (e.target.closest('button')) return;
            e.stopPropagation();
            if (node.isRoot) {
                if (state.prefs.direction === 'both') {
                    fitViewToGraph(1.0);
                } else {
                    toggleExpand('ROOT', state.prefs.direction);
                }
            } else if (!node.isRecursive) {
                toggleExpand(node.uid, node.side);
            }
        });

        card.addEventListener('mouseenter', () => {
            if (state.hoveredUid !== node.uid) {
                state.hoveredUid = node.uid;
                updateActivePathHighlight();
            }
        });

        card.addEventListener('mouseleave', () => {
            if (state.hoveredUid === node.uid) {
                state.hoveredUid = null;
                updateActivePathHighlight();
            }
        });

        card.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            selectNode(node.uid);
            showContextMenu(e.clientX, e.clientY, node);
        });

        return card;
    }

    function appendToggleButtonIfNeeded(card, node, side, posClass) {
        const branch = getBranch(node, side);
        if (!branch) return;

        // Confirmed empty leaf => hide button cleanly (Source Insight convention)
        if (branch.loaded && !branch.loading && branch.children.length === 0) {
            return;
        }

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `node-toggle toggle-${side} ${posClass}`;

        const sideLabel = side === 'incoming' ? '调用者 (Callers)' : '被调用函数 (Callees)';
        if (branch.loading) {
            btn.innerHTML = '<span class="codicon codicon-loading codicon-modifier-spin"></span>';
            btn.title = `正在加载${sideLabel}...`;
        } else if (branch.error) {
            btn.classList.add('toggle-error');
            btn.textContent = '!';
            btn.title = `加载${sideLabel}失败，点击重试\n${branch.error}`;
        } else if (branch.expanded) {
            btn.textContent = '−';
            btn.title = `收起${sideLabel} (${branch.children.length})`;
        } else {
            btn.textContent = '+';
            btn.title = branch.loaded
                ? `展开${sideLabel} (${branch.children.length})`
                : `展开${sideLabel}`;
        }

        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            hideContextMenu();
            toggleExpand(node.uid, side);
        });

        card.appendChild(btn);
    }

    // =========================================================
    //  Active Path Highlighting & Selection
    // =========================================================
    function selectNode(uid) {
        state.selectedUid = uid;
        document.querySelectorAll('.is-selected').forEach((n) => n.classList.remove('is-selected'));
        if (uid) {
            // Matches both the graph card and the tree row
            document
                .querySelectorAll(`[data-uid="${CSS.escape(uid)}"]`)
                .forEach((n) => n.classList.add('is-selected'));
        }
        updateActivePathHighlight();
        scheduleSnapshot();
    }

    function updateActivePathHighlight() {
        const visibleUids = new Set(state.visibleNodes.map((v) => v.uid));

        // Hover previews non-root path; otherwise use selected non-root node
        let targetUid = null;
        if (state.hoveredUid && state.hoveredUid !== 'ROOT' && visibleUids.has(state.hoveredUid)) {
            targetUid = state.hoveredUid;
        } else if (state.selectedUid && state.selectedUid !== 'ROOT' && visibleUids.has(state.selectedUid)) {
            targetUid = state.selectedUid;
        }

        const activeNodes = new Set();
        const activeEdges = new Set();

        if (targetUid && state.nodeIndex.has(targetUid)) {
            let cur = state.nodeIndex.get(targetUid);
            while (cur) {
                activeNodes.add(cur.uid);
                if (cur.isRoot) break;
                activeEdges.add(`${cur.parentUid}->${cur.uid}`);
                cur = state.nodeIndex.get(cur.parentUid);
            }
        }

        const hasPath = activeNodes.size > 0;
        el.graphView.classList.toggle('has-active-path', hasPath);

        for (const entry of state.visibleNodes) {
            if (entry.el) {
                entry.el.classList.toggle('in-path', activeNodes.has(entry.uid));
            }
        }

        for (const edge of state.visibleEdges) {
            if (!edge.pathEl) continue;
            const inPath = activeEdges.has(edge.key);
            edge.pathEl.classList.toggle('in-path', inPath);
            edge.pathEl.setAttribute(
                'marker-end',
                `url(#arrow-${edge.side}${inPath ? '-active' : ''})`
            );
            if (inPath) {
                // Raise active edge above dimmed edges in SVG paint order
                el.edgesSvg.appendChild(edge.pathEl);
            }
        }
    }

    function focusAndFlashNode(uid) {
        const node = state.nodeIndex.get(uid);
        if (!node) return;
        selectNode(uid);
        centerOnNode(uid, state.scale);
        const card = el.nodesLayer.querySelector(`.graph-node[data-uid="${CSS.escape(uid)}"]`);
        if (card) {
            card.classList.remove('flash-highlight');
            void card.offsetWidth; // trigger reflow
            card.classList.add('flash-highlight');
        }
    }

    // =========================================================
    //  Tree View (Synchronized with Graph Model)
    // =========================================================
    function renderTreeView() {
        el.treeRoot.innerHTML = '';
        if (!state.root) return;

        const dir = state.prefs.direction;
        if (dir === 'both') {
            el.treeRoot.appendChild(createTreeRootHeader(state.root));

            const callerTitle = document.createElement('div');
            callerTitle.className = 'tree-section-label section-caller';
            callerTitle.innerHTML = '<span class="codicon codicon-call-incoming"></span><span>被调用 (Callers)</span>';
            el.treeRoot.appendChild(callerTitle);
            renderTreeBranchList(el.treeRoot, state.root, 'incoming');

            const calleeTitle = document.createElement('div');
            calleeTitle.className = 'tree-section-label section-callee';
            calleeTitle.innerHTML = '<span class="codicon codicon-call-outgoing"></span><span>调用了 (Callees)</span>';
            el.treeRoot.appendChild(calleeTitle);
            renderTreeBranchList(el.treeRoot, state.root, 'outgoing');
        } else {
            const side = dir;
            el.treeRoot.appendChild(renderTreeNodeItem(state.root, side, true));
        }
    }

    function createTreeRootHeader(root) {
        const wrap = document.createElement('div');
        wrap.className = 'tree-node tree-root-node';
        const row = document.createElement('div');
        row.className = `node-content${state.selectedUid === 'ROOT' ? ' is-selected' : ''}`;
        row.dataset.uid = 'ROOT';
        row.title = `${root.name}\n${root.detail}`;
        row.innerHTML = `
            <div class="icon-box"><span class="codicon ${root.kindIcon}"></span></div>
            <div class="text-group">
                <span class="name">${escapeHtml(root.simpleName)}</span>
                <span class="detail">${escapeHtml(root.detail)}</span>
            </div>
        `;
        row.addEventListener('click', () => {
            selectNode('ROOT');
            openPrimaryLocation(root);
        });
        row.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            showContextMenu(e.clientX, e.clientY, root);
        });
        wrap.appendChild(row);
        return wrap;
    }

    function renderTreeBranchList(container, parent, side) {
        const branch = getBranch(parent, side);
        if (branch.loading) {
            const loading = document.createElement('div');
            loading.className = 'tree-empty';
            loading.textContent = '正在加载...';
            container.appendChild(loading);
            return;
        }
        if (!branch.loaded) {
            const loadBtn = document.createElement('div');
            loadBtn.className = 'tree-empty';
            loadBtn.style.cursor = 'pointer';
            loadBtn.textContent = branch.error ? `加载失败，点击重试：${branch.error}` : '点击加载...';
            loadBtn.addEventListener('click', () => toggleExpand(parent.uid, side));
            container.appendChild(loadBtn);
            return;
        }
        const visible = branch.children.filter((c) => !isNodeHidden(c));
        if (visible.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'tree-empty';
            empty.textContent = side === 'incoming' ? '无调用者' : '无被调用函数';
            container.appendChild(empty);
            return;
        }
        for (const child of visible) {
            container.appendChild(renderTreeNodeItem(child, side, false));
        }
    }

    function renderTreeNodeItem(node, side, isTopRoot) {
        const branch = getBranch(node, side);
        const isLeaf = (!node.isRoot && node.isRecursive) || (branch.loaded && !branch.loading && branch.children.length === 0);

        const wrap = document.createElement('div');
        wrap.className = `tree-node${isTopRoot ? ' tree-root-node' : ''}${branch.expanded ? ' expanded' : ''}`;

        const row = document.createElement('div');
        row.className = `node-content${state.selectedUid === node.uid ? ' is-selected' : ''}`;
        row.dataset.uid = node.uid;
        row.title = `${node.name}\n${node.detail}`;

        const toggleBox = document.createElement('div');
        toggleBox.className = 'icon-box';
        const toggleIcon = document.createElement('span');
        if (branch.loading) {
            toggleIcon.className = 'codicon codicon-loading codicon-modifier-spin';
        } else {
            const iconName = branch.error ? 'codicon-warning' : 'codicon-chevron-right';
            toggleIcon.className = `codicon ${iconName} toggle-icon${isLeaf ? ' toggle-leaf' : ''}`;
            if (branch.error) toggleIcon.title = `加载失败，点击重试\n${branch.error}`;
            toggleIcon.addEventListener('click', (e) => {
                e.stopPropagation();
                toggleExpand(node.uid, side);
            });
        }
        toggleBox.appendChild(toggleIcon);
        row.appendChild(toggleBox);

        const kindBox = document.createElement('div');
        kindBox.className = 'icon-box';
        kindBox.innerHTML = `<span class="codicon ${node.kindIcon}"></span>`;
        row.appendChild(kindBox);

        const textGroup = document.createElement('div');
        textGroup.className = 'text-group';
        const nameEl = document.createElement('span');
        nameEl.className = 'name';
        nameEl.textContent = node.simpleName;
        textGroup.appendChild(nameEl);

        if (!node.isRoot && node.isRecursive) {
            const rec = document.createElement('span');
            rec.className = 'node-badge badge-recursive';
            rec.textContent = '↺ 递归';
            textGroup.appendChild(rec);
        }

        const detailEl = document.createElement('span');
        detailEl.className = 'detail';
        detailEl.textContent = node.detail;
        textGroup.appendChild(detailEl);

        if (!node.isRoot && node.callSites.length > 0) {
            const linesWrap = document.createElement('span');
            linesWrap.className = 'tree-lines-inline';
            const showCount = Math.min(node.callSites.length, 4);
            for (let i = 0; i < showCount; i++) {
                const site = node.callSites[i];
                const chip = document.createElement('button');
                chip.type = 'button';
                chip.className = 'line-chip';
                chip.textContent = `L${site.line}`;
                chip.addEventListener('click', (e) => {
                    e.stopPropagation();
                    openLocation(site);
                });
                linesWrap.appendChild(chip);
            }
            if (node.callSites.length > showCount) {
                const more = document.createElement('span');
                more.className = 'detail';
                more.textContent = `+${node.callSites.length - showCount}`;
                linesWrap.appendChild(more);
            }
            textGroup.appendChild(linesWrap);
        }

        row.appendChild(textGroup);

        row.addEventListener('click', (e) => {
            if (e.target.closest('.toggle-icon') || e.target.closest('.line-chip')) return;
            selectNode(node.uid);
            openPrimaryLocation(node);
        });

        row.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            showContextMenu(e.clientX, e.clientY, node);
        });

        wrap.appendChild(row);

        const childrenBox = document.createElement('div');
        childrenBox.className = 'children';
        if (branch.expanded) {
            renderTreeBranchList(childrenBox, node, side);
        }
        wrap.appendChild(childrenBox);

        return wrap;
    }

    // =========================================================
    //  Canvas Pan, Zoom, Fit & Center
    // =========================================================
    function applyWorldTransform() {
        el.graphWorld.style.transform = `translate(${state.panX}px, ${state.panY}px) scale(${state.scale})`;
        el.btnZoomReset.textContent = `${Math.round(state.scale * 100)}%`;
        updateScrollbars();
        scheduleSnapshot();
    }

    function centerOnNode(uid, targetScale) {
        const node = state.nodeIndex.get(uid);
        if (!node) return;
        const rect = el.graphView.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) {
            state.needsFrame = true;
            return;
        }
        state.needsFrame = false;

        if (typeof targetScale === 'number') {
            state.scale = clamp(targetScale, MIN_SCALE, MAX_SCALE);
        }

        const cx = node.x + (node.w || 160) / 2;
        const cy = node.y + (node.h || 42) / 2;

        state.panX = rect.width / 2 - cx * state.scale;
        state.panY = rect.height / 2 - cy * state.scale;
        applyWorldTransform();
    }

    function fitViewToGraph(maxScaleCap) {
        const rect = el.graphView.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) {
            state.needsFrame = true;
            return;
        }
        state.needsFrame = false;

        const { minX, minY, maxX, maxY } = state.bounds;
        const contentW = Math.max(1, maxX - minX);
        const contentH = Math.max(1, maxY - minY);
        const pad = 56;

        const availW = Math.max(80, rect.width - pad * 2);
        const availH = Math.max(80, rect.height - pad * 2);

        const cap = typeof maxScaleCap === 'number' ? maxScaleCap : 1.15;
        state.scale = clamp(Math.min(availW / contentW, availH / contentH, cap), MIN_SCALE, MAX_SCALE);

        const contentCenterX = (minX + maxX) / 2;
        const contentCenterY = (minY + maxY) / 2;
        state.panX = rect.width / 2 - contentCenterX * state.scale;
        state.panY = rect.height / 2 - contentCenterY * state.scale;
        applyWorldTransform();
    }

    /**
     * Source Insight style: pin the graph to the top-left corner; levels extend to the right.
     * On an axis where the graph does not fit, the root is centred instead if it would be out of
     * view (or always, with centerRoot), without scrolling past the edges of the graph.
     */
    function autoFrameGraph(targetScale, centerRoot) {
        const rect = el.graphView.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) {
            state.needsFrame = true;
            return;
        }
        state.needsFrame = false;
        state.scale = clamp(targetScale || DEFAULT_SCALE, MIN_SCALE, MAX_SCALE);

        for (const axis of Object.values(scrollAxes)) {
            const { view, atStart, atEnd, fits } = getPanLimits(axis);
            const rootStart = state.root[axis.pos] * state.scale;
            const rootSize = state.root[axis.nodeSize] * state.scale;
            const rootVisible = atStart + rootStart + rootSize <= view - SCROLL_MARGIN_END;
            state[axis.pan] =
                fits || (rootVisible && !centerRoot)
                    ? atStart
                    : clamp(view / 2 - rootStart - rootSize / 2, atEnd, atStart);
        }
        applyWorldTransform();
    }

    // Catch up on layout and framing skipped while the panel was hidden
    new ResizeObserver(() => {
        updateScrollbars();
        if (!state.root || state.prefs.viewMode !== 'graph') return;
        if (!state.needsLayout && !state.needsFrame) return;
        const rect = el.graphView.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return;
        if (state.needsLayout) renderAll();
        if (state.needsFrame) autoFrameGraph();
    }).observe(el.graphView);

    function zoomAroundPoint(factor, screenX, screenY) {
        const prevScale = state.scale;
        const nextScale = clamp(prevScale * factor, MIN_SCALE, MAX_SCALE);
        if (Math.abs(nextScale - prevScale) < 1e-4) return;

        const worldX = (screenX - state.panX) / prevScale;
        const worldY = (screenY - state.panY) / prevScale;

        state.scale = nextScale;
        state.panX = screenX - worldX * nextScale;
        state.panY = screenY - worldY * nextScale;
        state.hasUserInteracted = true;
        applyWorldTransform();
    }

    // =========================================================
    //  Scrolling & Scrollbars
    // =========================================================
    const scrollAxes = {
        x: { bar: el.scrollbarX, pan: 'panX', pos: 'x', nodeSize: 'w', min: 'minX', max: 'maxX', size: 'width', start: 'left', client: 'clientX' },
        y: { bar: el.scrollbarY, pan: 'panY', pos: 'y', nodeSize: 'h', min: 'minY', max: 'maxY', size: 'height', start: 'top', client: 'clientY' }
    };

    let thumbDrag = null;

    /** Hidden distance before/after the viewport on one axis, in screen pixels. */
    function getScrollRange(axis) {
        const view = el.graphView.getBoundingClientRect()[axis.size];
        const pan = state[axis.pan];
        if (thumbDrag && thumbDrag.axis === axis) {
            // Keep the range fixed while dragging so the thumb neither resizes nor disappears
            const moved = thumbDrag.startPan - pan;
            return { view, before: thumbDrag.before + moved, after: thumbDrag.after - moved };
        }
        const before = Math.max(0, SCROLL_MARGIN_START - (pan + state.bounds[axis.min] * state.scale));
        const after = Math.max(0, pan + state.bounds[axis.max] * state.scale + SCROLL_MARGIN_END - view);
        return { view, before, after };
    }

    /** Pan values that put the start / end of the content at the matching edge of the viewport. */
    function getPanLimits(axis) {
        const view = el.graphView.getBoundingClientRect()[axis.size];
        const atStart = SCROLL_MARGIN_START - state.bounds[axis.min] * state.scale;
        const atEnd = view - SCROLL_MARGIN_END - state.bounds[axis.max] * state.scale;
        return { view, atStart, atEnd, fits: atEnd >= atStart };
    }

    /** True unless the user moved a graph that fits the viewport away from the top-left corner. */
    function isAxisPinned(axis) {
        const { atStart, fits } = getPanLimits(axis);
        return !fits || Math.abs(state[axis.pan] - atStart) < 1;
    }

    /** After a re-layout: keep a pinned graph in the corner, and never leave content needlessly cut off. */
    function clampPanToContent(axis, wasPinned) {
        const { view, atStart, atEnd, fits } = getPanLimits(axis);
        if (view === 0) return;
        state[axis.pan] =
            fits && wasPinned
                ? atStart
                : clamp(state[axis.pan], Math.min(atStart, atEnd), Math.max(atStart, atEnd));
    }

    function scrollGraph(dx, dy) {
        let moved = false;
        for (const [axis, delta] of [[scrollAxes.x, dx], [scrollAxes.y, dy]]) {
            const { before, after } = getScrollRange(axis);
            const step = clamp(delta, -before, after);
            if (step === 0) continue;
            state[axis.pan] -= step;
            moved = true;
        }
        if (!moved) return;
        state.hasUserInteracted = true;
        applyWorldTransform();
    }

    function getThumb(axis) {
        const { view, before, after } = getScrollRange(axis);
        const track = axis.bar.getBoundingClientRect()[axis.size];
        const hiddenPx = before + after;
        const size = Math.min(track, Math.max(MIN_THUMB_SIZE, (track * view) / (view + hiddenPx)));
        const free = track - size;
        return { size, offset: hiddenPx > 0 ? (free * before) / hiddenPx : 0, free, hiddenPx };
    }

    function updateScrollbars() {
        for (const axis of Object.values(scrollAxes)) {
            const { view, before, after } = getScrollRange(axis);
            const needed = view > 0 && before + after >= 1;
            axis.bar.classList.toggle('hidden', !needed);
            if (!needed) continue;
            const { size, offset } = getThumb(axis);
            const thumb = axis.bar.firstElementChild;
            thumb.style[axis.size] = `${size}px`;
            thumb.style[axis.start] = `${offset}px`;
        }
    }

    for (const axis of Object.values(scrollAxes)) {
        axis.bar.addEventListener('mousedown', (e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            e.stopPropagation();
            hideContextMenu();
            const { size, offset, free, hiddenPx } = getThumb(axis);

            if (!e.target.classList.contains('scrollbar-thumb')) {
                // Click on the track scrolls by one page towards the pointer
                const pos = e[axis.client] - axis.bar.getBoundingClientRect()[axis.start];
                const page = el.graphView.getBoundingClientRect()[axis.size] * 0.9 * (pos < offset ? -1 : 1);
                if (pos < offset || pos > offset + size) {
                    scrollGraph(axis === scrollAxes.x ? page : 0, axis === scrollAxes.y ? page : 0);
                }
                return;
            }
            const { before, after } = getScrollRange(axis);
            thumbDrag = {
                axis,
                startPointer: e[axis.client],
                startPan: state[axis.pan],
                before,
                after,
                ratio: free > 0 ? hiddenPx / free : 0
            };
            axis.bar.classList.add('dragging');
        });
    }

    window.addEventListener('mousemove', (e) => {
        if (!thumbDrag) return;
        const { axis, startPointer, startPan, before, after, ratio } = thumbDrag;
        state[axis.pan] = startPan - clamp((e[axis.client] - startPointer) * ratio, -before, after);
        state.hasUserInteracted = true;
        applyWorldTransform();
    });

    window.addEventListener('mouseup', () => {
        if (!thumbDrag) return;
        thumbDrag.axis.bar.classList.remove('dragging');
        thumbDrag = null;
        updateScrollbars();
    });

    // Drag to pan
    let isDragging = false;
    let dragStartX = 0;
    let dragStartY = 0;
    let dragOriginPanX = 0;
    let dragOriginPanY = 0;
    let dragMoved = false;

    el.graphView.addEventListener('mousedown', (e) => {
        if (e.button !== 0 && e.button !== 1) return;
        if (e.target.closest('.graph-hud') || e.target.closest('.context-menu')) return;
        // Allow left-drag on empty canvas or middle-drag anywhere
        if (e.button === 0 && e.target.closest('.graph-node')) return;

        isDragging = true;
        dragMoved = false;
        dragStartX = e.clientX;
        dragStartY = e.clientY;
        dragOriginPanX = state.panX;
        dragOriginPanY = state.panY;
        el.graphView.classList.add('dragging');
        hideContextMenu();
    });

    window.addEventListener('mousemove', (e) => {
        if (!isDragging) return;
        const dx = e.clientX - dragStartX;
        const dy = e.clientY - dragStartY;
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
            dragMoved = true;
            state.hasUserInteracted = true;
        }
        state.panX = dragOriginPanX + dx;
        state.panY = dragOriginPanY + dy;
        applyWorldTransform();
    });

    window.addEventListener('mouseup', () => {
        if (!isDragging) return;
        isDragging = false;
        el.graphView.classList.remove('dragging');
    });

    // Click empty background clears selection
    el.graphView.addEventListener('click', (e) => {
        if (dragMoved) {
            dragMoved = false;
            return;
        }
        if (e.target.closest('.graph-node, .graph-hud, .graph-scrollbar')) return;
        hideContextMenu();
        if (state.selectedUid) {
            selectNode(null);
        }
    });

    // Wheel scrolls vertically, Shift+wheel horizontally, Ctrl/Cmd+wheel (or pinch) zooms
    el.graphView.addEventListener(
        'wheel',
        (e) => {
            e.preventDefault();
            hideContextMenu();
            if (thumbDrag) return;

            // Chromium reports pixels; Firefox (VS Code for the Web) may report lines or pages
            const unit = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? el.graphView.clientHeight : 1;
            const deltaX = e.deltaX * unit;
            const deltaY = e.deltaY * unit;

            if (!e.ctrlKey && !e.metaKey) {
                const swapAxes = e.shiftKey && deltaX === 0;
                scrollGraph(swapAxes ? deltaY : deltaX, swapAxes ? 0 : deltaY);
                return;
            }

            const rect = el.graphView.getBoundingClientRect();
            const mx = e.clientX - rect.left;
            const my = e.clientY - rect.top;
            // Pinch sends many small deltas, a wheel notch one large one: cap it at about 20% per notch
            const factor = Math.exp(-clamp(deltaY, -20, 20) * 0.009);
            zoomAroundPoint(factor, mx, my);
        },
        { passive: false }
    );

    // =========================================================
    //  Context Menu
    // =========================================================
    function showContextMenu(clientX, clientY, node) {
        const menu = el.contextMenu;
        menu.innerHTML = '';

        const items = [];

        items.push({
            icon: 'codicon-go-to-file',
            label: '跳转到函数定义',
            action: () => openLocation(node.defLocation)
        });

        if (!node.isRoot && node.callSites.length > 0) {
            items.push({
                icon: 'codicon-references',
                label: `跳转到调用点 (L${node.callSites[0].line})`,
                action: () => openLocation(node.callSites[0])
            });
        }

        items.push({ separator: true });

        if (!node.isRoot) {
            items.push({
                icon: 'codicon-target',
                label: '设为新根节点 (Re-root)',
                action: () => {
                    vscode.postMessage({ command: 'reroot', id: node.backendId, pushHistory: true });
                }
            });
        }

        if (node.isRoot || !node.isRecursive) {
            items.push({
                icon: 'codicon-expand-all',
                label: '展开下 2 层',
                action: () => {
                    state.hasUserInteracted = true;
                    const batchCounter = { count: 0 };
                    if (node.isRoot) {
                        getActiveSides().forEach((side) =>
                            requestExpand('ROOT', side, { anchorUid: 'ROOT', remainingDepth: 2, batchCounter })
                        );
                    } else {
                        requestExpand(node.uid, node.side, {
                            anchorUid: node.uid,
                            remainingDepth: 2,
                            batchCounter
                        });
                    }
                }
            });

            items.push({
                icon: 'codicon-collapse-all',
                label: '收起所有子节点',
                action: () => collapseSubtree(node.uid, node.isRoot ? null : node.side)
            });
        }

        items.push({ separator: true });

        items.push({
            icon: 'codicon-copy',
            label: '复制函数名',
            action: () => vscode.postMessage({ command: 'copyText', text: node.simpleName })
        });

        if (!node.isRoot) {
            items.push({
                icon: 'codicon-eye-closed',
                label: '隐藏此节点',
                action: () => {
                    state.hiddenUids.add(node.uid);
                    if (state.selectedUid === node.uid) state.selectedUid = null;
                    if (state.hoveredUid === node.uid) state.hoveredUid = null;
                    state.hasUserInteracted = true;
                    renderAll({ anchorUid: node.parentUid });
                }
            });
            items.push({
                icon: 'codicon-filter',
                label: `屏蔽函数 "${truncate(node.simpleName, 18)}"`,
                action: () => {
                    state.hiddenSymbols.add(node.symbolKey);
                    if (state.selectedUid === node.uid) state.selectedUid = null;
                    if (state.hoveredUid === node.uid) state.hoveredUid = null;
                    state.hasUserInteracted = true;
                    renderAll({ anchorUid: node.parentUid });
                }
            });
        }

        for (const item of items) {
            if (item.separator) {
                const sep = document.createElement('div');
                sep.className = 'ctx-sep';
                menu.appendChild(sep);
            } else {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'ctx-item';
                btn.innerHTML = `<span class="codicon ${item.icon}"></span><span>${escapeHtml(item.label)}</span>`;
                btn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    hideContextMenu();
                    item.action();
                });
                menu.appendChild(btn);
            }
        }

        menu.classList.remove('hidden');

        // Keep context menu inside viewport bounds
        const menuRect = menu.getBoundingClientRect();
        const x = Math.min(clientX, window.innerWidth - menuRect.width - 8);
        const y = Math.min(clientY, window.innerHeight - menuRect.height - 8);
        menu.style.left = `${Math.max(6, x)}px`;
        menu.style.top = `${Math.max(6, y)}px`;
    }

    function hideContextMenu() {
        el.contextMenu.classList.add('hidden');
    }

    document.addEventListener('click', (e) => {
        if (!e.target.closest('.context-menu')) hideContextMenu();
    });

    // =========================================================
    //  Search & Locate
    // =========================================================
    function applySearchHighlight(shouldFocusCurrent) {
        const q = state.searchQuery.trim().toLowerCase();
        el.searchBox.classList.toggle('has-query', q.length > 0);

        document
            .querySelectorAll('.graph-node.search-match, .graph-node.search-current, .node-content.search-match, .node-content.search-current')
            .forEach((n) => n.classList.remove('search-match', 'search-current'));

        if (!q) {
            state.searchMatches = [];
            state.searchIndex = -1;
            el.searchCount.textContent = '';
            return;
        }

        if (state.prefs.viewMode === 'tree') {
            const rows = Array.from(el.treeRoot.querySelectorAll('.node-content[data-uid]'));
            const matchedRows = rows.filter((row) => {
                const n = state.nodeIndex.get(row.dataset.uid);
                if (!n) return false;
                return (
                    n.simpleName.toLowerCase().includes(q) ||
                    n.name.toLowerCase().includes(q) ||
                    (n.fileName && n.fileName.toLowerCase().includes(q)) ||
                    (n.detail && n.detail.toLowerCase().includes(q))
                );
            });
            state.searchMatches = matchedRows.map((r) => r.dataset.uid);
            if (matchedRows.length === 0) {
                state.searchIndex = -1;
                el.searchCount.textContent = '0/0';
                return;
            }
            if (state.searchIndex < 0 || state.searchIndex >= matchedRows.length) {
                state.searchIndex = 0;
            }
            matchedRows.forEach((row, idx) => {
                row.classList.add('search-match');
                if (idx === state.searchIndex) {
                    row.classList.add('search-current');
                    if (shouldFocusCurrent) {
                        row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
                    }
                }
            });
            el.searchCount.textContent = `${state.searchIndex + 1}/${matchedRows.length}`;
            return;
        }

        const matches = state.visibleNodes.filter((entry) => {
            const n = entry.node;
            return (
                n.simpleName.toLowerCase().includes(q) ||
                n.name.toLowerCase().includes(q) ||
                (n.fileName && n.fileName.toLowerCase().includes(q)) ||
                (n.detail && n.detail.toLowerCase().includes(q))
            );
        });

        state.searchMatches = matches.map((m) => m.uid);
        if (matches.length === 0) {
            state.searchIndex = -1;
            el.searchCount.textContent = '0/0';
            return;
        }

        if (state.searchIndex < 0 || state.searchIndex >= matches.length) {
            state.searchIndex = 0;
        }

        matches.forEach((entry, idx) => {
            if (!entry.el) return;
            entry.el.classList.add('search-match');
            if (idx === state.searchIndex) {
                entry.el.classList.add('search-current');
            }
        });

        el.searchCount.textContent = `${state.searchIndex + 1}/${matches.length}`;

        if (shouldFocusCurrent) {
            const targetUid = state.searchMatches[state.searchIndex];
            state.hasUserInteracted = true;
            centerOnNode(targetUid, state.scale);
            selectNode(targetUid);
        }
    }

    el.searchInput.addEventListener('input', () => {
        state.searchQuery = el.searchInput.value;
        state.searchIndex = 0;
        applySearchHighlight(true);
    });

    el.searchInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && state.searchMatches.length > 0) {
            e.preventDefault();
            const delta = e.shiftKey ? -1 : 1;
            state.searchIndex = (state.searchIndex + delta + state.searchMatches.length) % state.searchMatches.length;
            applySearchHighlight(true);
        } else if (e.key === 'Escape') {
            clearSearch();
            el.searchInput.blur();
        }
    });

    el.searchClear.addEventListener('click', () => {
        clearSearch();
        el.searchInput.focus();
    });

    function clearSearch() {
        state.searchQuery = '';
        el.searchInput.value = '';
        applySearchHighlight(false);
    }

    // =========================================================
    //  Toolbar & HUD Wiring
    // =========================================================
    function applyPrefsToUI() {
        // View mode
        const isGraph = state.prefs.viewMode === 'graph';
        el.graphView.classList.toggle('hidden', !isGraph);
        el.treeView.classList.toggle('hidden', isGraph);
        el.graphTools.classList.toggle('hidden', !isGraph);
        el.viewBtns.forEach((btn) => btn.classList.toggle('active', btn.dataset.view === state.prefs.viewMode));

        // Direction
        el.dirBtns.forEach((btn) => btn.classList.toggle('active', btn.dataset.dir === state.prefs.direction));

        // Orientation icon
        const isHoriz = state.prefs.orientation === 'horizontal';
        el.btnOrientation.innerHTML = `<span class="codicon ${isHoriz ? 'codicon-split-horizontal' : 'codicon-split-vertical'}"></span>`;
        el.btnOrientation.title = isHoriz ? '当前：横向布局（点击切换为纵向）' : '当前：纵向布局（点击切换为横向）';

        // Edge style icon
        const isOrtho = state.prefs.edgeStyle === 'orthogonal';
        el.btnEdgeStyle.classList.toggle('active', !isOrtho);
        el.btnEdgeStyle.title = isOrtho ? '当前：正交折线（点击切换为平滑曲线）' : '当前：平滑曲线（点击切换为正交折线）';

        // Show filename toggle
        document.body.classList.toggle('hide-filenames', !state.prefs.showFileName);
        el.btnToggleFile.classList.toggle('active', state.prefs.showFileName);
        el.btnToggleFile.title = state.prefs.showFileName ? '隐藏所属文件名' : '显示所属文件名';
    }

    function savePrefs() {
        vscode.postMessage({ command: 'savePrefs', prefs: state.prefs });
    }

    let locked = false;

    function setLocked(value) {
        locked = Boolean(value);
        el.btnLock.innerHTML = `<span class="codicon ${locked ? 'codicon-lock' : 'codicon-unlock'}"></span>`;
        el.btnLock.classList.toggle('active', locked);
        el.btnLock.setAttribute('aria-pressed', String(locked));
        el.btnLock.title = locked
            ? '已锁定：内容保持不变，新查询会打开新面板（点击解锁）'
            : '未锁定：随光标和新查询更新（点击锁定）';
    }

    el.btnLock.addEventListener('click', () => {
        vscode.postMessage({ command: 'setLock', locked: !locked });
    });

    el.btnBack.addEventListener('click', () => {
        const prev = state.rootHistory.pop();
        if (!prev) return;
        updateBackButton();
        vscode.postMessage({ command: 'reroot', id: prev.id, pushHistory: false });
    });

    el.dirBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
            const nextDir = btn.dataset.dir;
            if (!nextDir || nextDir === state.prefs.direction) return;
            state.prefs.direction = nextDir;
            applyPrefsToUI();
            savePrefs();

            // Auto-load any newly revealed side on Root
            if (state.root) {
                const sides = getActiveSides();
                state.hasUserInteracted = false;
                state.awaitingFirstFrame = true;
                const missing = sides.filter((side) => !state.root[side].loaded && !state.root[side].loading);
                // requestExpand renders the graph itself
                missing.forEach((side) => requestExpand('ROOT', side, { anchorUid: null, remainingDepth: 1 }));
                if (missing.length === 0) renderAll();
                autoFrameGraph();
                settleInitialExpand();
            }
        });
    });

    el.viewBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
            const nextView = btn.dataset.view;
            if (!nextView || nextView === state.prefs.viewMode) return;
            state.prefs.viewMode = nextView;
            applyPrefsToUI();
            savePrefs();
            renderAll();
            if (nextView === 'graph' && (state.needsFrame || !state.hasUserInteracted)) {
                autoFrameGraph();
            }
        });
    });

    el.btnOrientation.addEventListener('click', () => {
        state.prefs.orientation = state.prefs.orientation === 'horizontal' ? 'vertical' : 'horizontal';
        applyPrefsToUI();
        savePrefs();
        renderAll();
        autoFrameGraph();
    });

    el.btnEdgeStyle.addEventListener('click', () => {
        state.prefs.edgeStyle = state.prefs.edgeStyle === 'orthogonal' ? 'bezier' : 'orthogonal';
        applyPrefsToUI();
        savePrefs();
        if (state.prefs.viewMode === 'graph') {
            renderSvgEdges(state.visibleEdges);
            updateActivePathHighlight();
        }
    });

    el.btnToggleFile.addEventListener('click', () => {
        state.prefs.showFileName = !state.prefs.showFileName;
        applyPrefsToUI();
        savePrefs();
        renderAll({ anchorUid: state.selectedUid || 'ROOT' });
    });

    el.btnExportSvg.addEventListener('click', () => {
        if (!state.root || state.visibleNodes.length === 0) return;
        const svgContent = generateStandaloneSvg();
        vscode.postMessage({
            command: 'exportSvg',
            svgContent,
            fileName: `Calls_${state.root.simpleName}`
        });
    });

    el.btnRestoreHidden.addEventListener('click', () => {
        state.hiddenUids.clear();
        state.hiddenSymbols.clear();
        renderAll({ anchorUid: 'ROOT' });
    });

    el.btnZoomIn.addEventListener('click', () => {
        const rect = el.graphView.getBoundingClientRect();
        zoomAroundPoint(1.22, rect.width / 2, rect.height / 2);
    });

    el.btnZoomOut.addEventListener('click', () => {
        const rect = el.graphView.getBoundingClientRect();
        zoomAroundPoint(1 / 1.22, rect.width / 2, rect.height / 2);
    });

    el.btnZoomReset.addEventListener('click', () => {
        state.hasUserInteracted = true;
        if (state.selectedUid && state.selectedUid !== 'ROOT') {
            centerOnNode(state.selectedUid, 1.0);
        } else {
            autoFrameGraph(1.0);
        }
    });

    el.btnCenterRoot.addEventListener('click', () => {
        state.hasUserInteracted = true;
        autoFrameGraph(state.scale, true);
    });

    el.btnFitView.addEventListener('click', () => {
        state.hasUserInteracted = true;
        fitViewToGraph(1.1);
    });

    // Global keyboard shortcuts
    window.addEventListener('keydown', (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
            e.preventDefault();
            el.searchInput.focus();
            el.searchInput.select();
            return;
        }

        if (document.activeElement === el.searchInput) return;

        if (e.key === 'Escape') {
            hideContextMenu();
            if (state.searchQuery) {
                clearSearch();
            } else if (state.selectedUid) {
                selectNode(null);
            }
        } else if (state.prefs.viewMode === 'graph') {
            const rect = el.graphView.getBoundingClientRect();
            if (e.key === '=' || e.key === '+') {
                zoomAroundPoint(1.18, rect.width / 2, rect.height / 2);
            } else if (e.key === '-') {
                zoomAroundPoint(1 / 1.18, rect.width / 2, rect.height / 2);
            } else if (e.key === '0') {
                autoFrameGraph(1.0);
            }
        }
    });

    function updateHiddenIndicator() {
        const count = state.hiddenUids.size + state.hiddenSymbols.size;
        el.btnRestoreHidden.classList.toggle('hidden', count === 0);
        if (count > 0) {
            el.hiddenCountText.textContent = `恢复隐藏 (${count})`;
        }
    }

    // =========================================================
    //  Standalone Vector SVG Exporter
    // =========================================================
    function generateStandaloneSvg() {
        const cs = getComputedStyle(document.body);
        const cssVar = (name, fallback) => cs.getPropertyValue(name).trim() || fallback;

        const colors = {
            canvasBg: cssVar('--canvas-bg', '#f3f4f6'),
            cardBg: cssVar('--card-bg', '#ffffff'),
            cardBorder: cssVar('--card-border', '#c9cfd8'),
            cardText: cssVar('--card-text', '#1f2937'),
            cardMuted: cssVar('--card-muted', '#5b6472'),
            rootBg: cssVar('--root-bg', '#edf5be'),
            rootBorder: cssVar('--root-border', '#5c7d1a'),
            rootText: cssVar('--root-text', '#1b2a08'),
            rootMuted: cssVar('--root-muted', '#455c18'),
            callerAccent: cssVar('--caller-accent', '#c0392b'),
            callerEdge: cssVar('--caller-edge', '#c0392b'),
            calleeAccent: cssVar('--callee-accent', '#2563eb'),
            calleeEdge: cssVar('--callee-edge', '#3b78d8'),
            chipBg: cssVar('--chip-bg', '#f1f5f9'),
            chipBorder: cssVar('--chip-border', '#d5dde7'),
            chipText: cssVar('--chip-text', '#334155')
        };

        const pad = 40;
        const { minX, minY, maxX, maxY } = state.bounds;
        const width = Math.ceil(maxX - minX + pad * 2);
        const height = Math.ceil(maxY - minY + pad * 2);
        const ox = pad - minX;
        const oy = pad - minY;

        const parts = [];
        parts.push(
            `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`
        );
        parts.push(`<defs>
            <marker id="exp-arrow-incoming" viewBox="0 0 10 10" refX="9.5" refY="5" markerWidth="7.5" markerHeight="7.5" orient="auto" markerUnits="userSpaceOnUse">
                <path d="M 0.5 1.5 L 9.5 5 L 0.5 8.5 L 2.5 5 Z" fill="${escapeXml(colors.callerEdge)}" />
            </marker>
            <marker id="exp-arrow-outgoing" viewBox="0 0 10 10" refX="9.5" refY="5" markerWidth="7.5" markerHeight="7.5" orient="auto" markerUnits="userSpaceOnUse">
                <path d="M 0.5 1.5 L 9.5 5 L 0.5 8.5 L 2.5 5 Z" fill="${escapeXml(colors.calleeEdge)}" />
            </marker>
        </defs>`);
        parts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="${escapeXml(colors.canvasBg)}" />`);
        parts.push(`<g transform="translate(${ox}, ${oy})">`);

        // Edges
        for (const edge of state.visibleEdges) {
            const d = buildEdgePathD(edge, state.prefs.edgeStyle);
            const stroke = edge.side === 'incoming' ? colors.callerEdge : colors.calleeEdge;
            parts.push(
                `<path d="${d}" fill="none" stroke="${escapeXml(stroke)}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" marker-end="url(#exp-arrow-${edge.side})" />`
            );
        }

        // Nodes
        for (const entry of state.visibleNodes) {
            const n = entry.node;
            const bg = n.isRoot ? colors.rootBg : colors.cardBg;
            const border = n.isRoot ? colors.rootBorder : colors.cardBorder;
            const strokeW = n.isRoot ? 2 : 1;
            const textColor = n.isRoot ? colors.rootText : colors.cardText;

            parts.push(`<g transform="translate(${n.x}, ${n.y})">`);
            parts.push(
                `<rect x="0" y="0" width="${n.w}" height="${n.h}" rx="4" ry="4" fill="${escapeXml(bg)}" stroke="${escapeXml(border)}" stroke-width="${strokeW}" />`
            );
            if (!n.isRoot) {
                const stripColor = n.side === 'incoming' ? colors.callerAccent : colors.calleeAccent;
                parts.push(`<rect x="0" y="0" width="3" height="${n.h}" rx="1.5" fill="${escapeXml(stripColor)}" />`);
            }

            const titleText = n.isRecursive ? `${n.simpleName} [↺]` : n.simpleName;
            parts.push(
                `<text x="12" y="19" fill="${escapeXml(textColor)}" font-family="SFMono-Regular, Consolas, Menlo, monospace" font-size="12.5" font-weight="600">${escapeXml(truncate(titleText, 34))}</text>`
            );

            if (state.prefs.showFileName && n.fileName) {
                let lineSuffix = '';
                if (!n.isRoot && n.callSites.length === 1) {
                    const line = n.callSites[0].line;
                    lineSuffix = n.side === 'incoming' ? ` :${line}` : `  调用于 L${line}`;
                }
                parts.push(
                    `<text x="12" y="34" fill="${escapeXml(n.isRoot ? colors.rootMuted : colors.cardMuted)}" font-family="-apple-system, BlinkMacSystemFont, Segoe UI, sans-serif" font-size="11">${escapeXml(truncate(n.fileName + lineSuffix, 36))}</text>`
                );
            }

            if (!n.isRoot && n.callSites.length > 1) {
                const lineSummary = n.callSites
                    .slice(0, MAX_VISIBLE_LINES)
                    .map((s) => `L${s.line}`)
                    .join('  ');
                const extra = n.callSites.length > MAX_VISIBLE_LINES ? ` +${n.callSites.length - MAX_VISIBLE_LINES}` : '';
                const lineY = state.prefs.showFileName && n.fileName ? n.h - 10 : n.h - 9;
                parts.push(
                    `<text x="12" y="${lineY}" fill="${escapeXml(colors.chipText)}" font-family="SFMono-Regular, Consolas, monospace" font-size="10.5">${escapeXml(truncate(lineSummary + extra, 36))}</text>`
                );
            }

            parts.push(`</g>`);
        }

        parts.push(`</g></svg>`);
        return parts.join('\n');
    }

    // =========================================================
    //  Navigation Helpers & Utils
    // =========================================================
    function openPrimaryLocation(node) {
        if (!node) return;
        // For incoming callers, jump to first call site; for root/callees, jump to definition
        if (!node.isRoot && node.side === 'incoming' && node.callSites.length > 0) {
            openLocation(node.callSites[0]);
        } else if (node.defLocation) {
            openLocation(node.defLocation);
        }
    }

    function openLocation(loc) {
        if (!loc || !loc.uri) return;
        vscode.postMessage({
            command: 'open',
            uri: loc.uri,
            sLine: loc.sLine,
            sChar: loc.sChar,
            eLine: loc.eLine,
            eChar: loc.eChar
        });
    }

    function clamp(v, min, max) {
        return Math.max(min, Math.min(max, v));
    }

    function truncate(str, maxLen) {
        if (!str || str.length <= maxLen) return str || '';
        return str.slice(0, maxLen - 1) + '…';
    }

    function escapeHtml(str) {
        return String(str || '').replace(/[&<>"']/g, (m) =>
            ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' })[m] || m
        );
    }

    function escapeXml(str) {
        return String(str || '').replace(/[&<>"']/g, (m) =>
            ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[m] || m
        );
    }

    // Bootstrap
    vscode.postMessage({ command: 'ready' });
})();
