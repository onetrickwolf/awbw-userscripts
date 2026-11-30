// ==UserScript==
// @name         AWBW Match Stats
// @namespace    https://awbw.amarriner.com/
// @version      8.2.11
// @description  Match graphs under the player cards on Advance Wars By Web: unit count, income, army value, value per unit and CO power. Works with or without AWBW Maximise.
// @author       onetrickwolf
// @match        https://awbw.amarriner.com/game.php*
// @icon         https://awbw.amarriner.com/terrain/ani/gemegatank.gif
// @license      MIT
// @grant        none
// @run-at       document-idle
// @noframes
// ==/UserScript==

/*
 * Adds a compact graph panel underneath the player cards on a game page.
 *
 * Historical points come from AWBW's own replay endpoint (one request per
 * completed turn, rate limited); the in-progress turn is read live from the
 * page globals so the right-hand edge of every graph tracks the current turn.
 *
 * Layout notes: AWBW Maximise scales .game-player-info with a CSS transform
 * and caps it at 60vh, so the widget measures the room it actually has and
 * shrinks to fit instead of overflowing. See fitToPanel().
 */

(function () {
    'use strict';

    if (window.AWBW_MATCH_STATS_LOADED) return;
    window.AWBW_MATCH_STATS_LOADED = true;

    // ==========================================================================
    // Configuration
    // ==========================================================================

    // Keep in sync with @version above; shown in the settings panel footer.
    const VERSION = '8.2.11';
    const LOG_PREFIX = '[AWBW Match Stats]';
    const SETTINGS_KEY = 'awbw-match-stats:settings';

    const DEFAULT_SETTINGS = {
        autoCycle: true,
        cycleSeconds: 9,
        graphHeight: 120,
        idleAnimation: true,
        pauseOnHover: true,
        // While a replay is open, stop the graphs at the turn being watched so
        // they do not give away what happens later in the match.
        followReplay: true,
        // Graphs are opt-out so that graphs added in later versions show up by
        // default instead of silently staying hidden for existing users.
        disabled: {},
        debug: false,
    };

    const TURN_FETCH_DELAY_MS = 500;   // politeness gap between replay requests
    const TURN_RETRY_DELAY_MS = 1500;  // backoff before a single retry
    const NEW_TURN_POLL_MS = 10000;    // how often we look for a completed turn
    const LIVE_SAMPLE_MS = 1000;       // how often we re-read the live turn
    const TRANSITION_MS = 340;         // graph change animation
    const TARGET_FPS = 30;
    const GLOBALS_TIMEOUT_MS = 30000;

    // Layout budget. Maximise caps .game-player-info at 60vh and turns on
    // scrolling just under that, and it positions the day counter / tile info
    // from the panel's bottom edge, so we deliberately stay below the cap.
    const PANEL_HEIGHT_BUDGET = 0.56;  // fraction of the viewport height
    const MIN_GRAPH_HEIGHT = 62;
    const HIDE_BELOW_HEIGHT = 44;      // give up rather than break the layout

    /**
     * Every graph the widget can show.
     *
     * value()   - pulls the plotted number out of a per-player sample
     * format()  - renders a value for the header chips and the axis label
     * step      - axis maximum is rounded up to a multiple of this
     * floor     - smallest sensible axis maximum
     * fixedMax  - pins the axis instead of scaling it to the data
     * markers   - annotate turns where a CO power was fired
     */
    const SERIES = [
        {
            key: 'units',
            title: 'UNIT COUNT',
            step: 5,
            floor: 10,
            value: (s) => s.unitCount,
            format: (n) => String(n),
        },
        {
            key: 'income',
            title: 'INCOME',
            step: 5000,
            floor: 10000,
            value: (s) => s.income,
            format: compact,
        },
        {
            key: 'army',
            title: 'ARMY VALUE',
            step: 10000,
            floor: 10000,
            value: (s) => s.armyValue,
            format: compact,
        },
        {
            key: 'valuePerUnit',
            title: 'VALUE / UNIT',
            step: 1000,
            floor: 1000,
            value: (s) => s.valuePerUnit,
            format: compact,
        },
        {
            key: 'power',
            title: 'CO POWER',
            // Every CO charges a different meter, so plotting raw values would
            // compare numbers that do not mean the same thing. Each player is
            // drawn as a percentage of their own super CO power instead, which
            // also fixes the axis at 100% and keeps the graph readable.
            fixedMax: 100,
            value: (s) => (s.powerCost > 0 ? (s.powerMeter / s.powerCost) * 100 : 0),
            format: (n) => `${Math.round(n)}%`,
            markers: true,
        },
    ];

    const DEFAULT_COLORS = [
        'rgb(135, 226, 135)',
        'rgb(255, 150, 180)',
        'rgb(150, 180, 255)',
        'rgb(255, 220, 130)',
        'rgb(200, 160, 255)',
        'rgb(140, 230, 230)',
        'rgb(255, 180, 130)',
        'rgb(190, 190, 190)',
    ];

    // ==========================================================================
    // Small helpers
    // ==========================================================================

    let settings = loadSettings();

    /**
     * Overrides from the page that embeds this script, for stream automation
     * that needs the graph on screen no matter how tight the panel is. Set
     * `window.AWBW_MATCH_STATS_CONFIG = { fitToPanel: false }` before the
     * script runs and the graph always renders at the configured height,
     * with the panel scrolling instead of the graph shrinking or hiding.
     */
    const hostConfig = { fitToPanel: true, ...(window.AWBW_MATCH_STATS_CONFIG || {}) };

    const log = (...args) => { if (settings.debug) console.log(LOG_PREFIX, ...args); };
    const warn = (...args) => console.warn(LOG_PREFIX, ...args);

    function clamp(n, lo, hi) {
        return Math.max(lo, Math.min(hi, n));
    }

    function compact(n) {
        const v = Math.round(n);
        if (Math.abs(v) >= 1000) return Math.round(v / 1000) + 'K';
        return String(v);
    }

    function delay(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    function loadSettings() {
        const merged = { ...DEFAULT_SETTINGS, disabled: {} };
        try {
            const raw = localStorage.getItem(SETTINGS_KEY);
            if (raw) {
                const saved = JSON.parse(raw);
                Object.assign(merged, saved);
                merged.disabled = { ...(saved.disabled || {}) };
            }
        } catch {
            // Corrupt or unavailable storage just means defaults.
        }
        merged.cycleSeconds = clamp(Number(merged.cycleSeconds) || 9, 2, 120);
        merged.graphHeight = clamp(Number(merged.graphHeight) || 120, MIN_GRAPH_HEIGHT, 400);
        return merged;
    }

    function saveSettings() {
        try {
            localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
        } catch (e) {
            warn('could not save settings:', e);
        }
    }

    /**
     * Page globals live outside this closure and may be declared with let/const,
     * so they are read through the scope chain rather than off window.
     */
    const page = {
        get gameId() { return typeof gameId !== 'undefined' ? gameId : undefined; },
        get playersInfo() { return typeof playersInfo !== 'undefined' ? playersInfo : undefined; },
        get playersUnitCount() { return typeof playersUnitCount !== 'undefined' ? playersUnitCount : undefined; },
        get currentTurn() { return typeof currentTurn !== 'undefined' ? currentTurn : undefined; },
        get gameDay() { return typeof gameDay !== 'undefined' ? gameDay : undefined; },
        get axios() { return typeof axios !== 'undefined' ? axios : undefined; },
    };

    function waitForGlobals() {
        const started = Date.now();
        return new Promise((resolve, reject) => {
            const check = () => {
                if (page.gameId !== undefined && page.playersInfo && page.playersUnitCount &&
                    page.currentTurn !== undefined && page.gameDay !== undefined) {
                    resolve();
                } else if (Date.now() - started > GLOBALS_TIMEOUT_MS) {
                    reject(new Error('timed out waiting for AWBW game globals'));
                } else {
                    setTimeout(check, 100);
                }
            };
            check();
        });
    }

    function playerIds() {
        return Object.keys(page.playersInfo || {});
    }

    // ==========================================================================
    // Data
    // ==========================================================================

    /**
     * history.samples[turnIndex][playerId] = {
     *   unitCount, income, armyValue, valuePerUnit, powerMeter, powerCost, activation
     * }
     * activation: 0 none, 1 CO power, 2 super CO power
     */
    const history = { labels: [], days: [], samples: [] };

    let live = null;                 // sample set for the in-progress turn
    let livePowerDetected = {};      // pid -> activation seen during this turn
    let lastPowerState = {};         // pid -> last players_co_power_on value
    let loading = { active: false, done: 0, total: 0 };

    function emptySample() {
        return {
            unitCount: 0, income: 0, armyValue: 0, valuePerUnit: 0,
            powerMeter: 0, powerCost: 0, activation: 0,
        };
    }

    function buildSample(unitData, playerData, activation) {
        const unitCount = unitData?.total || 0;
        const armyValue = unitData?.value || 0;
        return {
            unitCount,
            armyValue,
            income: playerData?.players_income || 0,
            valuePerUnit: unitCount > 0 ? Math.round(armyValue / unitCount) : 0,
            powerMeter: playerData?.players_co_power || 0,
            powerCost: playerData?.players_co_max_spower || playerData?.players_co_max_power || 0,
            activation: activation || 0,
        };
    }

    async function postJson(url, body) {
        if (page.axios) {
            const response = await page.axios.post(url, body);
            return response.data;
        }
        const response = await fetch(url, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        if (!response.ok) throw new Error(`${url} responded ${response.status}`);
        return response.json();
    }

    function fetchTurnData(turnIndex, initial = false) {
        return postJson('/api/game/load_replay.php', {
            gameId: page.gameId,
            turn: turnIndex,
            turnPId: page.currentTurn,
            turnDay: page.gameDay,
            initial,
        });
    }

    /** The replay endpoint occasionally returns a 503 under load. */
    async function fetchTurnWithRetry(turnIndex) {
        try {
            return await fetchTurnData(turnIndex, false);
        } catch {
            await delay(TURN_RETRY_DELAY_MS);
            return fetchTurnData(turnIndex, false);
        }
    }

    /**
     * Replay actions arrive either as objects or JSON strings, and power actions
     * are sometimes wrapped in { Power: {...} }.
     */
    function readActivations(actions) {
        const found = {};
        for (const action of actions || []) {
            let obj = action;
            if (typeof obj === 'string') {
                try { obj = JSON.parse(obj); } catch { continue; }
            }
            if (obj?.Power) obj = obj.Power;
            if (obj?.action !== 'Power') continue;

            const pid = obj.playerId ?? obj.playerID;
            if (pid === undefined || pid === null) continue;
            found[String(pid)] = obj.coPower === 'S' ? 2 : 1;
        }
        return found;
    }

    function appendTurn(day, gameState, activations) {
        const unitCounts = gameState?.players_units_count || {};
        const players = gameState?.players || {};

        const samples = {};
        for (const pid of playerIds()) {
            samples[pid] = buildSample(unitCounts[pid], players[pid], activations[pid]);
        }

        history.labels.push(`D${day}`);
        history.days.push(parseInt(day, 10) || history.days.length + 1);
        history.samples.push(samples);
    }

    /**
     * Keep a turn we could not load in the history anyway, carrying the previous
     * values forward. The point index has to stay lined up with the replay's day
     * selector, otherwise every later turn is appended against the wrong day.
     */
    function appendCarriedTurn(day) {
        const previous = history.samples[history.samples.length - 1];
        const samples = {};
        for (const pid of playerIds()) {
            samples[pid] = { ...(previous?.[pid] || emptySample()), activation: 0 };
        }
        history.labels.push(`D${day}`);
        history.days.push(parseInt(day, 10) || history.days.length + 1);
        history.samples.push(samples);
    }

    async function buildHistory(onProgress) {
        const initialData = await fetchTurnData(0, true);
        const daySelector = initialData?.daySelector || [];
        log('day selector', daySelector);

        if (daySelector.length === 0) {
            // Freshly started game: seed a single point from the live state.
            const samples = {};
            for (const pid of playerIds()) {
                samples[pid] = buildSample(page.playersUnitCount?.[pid], page.playersInfo?.[pid], 0);
            }
            history.labels.push(`D${page.gameDay ?? 1}`);
            history.days.push(Number(page.gameDay) || 1);
            history.samples.push(samples);
            return;
        }

        loading = { active: true, done: 0, total: daySelector.length };

        for (let i = 0; i < daySelector.length; i++) {
            const [day] = String(daySelector[i]).split('_');
            try {
                if (i > 0) await delay(TURN_FETCH_DELAY_MS);
                const turnData = await fetchTurnWithRetry(i);
                appendTurn(day, turnData?.gameState, readActivations(turnData?.actions));
            } catch (e) {
                warn(`could not load turn ${i} (day ${day}), carrying previous values forward:`, e);
                appendCarriedTurn(day);
            }
            loading.done = i + 1;
            if (onProgress) onProgress(loading);
        }

        loading.active = false;
    }

    /** Re-read the in-progress turn from the page globals. */
    function sampleLiveTurn() {
        const day = Number(page.gameDay) || 1;
        const samples = {};

        for (const pid of playerIds()) {
            const playerData = page.playersInfo?.[pid] || {};
            const sample = buildSample(page.playersUnitCount?.[pid], playerData, 0);

            // AWBW updates the income element but not playersInfo during a turn.
            const incomeEl = document.querySelector(`#player${pid} .player-income`);
            if (incomeEl) {
                const parsed = parseInt(incomeEl.textContent.replace(/[^\d-]/g, ''), 10);
                if (!Number.isNaN(parsed)) sample.income = parsed;
            }

            // A power can only be fired on its owner's turn; checking that stops
            // a power that stays active across the turn change being counted twice.
            // Scrubbing a replay drives the same globals, so watch only live play.
            const state = playerData.players_co_power_on || 'N';
            const wasOff = (lastPowerState[pid] || 'N') === 'N';
            if (!inReplay() && wasOff && (state === 'Y' || state === 'S') &&
                String(pid) === String(page.currentTurn)) {
                livePowerDetected[pid] = state === 'S' ? 2 : 1;
                log(`live power: player ${pid} level ${livePowerDetected[pid]}`);
            }
            lastPowerState[pid] = state;

            sample.activation = livePowerDetected[pid] || 0;
            samples[pid] = sample;
        }

        live = { label: `D${day}*`, day, samples };
    }

    /** Poll for a turn that has finished and append it to the history. */
    async function checkForCompletedTurn() {
        if (loading.active) return;
        try {
            const initialData = await fetchTurnData(0, true);
            const daySelector = initialData?.daySelector || [];
            if (daySelector.length <= history.labels.length) return;

            log(`new turns: ${history.labels.length} -> ${daySelector.length}`);
            for (let i = history.labels.length; i < daySelector.length; i++) {
                const [day] = String(daySelector[i]).split('_');
                try {
                    const turnData = await fetchTurnWithRetry(i);
                    appendTurn(day, turnData?.gameState, readActivations(turnData?.actions));
                } catch (e) {
                    warn(`could not load turn ${i} (day ${day}), carrying previous values forward:`, e);
                    appendCarriedTurn(day);
                }
                if (i + 1 < daySelector.length) await delay(TURN_FETCH_DELAY_MS);
            }

            // The replay endpoint does not always report the power action, so a
            // power we watched happen live is copied onto the turn that just ended.
            const lastIndex = history.samples.length - 1;
            for (const pid of playerIds()) {
                if (livePowerDetected[pid] && history.samples[lastIndex]?.[pid]) {
                    history.samples[lastIndex][pid].activation = livePowerDetected[pid];
                }
            }
            livePowerDetected = {};
            requestRender();
        } catch (e) {
            warn('failed to check for new turns:', e);
        }
    }

    // ---- derived values -------------------------------------------------------

    /**
     * Index of the turn the replay viewer is currently showing, or null when no
     * replay is open.
     *
     * AWBW drives its replay controls with a Vue component whose selected option
     * indexes the same turn list this widget builds its history from (the
     * replay's `options` and the API's `daySelector` are the same entries in
     * the same order), so the index can be used directly.
     *
     * The component is read as a bare global, never as window.replayControlsVue:
     * AWBW declares it with a top-level `const` (since 2026-11-30; `var` before),
     * which is in scope here but is not a property of window. Vue 2 also leaves
     * the instance on its root element, which covers a rename.
     */
    function replayControlsComponent(controls) {
        if (typeof replayControlsVue !== 'undefined' && replayControlsVue) return replayControlsVue;
        return controls.__vue__ || null;
    }

    function replayPosition() {
        if (!settings.followReplay) return null;
        try {
            const controls = document.querySelector('.replay-controls');
            // Inline display is what AWBW toggles; cheap enough to read per frame.
            if (!controls || controls.style.display === 'none') return null;
            const index = replayControlsComponent(controls)?.selected?.index;
            return Number.isInteger(index) ? index : null;
        } catch {
            return null;
        }
    }

    function inReplay() {
        return replayPosition() !== null;
    }

    /** History points to show: everything, or everything up to the replay. */
    function visibleSamples() {
        const position = replayPosition();
        if (position === null) return history.samples.length;
        return clamp(position + 1, 1, history.samples.length);
    }

    /**
     * Points actually drawn. Two cases leave the live turn out: while the
     * history is still streaming in it belongs at the right-hand end and would
     * invent a straight line across the turns that have not loaded yet, and
     * during a replay it holds the state of whatever turn is being watched,
     * which the history already covers.
     */
    function pointCount() {
        const live_ = live && !loading.active && !inReplay() ? 1 : 0;
        return visibleSamples() + live_;
    }

    /**
     * Horizontal span the points are spread over. During loading this is the
     * full match, so the line grows across the plot instead of being restretched
     * to the full width on every new turn.
     */
    function pointSpan() {
        const total = loading.active && loading.total > 1 ? loading.total : pointCount();
        return Math.max(1, total - 1);
    }

    function sampleAt(index, pid) {
        if (index < history.samples.length) return history.samples[index][pid] || emptySample();
        return live?.samples[pid] || emptySample();
    }

    function axisMaximum(series) {
        if (series.fixedMax) return series.fixedMax;

        let max = 0;
        const n = pointCount();
        for (let i = 0; i < n; i++) {
            for (const pid of playerIds()) {
                const value = series.value(sampleAt(i, pid));
                if (value > max) max = value;
            }
        }
        return Math.max(series.floor, Math.ceil((max * 1.1) / series.step) * series.step);
    }

    function powerTotals(pid) {
        let cop = 0;
        let scop = 0;
        // Counts stop at the replay position too, or the header would give away
        // powers that have not been watched yet.
        const limit = visibleSamples();
        for (let i = 0; i < limit; i++) {
            const activation = history.samples[i]?.[pid]?.activation;
            if (activation === 1) cop++;
            else if (activation === 2) scop++;
        }
        if (!inReplay()) {
            if (livePowerDetected[pid] === 1) cop++;
            else if (livePowerDetected[pid] === 2) scop++;
        }
        return { cop, scop };
    }

    function formatHeaderValue(series, pid) {
        if (series.key === 'power') {
            const { cop, scop } = powerTotals(pid);
            if (!cop && !scop) return '-';
            const parts = [];
            if (cop) parts.push(`${cop}P`);
            if (scop) parts.push(`${scop}S`);
            return parts.join(' ');
        }
        // Normally the current state, even mid-load: it comes from the page's
        // own globals and is the most useful number to show. During a replay it
        // has to match the plot instead of the end of the match.
        const sample = inReplay()
            ? history.samples[visibleSamples() - 1]?.[pid]
            : (live?.samples[pid] || history.samples[history.samples.length - 1]?.[pid]);
        if (!sample) return '--';
        return series.format(series.value(sample));
    }

    // ==========================================================================
    // Player colours
    // ==========================================================================

    let playerColors = {};

    function parseRgb(color) {
        const match = String(color).match(/(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
        if (!match) return { r: 128, g: 128, b: 128 };
        return { r: +match[1], g: +match[2], b: +match[3] };
    }

    function isLightColor(color) {
        const { r, g, b } = parseRgb(color);
        return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.55;
    }

    function contrastBackground(color) {
        return isLightColor(color) ? 'rgba(40, 40, 40, 0.9)' : 'rgba(240, 230, 200, 0.95)';
    }

    function chipStyle(color) {
        return `background: ${contrastBackground(color)}; color: ${color}; border-color: ${color};`;
    }

    /**
     * Player cards carry their colour as a gradient on the card header. Prefer
     * matching a card to its player id, and fall back to card order.
     */
    function refreshPlayerColors() {
        const cards = Array.from(document.querySelectorAll('.player-overview-container'));
        const colorOf = (card) => {
            const header = card?.querySelector('header');
            const match = header?.style.background.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
            return match ? `rgb(${match[1]}, ${match[2]}, ${match[3]})` : null;
        };

        const ids = playerIds();
        const next = {};
        ids.forEach((pid, index) => {
            const owned = document.getElementById(`player${pid}`);
            const card = owned?.closest('.player-overview-container') || cards[index];
            next[pid] = colorOf(card) || playerColors[pid] || DEFAULT_COLORS[index % DEFAULT_COLORS.length];
        });
        playerColors = next;
    }

    function playerColor(pid, index) {
        return playerColors[pid] || DEFAULT_COLORS[index % DEFAULT_COLORS.length];
    }

    // ==========================================================================
    // Styles
    // ==========================================================================

    const STYLE_ID = 'awbw-match-stats-styles';
    const FONT_ID = 'awbw-match-stats-font';

    function injectStyles() {
        if (!document.getElementById(FONT_ID)) {
            const font = document.createElement('link');
            font.id = FONT_ID;
            font.rel = 'stylesheet';
            font.href = 'https://fonts.googleapis.com/css2?family=Press+Start+2P&display=swap';
            document.head.appendChild(font);
        }
        if (document.getElementById(STYLE_ID)) return;

        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = `
            .awbw-ms {
                width: 100%;
                margin-top: 12px;
                font-family: 'Press Start 2P', 'Courier New', monospace;
                --ms-ink: #1a1a1a;
                --ms-paper: #f0e6c8;
                --ms-paper-dark: #e8dfc0;
                --ms-edge: #5a5a5a;
            }
            .awbw-ms.awbw-ms-hidden { display: none; }

            .awbw-ms .awbw-ms-frame {
                background: var(--ms-paper);
                border: 3px solid var(--ms-edge);
                overflow: hidden;
            }

            .awbw-ms .awbw-ms-header {
                display: flex;
                justify-content: space-between;
                align-items: center;
                gap: 6px;
                padding: 4px 6px;
                background: linear-gradient(180deg, #4a7cbd 0%, #2a5a9d 100%);
                border-bottom: 2px solid #1a3a6d;
            }

            .awbw-ms .awbw-ms-title {
                font-size: 8px;
                color: #fff;
                text-shadow: 1px 1px 0 #1a3a6d;
                white-space: nowrap;
                overflow: hidden;
                text-overflow: ellipsis;
            }

            .awbw-ms .awbw-ms-values {
                display: flex;
                gap: 4px;
                font-size: 8px;
                margin-left: auto;
            }

            .awbw-ms .awbw-ms-chip {
                padding: 2px 4px;
                border: 2px solid #000;
                color: var(--ms-ink);
                font-weight: bold;
                white-space: nowrap;
            }

            .awbw-ms .awbw-ms-gear {
                flex: 0 0 auto;
                width: 16px;
                height: 16px;
                padding: 0;
                line-height: 1;
                font-size: 9px;
                color: #fff;
                background: rgba(0, 0, 0, 0.25);
                border: 1px solid rgba(255, 255, 255, 0.45);
                cursor: pointer;
                opacity: 0.65;
                transition: opacity 0.15s;
            }
            .awbw-ms .awbw-ms-gear:hover { opacity: 1; }

            .awbw-ms .awbw-ms-plot {
                position: relative;
                background: var(--ms-paper-dark);
                cursor: pointer;
                overflow: hidden;
            }

            .awbw-ms .awbw-ms-grid {
                position: absolute;
                inset: 0;
                background:
                    linear-gradient(90deg, rgba(90, 90, 90, 0.12) 1px, transparent 1px),
                    linear-gradient(0deg, rgba(90, 90, 90, 0.12) 1px, transparent 1px);
                background-size: 20px 20px;
                pointer-events: none;
            }

            .awbw-ms canvas {
                position: absolute;
                inset: 0;
                width: 100%;
                height: 100%;
            }

            .awbw-ms .awbw-ms-axis {
                position: absolute;
                bottom: 2px;
                font-size: 6px;
                color: #6a6a5a;
                pointer-events: none;
            }
            .awbw-ms .awbw-ms-axis.left { left: 4px; }
            .awbw-ms .awbw-ms-axis.right { right: 4px; }

            .awbw-ms .awbw-ms-progress {
                position: absolute;
                top: 3px;
                left: 4px;
                padding: 1px 3px;
                font-size: 6px;
                color: #2a5a9d;
                background: rgba(240, 230, 200, 0.85);
                border: 1px solid rgba(42, 90, 157, 0.4);
                pointer-events: none;
            }
            .awbw-ms .awbw-ms-progress[hidden] { display: none; }

            .awbw-ms .awbw-ms-status {
                position: absolute;
                inset: 0;
                display: flex;
                align-items: center;
                justify-content: center;
                text-align: center;
                padding: 0 8px;
                font-size: 7px;
                line-height: 1.6;
                color: #5a5a5a;
                pointer-events: none;
            }

            /* Settings live on <body> so the Maximise transform on the player
               panel cannot clip them or offset fixed positioning. */
            .awbw-ms-settings {
                position: fixed;
                z-index: 2147483000;
                width: 210px;
                padding: 8px;
                background: #f0e6c8;
                border: 3px solid #5a5a5a;
                box-shadow: 3px 3px 0 rgba(0, 0, 0, 0.35);
                font-family: 'Press Start 2P', 'Courier New', monospace;
                font-size: 7px;
                line-height: 1.9;
                color: #1a1a1a;
            }
            .awbw-ms-settings h4 {
                margin: 0 0 6px;
                font-size: 8px;
                color: #2a5a9d;
            }
            .awbw-ms-settings label {
                display: flex;
                align-items: center;
                gap: 5px;
                cursor: pointer;
                user-select: none;
            }
            .awbw-ms-settings input[type="checkbox"] { margin: 0; cursor: pointer; }
            .awbw-ms-settings input[type="number"] {
                width: 44px;
                font-family: inherit;
                font-size: 7px;
                padding: 1px 2px;
                border: 2px solid #5a5a5a;
                background: #fff;
            }
            .awbw-ms-settings hr {
                border: 0;
                border-top: 2px solid rgba(90, 90, 90, 0.35);
                margin: 6px 0;
            }
            .awbw-ms-settings .awbw-ms-row {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 6px;
            }
            .awbw-ms-settings .awbw-ms-foot {
                margin-top: 6px;
                display: flex;
                align-items: center;
                justify-content: space-between;
                color: #6a6a5a;
            }
            .awbw-ms-settings button {
                font-family: inherit;
                font-size: 7px;
                padding: 3px 5px;
                cursor: pointer;
                border: 2px solid #5a5a5a;
                background: #e8dfc0;
            }
            .awbw-ms-settings button:hover { background: #fff; }
        `;
        document.head.appendChild(style);
    }

    // ==========================================================================
    // Widget
    // ==========================================================================

    let host = null;         // .game-player-info
    let widget = null;
    let titleEl = null;
    let valuesEl = null;
    let plotEl = null;
    let statusEl = null;
    let progressEl = null;
    let canvas = null;
    let ctx = null;
    let settingsEl = null;

    let currentIndex = 0;
    let previousIndex = null;
    let transitionStart = 0;
    let cycleStart = 0;
    let paused = false;
    let ready = false;

    function activeSeries() {
        const enabled = SERIES.filter((s) => !settings.disabled[s.key]);
        return enabled.length ? enabled : SERIES;
    }

    function currentSeries() {
        const list = activeSeries();
        return list[clamp(currentIndex, 0, list.length - 1)];
    }

    function buildWidget() {
        widget = document.createElement('div');
        widget.className = 'awbw-ms';
        widget.id = 'awbw-stat-widget';
        widget.innerHTML = `
            <div class="awbw-ms-frame">
                <div class="awbw-ms-header">
                    <span class="awbw-ms-title"></span>
                    <span class="awbw-ms-values"></span>
                    <button class="awbw-ms-gear" type="button" title="Match Stats settings" aria-label="Match Stats settings">&#9881;</button>
                </div>
                <div class="awbw-ms-plot">
                    <div class="awbw-ms-grid"></div>
                    <canvas></canvas>
                    <span class="awbw-ms-axis left"></span>
                    <span class="awbw-ms-axis right"></span>
                    <span class="awbw-ms-progress" hidden></span>
                    <div class="awbw-ms-status">Loading match history…</div>
                </div>
            </div>
        `;

        titleEl = widget.querySelector('.awbw-ms-title');
        valuesEl = widget.querySelector('.awbw-ms-values');
        plotEl = widget.querySelector('.awbw-ms-plot');
        statusEl = widget.querySelector('.awbw-ms-status');
        progressEl = widget.querySelector('.awbw-ms-progress');
        canvas = widget.querySelector('canvas');
        ctx = canvas.getContext('2d');

        plotEl.addEventListener('click', () => step(1));
        plotEl.addEventListener('contextmenu', (e) => { e.preventDefault(); step(-1); });
        widget.querySelector('.awbw-ms-gear').addEventListener('click', (e) => {
            e.stopPropagation();
            toggleSettings();
        });
        widget.addEventListener('mouseenter', () => { paused = settings.pauseOnHover; });
        widget.addEventListener('mouseleave', () => { paused = false; });

        return widget;
    }

    function setStatus(text) {
        if (!statusEl) return;
        statusEl.textContent = text || '';
        statusEl.style.display = text ? '' : 'none';
    }

    /** Corner badge shown while past turns are still being fetched. */
    function updateLoadingBadge() {
        if (!progressEl) return;
        if (loading.active && loading.total) {
            progressEl.textContent = `LOADING ${loading.done}/${loading.total}`;
            progressEl.hidden = false;
        } else {
            progressEl.hidden = true;
        }
    }

    function updateHeader() {
        const series = currentSeries();
        if (titleEl) titleEl.textContent = series.title;

        if (valuesEl) {
            valuesEl.innerHTML = playerIds()
                .map((pid, index) => {
                    const color = playerColor(pid, index);
                    return `<span class="awbw-ms-chip" style="${chipStyle(color)}">${formatHeaderValue(series, pid)}</span>`;
                })
                .join('');
        }

        const left = widget?.querySelector('.awbw-ms-axis.left');
        const right = widget?.querySelector('.awbw-ms-axis.right');
        if (left) left.textContent = history.days.length ? `D${history.days[0]}` : '';
        if (right) {
            // Label whatever the plot actually reaches: the replay position, the
            // last turn fetched mid-load, or the live turn.
            const lastDay = history.days.length ? `D${history.days[visibleSamples() - 1]}` : '';
            right.textContent = (live && !loading.active && !inReplay()) ? live.label : lastDay;
        }
    }

    // ---- navigation -----------------------------------------------------------

    function goTo(index, animate = true) {
        const list = activeSeries();
        const next = ((index % list.length) + list.length) % list.length;
        if (animate && next !== currentIndex) {
            previousIndex = currentIndex;
            transitionStart = performance.now();
        }
        currentIndex = next;
        cycleStart = performance.now();
        updateHeader();
        requestRender();
    }

    function step(direction) {
        goTo(currentIndex + direction);
    }

    function switchStat(keyOrIndex) {
        const list = activeSeries();
        const index = typeof keyOrIndex === 'number'
            ? keyOrIndex
            : list.findIndex((s) => s.key === keyOrIndex);
        if (index < 0 || index >= list.length) {
            warn(`unknown graph: ${keyOrIndex}`);
            return;
        }
        goTo(index);
    }

    // ==========================================================================
    // Layout
    // ==========================================================================

    let hostHeightBase = null;    // panel height as AWBW set it, without us
    let hostHeightWritten = null; // the last value we wrote, to spot outside changes
    let applyingLayout = false;
    let layoutQueued = false;
    let collapsed = false;
    let widgetExtraCache = 34;   // header + borders, until first measured

    /** Ratio between rendered size and layout size (Maximise scales the panel). */
    function visualScale(el) {
        const width = el.offsetWidth;
        if (!width) return 1;
        return el.getBoundingClientRect().width / width;
    }

    function outerHeight(el) {
        const style = getComputedStyle(el);
        return el.offsetHeight + parseFloat(style.marginTop || 0) + parseFloat(style.marginBottom || 0);
    }

    const ANCHOR_SELECTOR = '.player-overview-container, .scryline-widget-container';

    /**
     * The element we sit under: the last player card, or the Scryline widget
     * when that is installed. Deliberately not lastElementChild, which is the
     * "hide eliminated" button whenever a player has been knocked out.
     */
    function anchorElement() {
        const candidates = host.querySelectorAll(ANCHOR_SELECTOR);
        return candidates[candidates.length - 1] || null;
    }

    /**
     * Line up with the anchor. The panel is a centred flex column, so where an
     * element lands is its margins plus however much the panel centres it.
     * Copying the margins (rather than offsetLeft, which has the centring
     * baked in and would get centred again) puts an equal-width widget
     * exactly underneath.
     */
    function matchAnchorBox() {
        const anchor = anchorElement();
        if (!anchor?.offsetWidth) return;
        const style = getComputedStyle(anchor);
        widget.style.width = `${anchor.offsetWidth}px`;
        widget.style.marginLeft = style.marginLeft;
        widget.style.marginRight = style.marginRight;
    }

    /** Keep the widget below the cards when AWBW rebuilds the panel. */
    function placeWidget() {
        const anchor = anchorElement();
        if (!anchor) {
            if (widget.parentElement !== host) host.appendChild(widget);
            return;
        }
        if (anchor !== widget && anchor.nextElementSibling !== widget) {
            anchor.after(widget);
        }
    }

    /**
     * Work out how much room the panel can actually give us, in layout pixels.
     *
     * Under Maximise the panel is transform-scaled and capped at 60vh with
     * scrolling just below that, so the widget has to shrink. Without Maximise
     * the panel has an explicit height that we grow instead.
     */
    function fitToPanel() {
        if (!widget || !host || !widget.isConnected) return;
        applyingLayout = true;

        try {
            placeWidget();
            matchAnchorBox();

            const scale = visualScale(host);
            const hostRect = host.getBoundingClientRect();
            const style = getComputedStyle(host);

            const preferred = clamp(settings.graphHeight, MIN_GRAPH_HEIGHT, 400);
            // Header, borders and margin: everything of ours that is not the plot.
            // Cached because a collapsed widget measures zero.
            if (!collapsed) widgetExtraCache = outerHeight(widget) - (plotEl?.offsetHeight || 0);
            const widgetExtra = widgetExtraCache;

            // Everything in the panel other than us, in layout pixels.
            const contentWithoutUs = Math.max(0, host.scrollHeight - outerHeight(widget));

            const declaredMax = style.maxHeight && style.maxHeight !== 'none'
                ? parseFloat(style.maxHeight)
                : Infinity;

            // Only ration space when the panel is actually pinned and capped, as
            // Maximise does. In normal AWBW layout the panel sits in the document
            // flow and simply grows, so taking a share of the viewport would
            // shrink the graph for no reason. Embedders can opt out entirely via
            // AWBW_MATCH_STATS_CONFIG.fitToPanel, see hostConfig.
            const capped = hostConfig.fitToPanel && (Number.isFinite(declaredMax) ||
                style.position === 'fixed' || style.position === 'sticky');

            let plotHeight = preferred;
            if (capped) {
                const viewportRoom = (window.innerHeight * PANEL_HEIGHT_BUDGET - hostRect.top) / scale;
                const limit = Math.min(declaredMax, viewportRoom);
                plotHeight = Math.min(preferred, limit - contentWithoutUs - widgetExtra);
            }

            if (plotHeight < HIDE_BELOW_HEIGHT) {
                if (!collapsed) {
                    collapsed = true;
                    widget.classList.add('awbw-ms-hidden');
                    // Always reported: a silently missing widget is confusing.
                    warn('not enough room in the player panel for the graph, hiding it. ' +
                        'A taller window, or a smaller height in the settings panel, will bring it back.');
                }
            } else {
                if (collapsed) {
                    collapsed = false;
                    widget.classList.remove('awbw-ms-hidden');
                }
                plotEl.style.height = `${Math.round(clamp(plotHeight, MIN_GRAPH_HEIGHT, preferred))}px`;
            }

            growHostIfNeeded();
            resizeCanvas();
        } finally {
            applyingLayout = false;
        }
    }

    /**
     * Without Maximise the panel has an explicit inline height that would clip
     * us, so we add our height on top. AWBW rewrites that height on its own, so
     * the base is re-read every time rather than accumulated.
     */
    function growHostIfNeeded() {
        const style = getComputedStyle(host);
        if (style.maxHeight && style.maxHeight !== 'none') {
            // Height-capped (Maximise): the panel sizes itself, leave it alone.
            releaseHostHeight();
            return;
        }
        if (!host.style.height) {
            hostHeightBase = null;
            hostHeightWritten = null;
            return;
        }
        if (host.style.height !== hostHeightWritten) {
            hostHeightBase = parseFloat(host.style.height);
        }
        if (!Number.isFinite(hostHeightBase)) return;

        const target = `${Math.round(hostHeightBase + (collapsed ? 0 : outerHeight(widget)))}px`;
        if (host.style.height !== target) {
            host.style.height = target;
        }
        hostHeightWritten = target;
    }

    function releaseHostHeight() {
        if (hostHeightWritten && host.style.height === hostHeightWritten && hostHeightBase != null) {
            host.style.height = `${Math.round(hostHeightBase)}px`;
        }
        hostHeightBase = null;
        hostHeightWritten = null;
    }

    function resizeCanvas() {
        if (!canvas || !plotEl) return;
        const cssWidth = plotEl.clientWidth;
        const cssHeight = plotEl.clientHeight;
        if (!cssWidth || !cssHeight) return;

        // Render at the size the panel is actually painted at, so the canvas
        // stays sharp when Maximise scales the panel up.
        const scale = visualScale(plotEl) * Math.min(window.devicePixelRatio || 1, 2);
        const backingWidth = Math.round(cssWidth * scale);
        const backingHeight = Math.round(cssHeight * scale);

        if (canvas.width !== backingWidth || canvas.height !== backingHeight) {
            canvas.width = backingWidth;
            canvas.height = backingHeight;
        }
        ctx.setTransform(scale, 0, 0, scale, 0, 0);
        requestRender();
    }

    function scheduleLayout() {
        if (layoutQueued) return;
        layoutQueued = true;
        requestAnimationFrame(() => {
            layoutQueued = false;
            fitToPanel();
        });
    }

    function observeLayout() {
        if (typeof ResizeObserver !== 'undefined') {
            const resizeObserver = new ResizeObserver(() => scheduleLayout());
            resizeObserver.observe(host);
            const cards = host.querySelector('.player-overview-container');
            if (cards) resizeObserver.observe(cards);
            cleanups.push(() => resizeObserver.disconnect());
        }

        // Maximise and AWBW both rewrite the panel's inline height and classes,
        // and AWBW adds/removes cards when a player is eliminated.
        const mutationObserver = new MutationObserver((records) => {
            if (applyingLayout) return;
            if (records.some((r) => r.type === 'childList' && [...r.addedNodes, ...r.removedNodes].includes(widget))) {
                return;
            }
            scheduleLayout();
        });
        mutationObserver.observe(host, {
            attributes: true,
            attributeFilter: ['style', 'class'],
            childList: true,
        });
        mutationObserver.observe(document.body, { attributes: true, attributeFilter: ['class'] });
        cleanups.push(() => mutationObserver.disconnect());

        const onResize = () => scheduleLayout();
        window.addEventListener('resize', onResize);
        cleanups.push(() => window.removeEventListener('resize', onResize));
    }

    // ==========================================================================
    // Rendering
    // ==========================================================================

    const SNAP = 2;                 // retro pixel grid, in layout pixels
    const PADDING = { left: 6, right: 6, top: 12, bottom: 14 };

    let renderQueued = false;
    let rafId = null;
    let lastFrameAt = 0;
    let frameCount = 0;
    let visible = true;
    let lastReplayPosition = null;

    function requestRender() {
        renderQueued = true;
    }

    function easeInOut(t) {
        return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    }

    function geometry() {
        const width = plotEl.clientWidth;
        const heightPx = plotEl.clientHeight;
        return {
            width,
            height: heightPx,
            innerWidth: width - PADDING.left - PADDING.right,
            innerHeight: heightPx - PADDING.top - PADDING.bottom,
        };
    }

    function seriesPoints(series, geom, max, wobble) {
        const n = pointCount();
        const span = pointSpan();
        const ids = playerIds();
        const result = [];

        ids.forEach((pid, index) => {
            // Fan the idle wobble out around the middle so 3+ player games do
            // not have every line drifting together.
            const spread = ids.length > 1 ? (index / (ids.length - 1)) * 2 - 1 : 0;
            const offset = wobble * spread;

            const points = [];
            for (let i = 0; i < n; i++) {
                const sample = sampleAt(i, pid);
                const value = series.value(sample);
                const x = Math.round((PADDING.left + (i / span) * geom.innerWidth) / SNAP) * SNAP;
                const raw = PADDING.top + geom.innerHeight - (max ? (value / max) * geom.innerHeight : 0);
                const y = clamp(
                    Math.round((raw + offset) / SNAP) * SNAP,
                    PADDING.top,
                    geom.height - PADDING.bottom
                );
                points.push({ x, y, activation: sample.activation || 0 });
            }
            result.push({ pid, color: playerColor(pid, index), points });
        });

        return result;
    }

    function drawSeries(series, geom, alpha) {
        const max = axisMaximum(series);
        const wobble = settings.idleAnimation ? Math.sin(frameCount * 0.03) * 1.5 : 0;
        const lines = seriesPoints(series, geom, max, wobble);

        ctx.save();
        ctx.globalAlpha = alpha;

        for (const { color, points } of lines) {
            if (!points.length) continue;
            const { r, g, b } = parseRgb(color);
            const baseline = geom.height - PADDING.bottom;

            ctx.beginPath();
            ctx.moveTo(points[0].x, baseline);
            points.forEach((p) => ctx.lineTo(p.x, p.y));
            ctx.lineTo(points[points.length - 1].x, baseline);
            ctx.closePath();
            ctx.fillStyle = `rgba(${r}, ${g}, ${b}, 0.15)`;
            ctx.fill();

            ctx.beginPath();
            ctx.strokeStyle = color;
            ctx.lineWidth = 2;
            points.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
            ctx.stroke();

            if (series.markers) drawActivationMarkers(points, color);

            const last = points[points.length - 1];
            ctx.fillStyle = color;
            ctx.fillRect(last.x - 4, last.y - 4, 8, 8);
            ctx.strokeStyle = '#000';
            ctx.lineWidth = 1;
            ctx.strokeRect(last.x - 4, last.y - 4, 8, 8);
        }

        drawAxisLabel(series, geom, max);
        ctx.restore();
    }

    function drawActivationMarkers(points, color) {
        const size = 16;
        points.forEach((point, i) => {
            if (!point.activation) return;
            // The meter reads zero once a power fires, so the badge sits at the
            // height of the previous turn: where the meter actually peaked.
            const y = i > 0 ? points[i - 1].y : point.y;

            ctx.fillStyle = contrastBackground(color);
            ctx.fillRect(point.x - size / 2, y - size / 2, size, size);
            ctx.strokeStyle = color;
            ctx.lineWidth = 2;
            ctx.strokeRect(point.x - size / 2, y - size / 2, size, size);

            ctx.fillStyle = color;
            ctx.font = '8px "Press Start 2P", monospace';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(point.activation === 2 ? 'S' : 'P', point.x, y);
        });
    }

    function drawAxisLabel(series, geom, max) {
        ctx.fillStyle = 'rgba(90, 90, 80, 0.55)';
        ctx.font = '6px "Press Start 2P", monospace';
        ctx.textAlign = 'right';
        ctx.textBaseline = 'top';
        ctx.fillText(series.format(max), geom.width - PADDING.right, 2);
    }

    function drawCycleProgress(geom, now) {
        if (!settings.autoCycle || paused || activeSeries().length < 2) return;
        const progress = clamp((now - cycleStart) / (settings.cycleSeconds * 1000), 0, 1);
        ctx.fillStyle = 'rgba(42, 90, 157, 0.35)';
        ctx.fillRect(0, 0, geom.width * progress, 2);
    }

    function drawPips(geom) {
        const list = activeSeries();
        if (list.length < 2) return;
        const size = 3;
        const gap = 5;
        const total = list.length * size + (list.length - 1) * (gap - size);
        let x = (geom.width - total) / 2;
        const y = geom.height - 6;

        list.forEach((_, index) => {
            ctx.fillStyle = index === currentIndex ? 'rgba(42, 90, 157, 0.85)' : 'rgba(90, 90, 80, 0.3)';
            ctx.fillRect(Math.round(x), y, size, size);
            x += gap;
        });
    }

    function drawLoadingProgress(geom) {
        if (!loading.active || !loading.total) return;
        const progress = clamp(loading.done / loading.total, 0, 1);
        ctx.fillStyle = 'rgba(42, 90, 157, 0.25)';
        ctx.fillRect(0, geom.height - 2, geom.width * progress, 2);
    }

    function render(now) {
        if (!ctx || !plotEl || !ready) return;
        const geom = geometry();
        if (!geom.width || !geom.height) return;

        ctx.clearRect(0, 0, geom.width, geom.height);

        const list = activeSeries();
        const series = list[clamp(currentIndex, 0, list.length - 1)];

        const transition = previousIndex !== null
            ? clamp((now - transitionStart) / TRANSITION_MS, 0, 1)
            : 1;

        if (transition < 1 && previousIndex !== null && list[previousIndex]) {
            const eased = easeInOut(transition);
            drawSeries(list[previousIndex], geom, 1 - eased);

            ctx.save();
            ctx.beginPath();
            ctx.rect(0, 0, geom.width * eased, geom.height);
            ctx.clip();
            drawSeries(series, geom, 1);
            ctx.restore();

            // Leading edge of the wipe.
            ctx.fillStyle = 'rgba(42, 90, 157, 0.45)';
            ctx.fillRect(Math.round(geom.width * eased) - 1, 0, 2, geom.height);
        } else {
            if (previousIndex !== null) previousIndex = null;
            drawSeries(series, geom, 1);
        }

        drawCycleProgress(geom, now);
        drawPips(geom);
        drawLoadingProgress(geom);
    }

    function tick(now) {
        rafId = requestAnimationFrame(tick);
        if (document.hidden) return;

        // Stepping through a replay has to redraw straight away rather than
        // waiting for the once-a-second live sample.
        const position = replayPosition();
        if (position !== lastReplayPosition) {
            lastReplayPosition = position;
            updateHeader();
            requestRender();
        }

        // Idle motion and rotation only run while the widget is actually on
        // screen, but an explicit render request always goes through so the
        // graph is already drawn by the time it scrolls into view.
        const animating = visible && (
            settings.idleAnimation || previousIndex !== null ||
            (settings.autoCycle && !paused) || loading.active
        );
        if (!animating && !renderQueued) return;
        if (now - lastFrameAt < 1000 / TARGET_FPS) return;

        lastFrameAt = now;
        renderQueued = false;
        frameCount++;

        if (visible && settings.autoCycle && !paused && activeSeries().length > 1 &&
            now - cycleStart >= settings.cycleSeconds * 1000) {
            step(1);
        }

        render(now);
    }

    function startRenderLoop() {
        if (rafId) cancelAnimationFrame(rafId);
        cycleStart = performance.now();
        rafId = requestAnimationFrame(tick);
    }

    // ==========================================================================
    // Settings panel
    // ==========================================================================

    function toggleSettings() {
        if (settingsEl) {
            closeSettings();
            return;
        }
        openSettings();
    }

    function openSettings() {
        settingsEl = document.createElement('div');
        settingsEl.className = 'awbw-ms-settings';

        const graphRows = SERIES.map((series) => `
            <label><input type="checkbox" data-graph="${series.key}"${settings.disabled[series.key] ? '' : ' checked'}> ${series.title}</label>
        `).join('');

        settingsEl.innerHTML = `
            <h4>MATCH STATS</h4>
            <label><input type="checkbox" data-setting="autoCycle"${settings.autoCycle ? ' checked' : ''}> Auto-rotate</label>
            <div class="awbw-ms-row"><span>Seconds</span><input type="number" data-setting="cycleSeconds" min="2" max="120" value="${settings.cycleSeconds}"></div>
            <div class="awbw-ms-row"><span>Height</span><input type="number" data-setting="graphHeight" min="${MIN_GRAPH_HEIGHT}" max="400" step="10" value="${settings.graphHeight}"></div>
            <label><input type="checkbox" data-setting="idleAnimation"${settings.idleAnimation ? ' checked' : ''}> Idle motion</label>
            <label><input type="checkbox" data-setting="pauseOnHover"${settings.pauseOnHover ? ' checked' : ''}> Pause on hover</label>
            <label title="While watching a replay, stop the graphs at the turn you are on"><input type="checkbox" data-setting="followReplay"${settings.followReplay ? ' checked' : ''}> Follow replay</label>
            <hr>
            ${graphRows}
            <div class="awbw-ms-foot">
                <span>v${VERSION}</span>
                <button type="button" data-action="reset">Reset</button>
            </div>
        `;

        document.body.appendChild(settingsEl);
        positionSettings();

        settingsEl.addEventListener('click', (e) => e.stopPropagation());
        settingsEl.addEventListener('change', onSettingsChange);
        settingsEl.addEventListener('input', onSettingsChange);
        settingsEl.querySelector('[data-action="reset"]').addEventListener('click', () => {
            settings = { ...DEFAULT_SETTINGS, disabled: {} };
            saveSettings();
            closeSettings();
            openSettings();
            scheduleLayout();
            updateHeader();
        });

        document.addEventListener('click', closeSettings);
        window.addEventListener('resize', positionSettings);
        window.addEventListener('scroll', positionSettings, true);
    }

    function positionSettings() {
        if (!settingsEl || !widget) return;
        const anchor = widget.querySelector('.awbw-ms-gear').getBoundingClientRect();
        const box = settingsEl.getBoundingClientRect();
        const left = clamp(anchor.right - box.width, 4, window.innerWidth - box.width - 4);
        const below = anchor.bottom + 4;
        const top = below + box.height > window.innerHeight - 4
            ? Math.max(4, anchor.top - box.height - 4)
            : below;
        settingsEl.style.left = `${Math.round(left)}px`;
        settingsEl.style.top = `${Math.round(top)}px`;
    }

    function closeSettings() {
        if (!settingsEl) return;
        settingsEl.remove();
        settingsEl = null;
        document.removeEventListener('click', closeSettings);
        window.removeEventListener('resize', positionSettings);
        window.removeEventListener('scroll', positionSettings, true);
    }

    function onSettingsChange(event) {
        const target = event.target;
        const key = target.dataset.setting;
        const graph = target.dataset.graph;

        if (key) {
            if (target.type === 'checkbox') {
                settings[key] = target.checked;
            } else {
                const value = Number(target.value);
                if (!Number.isFinite(value)) return;
                if (key === 'cycleSeconds') settings[key] = clamp(value, 2, 120);
                else if (key === 'graphHeight') settings[key] = clamp(value, MIN_GRAPH_HEIGHT, 400);
                else settings[key] = value;
            }
        } else if (graph) {
            if (target.checked) delete settings.disabled[graph];
            else settings.disabled[graph] = true;

            // Keep the visible graph valid after a toggle.
            currentIndex = clamp(currentIndex, 0, Math.max(0, activeSeries().length - 1));
            previousIndex = null;
        } else {
            return;
        }

        saveSettings();
        cycleStart = performance.now();
        scheduleLayout();
        updateHeader();
        requestRender();
    }

    // ==========================================================================
    // Lifecycle
    // ==========================================================================

    const cleanups = [];
    let intervals = [];

    function mount() {
        host = document.querySelector('.game-player-info');
        if (!host) {
            warn('no .game-player-info panel on this page');
            return false;
        }

        injectStyles();
        refreshPlayerColors();
        buildWidget();

        placeWidget();
        plotEl.style.height = `${settings.graphHeight}px`;
        observeLayout();
        scheduleLayout();

        if (typeof IntersectionObserver !== 'undefined') {
            const io = new IntersectionObserver((entries) => {
                const nowVisible = entries.some((entry) => entry.isIntersecting);
                if (nowVisible && !visible) requestRender();
                visible = nowVisible;
            }, { threshold: 0 });
            io.observe(widget);
            cleanups.push(() => io.disconnect());
        }

        const onVisibility = () => requestRender();
        document.addEventListener('visibilitychange', onVisibility);
        cleanups.push(() => document.removeEventListener('visibilitychange', onVisibility));

        return true;
    }

    function startTimers() {
        intervals.push(setInterval(() => {
            refreshPlayerColors();
            sampleLiveTurn();
            updateHeader();
            requestRender();
        }, LIVE_SAMPLE_MS));

        intervals.push(setInterval(checkForCompletedTurn, NEW_TURN_POLL_MS));
    }

    function destroy() {
        intervals.forEach(clearInterval);
        intervals = [];
        cleanups.forEach((fn) => {
            try { fn(); } catch { /* best effort */ }
        });
        cleanups.length = 0;
        if (rafId) cancelAnimationFrame(rafId);
        rafId = null;
        closeSettings();
        if (host) releaseHostHeight();
        widget?.remove();
        widget = null;
        window.AWBW_MATCH_STATS_LOADED = false;
    }

    async function init() {
        if (document.getElementById('awbw-stat-widget')) {
            log('widget already present');
            return;
        }

        try {
            await waitForGlobals();
        } catch (e) {
            warn(e.message);
            return;
        }

        if (!mount()) return;

        try {
            setStatus('Loading match history…');
            sampleLiveTurn();
            updateHeader();
            startRenderLoop();

            await buildHistory(() => {
                // Draw as soon as there is a line to draw. The centred message
                // gives way to a corner badge so the graph is visible while the
                // remaining turns stream in.
                if (!ready) {
                    ready = true;
                    setStatus('');
                }
                updateLoadingBadge();
                updateHeader();
                requestRender();
            });

            ready = true;
            setStatus('');
            updateLoadingBadge();
            sampleLiveTurn();
            updateHeader();
            scheduleLayout();
            startTimers();
            log(`ready, ${history.labels.length} turns`);
        } catch (e) {
            warn('failed to load match history:', e);
            setStatus('Could not load match history');
        }
    }

    /** Live per-player state as the page currently shows it (fog hides enemy units). */
    /** Number, or null when the page hides it ("?" under fog) or it is missing. */
    function numOrNull(v) {
        if (v === undefined || v === null || v === '') return null;
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
    }

    function liveSnapshot() {
        const info = page.playersInfo || {};
        const units = page.playersUnitCount || {};
        // Buildings as the page knows them: owner, terrain and capture points (20 = untouched).
        // buildingsInfo is nested by x then y ({x: {y: building}}), so flatten one level when the
        // entries are not buildings themselves.
        const columns = typeof buildingsInfo !== 'undefined' && buildingsInfo ? Object.values(buildingsInfo) : [];
        const rawBuildings = columns.flatMap((col) =>
            col && typeof col === 'object' && !('terrain_id' in col) && !('buildings_terrain_id' in col)
                ? Object.values(col)
                : [col]
        ).filter((b) => b && typeof b === 'object');
        const buildings = rawBuildings.map((b) => ({
            terrainId: Number(b.terrain_id ?? b.buildings_terrain_id) || 0,
            playersId: b.buildings_players_id === undefined || b.buildings_players_id === null ? null : String(b.buildings_players_id),
            capture: Number(b.buildings_capture ?? b.capture) || 0,
        }));
        return {
            buildings,
            // fogInfo is the viewer's fog array; AWBW sends '' when the game has no fog
            fog: typeof fogInfo !== 'undefined' && !!fogInfo && fogInfo !== '',
            // capture-limit win target (buildings excluding labs/towers); AWBW uses 1000 for "off"
            captureLimit: typeof gameCaptureLimit !== 'undefined' ? numOrNull(gameCaptureLimit) : null,
            viewerTeam: typeof viewerTeam !== 'undefined' ? String(viewerTeam) : null,
            gameEndDate: typeof gameEndDate !== 'undefined' && gameEndDate ? String(gameEndDate) : null,
            gameId: page.gameId ?? null,
            day: Number(page.gameDay) || null,
            currentTurnPid: page.currentTurn !== undefined ? String(page.currentTurn) : null,
            historyTurns: history.samples.length,
            players: Object.keys(info).map((pid) => {
                const p = info[pid] || {};
                const u = units[pid] || {};
                return {
                    pid: String(pid),
                    username: p.users_username || null,
                    order: Number(p.players_order) || 0,
                    countriesId: Number(p.players_countries_id ?? p.countries_id) || 0,
                    coId: Number(p.players_co_id ?? p.co_id) || 0,
                    funds: numOrNull(p.players_funds),
                    income: Number(p.players_income) || 0,
                    eliminated: p.players_eliminated === 'Y',
                    unitCount: Number(u.total) || 0,
                    armyValue: Number(u.value) || 0,
                    coPower: Number(p.players_co_power) || 0,
                    coMaxPower: Number(p.players_co_max_power) || 0,
                    coMaxSpower: Number(p.players_co_max_spower) || 0,
                    coPowerOn: p.players_co_power_on || 'N',
                    turnClock: numOrNull(p.players_turn_clock),
                    numProperties: numOrNull(p.numProperties),
                    labs: numOrNull(p.labs),
                    towers: numOrNull(p.towers),
                };
            }),
        };
    }

    // Public API, mostly for stream automation.
    window.awbwStats = {
        version: VERSION,
        getSnapshot: liveSnapshot,
        getHistory: () => ({ labels: history.labels.slice(), days: history.days.slice(), samples: history.samples.slice() }),
        switchStat,
        nextStat: () => step(1),
        prevStat: () => step(-1),
        getStats: () => activeSeries().map((s) => s.key),
        getCurrentStat: () => currentSeries().key,
        getSettings: () => ({ ...settings }),
        setSetting: (key, value) => {
            if (!(key in DEFAULT_SETTINGS)) return false;
            settings[key] = value;
            saveSettings();
            scheduleLayout();
            updateHeader();
            requestRender();
            return true;
        },
        refresh: () => scheduleLayout(),
        destroy,
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init, { once: true });
    } else {
        init();
    }
})();
