/**
 * Chat Lifeline — SillyTavern extension
 *
 * Guards against silent chat-save failures (SillyTavern issues #3349, #2429),
 * where the save API begins failing after a tab has been open for hours while
 * the UI carries on as normal. Nothing reaches disk, no error is shown, and the
 * loss is only discovered on refresh — by which point it is unrecoverable.
 *
 * Four layers, in order of preference:
 *   1. MIRROR   - every message is copied to IndexedDB the moment it appears.
 *   2. DETECT   - the on-disk message count is polled and compared to the tab.
 *   3. REPAIR   - on detecting a stall, silently retry the save; most stalls are
 *                 a stale CSRF token and a re-issued request succeeds.
 *   4. WARN     - if repair fails, a persistent banner appears BEFORE the user
 *                 reloads, with one-click export.
 *
 * On startup, if IndexedDB holds more messages than the loaded chat, the user is
 * offered recovery. Nothing is ever overwritten without an explicit click.
 *
 * MIT licence.
 */

const MODULE = 'chat_lifeline';
const DB_NAME = 'st_chat_lifeline';
const DB_VERSION = 1;
const STORE = 'snapshots';
const LOG = '[Chat Lifeline]';

const defaultSettings = {
    enabled: true,
    checkIntervalSec: 45,
    staleThreshold: 2,
    keepPerChat: 8,
    autoRepair: true,
    notifyOnRepair: true,
};

let db = null;
let pollTimer = null;
let state = { warned: false, repairing: false, lastRepairAt: 0, consecutiveFails: 0 };

/* ------------------------------------------------------------------ utils */

const ctx = () => SillyTavern.getContext();

function settings() {
    const c = ctx();
    if (!c.extensionSettings[MODULE]) c.extensionSettings[MODULE] = {};
    c.extensionSettings[MODULE] = Object.assign({}, defaultSettings, c.extensionSettings[MODULE]);
    return c.extensionSettings[MODULE];
}

function chatKey(c = ctx()) {
    const who = c.groupId ? `group_${c.groupId}` : `char_${c.characterId ?? 'none'}`;
    const id = c.getCurrentChatId?.() ?? c.chatId ?? 'nochat';
    return `${who}::${id}`;
}

function toast(kind, msg) {
    try { window.toastr?.[kind]?.(msg, 'Chat Lifeline'); } catch { /* ignore */ }
}

/* ---------------------------------------------------------------- storage */

function openDb() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = (e) => {
            const d = e.target.result;
            if (!d.objectStoreNames.contains(STORE)) {
                const s = d.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true });
                s.createIndex('chatKey', 'chatKey', { unique: false });
                s.createIndex('savedAt', 'savedAt', { unique: false });
            }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

const store = (mode) => db.transaction(STORE, mode).objectStore(STORE);

function idbReq(req) {
    return new Promise((resolve) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
    });
}

async function allForChat(key) {
    if (!db) return [];
    return new Promise((resolve) => {
        const out = [];
        const r = store('readonly').index('chatKey').openCursor(IDBKeyRange.only(key));
        r.onsuccess = (e) => {
            const cur = e.target.result;
            if (cur) { out.push(cur.value); cur.continue(); } else { resolve(out); }
        };
        r.onerror = () => resolve(out);
    });
}

async function latestSnapshot(key) {
    const all = await allForChat(key);
    return all.sort((a, b) => b.savedAt - a.savedAt)[0] ?? null;
}

async function mirror({ onlyIfNone = false } = {}) {
    if (!db || !settings().enabled) return;
    const c = ctx();
    if (!c?.chat?.length) return;

    const key = chatKey(c);
    const prev = await latestSnapshot(key);
    // on chat load, never overwrite the newest snapshot with the (possibly
    // shorter) server copy, or offerRecovery would compare against itself
    if (onlyIfNone && prev) return;
    // skip if nothing changed - avoids churning storage on every event
    if (prev && prev.count === c.chat.length && prev.lastMes === c.chat.at(-1)?.mes) return;

    await idbReq(store('readwrite').add({
        chatKey: key,
        savedAt: Date.now(),
        count: c.chat.length,
        lastMes: c.chat.at(-1)?.mes ?? '',
        name1: c.name1 ?? 'You',
        name2: c.name2 ?? 'Character',
        chatMetadata: c.chatMetadata ?? c.chat_metadata ?? {},
        chat: JSON.parse(JSON.stringify(c.chat)),
    }));

    const keep = settings().keepPerChat;
    const all = await allForChat(key);
    for (const rec of all.sort((a, b) => b.savedAt - a.savedAt).slice(keep)) {
        await idbReq(store('readwrite').delete(rec.id));
    }
}

/* ------------------------------------------------------------ disk checks */

function headers() {
    const c = ctx();
    if (typeof c.getRequestHeaders === 'function') return c.getRequestHeaders();
    // fallback: pull the CSRF token the same way core does
    const token = document.querySelector('meta[name="csrf-token"]')?.content;
    return Object.assign({ 'Content-Type': 'application/json' },
        token ? { 'X-CSRF-Token': token } : {});
}

/** Returns {count} | {error} | null (not applicable). */
async function diskCount() {
    const c = ctx();
    try {
        let res;
        if (c.groupId) {
            res = await fetch('/api/chats/group/get', {
                method: 'POST', headers: headers(),
                body: JSON.stringify({ id: c.groupId }),
            });
        } else {
            const ch = (c.characters ?? [])[c.characterId];
            if (!ch) return null;
            res = await fetch('/api/chats/get', {
                method: 'POST', headers: headers(),
                body: JSON.stringify({
                    ch_name: ch.name,
                    file_name: String(c.getCurrentChatId?.() ?? '').replace('.jsonl', ''),
                    avatar_url: ch.avatar,
                }),
            });
        }
        if (!res.ok) return { error: `HTTP ${res.status}`, status: res.status };
        const data = await res.json();
        if (!Array.isArray(data)) return null;
        return { count: c.groupId ? data.length : Math.max(0, data.length - 1) };
    } catch (err) {
        return { error: String(err?.message ?? err) };
    }
}

/* ----------------------------------------------------------------- repair */

/**
 * Attempt to make the server catch up. Most stalls are an expired CSRF token,
 * and simply re-issuing the save through core's own function succeeds because
 * it re-reads the current token.
 */
async function attemptRepair() {
    const c = ctx();
    const fn = c.saveChatConditional ?? c.saveChat;
    if (typeof fn !== 'function') return false;
    try {
        await fn.call(c);
        return true;
    } catch (err) {
        console.warn(LOG, 'repair save threw:', err);
        return false;
    }
}

/* ----------------------------------------------------------------- checks */

async function checkSync({ silent = false } = {}) {
    if (!settings().enabled) return;
    const c = ctx();
    if (!c?.chat?.length) return;

    const memory = c.chat.length;
    const disk = await diskCount();
    if (disk === null) return;

    if (disk.error) {
        state.consecutiveFails++;
        if (state.consecutiveFails >= 2) {
            banner(`Cannot verify saves (${disk.error}). Your messages are mirrored in this browser — avoid reloading until this clears.`, false);
        }
        return;
    }
    state.consecutiveFails = 0;

    const behind = memory - disk.count;

    if (behind >= settings().staleThreshold) {
        // try to fix it quietly before alarming anyone
        if (settings().autoRepair && !state.repairing && Date.now() - state.lastRepairAt > 15000) {
            state.repairing = true;
            state.lastRepairAt = Date.now();
            const ok = await attemptRepair();
            state.repairing = false;

            if (ok) {
                await new Promise((r) => setTimeout(r, 1200));
                const after = await diskCount();
                if (after && !after.error && (memory - after.count) < settings().staleThreshold) {
                    if (settings().notifyOnRepair) {
                        toast('success', `Recovered ${behind} unsaved message(s) — saving is working again.`);
                    }
                    hideBanner();
                    state.warned = false;
                    return;
                }
            }
        }

        state.warned = true;
        banner(
            `SAVES ARE NOT REACHING THE SERVER — ${behind} message(s) exist only in this tab. ` +
            `DO NOT RELOAD. Download the backup, restart SillyTavern, then re-import.`,
            true,
        );
    } else if (state.warned) {
        state.warned = false;
        hideBanner();
        if (!silent) toast('success', 'Saving is working again.');
    }
}

/* --------------------------------------------------------------------- UI */

function banner(text, critical) {
    let el = document.getElementById('cl_banner');
    if (!el) {
        el = document.createElement('div');
        el.id = 'cl_banner';
        el.innerHTML = `
            <div class="cl_text"></div>
            <div class="cl_actions">
                <button id="cl_b_dl" class="menu_button">Download backup</button>
                <button id="cl_b_retry" class="menu_button">Retry save</button>
                <button id="cl_b_x" class="menu_button">Dismiss</button>
            </div>`;
        document.body.appendChild(el);
        el.querySelector('#cl_b_dl').addEventListener('click', exportBackup);
        el.querySelector('#cl_b_x').addEventListener('click', hideBanner);
        el.querySelector('#cl_b_retry').addEventListener('click', async () => {
            toast('info', 'Retrying…');
            await attemptRepair();
            await checkSync();
        });
    }
    el.classList.toggle('critical', !!critical);
    el.querySelector('.cl_text').textContent = (critical ? '⚠️ ' : '') + text;
    el.style.display = 'flex';
}

function hideBanner() {
    const el = document.getElementById('cl_banner');
    if (el) el.style.display = 'none';
}

async function exportBackup() {
    const c = ctx();
    const snap = await latestSnapshot(chatKey(c));
    const chat = (snap?.chat?.length ?? 0) >= (c.chat?.length ?? 0) ? snap.chat : c.chat;
    if (!chat?.length) { toast('warning', 'Nothing to export.'); return; }

    const meta = {
        user_name: snap?.name1 ?? c.name1 ?? 'You',
        character_name: snap?.name2 ?? c.name2 ?? 'Character',
        create_date: new Date().toISOString(),
        chat_metadata: snap?.chatMetadata ?? c.chatMetadata ?? {},
    };
    const body = [meta, ...chat].map((o) => JSON.stringify(o)).join('\n') + '\n';
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([body], { type: 'application/jsonl' }));
    a.download = `lifeline-${String(meta.character_name).replace(/\W+/g, '_')}-${chat.length}msgs-${Date.now()}.jsonl`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    toast('success', `Exported ${chat.length} messages. Import from the chat menu.`);
}

/** On chat load, offer recovery if the browser holds more than the server did. */
async function offerRecovery() {
    if (!db || !settings().enabled) return;
    const c = ctx();
    const snap = await latestSnapshot(chatKey(c));
    if (!snap) return;

    const gap = snap.count - (c.chat?.length ?? 0);
    if (gap < settings().staleThreshold) return;

    banner(
        `This browser has ${gap} message(s) that are missing from the loaded chat — ` +
        `probably lost to a failed save. Download them and re-import to restore.`,
        true,
    );
}

function buildUi() {
    const s = settings();
    const host = document.getElementById('extensions_settings2') ||
                 document.getElementById('extensions_settings');
    if (!host) return;

    host.insertAdjacentHTML('beforeend', `
    <div class="chat_lifeline_settings">
      <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
          <b>Chat Lifeline</b>
          <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
          <small>Mirrors every message to this browser and warns you if the server
          stops saving — before a reload loses anything.</small>

          <label class="checkbox_label">
            <input id="cl_enabled" type="checkbox" ${s.enabled ? 'checked' : ''}>
            <span>Enabled</span>
          </label>
          <label class="checkbox_label">
            <input id="cl_autorepair" type="checkbox" ${s.autoRepair ? 'checked' : ''}>
            <span>Try to repair saving automatically</span>
          </label>
          <label class="checkbox_label">
            <input id="cl_notify" type="checkbox" ${s.notifyOnRepair ? 'checked' : ''}>
            <span>Notify me when a repair succeeds</span>
          </label>

          <label>Check every (seconds)
            <input id="cl_interval" class="text_pole" type="number" min="15" max="600" value="${s.checkIntervalSec}">
          </label>
          <label>Warn when unsaved messages reach
            <input id="cl_threshold" class="text_pole" type="number" min="1" max="50" value="${s.staleThreshold}">
          </label>
          <label>Snapshots kept per chat
            <input id="cl_keep" class="text_pole" type="number" min="1" max="50" value="${s.keepPerChat}">
          </label>

          <div class="cl_row">
            <button id="cl_dl" class="menu_button">Download local backup</button>
            <button id="cl_check" class="menu_button">Check now</button>
          </div>
          <div id="cl_status" class="cl_status"></div>
        </div>
      </div>
    </div>`);

    const bind = (id, key, prop = 'checked', after = null) => {
        document.getElementById(id)?.addEventListener('change', (e) => {
            settings()[key] = prop === 'checked' ? e.target.checked : Number(e.target.value);
            ctx().saveSettingsDebounced();
            after?.();
        });
    };
    bind('cl_enabled', 'enabled', 'checked', restartPolling);
    bind('cl_autorepair', 'autoRepair');
    bind('cl_notify', 'notifyOnRepair');
    bind('cl_interval', 'checkIntervalSec', 'value', restartPolling);
    bind('cl_threshold', 'staleThreshold', 'value');
    bind('cl_keep', 'keepPerChat', 'value');

    document.getElementById('cl_dl')?.addEventListener('click', exportBackup);
    document.getElementById('cl_check')?.addEventListener('click', async () => {
        const el = document.getElementById('cl_status');
        el.textContent = 'Checking…';
        const c = ctx();
        const d = await diskCount();
        const snap = await latestSnapshot(chatKey(c));
        el.textContent = d?.error
            ? `Save API unreachable: ${d.error}`
            : `Tab: ${c.chat?.length ?? 0} · Server: ${d?.count ?? '?'} · Browser backup: ${snap?.count ?? 0}`;
        await checkSync({ silent: true });
    });
}

/* ---------------------------------------------------------------- wiring */

function restartPolling() {
    if (pollTimer) clearInterval(pollTimer);
    if (!settings().enabled) { hideBanner(); return; }
    pollTimer = setInterval(() => checkSync().catch(() => {}), settings().checkIntervalSec * 1000);
}

jQuery(async () => {
    try {
        db = await openDb();
    } catch (err) {
        console.error(LOG, 'IndexedDB unavailable — mirroring disabled:', err);
        toast('error', 'Browser storage unavailable; backups are disabled.');
    }

    const c = ctx();
    const { eventSource, event_types: E } = c;

    const onChange = () => mirror().catch(() => {});
    for (const ev of ['MESSAGE_RECEIVED', 'MESSAGE_SENT', 'MESSAGE_SWIPED',
                      'MESSAGE_EDITED', 'MESSAGE_DELETED', 'GENERATION_ENDED']) {
        if (E?.[ev]) eventSource.on(E[ev], onChange);
    }
    if (E?.CHAT_CHANGED) {
        eventSource.on(E.CHAT_CHANGED, async () => {
            state.warned = false;
            state.consecutiveFails = 0;
            hideBanner();
            await mirror({ onlyIfNone: true }).catch(() => {});
            setTimeout(() => offerRecovery().catch(() => {}), 1500);
        });
    }

    // warn if the tab is closed with unsaved work
    window.addEventListener('beforeunload', (e) => {
        if (state.warned) { e.preventDefault(); e.returnValue = ''; }
    });

    buildUi();
    restartPolling();
    setTimeout(() => offerRecovery().catch(() => {}), 3000);
    console.log(LOG, 'active');
});
