/**
 * DreamWeave front door: the game-files panel (choose / downloading / ready), shared by the Start screen's files card
 * and the signed-in "Game files" screen. The DOM per state is built when the state's kind changes; `update` patches it.
 */
import { canRememberFolder } from '../files/folderRoute.js';
import type { StartGuide } from '../guides/startGuide.js';
import { START_COPY as C, TODO_COPY, fill, fmtEta, fmtMb } from './copy.js';
import type { FilesFlow } from './filesFlow.js';
import { ICONS, button, checkbox, h, message, progressBar } from './kit.js';
import type { FileRole, FileRowState, FilesState } from './state.js';

const ROW_LABEL: Record<FileRole, string> = { local: C.rowLanguage, cell: C.rowWorld, portal: C.rowArt };
const ROW_TEXT: Record<FileRowState, string> = { done: C.rowDone, downloading: C.rowDownloading, waiting: C.rowWaiting, problem: '' };

export interface FilesPanel { el: HTMLElement; update(f: FilesState): void; dispose(): void }

/** `startGuide` (the Start screen only): the video shown beside a download's progress. */
export function createFilesPanel(doc: Document, files: FilesFlow, startGuide?: () => StartGuide): FilesPanel {
  const filesHost = h(doc, 'div', 'dwfd-files');
  let filesKind: FilesState['kind'] | null = null;
  let patchFiles: (f: FilesState) => void = () => undefined;
  let guide: StartGuide | null = null;
  /** A mirror download is on screen: the block's own state. Otherwise it only stays for a video that is playing. */
  let downloadingMega = false;
  const dropGuide = (): void => { guide?.dispose(); guide?.el.remove(); guide = null; };
  /** Put a state's DOM up. A started video that is being kept stays exactly where it is (moving it would stop it): what
   *  is around it goes, and the new state follows it. */
  const mount = (wrap: HTMLElement): void => {
    const old = filesHost.firstElementChild as HTMLElement | null;
    if (!guide || !old?.contains(guide.el)) { filesHost.replaceChildren(wrap); return; }
    for (const child of [...old.childNodes]) if (child !== guide.el) child.remove();
    old.append(...wrap.childNodes);
    old.style.gap = wrap.style.gap;
  };

  function buildChoose(): (f: FilesState) => void {
    const wrap = h(doc, 'div', 'dwfd-stack');
    wrap.style.gap = '14px';
    const dl = h(doc, 'div', 'dwfd-option');
    dl.dataset.primary = '1';
    const consent = checkbox(doc, C.consent, { topAligned: true, onChange: (c) => files.setConsent(c) });
    consent.label.style.marginBottom = '14px';
    const start = button(doc, C.startDownload, { disabled: true, onClick: () => { void files.startDownload(); } });
    const err = h(doc, 'div');
    dl.append(
      h(doc, 'div', 'dwfd-option-head', h(doc, 'h3', '', C.downloadHeading), h(doc, 'span', 'dwfd-badge', C.recommended)),
      h(doc, 'p', '', C.downloadText));
    // A browser with a directory picker saves the download into a folder (files/folderRoute.ts); the browser download
    // stays one click away. The flow (filesFlow.ts) opens the picker; this only asks whether there is one.
    const toFolder = files.savesToFolder();
    const browserDl = button(doc, C.browserDownloadButton, { kind: 'ghost', disabled: true, onClick: () => { void files.startBrowserDownload(); } });
    if (toFolder) dl.append(h(doc, 'p', 'dwfd-download-folder-text', C.downloadFolderText));
    // After mega stopped working with no switch (FilesState.archiveOffer): the same download, from archive.org only.
    const archiveBtn = button(doc, C.archiveRetryButton, { kind: 'ghost', disabled: true, onClick: () => { void files.startDownload('archive'); } });
    archiveBtn.hidden = true;
    dl.append(consent.label, toFolder ? h(doc, 'div', 'dwfd-own-actions', start, browserDl, archiveBtn) : start);
    if (!toFolder) dl.append(archiveBtn);
    // A download into a folder that stopped for a folder reason: its line, and for a folder that already has game
    // files, "Use these files" (read them in place) or "Choose a different folder" (pick again, then download).
    const dlNotice = h(doc, 'div', 'dwfd-download-notice');
    const useFiles = button(doc, C.useTheseFilesButton, { kind: 'secondary', onClick: () => { void files.useDownloadFolderFiles(); } });
    const otherDl = button(doc, C.otherFolderButton, { kind: 'ghost', onClick: () => { void files.startDownload(); } });
    const dlActions = h(doc, 'div', 'dwfd-own-actions', useFiles, otherDl);
    dl.append(dlNotice);
    const own = h(doc, 'div', 'dwfd-option');
    const input = h(doc, 'input');
    input.type = 'file'; input.multiple = true; input.accept = '.dat'; input.style.display = 'none';
    input.addEventListener('change', () => { const f = [...(input.files ?? [])]; input.value = ''; if (f.length) void files.startLocal(f); });
    // The folder input: where the browser has no directory picker. Only the three named files are used from its list.
    const folderInput = h(doc, 'input');
    folderInput.type = 'file'; folderInput.style.display = 'none';
    folderInput.setAttribute('webkitdirectory', '');
    folderInput.addEventListener('change', () => { const f = [...(folderInput.files ?? [])]; folderInput.value = ''; void files.folderListed(f); });
    const folder = button(doc, C.chooseFolderButton, { kind: 'secondary', onClick: () => { void files.chooseFolder(() => folderInput.click()); } });
    const choose = button(doc, C.copyFilesButton, { kind: 'ghost', onClick: () => { void files.chooseFiles(() => input.click()); } });
    const scanning = h(doc, 'p', 'dwfd-scanning', TODO_COPY.folderScanning);
    scanning.setAttribute('role', 'status');
    scanning.hidden = true;
    const ownActions = h(doc, 'div', 'dwfd-own-actions', folder, choose);
    // A bound folder that is not in use (files/folderRoute.ts): reconnect, or why its files could not be used.
    const allow = button(doc, C.allowButton, { onClick: () => files.allowAccess() });
    const other = button(doc, C.otherFolderButton, { kind: 'ghost', onClick: () => { void files.chooseFolder(() => folderInput.click()); } });
    const reconnect = h(doc, 'div', 'dwfd-reconnect');
    const reconnectText = h(doc, 'p', '');
    reconnect.append(h(doc, 'h3', '', C.reconnectTitle), reconnectText, h(doc, 'div', 'dwfd-own-actions', allow, other));
    reconnect.hidden = true;
    const problem = h(doc, 'div', 'dwfd-folder-problem');
    own.append(h(doc, 'h3', '', C.ownHeading), h(doc, 'p', '', canRememberFolder(doc.defaultView ?? globalThis) ? C.ownText : C.ownTextNoMemory), input, folderInput, ownActions, scanning);
    wrap.append(reconnect, problem, dl, own, err);
    mount(wrap);
    return (f) => {
      if (f.kind !== 'choose') return;
      if (consent.input.checked !== f.consent) consent.input.checked = f.consent;
      start.disabled = browserDl.disabled = otherDl.disabled = archiveBtn.disabled = !f.consent;
      archiveBtn.hidden = !f.archiveOffer;
      dlNotice.replaceChildren(...(f.download && f.error ? [message(doc, 'error', f.error), ...(f.download.useFiles ? [dlActions] : [])] : []));
      folder.disabled = choose.disabled = !!f.scanning;
      reconnect.hidden = f.folder?.phase !== 'reconnect';
      if (f.folder?.phase === 'reconnect') { reconnectText.textContent = fill(C.reconnectText, { name: f.folder.folderName }); allow.disabled = !!f.folder.busy; }
      problem.replaceChildren(...(f.folder?.phase === 'problem' ? [message(doc, 'error', f.folder.text)] : []));
      scanning.hidden = !f.scanning;
      err.replaceChildren(...(f.error && !f.download ? [message(doc, 'error', f.error)] : []));
    };
  }

  function buildDownloading(): (f: FilesState) => void {
    const wrap = h(doc, 'div', 'dwfd-stack');
    wrap.style.gap = '16px';
    const pct = h(doc, 'span', 'dwfd-pct');
    const detail = h(doc, 'span', 'dwfd-progress-detail');
    const bar = progressBar(doc, 0, C.filesProgressLabel);
    const barFill = bar.firstElementChild as HTMLElement;
    const list = h(doc, 'ul', 'dwfd-rows');
    const cancel = button(doc, C.cancelDownload, { kind: 'ghost', onClick: () => { void files.cancel(); } });
    const restart = button(doc, C.restartDownload, { kind: 'secondary', onClick: () => { void files.restartDownload(); } });
    const stalledNote = h(doc, 'div');
    const keepGoing = message(doc, 'info', C.keepGoing);
    // Which mirror the bytes come from, why it changed, and the button to change it by hand (filesFlow.switchMirror).
    const sourceLine = h(doc, 'p', 'dwfd-source-line');
    sourceLine.setAttribute('role', 'status');
    const fellNote = h(doc, 'div');
    const switchBtn = button(doc, C.switchToArchive, { kind: 'ghost', onClick: () => { void files.switchMirror(); } });
    const actions = h(doc, 'div', 'dwfd-own-actions', restart, switchBtn, cancel);
    wrap.append(h(doc, 'div', 'dwfd-progress-top', pct, detail), bar, sourceLine, list, fellNote, keepGoing, stalledNote, actions);
    mount(wrap);
    return (f) => {
      if (f.kind !== 'downloading') return;
      pct.textContent = `${f.pct}%`;
      const speed = f.rateBps !== undefined && f.rateBps > 0 ? ` · ${fill(C.downloadSpeed, { n: (f.rateBps / (1024 * 1024)).toFixed(1) })}` : '';
      const eta = f.etaSeconds === null ? '' : ` · ${fmtEta(f.etaSeconds)}`;
      detail.textContent = f.bytesTotal > 0 ? `${fmtMb(f.bytesDone)} of ${fmtMb(f.bytesTotal)} MB${speed}${eta}` : '';
      const stalled = !!f.stalled && !f.stopping;
      const minutes = Math.max(1, Math.floor((f.idleSeconds ?? 0) / 60));
      stalledNote.replaceChildren(...(stalled ? [message(doc, 'error', fill(C.downloadStalled, { time: `${minutes} min` }))] : []));
      keepGoing.hidden = !!f.stalled;
      // Only a download has mirrors; a copy of the player's own files shows neither the line nor the button.
      const fromMega = f.source === 'mega';
      // A download only, whatever the mirror: never a copy or a move of the player's own files.
      if (fromMega && startGuide && !guide) {
        guide = startGuide();
        // A video that ends after the download has: the block goes then.
        guide.onEnded = () => {
          if (downloadingMega) return;
          const held = !!guide?.el.contains(doc.activeElement);
          dropGuide();
          if (held) filesHost.querySelector<HTMLElement>('button:not([disabled]):not([hidden])')?.focus();
        };
        wrap.insertBefore(guide.el, sourceLine);
      }
      else if (!fromMega && !guide?.holding()) dropGuide();
      downloadingMega = fromMega;
      const onArchive = f.mirror === 'archive';
      sourceLine.hidden = !fromMega;
      const sourceText = f.probing ? C.probingArchive : onArchive ? C.sourceArchive : C.sourceMega;
      // A live region: identical text is not written again, so a screen reader is not told the same thing four times a second.
      if (sourceLine.textContent !== sourceText) sourceLine.textContent = sourceText;
      fellNote.replaceChildren(...(fromMega && f.fellBack === 'fault' ? [message(doc, 'info', C.switchedToArchive)] : []));
      switchBtn.hidden = !fromMega;
      switchBtn.textContent = onArchive ? C.switchToMega : C.switchToArchive;
      switchBtn.disabled = !!f.stopping;
      restart.hidden = !stalled;
      cancel.textContent = f.stopping ? C.stoppingDownload : C.cancelDownload;
      cancel.disabled = !!f.stopping;
      bar.setAttribute('aria-valuenow', String(f.pct));
      barFill.style.width = `${f.pct}%`;
      list.replaceChildren(...f.rows.map((r) => {
        const icon = r.state === 'done' ? ICONS.check(doc) : r.state === 'downloading' ? ICONS.spinner(doc) : r.state === 'problem' ? ICONS.warn(doc) : ICONS.pending(doc);
        return h(doc, 'li', 'dwfd-row', icon, h(doc, 'span', '', ROW_LABEL[r.role]), h(doc, 'span', 'dwfd-row-state', r.state === 'problem' ? TODO_COPY.rowProblem : ROW_TEXT[r.state]));
      }));
    };
  }

  function buildReady(): (f: FilesState) => void {
    const wrap = h(doc, 'div', 'dwfd-stack');
    wrap.style.gap = '14px';
    const warn = h(doc, 'div');
    const reset = button(doc, C.useDifferent, { kind: 'ghost', onClick: () => files.reset() });
    // "Move to a folder" (files/moveRoute.ts decides when): offer, progress, then "Remove browser copy".
    const move = h(doc, 'div', 'dwfd-move');
    const moveText = h(doc, 'p', '', C.moveText);
    const moveBtn = button(doc, C.moveButton, { kind: 'secondary', onClick: () => { void files.moveToFolder(); } });
    const moveLine = h(doc, 'p', 'dwfd-move-line');
    moveLine.setAttribute('role', 'status');
    const moveErr = h(doc, 'div');
    const removeBtn = button(doc, C.removeCopyButton, { kind: 'ghost', onClick: () => { void files.removeBrowserCopy(); } });
    const cancelMoveBtn = button(doc, C.cancelMoveButton, { kind: 'ghost', onClick: () => { void files.cancelMove(); } });
    const moveHeading = h(doc, 'h3', '', C.moveHeading);
    move.append(moveHeading, moveText, moveBtn, moveLine, cancelMoveBtn, moveErr, removeBtn);
    move.hidden = true;
    wrap.append(
      h(doc, 'div', 'dwfd-ready', ICONS.check(doc, 28), h(doc, 'div', '', h(doc, 'div', 'dwfd-ready-title', C.filesReadyTitle), h(doc, 'div', 'dwfd-ready-body', C.filesReadyBody))),
      warn, move, reset);
    mount(wrap);
    return (f) => {
      if (f.kind !== 'ready') return;
      warn.replaceChildren(...(f.persistWarning ? [message(doc, 'info', TODO_COPY.persistRefused)] : []));
      const m = f.move;
      move.hidden = !m;
      moveText.hidden = moveBtn.hidden = m?.phase !== 'offer';
      moveLine.hidden = m?.phase === 'offer' || !m;
      moveLine.textContent = m?.phase === 'moving' || m?.phase === 'verifying' ? m.line : m?.phase === 'moved' || m?.phase === 'removed' ? m.text : '';
      // Removed: copyRemoved stands in place of the section (no heading, no buttons).
      moveHeading.hidden = m?.phase === 'removed';
      const running = m?.phase === 'moving' || m?.phase === 'verifying';
      cancelMoveBtn.hidden = !running;
      cancelMoveBtn.disabled = running && !!m.cancelling;
      removeBtn.hidden = m?.phase !== 'moved';
      reset.disabled = running;
      const error = m && (m.phase === 'offer' || m.phase === 'moved') ? m.error : undefined;
      moveErr.replaceChildren(...(error ? [message(doc, 'error', error)] : []));
    };
  }

  return {
    el: filesHost,
    update(f) {
      if (f.kind !== filesKind) {
        // A video the player started outlives the download, however it ends (ready, or back to choosing files), until
        // it ends or is closed; anything else of the block goes with the state.
        if (f.kind !== 'downloading') downloadingMega = false;
        if (!guide?.holding()) dropGuide();
        else if (f.kind === 'downloading') delete guide.el.dataset.afterReady;
        else guide.el.dataset.afterReady = '1';
        filesKind = f.kind;
        patchFiles = f.kind === 'choose' ? buildChoose() : f.kind === 'downloading' ? buildDownloading() : buildReady();
      }
      patchFiles(f);
    },
    dispose: dropGuide,
  };
}
