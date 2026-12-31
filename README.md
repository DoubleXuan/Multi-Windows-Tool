**Project**

- **Name**: `Multi-Windows-Tool`
- **Description**: 在独立窗口中显示引用查找和 Source Insight 风格的调用关系图与树形视图。
- **Version**: `1.2.1`
- **Publisher**: `DoubleX`
- **Repository**: https://github.com/DoubleXuan/multi-windows-tool

**Features**

- **引用查找（独立窗口）**: 在旁侧打开独立 Webview 窗口，按文件分组显示所有引用，支持全部展开/折叠与一键跳转回原编辑区。
- **Source Insight 风格调用关系图（独立窗口）**:
  - **自研 HTML 卡片 + SVG 矢量连线引擎**: 零重型图库依赖，文字锐利，原生适配 VS Code 深色/浅色主题。
  - **列对齐 Tidy Tree 确定性布局**: 根节点在最左列并居中于其所有子节点，整图从左上角开始向右逐层展开，节点按层级严格对齐、绝不重叠；展开/收起节点时自动锁定锚点，画面不乱跳。
  - **三种调用方向一键切换**: 支持 **被调用 (Callers)**、**调用了 (Callees)** 及 **双向全景 (Callers ← 当前函数 → Callees)**。 默认显示被调用，并记住上次的选择。
  - **精准交互体验**:
    - 节点边缘独立 `[+]` / `[-]` 展开收起按钮，叶子节点自动识别隐藏按钮。
    - 多次调用行号展示为独立可点击标签 (`L42`, `L108`...)，点击精准跳转到对应调用行。
    - 悬停或选中节点自动高亮其到根节点的完整调用链，淡化无关分支。
    - 自动检测递归/循环调用并标注 `↺ 递归`，点击定位到祖先节点。
    - 节点右键菜单支持：跳转到定义/调用点、设为新根节点 (Re-root + 返回历史)、展开下 2 层、收起子树、隐藏/屏蔽噪声函数、复制函数名。
  - **灵活视图操控**: 支持横向/纵向布局切换、正交折线/平滑曲线切换、文件名显隐切换、图内快速搜索定位 (`Cmd/Ctrl + F`)、以鼠标为中心的缩放平移，以及一键导出 SVG 矢量图。
- **单面板复用与跟随光标**: 新查询复用同一个面板；光标停在其他函数上时图自动更新（可用设置 `multiRef.followCursor` 关闭）。
- **锁定面板**: 点击工具栏的锁图标后内容保持不变，新查询会打开新面板，便于对比。同一时刻只有一个面板处于未锁定状态。
- **树形视图同步**: 工具栏可随时切换关系图与树形列表模式，两边共享展开与选中状态。

**Commands**

- **`multiRef.find`**: 查找引用并在侧边独立窗口显示（标题: `查找所有引用 (独立窗口)`）。
- **`multiRef.callHierarchy`**: 显示调用层级并在侧边独立窗口显示（标题: `显示调用层级结构 (独立窗口)`）。

**Quick Start**

- **安装依赖**:
```
npm install
```
- **编译 TypeScript**:
```
npm run compile
```
- **开发调试**: 在 VS Code 中按 `F5` 启动 Extension Development Host 进行调试。
- **热编译**:
```
npm run watch
```

**How To Use**

- **打开调用关系图**: 在函数/方法符号上右键选择 `显示调用层级结构 (独立窗口)`，或通过命令面板运行 `Show Call Hierarchy (New Window)`。
- **图中交互**:
  - **单击节点主体**: 跳转到对应调用点（Callers）或函数定义（根节点 / Callees）。
  - **单击节点内行号标签 (`Lxx`)**: 精准跳转到该行调用位置。
  - **单击节点边缘 `[+]` / `[-]` 按钮**（或双击节点）: 展开/收起下一层。
  - **右键节点**: 设为新根节点、展开下 2 层、跳转到定义、隐藏/屏蔽函数或复制名称。
  - **画布操控**: 滚轮上下滚动，`Shift+滚轮` 左右滚动，`Ctrl/Cmd+滚轮` 缩放，也可拖动滑动条或拖拽空白处平移，快捷键 `Cmd/Ctrl + F` 搜索节点，`+` / `-` / `0` 缩放与重置。

**Files of Interest**

- **`package.json`**: 扩展元数据、命令与菜单项定义。
- **`src/extension.ts`**: 扩展主逻辑，负责 VS Code LSP Call Hierarchy（Incoming/Outgoing）与 References 查询、Webview 通信、偏好持久化与 SVG 导出。
- **`media/callHierarchy.js`**: 自研 Source Insight 风格关系图布局引擎、SVG 连线渲染、树形视图同步与交互控制。
- **`media/webview.css`**: 适配 VS Code 深/浅主题的卡片、连线、工具栏与浮动控制样式。
- **`media/references.js`**: 引用查找独立窗口的交互脚本。
- **`media/codicon.css` / `media/codicon.ttf`**: VS Code Codicon 图标字体资源。

**License**

- **License**: 请参见仓库根目录的 `LICENSE.md`。
