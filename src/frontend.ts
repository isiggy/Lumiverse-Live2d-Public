/**
 * Live2D Avatars — frontend module.
 *
 * Wires the stage (overlay or in-tab preview), the settings drawer tab, the
 * backend message channel, and chat lifecycle events together.
 */

import type { SpindleFrontendContext } from 'lumiverse-spindle-types';
import { ModelAssets } from './frontend/assets';
import { placeAvatarLayers } from './frontend/columns';
import { applyPoseGuesses, applyTapMotions, suggestAreaMotion } from './frontend/hit-areas';
import { Stage, type ModelDescription } from './frontend/stage';
import { SettingsUI, UI_CSS, type UIController } from './frontend/ui';
import { tusUpload } from './frontend/tus';
import type { BackendToFrontend, ExpressionMsg } from './shared/protocol';
import { buildSettingsFile, parseSettingsFile, settingsFileName } from './shared/settings-file';
import {
  defaultSettings,
  ensureModelSettingsShape,
  normalizeModelSettings,
  normalizeSettings,
  sanitizeModelSettings,
  type Live2DSettings,
  type ModelRecord,
  type ModelSettings,
} from './shared/settings';

const EXTENSION_ID = 'live2d_avatars';

const STAGE_CSS = `
.live2d-avatars-overlay { position: fixed; inset: 0; pointer-events: none; z-index: 4; }
.live2d-avatars-canvas { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; background: transparent; }
html.live2d-avatars-hover, html.live2d-avatars-hover * { cursor: grab !important; }
html.live2d-avatars-tap, html.live2d-avatars-tap * { cursor: pointer !important; }
html.live2d-avatars-drawing, html.live2d-avatars-drawing * { cursor: crosshair !important; }
.live2d-avatars-bar-button { display: flex; align-items: center; justify-content: center; flex-shrink: 0; width: 30px; height: 26px; padding: 0; border: none; border-radius: var(--lcs-radius-xs, 6px); background: transparent; color: var(--lumiverse-text-dim, rgba(230, 230, 240, 0.4)); cursor: pointer; transition: color 120ms ease, background 120ms ease; }
.live2d-avatars-bar-button:hover { color: var(--lumiverse-text, rgba(230, 230, 240, 0.92)); background: var(--lumiverse-fill, rgba(255, 255, 255, 0.06)); }
.live2d-avatars-bar-button svg { width: 16px; height: 16px; }
.live2d-avatars-bar-button[aria-pressed="true"] { color: var(--lumiverse-primary, rgba(140, 130, 255, 0.95)); background: color-mix(in srgb, var(--lumiverse-primary, #8c82ff) 12%, transparent); }
`;

const TAB_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4.2"/><path d="M9.5 7.5h.01M14.5 7.5h.01"/><path d="M10 10c.6.6 1.3.9 2 .9s1.4-.3 2-.9"/><path d="M4.5 21c.8-3.6 3.9-6 7.5-6s6.7 2.4 7.5 6"/></svg>';

// The chat menu bar's reload button: a refresh arrow around the tab icon's figure, so it doesn't look
// like Lumiverse's own Regenerate.
const RELOAD_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.5 12a8.5 8.5 0 1 1-2.5-6"/><path d="M18.6 2.5v4h-4"/><circle cx="12" cy="10.2" r="2.2"/><path d="M8.3 16.4c.7-1.9 2.1-2.9 3.7-2.9s3 1 3.7 2.9"/></svg>';

// Back to the first pose: the figure with an arrow turning back (the reload arrow's mirror image, with its head on the left).
const RESET_POSE_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 12a8.5 8.5 0 1 0 2.5-6"/><path d="M5.4 2.5v4h4"/><circle cx="12" cy="10.2" r="2.2"/><path d="M8.3 16.4c.7-1.9 2.1-2.9 3.7-2.9s3 1 3.7 2.9"/></svg>';

// Hit area hints: the star the hints put on the model, and a smaller one.
const HINTS_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M10 4.5l1.6 5 5 1.6-5 1.6-1.6 5-1.6-5-5-1.6 5-1.6z"/><path d="M18 14.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z"/></svg>';

function downloadJson(fileName: string, value: unknown): void {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function setup(ctx: SpindleFrontendContext) {
  ctx.deferReady();

  // ── State store ───────────────────────────────────────────────────────────
  let settings: Live2DSettings = defaultSettings();
  let models: ModelRecord[] = [];
  let characters: Array<{ id: string; name: string }> = [];
  let permissions: string[] = [];
  let stateReceived = false;

  const cleanups: Array<() => void> = [];
  const removeStyle = ctx.dom.addStyle(STAGE_CSS + UI_CSS);
  cleanups.push(removeStyle);

  const assets = new ModelAssets((payload) => ctx.sendToBackend(payload));

  // ── Persistence ───────────────────────────────────────────────────────────
  let saveTimer: number | null = null;
  const saveNow = () => {
    if (saveTimer !== null) {
      window.clearTimeout(saveTimer);
      saveTimer = null;
    }
    ctx.sendToBackend({ type: 'save_settings', settings });
  };
  const saveDebounced = () => {
    if (saveTimer !== null) window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(saveNow, 500);
  };

  const getOrCreateModelSettings = (
    characterId: string,
    modelId: string,
    description: ModelDescription | null,
    preset?: unknown,
  ): ModelSettings => {
    const byCharacter = (settings.characterModelsSettings[characterId] ??= {});
    let modelSettings = byCharacter[modelId];
    if (!modelSettings) {
      const hasPreset = preset !== undefined && preset !== null;
      modelSettings = normalizeModelSettings(hasPreset ? preset : null, description?.hitAreas ?? []);
      // A new model reacts to taps with its own tap motions, where it has any.
      if (!hasPreset && description) applyTapMotions(modelSettings, description.hitAreas, description.motions);
      byCharacter[modelId] = modelSettings;
      saveDebounced();
    } else {
      // A hit area seen for the first time (found in the model, or newly named) plays the model's motion for it.
      for (const area of description?.hitAreas ?? []) {
        if (area in modelSettings.hit_areas) continue;
        const motion = suggestAreaMotion(area, description!.motions);
        if (motion === 'none') continue;
        modelSettings.hit_areas[area] = { expression: 'none', motion, message: '' };
        saveDebounced();
      }
      ensureModelSettingsShape(modelSettings, description?.hitAreas ?? []);
    }
    // Models with several idle poses (from games): their taps' poses, switches and unnamed tap motions, guessed once.
    if (description?.analysis && applyPoseGuesses(modelSettings, description.hitAreas, description.analysis) > 0) {
      saveDebounced();
    }
    return modelSettings;
  };

  // ── Stage ─────────────────────────────────────────────────────────────────
  const stage = new Stage({
    getSettings: () => settings,
    getModelRecord: (modelId) => models.find((model) => model.id === modelId),
    getModelSettings: getOrCreateModelSettings,
    saveSettingsDebounced: saveDebounced,
    layoutChanged: () => ui.layoutChanged(),
    descriptionChanged: (modelId) => ui.modelDescribed(modelId),
    showContextMenu: async (x, y, items) =>
      (await ctx.ui.showContextMenu({ position: { x, y }, items })).selectedKey ?? null,
    assets,
    layer: () => (overlayActive ? (backgroundModeOn() ? 'background' : 'front') : null),
    sendInteraction: (message, characterId) => {
      const { chatId } = stage.getChatContext();
      if (!chatId) return;
      ctx.sendToBackend({
        type: 'interaction',
        chatId,
        message,
        generate: settings.global.autoSendInteraction,
        characterId,
      });
    },
    saveThumbnail: (modelId, dataUrl) => {
      // Shown right away; the backend confirms with model_updated.
      models = models.map((model) => (model.id === modelId ? { ...model, thumbnail: dataUrl } : model));
      ctx.sendToBackend({ type: 'save_thumbnail', modelId, dataUrl });
      ui.refreshLibrary();
    },
    log: (message) => console.debug('[live2d]', message),
  });
  cleanups.push(() => stage.destroy());

  // ── Stage host: app overlay when permitted, tab preview otherwise ─────────
  const embeddedHost = document.createElement('div');
  let overlayMount: { root: HTMLElement; mountRoot: HTMLElement; destroy(): void } | null = null;
  let overlayActive = false;

  const ensureStageHost = () => {
    if (permissions.includes('app_manipulation')) {
      if (!overlayMount) {
        try {
          const mount = ctx.ui.mountApp({ className: 'live2d-avatars-mount', position: 'app-overlay' });
          const host = document.createElement('div');
          host.className = 'live2d-avatars-overlay';
          mount.root.appendChild(host);
          overlayMount = {
            root: host,
            mountRoot: mount.root,
            destroy: () => {
              host.remove();
              mount.destroy();
            },
          };
          cleanups.push(() => overlayMount?.destroy());
        } catch (error) {
          console.debug('[live2d] overlay mount unavailable:', error);
        }
      }
      if (overlayMount) {
        overlayActive = true;
        stage.setHost(overlayMount.root);
        applyBackgroundMode();
        return;
      }
    }
    overlayActive = false;
    stage.setHost(embeddedHost);
    applyBackgroundMode();
  };

  const backgroundModeOn = () => settings.global.enabled && settings.global.backgroundMode && overlayActive;

  // The overlay host only sizes the stage: the models' canvases go in a layer
  // shared with the Spine extension (columns.ts), in front of the app or, in
  // background mode, in the chat view between its wallpaper and the messages.
  const applyBackgroundMode = () => {
    setOverlayTracking(backgroundModeOn());
    placeAvatarLayers();
    stage.layerChanged();
  };

  // Opening another chat or page replaces the chat view, so follow it.
  let overlayObserver: MutationObserver | null = null;
  let placeFrame: number | null = null;
  const setOverlayTracking = (on: boolean) => {
    if (on && !overlayObserver) {
      overlayObserver = new MutationObserver(() => {
        if (placeFrame !== null) return;
        placeFrame = window.requestAnimationFrame(() => {
          placeFrame = null;
          placeAvatarLayers();
        });
      });
      overlayObserver.observe(document.querySelector('[data-app-root]') ?? document.body, {
        childList: true,
        subtree: true,
      });
    } else if (!on && overlayObserver) {
      overlayObserver.disconnect();
      overlayObserver = null;
      if (placeFrame !== null) window.cancelAnimationFrame(placeFrame);
      placeFrame = null;
    }
  };
  cleanups.push(() => setOverlayTracking(false));

  // ── Settings tab ──────────────────────────────────────────────────────────
  let classifyPending: { resolve: (label: string) => void; reject: (error: Error) => void } | null = null;

  // ── Buttons in the chat's menu bar ──
  // Lumiverse's chat_actions mount sits in the row of icons above the message input, after the icons
  // the user can arrange. The same three are also input bar actions: they're listed under Extras (…),
  // and with Lumiverse Suite enabled, Customize composer can put them anywhere in the row. A button
  // placed that way stands in for this one, so it isn't shown twice.
  const chatBar = ctx.ui.mount('chat_actions') as HTMLElement;
  chatBar.style.display = 'contents';
  interface BarButton {
    node: HTMLButtonElement;
    action: ReturnType<typeof ctx.ui.registerInputBarAction> | null;
    label: string;
    shown: () => boolean;
  }
  const barButton = (
    id: string,
    label: string,
    icon: string,
    run: () => void,
    shown: () => boolean,
  ): BarButton => {
    const node = document.createElement('button');
    node.type = 'button';
    node.className = 'live2d-avatars-bar-button';
    node.dataset.live2dBar = id;
    node.title = label;
    node.setAttribute('aria-label', label);
    node.innerHTML = icon;
    node.addEventListener('click', run);
    let action: BarButton['action'] = null;
    try {
      action = ctx.ui.registerInputBarAction({ id, label, iconSvg: icon });
      action.onClick(run);
    } catch (error) {
      console.warn('[live2d] Could not add an input bar action', error);
    }
    return { node, action, label, shown };
  };
  const toggleHints = () => {
    settings.global.showHitAreaHints = !settings.global.showHitAreaHints;
    saveNow();
    syncChatBarButton();
    ui.syncCheckbox('showHitAreaHints', settings.global.showHitAreaHints);
  };
  const barButtons: BarButton[] = [
    barButton('reload', 'Reload Live2D models', RELOAD_ICON, () => controller.reloadStage(), () => settings.global.showReloadButton),
    barButton(
      'first-pose',
      'Live2D: back to the first pose',
      RESET_POSE_ICON,
      () => stage.resetPose(),
      () => settings.global.showResetPoseButton,
    ),
    barButton('hints', 'Live2D: hit area hints', HINTS_ICON, toggleHints, () => settings.global.showHintsButton),
  ];
  /** Is this action already in the row, put there with Customize composer? */
  const placedInRow = (button: BarButton) => {
    const row = chatBar.closest('[data-spindle-mount="chat_actions"]')?.parentElement ?? chatBar.parentElement?.parentElement;
    if (!row) return false;
    return [...row.querySelectorAll<HTMLElement>(`button[aria-label="${button.label}"]`)].some((node) => !chatBar.contains(node));
  };
  const syncChatBarButton = () => {
    const enabled = settings.global.enabled;
    const wanted = barButtons.filter((button) => enabled && button.shown() && !placedInRow(button)).map((button) => button.node);
    if (wanted.length !== chatBar.children.length || wanted.some((node, index) => chatBar.children[index] !== node)) {
      chatBar.replaceChildren(...wanted);
    }
    for (const button of barButtons) button.action?.setEnabled(enabled);
    const hints = barButtons[2]!.node;
    hints.setAttribute('aria-pressed', String(settings.global.showHitAreaHints));
    hints.title = settings.global.showHitAreaHints ? 'Hide Live2D hit area hints' : 'Show Live2D hit area hints';
  };
  // Notice a button added to (or taken out of) the row with Customize composer.
  let barCheck: number | null = null;
  const barObserver = new MutationObserver(() => {
    if (barCheck !== null) return;
    barCheck = window.setTimeout(() => {
      barCheck = null;
      syncChatBarButton();
    }, 250);
  });
  barObserver.observe(document.body, { childList: true, subtree: true });
  cleanups.push(() => {
    barObserver.disconnect();
    if (barCheck !== null) window.clearTimeout(barCheck);
    for (const button of barButtons) {
      button.node.remove();
      button.action?.destroy();
    }
  });

  const controller: UIController = {
    getSettings: () => settings,
    getModels: () => models,
    getCharacters: () => characters,
    getPermissions: () => permissions,
    getActiveCharacterId: () => ctx.getActiveChat().characterId,
    stage,
    saveDebounced,
    saveNow,
    reloadStage: () => {
      applyBackgroundMode();
      void stage.reload();
    },
    syncChatBarButton: () => syncChatBarButton(),
    importZip: async (status) => {
      const files = await ctx.uploads.pickFile({
        accept: ['.zip', 'application/zip'],
        maxSizeBytes: 512 * 1024 * 1024,
      });
      const file = files[0];
      if (!file) return;
      status('Uploading…');
      try {
        const uploadId = await tusUpload(file.bytes, file.name, EXTENSION_ID, (sent, total) => {
          status(`Uploading… ${Math.round((sent / total) * 100)}%`);
        });
        status('Importing…');
        ctx.sendToBackend({ type: 'import_model_zip', uploadId, name: file.name.replace(/\.zip$/i, '') });
      } catch (error) {
        status(`Upload failed: ${String(error)}`);
      }
    },
    confirm: async ({ title, message, confirmLabel }) => {
      const { confirmed } = await ctx.ui.showConfirm({ title, message, variant: 'danger', confirmLabel });
      return confirmed;
    },
    deleteModel: async (modelId) => {
      const record = models.find((model) => model.id === modelId);
      const { confirmed } = await ctx.ui.showConfirm({
        title: 'Delete Live2D model',
        message: `Delete "${record?.name ?? modelId}" and its files? Character bindings to it are removed.`,
        variant: 'danger',
        confirmLabel: 'Delete',
      });
      if (confirmed) ctx.sendToBackend({ type: 'delete_model', modelId });
    },
    classifyTest: (text) =>
      new Promise<string>((resolve, reject) => {
        classifyPending = { resolve, reject };
        ctx.sendToBackend({ type: 'classify_test', text });
        setTimeout(() => {
          if (classifyPending) {
            classifyPending = null;
            reject(new Error('Timed out.'));
          }
        }, 60_000);
      }),
    describeModel: async (modelId) => {
      const record = models.find((model) => model.id === modelId);
      if (!record) throw new Error(`Unknown model: ${modelId}`);
      return stage.describeModel(record);
    },
    getDownloadProgress: (modelId) => assets.progress(modelId),
    getOrCreateModelSettings,
    requestPermissions: async (perms) => {
      try {
        permissions = await ctx.permissions.request(perms);
      } catch {
        /* user declined */
      }
      ensureStageHost();
      ui.render();
    },
    embeddedHost,
    usingOverlay: () => overlayActive,
    applyBackgroundMode,
    mountSelect: ctx.components?.mountSelect
      ? (target, options) => ctx.components.mountSelect(target, options)
      : undefined,
    exportModelSettings: (characterId, characterName) => {
      const modelId = settings.characterModelMapping[characterId];
      const record = models.find((model) => model.id === modelId);
      if (!modelId || !record) return;
      const stored = settings.characterModelsSettings[characterId]?.[modelId] ?? normalizeModelSettings(null);
      const file = buildSettingsFile({ id: characterId, name: characterName }, record, stored);
      downloadJson(settingsFileName(characterName, record.name), file);
    },
    importModelSettings: async (characterId, characterName) => {
      const files = await ctx.uploads.pickFile({ accept: ['.json', 'application/json'], maxSizeBytes: 1024 * 1024 });
      const picked = files[0];
      if (!picked) return '';
      const parsed = parseSettingsFile(new TextDecoder().decode(picked.bytes));
      if ('error' in parsed) return parsed.error;
      const { file } = parsed;
      const fileModel = file.model.name || file.model.id || 'unknown';
      const target =
        models.find((model) => model.id === file.model.id) ??
        models.find((model) => model.name.toLowerCase() === file.model.name.toLowerCase());
      const bound = models.find((model) => model.id === settings.characterModelMapping[characterId]);
      const record = target ?? bound;
      if (!record) return `The model "${fileModel}" isn't in your library. Import it first, then try again.`;
      const from = file.character.name && file.character.name !== characterName
        ? ` (exported from "${file.character.name}")`
        : '';
      const message = target
        ? `${characterName} will use "${record.name}" with the settings from this file${from}. ` +
          `${characterName}'s current settings for that model are replaced.`
        : `This file is for "${fileModel}", which isn't in your library. Apply its settings${from} to ` +
          `"${record.name}", ${characterName}'s current model, instead? Animations it names that ` +
          `"${record.name}" doesn't have are left unset.`;
      const { confirmed } = await ctx.ui.showConfirm({
        title: 'Import model settings',
        message,
        variant: target ? 'info' : 'warning',
        confirmLabel: 'Import',
      });
      if (!confirmed) return '';
      settings.characterModelMapping[characterId] = record.id;
      (settings.characterModelsSettings[characterId] ??= {})[record.id] = normalizeModelSettings(
        sanitizeModelSettings(file.settings),
      );
      saveNow();
      void stage.reload();
      return `Imported settings for "${record.name}".`;
    },
    updateThumbnail: (characterId, modelId) => {
      if (!stage.isOnStage(characterId, modelId)) return false;
      const dataUrl = stage.captureThumbnail(characterId);
      if (!dataUrl) return false;
      models = models.map((model) => (model.id === modelId ? { ...model, thumbnail: dataUrl } : model));
      ctx.sendToBackend({ type: 'save_thumbnail', modelId, dataUrl });
      ui.refreshLibrary();
      return true;
    },
  };

  const ui = new SettingsUI(controller);

  const tab = ctx.ui.registerDrawerTab({
    id: 'live2d',
    title: 'Live2D Avatars',
    shortName: 'Live2D',
    description: 'Animated Live2D character avatars',
    keywords: ['live2d', 'avatar', 'model', 'vtuber', 'cubism'],
    headerTitle: 'Live2D',
    iconSvg: TAB_ICON,
  });
  ui.mount(tab.root);
  cleanups.push(() => tab.destroy());

  const inputAction = ctx.ui.registerInputBarAction({
    id: 'live2d-settings',
    label: 'Live2D Settings',
    iconSvg: TAB_ICON,
  });
  const unsubAction = inputAction.onClick(() => tab.activate());
  cleanups.push(() => {
    unsubAction();
    inputAction.destroy();
  });

  // ── Chat context ──────────────────────────────────────────────────────────
  // The backend knows a chat's members (it reads the chat); the frontend only
  // knows the active chat's own character, which is all there is to go on
  // when the backend can't read chats. Otherwise clear the stage and wait for
  // the members, so a group chat doesn't first load one model on its own.
  const followActiveChat = () => {
    const active = ctx.getActiveChat();
    if (stage.getChatContext().chatId !== active.chatId) {
      const own = active.characterId && !permissions.includes('chats') ? [active.characterId] : [];
      stage.setChatContext(active.chatId, own);
    }
    if (active.chatId) ctx.sendToBackend({ type: 'get_chat_context', chatId: active.chatId });
  };

  /**
   * The character a message or expression is about, if its model is on stage.
   * Without a character (the backend couldn't tell who wrote it) it can only
   * mean the one model on stage.
   */
  const stageCharacterFor = (chatId: string, characterId: string | null): string | null => {
    const context = stage.getChatContext();
    if (!context.chatId || chatId !== context.chatId) return null;
    const onStage = stage.charactersOnStage();
    if (characterId) return onStage.includes(characterId) ? characterId : null;
    return onStage.length === 1 ? onStage[0]! : null;
  };

  // ── Backend message handling ──────────────────────────────────────────────
  const playMappedExpression = (msg: ExpressionMsg) => {
    const characterId = stageCharacterFor(msg.chatId, msg.characterId);
    if (!characterId) return;
    const modelId = settings.characterModelMapping[characterId];
    if (!modelId) return;
    const modelSettings = getOrCreateModelSettings(characterId, modelId, stage.getDescription(characterId));
    // An emotion can be set to play one of the model's taps (Model settings > Emotion mappings).
    const mapping = stage.expandTap(
      characterId,
      modelSettings.classify_mapping[msg.label] ?? { expression: 'none', motion: 'none' },
    );
    let expression = mapping.expression;
    let motion = mapping.motion;
    if (expression === 'none') expression = modelSettings.animation_default.expression;
    if (motion === 'none') motion = modelSettings.animation_default.motion;
    if (expression !== 'none') void stage.playExpression(characterId, expression);
    if (motion !== 'none') void stage.playMotion(characterId, motion);
  };

  const unsubBackend = ctx.onBackendMessage((payload) => {
    const msg = payload as BackendToFrontend;
    if (assets.handleMessage(msg)) return;
    switch (msg.type) {
      case 'state': {
        settings = normalizeSettings(msg.settings);
        models = msg.models;
        characters = msg.characters;
        permissions = msg.permissions;
        stateReceived = true;
        ensureStageHost();
        followActiveChat();
        ui.render();
        break;
      }
      case 'settings_saved':
        break;
      case 'model_imported':
        models = [...models.filter((model) => model.id !== msg.model.id), msg.model];
        ui.render();
        void stage.reload();
        break;
      case 'model_updated':
        models = models.map((model) => (model.id === msg.model.id ? msg.model : model));
        break;
      case 'model_deleted':
        models = models.filter((model) => model.id !== msg.modelId);
        assets.invalidate(msg.modelId);
        for (const characterId of Object.keys(settings.characterModelMapping)) {
          if (settings.characterModelMapping[characterId] === msg.modelId) {
            delete settings.characterModelMapping[characterId];
          }
        }
        ui.render();
        void stage.reload();
        break;
      case 'import_error':
        ui.render();
        void ctx.ui.showConfirm({
          title: 'Live2D import failed',
          message: msg.error,
          variant: 'warning',
          confirmLabel: 'OK',
        });
        break;
      case 'expression':
        playMappedExpression(msg);
        break;
      case 'character_message': {
        const characterId = stageCharacterFor(msg.chatId, msg.characterId);
        if (characterId && msg.textLength > 0) void stage.playTalk(characterId, msg.textLength);
        break;
      }
      case 'chat_context': {
        // Answers can arrive out of order across chat switches; only take the active chat's.
        const active = ctx.getActiveChat();
        if (msg.chatId !== active.chatId) break;
        const fallback = active.characterId ? [active.characterId] : [];
        stage.setChatContext(msg.chatId, msg.characterIds?.length ? msg.characterIds : fallback);
        ui.render();
        break;
      }
      case 'chat_members':
        if (msg.chatId !== stage.getChatContext().chatId) break;
        stage.setChatContext(msg.chatId, msg.characterIds);
        ui.render();
        break;
      case 'classify_test_result':
        if (classifyPending) {
          const pending = classifyPending;
          classifyPending = null;
          if (msg.error) pending.reject(new Error(msg.error));
          else pending.resolve(msg.label);
        }
        break;
      case 'permissions_changed':
        permissions = msg.permissions;
        ensureStageHost();
        followActiveChat(); // with `chats` granted, group members can now be read
        ui.render();
        break;
      case 'focus_tab':
        tab.activate();
        break;
      case 'reload_models':
        void stage.reload();
        break;
      case 'toggle_enabled':
        settings.global.enabled = msg.enabled;
        applyBackgroundMode();
        ui.render();
        void stage.reload();
        break;
    }
  });
  cleanups.push(unsubBackend);

  // Chat switches reach us via the backend relay; this direct subscription is
  // the fallback when the backend lacks the `chats` permission.
  const unsubChat = ctx.events.on('CHAT_SWITCHED', () => {
    window.setTimeout(() => {
      followActiveChat();
      ui.render();
    }, 50);
  });
  cleanups.push(unsubChat);

  // ── Boot ──────────────────────────────────────────────────────────────────
  ctx.sendToBackend({ type: 'get_state' });
  ctx.ready();

  // If the backend was still starting, retry the state request once.
  window.setTimeout(() => {
    if (!stateReceived) ctx.sendToBackend({ type: 'get_state' });
  }, 3000);

  return () => {
    for (const cleanup of cleanups.reverse()) {
      try {
        cleanup();
      } catch {
        /* best-effort teardown */
      }
    }
    ctx.dom.cleanup();
  };
}
