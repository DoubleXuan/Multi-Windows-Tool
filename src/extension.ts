import * as vscode from 'vscode';
import * as path from 'path';

interface SerializedLocation {
    uri: string;
    sLine: number;
    sChar: number;
    eLine: number;
    eChar: number;
}

interface SerializedCallSite extends SerializedLocation {
    line: number;
}

interface SerializedNode {
    id: string;
    symbolKey: string;
    name: string;
    simpleName: string;
    kindIcon: string;
    detail: string;
    fileName: string;
    defLocation: SerializedLocation;
    callSites?: SerializedCallSite[];
}

interface CallHierarchyPrefs {
    viewMode: 'graph' | 'tree';
    direction: 'incoming' | 'outgoing' | 'both';
    orientation: 'horizontal' | 'vertical';
    edgeStyle: 'orthogonal' | 'bezier';
    showFileName: boolean;
}

const PREFS_KEY = 'multiRef.callHierarchyPrefs';

const DEFAULT_PREFS: CallHierarchyPrefs = {
    viewMode: 'graph',
    direction: 'incoming',
    orientation: 'horizontal',
    edgeStyle: 'orthogonal',
    showFileName: true
};

export function activate(context: vscode.ExtensionContext) {
    const follower = new CursorFollower();
    context.subscriptions.push(
        follower,
        vscode.commands.registerCommand('multiRef.find', async () => handleFindReferences(context)),
        vscode.commands.registerCommand('multiRef.callHierarchy', async () => handleCallHierarchy(context, follower))
    );
}

export function deactivate() {}

// =============================================================
//  功能 A: Find References (独立窗口)
// =============================================================
async function handleFindReferences(context: vscode.ExtensionContext) {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
        return;
    }

    const document = editor.document;
    const position = editor.selection.active;
    const sourceViewColumn = editor.viewColumn ?? vscode.ViewColumn.One;
    // getText(undefined) 会返回整个文件内容，光标不在单词上时必须单独处理
    const wordRange = document.getWordRangeAtPosition(position);
    const word = wordRange ? document.getText(wordRange) : '当前位置';

    await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: '正在查找引用...' },
        async () => {
            try {
                const locations = await vscode.commands.executeCommand<vscode.Location[]>(
                    'vscode.executeReferenceProvider',
                    document.uri,
                    position
                );
                if (!locations?.length) {
                    vscode.window.showInformationMessage(`未找到 '${word}' 的引用`);
                    return;
                }

                // 先处理数据再创建面板，避免处理失败时留下空白面板
                const fileGroups = await processRefLocations(locations);
                const totalCount = fileGroups.reduce((acc, g) => acc + g.items.length, 0);

                const panel = vscode.window.createWebviewPanel(
                    'multiRefWindow',
                    `Ref: ${word}`,
                    vscode.ViewColumn.Beside,
                    {
                        enableScripts: true,
                        retainContextWhenHidden: true,
                        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')]
                    }
                );

                panel.webview.html = getReferencesHtml(
                    panel.webview,
                    context.extensionUri,
                    `Ref: ${word}`,
                    totalCount,
                    fileGroups
                );

                panel.webview.onDidReceiveMessage(msg => {
                    if (msg.command === 'open') {
                        openDocument(
                            msg.uri,
                            msg.sLine,
                            msg.sChar,
                            msg.eLine,
                            msg.eChar,
                            resolveTargetColumn(sourceViewColumn, panel.viewColumn)
                        );
                    }
                });
            } catch (e) {
                vscode.window.showErrorMessage('Error: ' + e);
            }
        }
    );
}

// =============================================================
//  功能 B: Call Hierarchy (Source Insight 风格关系图 + 树视图)
// =============================================================
interface PreparedItem {
    item: vscode.CallHierarchyItem;
    /** 所属 VS Code 会话创建时的 prepareEpoch，用于判断会话是否可能已被淘汰 */
    epoch: number;
}

interface HierarchyEntry extends PreparedItem {
    readonly seq: number;
}

class HierarchySession {
    private seq = 0;
    private entries = new Map<string, HierarchyEntry>();

    registerItem({ item, epoch }: PreparedItem): string {
        const seq = ++this.seq;
        const id = `n_${seq}_${Math.random().toString(36).slice(2, 7)}`;
        this.entries.set(id, { seq, item, epoch });
        return id;
    }

    getEntry(id: string): HierarchyEntry | undefined {
        return this.entries.get(id);
    }

    /** 清理旧图的节点。比当前根节点更新的条目可能正在传输中，必须保留。 */
    retain(rootId: string, historyIds: string[]) {
        const root = this.entries.get(rootId);
        if (!root) {
            return;
        }
        const keep = new Set(historyIds);
        for (const [id, entry] of this.entries) {
            if (entry.seq < root.seq && !keep.has(id)) {
                this.entries.delete(id);
            }
        }
    }

    dispose() {
        this.entries.clear();
    }
}

/**
 * 调用关系图面板。同一时刻最多只有一个未锁定的面板：
 * 新查询和跟随光标都更新它；锁定的面板保持内容不变。
 */
class CallHierarchyPanel {
    private static readonly all = new Set<CallHierarchyPanel>();
    private static panelSeq = 0;

    static get unlocked(): CallHierarchyPanel | undefined {
        return [...CallHierarchyPanel.all].find(p => !p.locked);
    }

    private readonly panelId = `p_${++CallHierarchyPanel.panelSeq}_${Math.random().toString(36).slice(2, 7)}`;
    private readonly session = new HierarchySession();
    private readonly panel: vscode.WebviewPanel;
    private root: SerializedNode;
    private locked = false;
    private ready = false;
    private disposed = false;

    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly follower: CursorFollower,
        rootItem: PreparedItem,
        private sourceColumn: vscode.ViewColumn
    ) {
        this.root = this.registerRoot(rootItem);
        this.panel = vscode.window.createWebviewPanel(
            'callHierarchyWindow',
            '',
            { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')]
            }
        );
        this.updateTitle();
        CallHierarchyPanel.all.add(this);

        this.panel.onDidDispose(() => {
            this.disposed = true;
            CallHierarchyPanel.all.delete(this);
            this.session.dispose();
        });
        this.panel.webview.onDidReceiveMessage(async msg => {
            try {
                await this.handleMessage(msg);
            } catch (e) {
                vscode.window.showErrorMessage('Error: ' + e);
            }
        });
        this.panel.webview.html = getCallHierarchyHtml(
            this.panel.webview,
            context.extensionUri,
            this.root.simpleName
        );
    }

    get visible(): boolean {
        return this.panel.visible;
    }

    reveal() {
        this.panel.reveal(undefined, true);
    }

    showRoot(rootItem: PreparedItem, sourceColumn: vscode.ViewColumn, skipIfSame: boolean) {
        this.sourceColumn = sourceColumn;
        const isSame = symbolKeyOf(rootItem.item) === this.root.symbolKey;
        if (isSame && skipIfSame) {
            return;
        }
        this.setRoot(this.registerRoot(rootItem), !isSame);
    }

    /** 每次都分配新的 id，保证根节点的 seq 最大，retain() 才能清理掉整张旧图。 */
    private registerRoot(prepared: PreparedItem): SerializedNode {
        return serializeCallHierarchyItem(this.session.registerItem(prepared), prepared.item);
    }

    private setRoot(root: SerializedNode, pushHistory: boolean) {
        this.root = root;
        this.updateTitle();
        // 页面尚未就绪时不发送，init 会带上最新的根节点
        if (this.ready) {
            this.post({ command: 'setRoot', root, pushHistory });
        }
    }

    private setLocked(locked: boolean) {
        if (!locked) {
            for (const other of CallHierarchyPanel.all) {
                if (other !== this && !other.locked) {
                    other.applyLocked(true);
                }
            }
        }
        this.applyLocked(locked);
    }

    private applyLocked(locked: boolean) {
        this.locked = locked;
        this.updateTitle();
        this.post({ command: 'lockState', locked });
    }

    private updateTitle() {
        this.panel.title = `${this.locked ? '[锁定] ' : ''}Calls: ${this.root.simpleName}`;
    }

    private post(message: unknown) {
        if (!this.disposed) {
            this.panel.webview.postMessage(message);
        }
    }

    private async handleMessage(msg: any) {
        switch (msg.command) {
            case 'ready': {
                this.ready = true;
                const saved = this.context.globalState.get<Partial<CallHierarchyPrefs>>(PREFS_KEY);
                const prefs: CallHierarchyPrefs = { ...DEFAULT_PREFS, ...(saved || {}) };
                this.post({
                    command: 'init',
                    panelId: this.panelId,
                    root: this.root,
                    locked: this.locked,
                    prefs
                });
                break;
            }

            case 'expand': {
                const { id, direction, requestId } = msg as {
                    id: string;
                    direction: 'incoming' | 'outgoing';
                    requestId?: string;
                };
                const reply = { command: 'expandResult', parentId: id, direction, requestId };
                const entry = this.session.getEntry(id);
                if (!entry) {
                    this.post({ ...reply, children: [], error: '节点信息已失效，请重新打开调用关系图' });
                    break;
                }
                try {
                    const children = await fetchCallChildren(this.session, entry, direction);
                    this.post({ ...reply, children });
                } catch (err) {
                    console.error('[Multi-Windows-Tool] expand error:', err);
                    this.post({
                        ...reply,
                        children: [],
                        error: err instanceof Error ? err.message : String(err)
                    });
                }
                break;
            }

            case 'reroot': {
                const target = this.session.getEntry(msg.id);
                if (target) {
                    this.setRoot(this.registerRoot(target), msg.pushHistory !== false);
                }
                break;
            }

            case 'retain': {
                this.session.retain(msg.rootId, msg.historyIds);
                break;
            }

            case 'setLock': {
                this.setLocked(Boolean(msg.locked));
                if (!msg.locked) {
                    this.follower.resume();
                }
                break;
            }

            case 'savePrefs': {
                if (msg.prefs) {
                    const prev = this.context.globalState.get<Partial<CallHierarchyPrefs>>(PREFS_KEY) || {};
                    await this.context.globalState.update(PREFS_KEY, { ...DEFAULT_PREFS, ...prev, ...msg.prefs });
                }
                break;
            }

            case 'open': {
                await this.follower.navigate(() =>
                    openDocument(
                        msg.uri,
                        msg.sLine,
                        msg.sChar,
                        msg.eLine,
                        msg.eChar,
                        resolveTargetColumn(this.sourceColumn, this.panel.viewColumn)
                    )
                );
                break;
            }

            case 'copyText': {
                if (typeof msg.text === 'string') {
                    await vscode.env.clipboard.writeText(msg.text);
                    vscode.window.setStatusBarMessage(`已复制: ${msg.text}`, 2500);
                }
                break;
            }

            case 'exportSvg': {
                if (typeof msg.svgContent !== 'string') {
                    break;
                }
                const safeName = String(msg.fileName || 'call-graph').replace(/[^a-zA-Z0-9._-]+/g, '_');
                const defaultFolder = vscode.workspace.workspaceFolders?.[0]?.uri;
                const defaultUri = defaultFolder
                    ? vscode.Uri.joinPath(defaultFolder, `${safeName}.svg`)
                    : undefined;
                const saveUri = await vscode.window.showSaveDialog({
                    defaultUri,
                    filters: { 'SVG 矢量图': ['svg'] },
                    saveLabel: '导出关系图'
                });
                if (saveUri) {
                    await vscode.workspace.fs.writeFile(saveUri, Buffer.from(msg.svgContent, 'utf8'));
                    vscode.window.setStatusBarMessage(`关系图已导出至 ${path.basename(saveUri.fsPath)}`, 3500);
                }
                break;
            }
        }
    }
}

const FOLLOW_DELAY_MS = 300;

/** 光标停留在新的符号上时，更新未锁定的调用关系图面板。 */
class CursorFollower implements vscode.Disposable {
    private readonly subscriptions: vscode.Disposable[];
    private timer: ReturnType<typeof setTimeout> | undefined;
    private lookupSeq = 0;
    private navigating = 0;
    /** 最近一次处理过的光标位置；光标仍在同一个单词上时不重复更新 */
    private handledKey: string | undefined;

    constructor() {
        this.subscriptions = [
            vscode.window.onDidChangeTextEditorSelection(e => {
                if (e.textEditor === vscode.window.activeTextEditor) {
                    this.schedule();
                }
            }),
            vscode.window.onDidChangeActiveTextEditor(() => this.schedule())
        ];
    }

    /** 标记当前光标位置已处理，并放弃尚未完成的跟随。 */
    markHandled(editor: vscode.TextEditor) {
        this.cancel();
        this.handledKey = cursorKey(editor);
    }

    /** 面板解锁后，即使光标没有移动也重新跟随。 */
    resume() {
        this.handledKey = undefined;
        this.schedule();
    }

    /** 执行由图中点击触发的跳转，跳转引起的光标变化不应改变图的内容。 */
    async navigate(open: () => Promise<vscode.TextEditor>) {
        this.navigating++;
        try {
            this.markHandled(await open());
        } finally {
            this.navigating--;
        }
    }

    dispose() {
        this.cancel();
        this.subscriptions.forEach(s => s.dispose());
    }

    private cancel() {
        this.lookupSeq++;
        clearTimeout(this.timer);
    }

    private schedule() {
        if (this.navigating > 0 || !CallHierarchyPanel.unlocked?.visible) {
            return;
        }
        this.cancel();
        this.timer = setTimeout(() => {
            this.follow().catch(err => console.warn('[Multi-Windows-Tool] follow cursor failed:', err));
        }, FOLLOW_DELAY_MS);
    }

    private async follow() {
        const editor = vscode.window.activeTextEditor;
        if (!editor || this.navigating > 0 || !CallHierarchyPanel.unlocked?.visible) {
            return;
        }
        if (!vscode.workspace.getConfiguration('multiRef').get<boolean>('followCursor', true)) {
            return;
        }
        const key = cursorKey(editor);
        if (key === this.handledKey) {
            return;
        }
        const wordRange = editor.document.getWordRangeAtPosition(editor.selection.active);
        if (!wordRange) {
            return;
        }
        const seq = ++this.lookupSeq;
        const [rootItem] = await prepareItems(editor.document.uri, wordRange.start);
        // 查询期间光标又移动或面板被锁定时放弃结果，且不记为已处理，以便之后重试
        const target = CallHierarchyPanel.unlocked;
        if (seq !== this.lookupSeq || !target) {
            return;
        }
        this.handledKey = key;
        // 光标不在函数上时保留现有的图
        if (rootItem) {
            target.showRoot(rootItem, editor.viewColumn ?? vscode.ViewColumn.One, true);
        }
    }
}

function cursorKey(editor: vscode.TextEditor): string {
    const position = editor.selection.active;
    const start = editor.document.getWordRangeAtPosition(position)?.start ?? position;
    return `${editor.document.uri.toString()}::${start.line}:${start.character}`;
}

async function handleCallHierarchy(context: vscode.ExtensionContext, follower: CursorFollower) {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
        return;
    }

    const sourceColumn = editor.viewColumn ?? vscode.ViewColumn.One;
    follower.markHandled(editor);

    await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: '正在分析调用关系...' },
        async () => {
            try {
                const [rootItem] = await prepareItems(editor.document.uri, editor.selection.active);
                if (!rootItem) {
                    vscode.window.showInformationMessage('未找到调用层级信息');
                    return;
                }

                const existing = CallHierarchyPanel.unlocked;
                if (existing) {
                    existing.reveal();
                    existing.showRoot(rootItem, sourceColumn, false);
                } else {
                    new CallHierarchyPanel(context, follower, rootItem, sourceColumn);
                }
            } catch (e) {
                vscode.window.showErrorMessage('Error: ' + e);
            }
        }
    );
}

async function fetchCallChildren(
    session: HierarchySession,
    entry: HierarchyEntry,
    direction: 'incoming' | 'outgoing'
): Promise<SerializedNode[]> {
    const queriedEpoch = entry.epoch;
    let children: SerializedNode[] = [];
    let failure: unknown;
    try {
        children = await queryCallChildren(session, entry, direction);
    } catch (err) {
        failure = err;
    }
    if (children.length > 0 || (failure === undefined && !mayBeEvicted(queriedEpoch))) {
        return children;
    }

    // 会话可能已被淘汰，此时的空结果不可信，重新 prepare 后再确认
    return runExclusive(async () => {
        // 排队期间同一节点可能已由另一方向的查询刷新过，直接使用新会话
        if (entry.epoch === queriedEpoch || mayBeEvicted(entry.epoch)) {
            const fresh = await reprepareItem(entry.item);
            if (!fresh) {
                if (failure !== undefined) {
                    throw failure;
                }
                return children;
            }
            entry.item = fresh.item;
            entry.epoch = fresh.epoch;
        }
        return queryCallChildren(session, entry, direction);
    });
}

// VS Code 只保留最近 10 个由 prepareCallHierarchy 创建的会话，被淘汰后查询会返回空或抛错。
// 用计数估算会话之后又创建了多少个；阈值小于 10，为并发和其他扩展创建的会话留余量。
const EVICTION_RISK_EPOCHS = 6;
let prepareEpoch = 0;

function mayBeEvicted(epoch: number): boolean {
    return prepareEpoch - epoch >= EVICTION_RISK_EPOCHS;
}

async function prepareItems(uri: vscode.Uri, position: vscode.Position): Promise<PreparedItem[]> {
    const result = await vscode.commands.executeCommand<vscode.CallHierarchyItem[] | vscode.CallHierarchyItem>(
        'vscode.prepareCallHierarchy',
        uri,
        position
    );
    const items = Array.isArray(result) ? result : result ? [result] : [];
    if (items.length === 0) {
        return []; // 没有结果时 VS Code 不会创建会话
    }
    const epoch = ++prepareEpoch;
    return items.map(item => ({ item, epoch }));
}

// 重新 prepare 会占用会话名额，并发执行会互相淘汰，所以串行处理
let reprepareQueue: Promise<unknown> = Promise.resolve();

function runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const result = reprepareQueue.then(task);
    reprepareQueue = result.catch(() => undefined);
    return result;
}

/** 按原位置重新获取节点；返回 undefined 表示该位置不支持重新获取，源码已变动则抛错。 */
async function reprepareItem(item: vscode.CallHierarchyItem): Promise<PreparedItem | undefined> {
    // 先打开文件：文件已删除时 prepare 自身也会抛出难以理解的底层错误
    let doc: vscode.TextDocument;
    try {
        doc = await vscode.workspace.openTextDocument(item.uri);
    } catch {
        throw new Error('源文件无法打开，可能已被删除或移动');
    }

    const position = item.selectionRange.start;
    const candidates = await prepareItems(item.uri, position);
    const name = lastNameSegment(item.name);
    const match =
        candidates.find(c => symbolKeyOf(c.item) === symbolKeyOf(item)) ??
        candidates.find(c => c.item.name === item.name) ??
        candidates.find(c => lastNameSegment(c.item.name) === name);
    if (match) {
        return match;
    }

    // 只对普通标识符判断源码是否变动；文件级调用者、匿名函数等的名字本来就不在源码中
    const isFileLevel = item.kind === vscode.SymbolKind.File || item.kind === vscode.SymbolKind.Module;
    if (!isFileLevel && /^[\p{L}\p{N}_$]+$/u.test(name)) {
        if (position.line >= doc.lineCount || !doc.lineAt(position.line).text.includes(name)) {
            throw new Error('源码已变动，请重新打开调用关系图');
        }
    }
    return undefined;
}

function lastNameSegment(name: string): string {
    return (extractSimpleName(name).split(/::|\./).pop() || name).trim();
}

async function queryCallChildren(
    session: HierarchySession,
    entry: HierarchyEntry,
    direction: 'incoming' | 'outgoing'
): Promise<SerializedNode[]> {
    // 子节点与父节点属于同一个 VS Code 会话，沿用父节点的 epoch
    const { item: parentItem, epoch } = entry;
    if (direction === 'incoming') {
        const calls =
            (await vscode.commands.executeCommand<vscode.CallHierarchyIncomingCall[]>(
                'vscode.provideIncomingCalls',
                parentItem
            )) || [];

        return calls.map(call => {
            const childId = session.registerItem({ item: call.from, epoch });
            const sortedRanges = [...call.fromRanges].sort((a, b) =>
                a.start.line !== b.start.line ? a.start.line - b.start.line : a.start.character - b.start.character
            );
            const callSites: SerializedCallSite[] = sortedRanges.map(r => ({
                line: r.start.line + 1,
                ...serializeLocation(call.from.uri, r)
            }));
            return serializeCallHierarchyItem(childId, call.from, callSites);
        });
    } else {
        const calls =
            (await vscode.commands.executeCommand<vscode.CallHierarchyOutgoingCall[]>(
                'vscode.provideOutgoingCalls',
                parentItem
            )) || [];

        return calls.map(call => {
            const childId = session.registerItem({ item: call.to, epoch });
            const sortedRanges = [...call.fromRanges].sort((a, b) =>
                a.start.line !== b.start.line ? a.start.line - b.start.line : a.start.character - b.start.character
            );
            // Outgoing call sites are located inside the caller (parentItem)
            const callSites: SerializedCallSite[] = sortedRanges.map(r => ({
                line: r.start.line + 1,
                ...serializeLocation(parentItem.uri, r)
            }));
            return serializeCallHierarchyItem(childId, call.to, callSites);
        });
    }
}

// =============================================================
//  HTML 模板构造
// =============================================================
function getCallHierarchyHtml(webview: vscode.Webview, extensionUri: vscode.Uri, rootName: string): string {
    const codiconCssUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'codicon.css'));
    const webviewCssUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'webview.css'));
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'callHierarchy.js'));

    const csp = [
        `default-src 'none'`,
        `style-src ${webview.cspSource} 'unsafe-inline'`,
        `script-src ${webview.cspSource}`,
        `font-src ${webview.cspSource}`,
        `img-src ${webview.cspSource} data:`
    ].join('; ');

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="Content-Security-Policy" content="${csp}">
    <link href="${codiconCssUri}" rel="stylesheet" />
    <link href="${webviewCssUri}" rel="stylesheet" />
    <title>Calls: ${escapeHtml(rootName)}</title>
</head>
<body class="app-call-hierarchy">
    <header class="toolbar">
        <div class="toolbar-left">
            <button class="icon-btn" id="btn-back" title="返回上一个根节点" disabled>
                <span class="codicon codicon-arrow-left"></span>
            </button>
            <button class="icon-btn" id="btn-lock" aria-pressed="false">
                <span class="codicon codicon-unlock"></span>
            </button>
            <div class="title-wrap">
                <span class="codicon codicon-symbol-method title-icon" id="root-title-icon"></span>
                <span class="title-text" id="toolbar-title" title="${escapeHtml(rootName)}">${escapeHtml(rootName)}</span>
                <span class="title-sub" id="toolbar-subtitle"></span>
            </div>
        </div>

        <div class="toolbar-right">
            <div class="search-box" id="search-box">
                <span class="codicon codicon-search search-icon"></span>
                <input type="text" id="search-input" placeholder="过滤/定位节点..." autocomplete="off" />
                <span class="search-count" id="search-count"></span>
                <button class="search-clear" id="search-clear" title="清除搜索">
                    <span class="codicon codicon-close"></span>
                </button>
            </div>

            <div class="segmented" role="group" aria-label="调用方向">
                <button class="seg-btn" id="dir-incoming" data-dir="incoming" title="仅显示被谁调用 (Incoming Calls)">
                    <span class="codicon codicon-call-incoming"></span>
                    <span class="seg-label">被调用</span>
                </button>
                <button class="seg-btn" id="dir-outgoing" data-dir="outgoing" title="仅显示调用了谁 (Outgoing Calls)">
                    <span class="codicon codicon-call-outgoing"></span>
                    <span class="seg-label">调用了</span>
                </button>
                <button class="seg-btn" id="dir-both" data-dir="both" title="双向关系图：左侧显示调用者，右侧显示被调用者">
                    <span class="codicon codicon-arrow-both"></span>
                    <span class="seg-label">双向</span>
                </button>
            </div>

            <div class="toolbar-divider"></div>

            <div class="graph-only-tools" id="graph-tools">
                <button class="icon-btn" id="btn-orientation" title="切换横向 / 纵向布局">
                    <span class="codicon codicon-split-horizontal"></span>
                </button>
                <button class="icon-btn" id="btn-edge-style" title="切换正交折线 / 平滑曲线">
                    <span class="codicon codicon-type-hierarchy"></span>
                </button>
                <button class="icon-btn" id="btn-toggle-file" title="显示/隐藏所属文件名">
                    <span class="codicon codicon-file-code"></span>
                </button>
                <button class="icon-btn" id="btn-export-svg" title="导出为 SVG 矢量图">
                    <span class="codicon codicon-export"></span>
                </button>
                <div class="toolbar-divider"></div>
            </div>

            <div class="segmented" role="group" aria-label="视图模式">
                <button class="seg-btn" id="btn-view-graph" data-view="graph" title="关系图模式 (Source Insight 风格)">
                    <span class="codicon codicon-graph"></span>
                </button>
                <button class="seg-btn" id="btn-view-tree" data-view="tree" title="树形列表模式">
                    <span class="codicon codicon-list-tree"></span>
                </button>
            </div>
        </div>
    </header>

    <main class="view-container">
        <div id="graph-view" class="graph-viewport">
            <div id="graph-world" class="graph-world">
                <svg id="edges-svg" class="edges-svg" xmlns="http://www.w3.org/2000/svg"></svg>
                <div id="nodes-layer" class="nodes-layer"></div>
            </div>

            <div class="graph-scrollbar scrollbar-x hidden" id="scrollbar-x"><div class="scrollbar-thumb"></div></div>
            <div class="graph-scrollbar scrollbar-y hidden" id="scrollbar-y"><div class="scrollbar-thumb"></div></div>

            <div class="graph-hud hud-bottom-left" id="graph-status">
                <span class="legend-item legend-caller"><i class="legend-dot"></i>被调用</span>
                <span class="legend-item legend-callee"><i class="legend-dot"></i>调用了</span>
                <span class="hud-sep"></span>
                <span class="status-count" id="status-node-count">1 个节点</span>
                <button class="restore-hidden-btn hidden" id="btn-restore-hidden" title="恢复所有已隐藏的节点">
                    <span class="codicon codicon-eye"></span>
                    <span id="hidden-count-text">恢复隐藏</span>
                </button>
            </div>

            <div class="graph-hud hud-bottom-right">
                <button class="hud-btn" id="btn-zoom-out" title="缩小 (- 或 Ctrl+滚轮)">
                    <span class="codicon codicon-zoom-out"></span>
                </button>
                <button class="hud-btn hud-zoom-label" id="btn-zoom-reset" title="重置为 100%">100%</button>
                <button class="hud-btn" id="btn-zoom-in" title="放大 (+ 或 Ctrl+滚轮)">
                    <span class="codicon codicon-zoom-in"></span>
                </button>
                <span class="hud-sep"></span>
                <button class="hud-btn" id="btn-center-root" title="定位到根节点">
                    <span class="codicon codicon-target"></span>
                </button>
                <button class="hud-btn" id="btn-fit-view" title="缩放以适应全部节点">
                    <span class="codicon codicon-screen-full"></span>
                </button>
            </div>
        </div>

        <div id="tree-view" class="tree-viewport hidden">
            <div id="tree-root"></div>
        </div>
    </main>

    <div id="context-menu" class="context-menu hidden" role="menu"></div>

    <script src="${scriptUri}"></script>
</body>
</html>`;
}

function getReferencesHtml(
    webview: vscode.Webview,
    extensionUri: vscode.Uri,
    title: string,
    totalCount: number,
    fileGroups: Array<{
        filePath: string;
        iconClass: string;
        items: Array<{
            line: number;
            text: string;
            uri: string;
            range: vscode.Range;
        }>;
    }>
): string {
    const codiconCssUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'codicon.css'));
    const webviewCssUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'webview.css'));
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'references.js'));

    const csp = [
        `default-src 'none'`,
        `style-src ${webview.cspSource} 'unsafe-inline'`,
        `script-src ${webview.cspSource}`,
        `font-src ${webview.cspSource}`
    ].join('; ');

    const listHtml = fileGroups
        .map(
            file => `
            <div class="file-group expanded">
                <div class="file-header" title="${escapeHtml(file.filePath)}">
                    <div class="icon-box"><span class="codicon codicon-chevron-right toggle-icon"></span></div>
                    <div class="icon-box"><span class="codicon ${file.iconClass}"></span></div>
                    <div class="text-group">
                        <span class="name">${escapeHtml(file.filePath)}</span>
                        <span class="detail">(${file.items.length})</span>
                    </div>
                </div>
                <div class="children">
                    ${file.items
                        .map(
                            r => `
                        <div class="ref-item"
                             title="${escapeHtml(r.text)}"
                             data-uri="${escapeHtml(r.uri)}"
                             data-sline="${r.range.start.line}"
                             data-schar="${r.range.start.character}"
                             data-eline="${r.range.end.line}"
                             data-echar="${r.range.end.character}">
                            <span class="line-num">${r.line + 1}:</span>
                            <span class="code-text">${escapeHtml(r.text)}</span>
                        </div>`
                        )
                        .join('')}
                </div>
            </div>`
        )
        .join('');

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="Content-Security-Policy" content="${csp}">
    <link href="${codiconCssUri}" rel="stylesheet" />
    <link href="${webviewCssUri}" rel="stylesheet" />
    <title>${escapeHtml(title)}</title>
</head>
<body class="app-references">
    <header class="toolbar">
        <div class="toolbar-left">
            <span class="codicon codicon-references title-icon"></span>
            <span class="title-text" title="${escapeHtml(title)}">${escapeHtml(title)}</span>
            <span class="title-sub">${fileGroups.length} 个文件 · ${totalCount} 处引用</span>
        </div>
        <div class="toolbar-right">
            <button class="icon-btn" id="btn-expand-all" title="全部展开">
                <span class="codicon codicon-expand-all"></span>
            </button>
            <button class="icon-btn" id="btn-collapse-all" title="全部折叠">
                <span class="codicon codicon-collapse-all"></span>
            </button>
        </div>
    </header>
    <main class="view-container">
        <div class="ref-list">${listHtml}</div>
    </main>
    <script src="${scriptUri}"></script>
</body>
</html>`;
}

// =============================================================
//  辅助函数
// =============================================================
function serializeCallHierarchyItem(
    id: string,
    item: vscode.CallHierarchyItem,
    callSites?: SerializedCallSite[]
): SerializedNode {
    const relPath = vscode.workspace.asRelativePath(item.uri);
    const fileName = path.basename(item.uri.fsPath || relPath);
    const defLocation = serializeLocation(item.uri, item.selectionRange);
    const symbolKey = symbolKeyOf(item);

    return {
        id,
        symbolKey,
        name: item.name,
        simpleName: extractSimpleName(item.name),
        kindIcon: mapSymbolKindToCodicon(item.kind),
        detail: relPath,
        fileName,
        defLocation,
        callSites
    };
}

function symbolKeyOf(item: vscode.CallHierarchyItem): string {
    const start = item.selectionRange.start;
    return `${item.uri.toString()}::${start.line}:${start.character}::${item.name}`;
}

function serializeLocation(uri: vscode.Uri, range: vscode.Range): SerializedLocation {
    return {
        uri: uri.toString(),
        sLine: range.start.line,
        sChar: range.start.character,
        eLine: range.end.line,
        eChar: range.end.character
    };
}

/** 去掉参数列表，但保留 operator() 以及 (anonymous namespace)::、(*T). 这类属于名字的括号。 */
function extractSimpleName(fullName: string): string {
    let open = fullName.indexOf('(');
    while (open >= 0) {
        let depth = 0;
        let close = open;
        for (; close < fullName.length; close++) {
            if (fullName[close] === '(') {
                depth++;
            } else if (fullName[close] === ')' && --depth === 0) {
                break;
            }
        }
        const isCallOperator = /\boperator\s*$/.test(fullName.slice(0, open));
        const isQualifier = /^(::|\.)/.test(fullName.slice(close + 1));
        if (!isCallOperator && !isQualifier) {
            break;
        }
        open = fullName.indexOf('(', close + 1);
    }
    const trimmed = open > 0 ? fullName.slice(0, open).trim() : fullName.trim();
    return trimmed || fullName;
}

function mapSymbolKindToCodicon(kind: vscode.SymbolKind): string {
    switch (kind) {
        case vscode.SymbolKind.Class:
            return 'codicon-symbol-class';
        case vscode.SymbolKind.Struct:
            return 'codicon-symbol-struct';
        case vscode.SymbolKind.Interface:
            return 'codicon-symbol-interface';
        case vscode.SymbolKind.Constructor:
            return 'codicon-symbol-constructor';
        case vscode.SymbolKind.Property:
            return 'codicon-symbol-property';
        case vscode.SymbolKind.Field:
            return 'codicon-symbol-field';
        case vscode.SymbolKind.Variable:
            return 'codicon-symbol-variable';
        case vscode.SymbolKind.Constant:
            return 'codicon-symbol-constant';
        case vscode.SymbolKind.Enum:
            return 'codicon-symbol-enum';
        case vscode.SymbolKind.EnumMember:
            return 'codicon-symbol-enum-member';
        case vscode.SymbolKind.Namespace:
        case vscode.SymbolKind.Module:
        case vscode.SymbolKind.Package:
            return 'codicon-symbol-namespace';
        case vscode.SymbolKind.File:
            return 'codicon-file-code';
        default:
            return 'codicon-symbol-method';
    }
}

async function processRefLocations(locations: vscode.Location[]) {
    const groups = new Map<string, { uri: vscode.Uri; items: vscode.Location[] }>();
    for (const loc of locations) {
        const k = loc.uri.toString();
        if (!groups.has(k)) {
            groups.set(k, { uri: loc.uri, items: [] });
        }
        groups.get(k)!.items.push(loc);
    }

    const res = [];
    for (const g of groups.values()) {
        let doc: vscode.TextDocument | undefined;
        try {
            doc = await vscode.workspace.openTextDocument(g.uri);
        } catch (err) {
            // 单个文件打不开（已删除、二进制等）不影响其余结果
            console.warn('[Multi-Windows-Tool] cannot open', g.uri.toString(), err);
        }
        const ext = path.extname(g.uri.fsPath).toLowerCase();
        let iconClass = 'codicon-file';
        if (['.c', '.cpp', '.cxx', '.cc', '.m', '.mm', '.ts', '.js', '.rs', '.go', '.java', '.py'].includes(ext)) {
            iconClass = 'codicon-file-code';
        } else if (['.h', '.hpp', '.hxx'].includes(ext)) {
            iconClass = 'codicon-file-text';
        }

        res.push({
            filePath: vscode.workspace.asRelativePath(g.uri),
            iconClass,
            items: g.items.map(loc => ({
                line: loc.range.start.line,
                text:
                    doc && loc.range.start.line < doc.lineCount
                        ? doc.lineAt(loc.range.start.line).text.trim()
                        : '(无法读取该行内容)',
                uri: loc.uri.toString(),
                range: loc.range
            }))
        });
    }
    return res;
}

function resolveTargetColumn(
    sourceColumn: vscode.ViewColumn,
    panelColumn: vscode.ViewColumn | undefined
): vscode.ViewColumn {
    if (panelColumn !== undefined && sourceColumn === panelColumn) {
        return panelColumn === vscode.ViewColumn.One ? vscode.ViewColumn.Two : vscode.ViewColumn.One;
    }
    return sourceColumn;
}

async function openDocument(
    uriStr: string,
    sLine: number,
    sChar: number,
    eLine: number,
    eChar: number,
    viewColumn: vscode.ViewColumn
): Promise<vscode.TextEditor> {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(uriStr));
    return vscode.window.showTextDocument(doc, {
        selection: new vscode.Range(sLine, sChar, eLine, eChar),
        viewColumn,
        preserveFocus: false
    });
}

function escapeHtml(text: string): string {
    return text.replace(/[&<>"']/g, m =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[m] || m)
    );
}
