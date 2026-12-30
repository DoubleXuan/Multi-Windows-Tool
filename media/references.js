(function () {
    const vscode = acquireVsCodeApi();

    document.addEventListener('click', (e) => {
        const header = e.target.closest('.file-header');
        if (header) {
            header.parentElement.classList.toggle('expanded');
            return;
        }

        const refItem = e.target.closest('.ref-item');
        if (refItem) {
            vscode.postMessage({
                command: 'open',
                uri: refItem.dataset.uri,
                sLine: Number(refItem.dataset.sline),
                sChar: Number(refItem.dataset.schar),
                eLine: Number(refItem.dataset.eline),
                eChar: Number(refItem.dataset.echar)
            });
        }
    });

    const expandAllBtn = document.getElementById('btn-expand-all');
    if (expandAllBtn) {
        expandAllBtn.addEventListener('click', () => {
            document.querySelectorAll('.file-group').forEach(el => el.classList.add('expanded'));
        });
    }

    const collapseAllBtn = document.getElementById('btn-collapse-all');
    if (collapseAllBtn) {
        collapseAllBtn.addEventListener('click', () => {
            document.querySelectorAll('.file-group').forEach(el => el.classList.remove('expanded'));
        });
    }
})();
