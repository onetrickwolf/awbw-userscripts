// ==UserScript==
// @name         AWBW Ghost Input
// @namespace    https://awbw.amarriner.com/
// @version      0.8.8
// @description  While you spectate a live Advance Wars By Web game, see the player's inputs before each action: cursor, unit selection, movement path, menu choice, damage preview, builds and unloads. Also works in games you play.
// @author       onetrickwolf
// @match        https://awbw.amarriner.com/game.php*
// @match        https://awbw.amarriner.com/matsuzen/game.php*
// @icon         https://awbw.amarriner.com/terrain/unit_select.gif
// @license      MIT
// @grant        none
// @run-at       document-idle
// @noframes
// ==/UserScript==

/*
 * How it works
 * ------------
 * Every live action reaches the page through the global `handleResponse` function.
 * This script replaces it with a wrapper that, for every unit action made by someone
 * other than the viewer (moves, attacks, captures, supplies, dives, explosions, silo
 * launches, repairs, deletes, builds and unloads), first plays a short "ghost input" sequence (cursor,
 * selection, path arrow, menu choice, attack target with the game's own damage preview,
 * build menu, cargo and landing tile) and then hands off to the original handler. While the sequence runs,
 * `ongoingAction` stays true so incoming actions just queue.
 *
 * The viewer can be a spectator or one of the players. A player sees the inputs of
 * everyone else (their own actions are never ghosted), from what their own page was
 * sent: nothing hidden by fog is shown. The on/off setting is kept separately for games
 * the viewer plays and games they watch.
 *
 * Keeping up with fast players: every delay is scaled by how long the oldest action
 * waiting in the queue has been waiting (see LAG_PACE). As the viewer falls behind the
 * sequences play faster, and past the last threshold they are skipped or cut short, so
 * the viewer never drifts more than a few seconds behind the real game.
 *
 * It must run in the page context (@grant none): several of the globals it needs are
 * top-level `let` bindings, which are not reachable through unsafeWindow.
 *
 * Sound effect scripts (e.g. the Improved AWBW Music Player) hook the page's own
 * functions and DOM, so the ghost goes through the same ones a real click would: the
 * page's unit click handler for selection, the coordinate readout for cursor travel, and
 * synthetic mouseenter/click events on menu options for hover and confirm.
 *
 * A turn that ends on the clock: the page does not wait for a NextTurn action then. Its own
 * timer calls `bootAETHandler`, which asks the server until the turn has changed and then
 * replaces the whole game state with the server's, outside the action queue. Anything of
 * that player's still waiting behind a ghost sequence would play on top of the new state:
 * the units move a second time and are left greyed as "moved", through the opponent's turn
 * and the owner's next one, since NextTurn only refreshes the units of the player whose
 * turn has just ended. So when the clock runs out the ghost steps aside and the queue
 * drains at the page's own speed, and once the new state is in, whatever is still queued
 * from the old turn is stepped over (see "A turn ended by the clock").
 *
 * The Select Next Unit box: next to End Turn the page shows a player their next unit that
 * can still act and, once every unit is done, their next empty base (a click opens its build
 * menu). The page works that out again only when a turn change comes through the action
 * queue, when the box is clicked, and when the unit it shows moves or is deleted. So it is
 * left on a unit that cannot act any more when that unit captures or fires without moving,
 * is loaded or is destroyed, and it keeps last turn's content when a turn begins on the
 * clock; it then never reaches the other units or the empty bases until a click or a reload.
 * The ghost makes two of those more likely. It hands the page the opponent's End Turn right
 * behind their last attack, while a destroyed unit is only removed a second after the
 * attack, so the box can be given a unit that is about to go. And a page that is a few
 * seconds behind takes the clock's way into the new turn more often. So in a game the
 * viewer plays, while it is their turn, the box is looked at twice a second and, when what
 * it shows is no longer right, worked out again with the page's own function (see "The
 * Select Next Unit box"). With the ghost switched off the box is the page's alone.
 *
 * Replay mode is deliberately untouched (freezeGame === true).
 *
 * Console helpers (window.awbwGhostInput):
 *   .enabled        get/set the on/off setting for this kind of game (played or watched)
 *   .durationScale  get/set a multiplier on every delay (2 = twice as slow)
 *   .preview(unitId, [[x, y], ...], "Fire", defenderId)   move sequence for a visible unit
 *   .previewAttack(unitId, defenderId)                     attack without moving
 *   .previewAction(unitId, "Capt" | "Supply" | "Hide" | "Unhide" | "Explode" | "Delete")
 *   .previewAction(unitId, "Launch", { targetX, targetY })
 *   .previewAction(unitId, "Repair", { repairedUnit: targetUnitId })
 *   .previewBuild(x, y, "Tank")                            build sequence on a visible base
 *   .previewUnload(transportId, dropX, dropY)              unload sequence for a transport
 */

(function () {
  "use strict";

  // Keep in sync with @version above.
  const VERSION = "0.8.8";
  const TAG = "[ghost-input]";

  // One copy per page: a second one (say a local file next to the Greasy Fork install)
  // would wrap handleResponse again and play every sequence twice.
  if (window.awbwGhostInput) return;

  // ---------------------------------------------------------------------------
  // Feature detection: bail out quietly if the site changed under us.
  // ---------------------------------------------------------------------------
  const missing = [];
  const need = (name, ok) => {
    if (!ok) missing.push(name);
  };
  need("handleResponse", typeof handleResponse === "function");
  need("getMovementTiles", typeof getMovementTiles === "function");
  need("findArrowDirection", typeof findArrowDirection === "function");
  need("findUnitsInRangeOf", typeof findUnitsInRangeOf === "function");
  need("showUnitOptions", typeof showUnitOptions === "function");
  need("closeMenu", typeof closeMenu === "function");
  need("getViewerPId", typeof getViewerPId === "function");
  need("checkTeleportTile", typeof checkTeleportTile === "function");
  need("unitsInfo", typeof unitsInfo === "object");
  need("playersInfo", typeof playersInfo === "object");
  need("buildingsInfo", typeof buildingsInfo === "object");
  need("unitMap", typeof unitMap === "object");
  need("gamemap", typeof gamemap === "object" && gamemap !== null);
  need("unitOptionsMenu", typeof unitOptionsMenu === "object" && unitOptionsMenu !== null);
  need("unitOptionsContent", typeof unitOptionsContent === "object" && unitOptionsContent !== null);
  need("maxX", typeof maxX === "number");
  need("maxY", typeof maxY === "number");
  need("ongoingAction", typeof ongoingAction === "boolean");
  need("actionQueue", typeof actionQueue === "object");
  need("freezeGame", typeof freezeGame === "boolean");
  need("#cursor", document.querySelector("#cursor") !== null);

  if (missing.length) {
    console.warn(TAG, "disabled, missing page globals:", missing.join(", "));
    return;
  }

  // Optional pieces: if these are missing only the related sequence is skipped.
  const canGhostBuild =
    typeof showBuildOptions === "function" &&
    typeof buildOptionsMenu === "object" &&
    buildOptionsMenu !== null &&
    typeof genericUnits === "object";
  const canGhostUnload =
    typeof findLandingTiles === "function" &&
    typeof createUnitSpan === "function" &&
    typeof createOption === "function";
  const canRangeSquares = typeof createSquareInRangeOf === "function";
  const canShowDamage =
    typeof calculateDamage === "function" &&
    typeof updateDamageDisplay === "function" &&
    typeof resetAttack === "function" &&
    typeof damageDisplay === "object" &&
    damageDisplay !== null &&
    typeof scale === "number";

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------
  const STORAGE_KEY = "awbwGhostInput";
  // `enabled` is the switch for games the viewer watches, `playing` the one for games they
  // are a player in.
  const settings = Object.assign({ enabled: true, playing: true, durationScale: 1 }, readSettings());

  // The page's id for the logged-in player in this game; 0 for a spectator.
  function viewerIsPlaying() {
    return typeof viewerPId !== "undefined" && Boolean(viewerPId);
  }
  const switchKey = () => (viewerIsPlaying() ? "playing" : "enabled");
  const isOn = () => Boolean(settings[switchKey()]);
  let renderToggle = () => {};
  function setOn(value) {
    settings[switchKey()] = Boolean(value);
    saveSettings();
    renderToggle();
  }

  function readSettings() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEY)) || {};
    } catch (e) {
      return {};
    }
  }
  function saveSettings() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch (e) {
      /* storage unavailable, keep in memory */
    }
  }

  // Delays in ms, before durationScale and backlog pacing are applied.
  const T = {
    hopMin: 120, // cursor travel between two far-apart tiles
    hopMax: 700,
    hopPerTile: 35,
    select: 350, // pause on the unit or base before "clicking" it
    afterSelect: 250, // let the movement range show before tracing
    traceBudget: 900, // whole path arrow is traced within this, long or short
    traceStepMin: 70, // ...but never faster than this per tile
    traceStepMax: 170, // ...and never slower than this per tile (short moves)
    beforeMenu: 200,
    menuDwell: 450, // hover the chosen option
    press: 160, // option pressed before menu closes
    target: 550, // hover a landing, repair, bomb or silo tile
    attackDwell: 800, // hover the attack target with the damage box showing
    damageWait: 1500, // longest we hold the target hover for the damage preview to arrive
    damageWaitBehind: 400, // same, when there is a backlog
    spritePreloadWait: 800, // longest a build waits for the menu sprites to cache
    idleHide: 4000, // hide the ghost cursor after inactivity
  };

  // Delay multiplier by how far behind the viewer is: the age of the oldest action still
  // waiting in the queue. Past the last row the sequence is skipped, or aborted if it is
  // already running, so only the game's own animation plays until the viewer catches up.
  const LAG_PACE = [
    [1000, 1], // less than 1 s behind: full speed
    [2000, 0.6],
    [3500, 0.35],
  ];
  // Safety net on top of the time rule.
  const QUEUE_HARD_LIMIT = 8;

  // Actions that the server always bundles behind their own Move in the same message.
  const FOLLOW_UP_ACTIONS = new Set([
    "Fire",
    "AttackSeam",
    "Capt",
    "Load",
    "Join",
    "Supply",
    "Hide",
    "Unhide",
    "Explode",
    "Launch",
    "Repair",
  ]);

  const MENU_OPTION_FOR_ACTION = {
    Fire: "Fire",
    AttackSeam: "Fire",
    Capt: "Capt",
    Launch: "Launch",
    Supply: "Supply",
    Repair: "Repair",
    Hide: "Hide",
    Unhide: "Unhide",
    Explode: "Explode",
    Load: "Load",
    Join: "Join",
    Unload: "Unload",
    Delete: "Delete",
  };

  // Standalone actions that play as "select the unit, open its menu, pick the option".
  const MENU_ACTIONS = new Set(["Capt", "Supply", "Hide", "Unhide", "Explode", "Launch", "Repair", "Delete"]);

  const TRANSPORTS = /T-Copter|APC|Lander|Black Boat|Cruiser|Carrier/;

  // ---------------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------------
  const ABORT = Symbol("ghost-input-abort");
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
  const nodeOf = (x, y) => y * maxX + x;
  const tileVisible = (tile) => tile.unit_visible === undefined || Boolean(tile.unit_visible);

  function tileInView(x, y) {
    if (typeof gameFog === "undefined" || gameFog !== "Y") return true;
    if (typeof fogInfo === "undefined" || !fogInfo) return true;
    return Boolean(fogInfo[x] && fogInfo[x][y] >= 1);
  }

  // Actions queued behind the one being ghosted, not counting its own follow-up.
  let reservedQueueItems = 0;
  function backlog() {
    const queued = Array.isArray(actionQueue) ? actionQueue.length : 0;
    return Math.max(0, queued - reservedQueueItems);
  }

  // When each queued action was first seen. Stamped from the wrapper, from every pause
  // in a sequence, and on a short timer so arrivals during native animations count too.
  const arrivals = new WeakMap();
  function stampQueue() {
    if (!Array.isArray(actionQueue)) return;
    const now = performance.now();
    for (const action of actionQueue) {
      if (action && typeof action === "object" && !arrivals.has(action)) arrivals.set(action, now);
    }
  }
  setInterval(stampQueue, 200);

  // How long the oldest waiting action has been waiting, ignoring the current action's
  // own follow-up (it belongs to the same player click).
  function lagMs() {
    if (!Array.isArray(actionQueue)) return 0;
    const now = performance.now();
    let oldest = 0;
    for (let i = reservedQueueItems; i < actionQueue.length; i++) {
      const t = arrivals.get(actionQueue[i]);
      if (t !== undefined) oldest = Math.max(oldest, now - t);
    }
    return oldest;
  }

  function pace() {
    // Turning the toggle off, hiding the tab or opening a replay aborts a running sequence.
    if (!isOn() || document.hidden || freezeGame) return 0;
    // The clock ran out: let the page catch up before it swaps in the new turn's state.
    if (drainingAfterTimeout()) return 0;
    if (backlog() >= QUEUE_HARD_LIMIT) return 0;
    stampQueue();
    const lag = lagMs();
    for (const [maxLag, factor] of LAG_PACE) {
      if (lag < maxLag) return factor;
    }
    return 0;
  }
  async function wait(ms) {
    const p = pace();
    if (p === 0) throw ABORT;
    await sleep(ms * settings.durationScale * p);
  }

  // A unit destroyed by the action before is still on the map for a second. The page takes its
  // HP to 0 at once, removes it when its explosion has played (updateUnitProps), and hands over
  // the next action straight away. A move range read off the board in that second still has
  // the wreck in the way: the unit behind it is shown as unable to go where it then goes. So a
  // sequence waits for the wrecks to go before it reads the board. The cursor is already on
  // its way by then, so this is rarely more than half a second. A unit that outstays the wait
  // is not waited for again.
  const WRECK_WAIT_MS = 1500; // the page's own delay is 1000
  const WRECK_POLL_MS = 50;
  const outstayed = new Set();
  function wrecks() {
    const ids = [];
    for (const id in unitsInfo) {
      const unit = unitsInfo[id];
      const hp = unit ? unit.units_hit_points : null;
      if (hp === null || hp === undefined || hp === "?" || outstayed.has(id)) continue;
      if (Number(hp) <= 0) ids.push(id);
    }
    return ids;
  }
  async function boardSettled() {
    // Behind already: catching up comes first. The wait is real time (the page's own second,
    // which no pace shortens), and on a turn of kill after kill it would be paid at every one,
    // until the ghost was so far behind that it gave up. A range drawn a little wrong for a
    // moment is the smaller fault. At full pace the waits themselves put the ghost behind
    // after a kill or two, and that ends them.
    if (pace() < 1) return;
    const until = performance.now() + WRECK_WAIT_MS;
    let left = wrecks();
    while (left.length !== 0) {
      if (pace() === 0) throw ABORT;
      if (performance.now() >= until) {
        left.forEach((id) => outstayed.add(id));
        return;
      }
      await sleep(WRECK_POLL_MS);
      left = wrecks();
    }
  }

  function ghostSpan(className, x, y, extraStyle) {
    const span = document.createElement("span");
    span.className = className;
    span.dataset.ghost = "1";
    span.style.left = x * 16 - 1 + "px";
    span.style.top = y * 16 - 1 + "px";
    if (extraStyle) Object.assign(span.style, extraStyle);
    return span;
  }

  function removeGhostElements(selector) {
    const sel = selector ? selector + "[data-ghost]" : "[data-ghost]";
    gamemap.querySelectorAll(sel).forEach((el) => el.remove());
  }

  // The last menu option pressed that went through a real menu open; its click listeners
  // (from sound scripts) double as the "confirm" sound for later square clicks.
  let lastMenuOption = null;

  function dispatchOn(el, type) {
    if (!el) return;
    try {
      el.dispatchEvent(new MouseEvent(type, { bubbles: false, cancelable: true, view: window }));
    } catch (e) {
      /* ignore */
    }
  }

  function hoverOption(el) {
    if (!el) return;
    el.style.filter = "brightness(80%)";
    dispatchOn(el, "mouseenter");
  }

  // Visual press plus a non-bubbling click: listeners on the element itself fire (sound
  // scripts attach theirs there), the page's delegated menu handler does not.
  function pressOption(el) {
    if (!el) return;
    el.style.background = "rgba(0, 0, 0, 0.25)";
    el.onclick = null; // never trigger the page's own per-option handlers (builds emit data)
    el.ontouchstart = null;
    dispatchOn(el, "click");
  }

  // "Click" on a map square: the sound a real click would make comes from re-clicking the
  // last pressed menu option, which has the listener and nothing else attached.
  function pressSquare(square) {
    if (square) square.style.filter = "brightness(80%)";
    dispatchOn(lastMenuOption, "click");
  }

  // ---------------------------------------------------------------------------
  // Ghost cursor: a second copy of the game's own cursor sprite.
  // ---------------------------------------------------------------------------
  const ghostCursor = document.querySelector("#cursor").cloneNode(true);
  ghostCursor.id = "ghost-cursor";
  ghostCursor.removeAttribute("style");
  Object.assign(ghostCursor.style, {
    position: "absolute",
    display: "none",
    zIndex: 206,
    pointerEvents: "none",
    userSelect: "none",
    opacity: 0.9,
  });
  gamemap.appendChild(ghostCursor);

  let cursorPos = null;
  let cursorHideTimer = 0;
  const coordsReadout = document.querySelector("#coords");
  const pad2 = (n) => (n < 10 ? "0" + n : String(n));

  // The page writes the hovered tile into the coordinate readout on every mouse move;
  // sound scripts watch that element for cursor movement.
  function announceCursor(x, y) {
    if (coordsReadout) coordsReadout.textContent = "(" + pad2(x) + "," + pad2(y) + ")";
  }

  // Tiles crossed by a straight glide from a to b, excluding a, including b.
  function tilesBetween(a, b) {
    const tiles = [];
    let x = a.x;
    let y = a.y;
    while (x !== b.x || y !== b.y) {
      if (x !== b.x) x += Math.sign(b.x - x);
      else y += Math.sign(b.y - y);
      tiles.push({ x, y });
    }
    return tiles;
  }

  // Glides the ghost cursor to a tile. Travel time comes from the distance unless
  // `overrideMs` is given (used while tracing a path at a fixed per-tile speed).
  async function cursorTo(x, y, overrideMs) {
    clearTimeout(cursorHideTimer);
    const left = x * 16 - 6 + "px";
    const top = y * 16 - 5 + "px";

    if (!cursorPos || ghostCursor.style.display === "none") {
      // First appearance: no travel, just show it there.
      ghostCursor.style.transition = "none";
      ghostCursor.style.left = left;
      ghostCursor.style.top = top;
      ghostCursor.style.display = "block";
      cursorPos = { x, y };
      announceCursor(x, y);
      return;
    }

    const dist = Math.abs(x - cursorPos.x) + Math.abs(y - cursorPos.y);
    if (dist === 0) return;

    const p = pace();
    if (p === 0) throw ABORT;
    const base = overrideMs !== undefined ? overrideMs : clamp(60 + dist * T.hopPerTile, T.hopMin, T.hopMax);
    const ms = base * settings.durationScale * p;
    ghostCursor.style.transition = `left ${ms}ms linear, top ${ms}ms linear`;
    ghostCursor.style.left = left;
    ghostCursor.style.top = top;
    // Announce each tile crossed while the glide runs, like a real mouse would.
    const crossed = tilesBetween(cursorPos, { x, y });
    crossed.forEach((tile, i) => setTimeout(() => announceCursor(tile.x, tile.y), (ms * (i + 1)) / crossed.length));
    cursorPos = { x, y };
    await sleep(ms);
  }

  function parkCursor() {
    clearTimeout(cursorHideTimer);
    cursorHideTimer = setTimeout(() => {
      ghostCursor.style.display = "none";
      cursorPos = null;
    }, T.idleHide);
  }

  // ---------------------------------------------------------------------------
  // Overlays
  // ---------------------------------------------------------------------------

  // Same fuel and snow adjustments the game applies in unitClickHandler.
  function effectiveMovementPoints(unit) {
    let mp = unit.units_movement_points;
    const fuel = unit.units_fuel;
    const weatherCode = typeof gameWeather === "object" && gameWeather ? gameWeather.code : null;
    const dsOlaf = typeof GAME_FLAGS__JJ__DS_OLAF !== "undefined" && Boolean(GAME_FLAGS__JJ__DS_OLAF);
    const dsSnow = weatherCode === "2" || weatherCode === "1" || (dsOlaf && weatherCode === "S");
    const player = playersInfo[unit.units_players_id];
    const isOlaf = player && player.co_name === "Olaf";

    if (dsSnow && !isOlaf) mp = Math.min(mp, Math.floor(fuel / 2));
    else if (fuel < mp) mp = fuel;
    return mp;
  }

  function drawMovementRange(unit, start) {
    const player = playersInfo[unit.units_players_id];
    if (!player) return;
    const info = getMovementTiles(
      maxX,
      maxY,
      unit.units_movement_type,
      effectiveMovementPoints(unit),
      { x: start.x, y: start.y },
      player.players_team,
      player,
      false
    );
    const fragment = document.createDocumentFragment();
    info.tilesToDraw.forEach((tile) => {
      const hasBorder = tile.borderWidth && tile.borderWidth !== "0 0 0 0 ";
      fragment.appendChild(
        ghostSpan("movement-tile", tile.x, tile.y, {
          borderStyle: hasBorder ? "solid" : "",
          borderWidth: hasBorder ? tile.borderWidth : "",
        })
      );
    });
    gamemap.appendChild(fragment);
  }

  // Selects a unit the way a click would: through the page's own unitClickHandler, so
  // anything hooked into it (sound scripts) fires, and the page draws the real range
  // tiles. The handler's side effects (range-cycle state, mouseup reset, touch flag,
  // current click) are saved and restored, and the new tiles are tagged as ghost.
  function selectUnit(unit, start, keepRange = true) {
    const RANGE_SEL = ".movement-tile, .range-square, .vision-square, .dmg-square";
    if (typeof unitClickHandler !== "function" || typeof checkRange !== "object") {
      if (keepRange) drawMovementRange(unit, start);
      return;
    }
    const before = new Set(gamemap.querySelectorAll(RANGE_SEL));
    const saved = {
      state: checkRange.state,
      unitId: checkRange.unitId,
      mouseUp: gamemap.onmouseup,
      click: typeof currentClick !== "undefined" ? currentClick : undefined,
      touch: typeof should_reset_created_tiles_on_touch !== "undefined" ? should_reset_created_tiles_on_touch : undefined,
    };
    let ok = true;
    try {
      checkRange.state = 0;
      checkRange.unitId = unit.units_id;
      if (typeof currentClick !== "undefined") currentClick = undefined;
      unitClickHandler({ id: unit.units_id });
    } catch (e) {
      ok = false;
      console.warn(TAG, "unit click handler failed", e);
    } finally {
      checkRange.state = saved.state;
      checkRange.unitId = saved.unitId;
      gamemap.onmouseup = saved.mouseUp;
      if (typeof currentClick !== "undefined" || saved.click !== undefined) currentClick = saved.click;
      if (saved.touch !== undefined) should_reset_created_tiles_on_touch = saved.touch;
    }
    gamemap.querySelectorAll(RANGE_SEL).forEach((el) => {
      if (before.has(el)) return;
      if (keepRange) el.dataset.ghost = "1";
      else el.remove();
    });
    if (!ok && keepRange) drawMovementRange(unit, start);
  }

  // Draws the arrow for the given prefix of the path, replacing any previous arrow.
  function drawPathArrow(tiles) {
    removeGhostElements(".path-tile");
    const nodes = tiles.map((t) => nodeOf(t.x, t.y));
    const fragment = document.createDocumentFragment();

    nodes.forEach((node, i) => {
      if (i === 0) return;
      const x = node % maxX;
      const y = (node - x) / maxX;
      if (checkTeleportTile(x, y)) return;

      const arrow = findArrowDirection(nodes[i - 1], node, nodes[i + 1]);
      const span = ghostSpan("path-tile", x, y, {
        background: "url('terrain/arrow_" + arrow.arrow + "_outlined.gif')",
        left: x * 16 + "px",
        top: y * 16 + "px",
        transform: "rotate(" + arrow.rotation + "deg)",
      });
      fragment.appendChild(span);
    });
    gamemap.appendChild(fragment);
  }

  // Returns a map of "x,y" -> square element for every tile drawn.
  function drawSquares(className, tiles) {
    const squares = new Map();
    const fragment = document.createDocumentFragment();
    tiles.forEach((tile) => {
      const hasBorder = tile.borderWidth && tile.borderWidth !== "0 0 0 0 ";
      const span = ghostSpan(className, tile.x, tile.y, {
        borderStyle: hasBorder ? "solid" : "",
        borderWidth: hasBorder ? tile.borderWidth : "",
      });
      squares.set(tile.x + "," + tile.y, span);
      fragment.appendChild(span);
    });
    gamemap.appendChild(fragment);
    return squares;
  }

  function attackTargets(unit, x, y) {
    try {
      return findUnitsInRangeOf(x, y, unit) || [];
    } catch (e) {
      return [];
    }
  }

  // ---------------------------------------------------------------------------
  // Damage preview: the same server calculation and display box the real hover uses.
  // ---------------------------------------------------------------------------
  function withTimeout(promise, ms) {
    return Promise.race([promise, sleep(ms).then(() => null)]);
  }

  // The page is given "?" for HP the viewer may not see: the units of a Sonja they are not.
  function hpHidden(unit) {
    return !(Number(unit.units_hit_points) > 0);
  }

  // Resolves to the calculator response data, or null on any problem.
  function requestDamagePreview(attacker, defender, endX, endY) {
    if (!canShowDamage) return Promise.resolve(null);
    // The calculator answers HTTP 500 when it is not told the attacker's HP, so it is not asked
    // and the attack plays without the box. A defender's hidden HP it takes: the damage comes
    // back and only the counter is "?".
    if (hpHidden(attacker)) return Promise.resolve(null);
    try {
      return calculateDamage(attacker, defender, nodeOf(endX, endY))
        .then((res) => (res && res.data && !res.data.err && res.data.maxInfo && res.data.minInfo ? res.data : null))
        .catch(() => null);
    } catch (e) {
      return Promise.resolve(null);
    }
  }

  // ---------------------------------------------------------------------------
  // Sprite preloading. The build menu lists every unit with the builder's country
  // sprite, plus a greyed copy for unaffordable ones. A spectator's browser usually
  // only has the sprites of units already on the map, so the menu used to reflow as
  // the rest arrived. Sprites are fetched for the current player ahead of time.
  // ---------------------------------------------------------------------------
  const spritePreloads = new Map(); // country code -> promise

  function buildSpriteUrls(countryCode) {
    const urls = [];
    if (typeof TP !== "string" || typeof genericUnits !== "object") return urls;
    for (const name in genericUnits) {
      const sprite = name.toLowerCase().replace(" ", "");
      urls.push(TP + countryCode + sprite + ".gif", TP + "gs_" + countryCode + sprite + ".gif");
    }
    return urls;
  }

  function preloadBuildSprites(playerId) {
    const player = playersInfo[playerId];
    const code = player && player.countries_code;
    if (!code) return Promise.resolve();
    if (!spritePreloads.has(code)) {
      const loads = buildSpriteUrls(code).map(
        (url) =>
          new Promise((resolve) => {
            const img = new Image();
            img.onload = img.onerror = () => resolve();
            img.src = url;
          })
      );
      spritePreloads.set(code, Promise.all(loads));
    }
    return spritePreloads.get(code);
  }

  function preloadForCurrentTurn() {
    if (typeof currentTurn !== "undefined" && playersInfo[currentTurn]) preloadBuildSprites(currentTurn);
  }

  let damageShown = false;

  function showDamagePreview(data, attacker, defender, endX, endY) {
    try {
      damageDisplay.style.display = "block";
      damageShown = true;
      updateDamageDisplay(
        { max: data.maxInfo, min: data.minInfo, maxCounter: data.maxCounterInfo, minCounter: data.minCounterInfo },
        attacker,
        defender,
        nodeOf(endX, endY)
      );
      // Centred above the defender, two tiles up, like populateDamageDisplay.
      const xOffset = (damageDisplay.getBoundingClientRect().width / scale - 16) / 2;
      damageDisplay.style.left = defender.units_x * 16 - xOffset + "px";
      damageDisplay.style.top = (defender.units_y - 2) * 16 - 7 + "px";
    } catch (e) {
      console.warn(TAG, "damage preview failed", e);
      hideDamagePreview();
    }
  }

  function hideDamagePreview() {
    if (!damageShown) return;
    damageShown = false;
    resetAttack();
  }

  // ---------------------------------------------------------------------------
  // Menus
  // ---------------------------------------------------------------------------
  // Units of the same player on the four tiles around (x, y), excluding the unit itself.
  function ownNeighbours(unit, x, y) {
    const offsets = [
      [-1, 0],
      [1, 0],
      [0, -1],
      [0, 1],
    ];
    const found = [];
    offsets.forEach(([dx, dy]) => {
      const ax = x + dx;
      const ay = y + dy;
      const entry = unitMap[ax] && unitMap[ax][ay];
      const other = entry && unitsInfo[entry.units_id];
      if (other && other.units_id !== unit.units_id && other.units_players_id === unit.units_players_id) found.push(other);
    });
    return found;
  }

  function canAttackFrom(unit, x, y, moved) {
    if (unit.units_ammo === 0 && !unit.units_second_weapon) return false;
    if (unit.units_short_range && moved) return false; // indirects can't move and fire
    return attackTargets(unit, x, y).length !== 0;
  }

  // Rebuilds the option list the player would have seen, following checkTargetTile's order.
  function buildMenuOptions(unit, start, end, followUp) {
    const nextAction = followUp ? followUp.action : null;
    const chosen = MENU_OPTION_FOR_ACTION[nextAction] || "Wait";

    if (nextAction === "Load" || nextAction === "Join") {
      return { options: [chosen], chosen };
    }

    const name = unit.units_name;
    const moved = start.x !== end.x || start.y !== end.y;
    const options = [];

    if (nextAction === "Fire" || nextAction === "AttackSeam" || canAttackFrom(unit, end.x, end.y, moved)) {
      options.push("Fire");
    }
    // Unload is only offered when the transport stays where it is.
    const hasCargo = Boolean(unit.units_cargo1_units_id || unit.units_cargo2_units_id);
    if (!moved && hasCargo && TRANSPORTS.test(name)) options.push("Unload");

    const neighbours = ownNeighbours(unit, end.x, end.y).length;
    if (name === "Black Boat" && neighbours) options.push("Repair");
    if (name === "APC" && neighbours) options.push("Supply");
    if (name === "Stealth" || name === "Sub") {
      const dive = unit.units_sub_dive;
      options.push(dive === "N" || dive === "R" ? "Hide" : "Unhide");
    }
    if (name === "Infantry" || name === "Mech") {
      const building = buildingsInfo[end.x] && buildingsInfo[end.x][end.y];
      const player = playersInfo[unit.units_players_id];
      if (building && player) {
        const terrain = building.terrain_name || "";
        if (building.buildings_team !== player.players_team && !/Silo|Rubble/.test(terrain)) options.push("Capt");
        else if (/(Silo)$/.test(terrain)) options.push("Launch");
      }
    }
    if (name === "Black Bomb") options.push("Explode");
    if (!moved) options.push("Delete");
    options.push("Wait");

    if (!options.includes(chosen)) options.unshift(chosen);
    return { options, chosen };
  }

  let unitMenuIsGhost = false;
  let buildMenuIsGhost = false;

  function openGhostMenu(options, chosen, x, y) {
    showUnitOptions(
      options.map((option) => ({ option, clickable: true })),
      x,
      y
    );
    unitMenuIsGhost = true;
    unitOptionsMenu.style.pointerEvents = "none";
    const li = Array.from(unitOptionsContent.children).find((li) => li.textContent.trim() === chosen) || null;
    if (li) lastMenuOption = li;
    return li;
  }

  // Replaces the unit menu's content with the transport's cargo, like showUnloadOptions.
  function openGhostCargoMenu(transport, unloadedUnit) {
    const ids = [transport.units_cargo1_units_id, transport.units_cargo2_units_id];
    const cargo = ids.map((id) => (id && id !== "?" && unitsInfo[id]) || null).filter(Boolean);
    if (!cargo.some((u) => u.units_id === unloadedUnit.units_id)) cargo.unshift(unloadedUnit);

    unitOptionsContent.innerHTML = "";
    let target = null;
    cargo.forEach((cargoUnit) => {
      let li;
      try {
        const span = createUnitSpan(cargoUnit, null, false);
        span.classList.add("menu-unit");
        li = createOption(cargoUnit.units_name, span);
      } catch (e) {
        li = document.createElement("li");
        li.classList.add("menu-option");
        li.textContent = cargoUnit.units_name;
      }
      li.classList.add("hover-lower-bright");
      unitOptionsContent.appendChild(li);
      if (cargoUnit.units_id === unloadedUnit.units_id) target = li;
    });
    return target;
  }

  // Opens the real build menu as the building player would see it. showBuildOptions reads
  // the viewer's funds, CO and country, so the viewer lookup is swapped for the duration of
  // that one synchronous call.
  function openGhostBuildMenu(x, y, playerId, unitName) {
    const realGetViewerPId = getViewerPId;
    try {
      getViewerPId = () => playerId;
      showBuildOptions(x, y);
    } catch (e) {
      console.warn(TAG, "build menu failed", e);
      return null;
    } finally {
      getViewerPId = realGetViewerPId;
    }
    if (getComputedStyle(buildOptionsMenu).display === "none") return null;

    buildMenuIsGhost = true;
    buildOptionsMenu.style.pointerEvents = "none";

    const generic = genericUnits[unitName];
    const li = generic ? buildOptionsMenu.querySelector('li[data-build-unit="' + generic.units_id + '"]') : null;
    // The viewer may not know the builder's funds; the bought unit was affordable by definition.
    if (li) {
      li.classList.remove("forbidden");
      lastMenuOption = li;
    }
    return li;
  }

  function closeGhostMenus() {
    if (!unitMenuIsGhost && !buildMenuIsGhost) return;
    unitMenuIsGhost = false;
    buildMenuIsGhost = false;
    unitOptionsMenu.style.pointerEvents = "";
    buildOptionsMenu && (buildOptionsMenu.style.pointerEvents = "");
    closeMenu();
  }

  function resolveDefender(followUp, targets) {
    if (!followUp) return null;
    if (followUp.action === "AttackSeam") {
      const sx = followUp.seamX;
      const sy = followUp.seamY;
      if (typeof sx !== "number" || typeof sy !== "number") return null;
      return targets.find((t) => t.units_x === sx && t.units_y === sy) || { units_name: "Pipe Seam", units_x: sx, units_y: sy };
    }
    const defender = followUp.defender;
    if (!defender || defender === "?" || !defender.units_id) return null;
    return unitsInfo[defender.units_id] || null;
  }

  // ---------------------------------------------------------------------------
  // The sequences
  // ---------------------------------------------------------------------------
  let sequenceRunning = false;

  async function runSequence(reserved, body) {
    sequenceRunning = true;
    reservedQueueItems = reserved;
    try {
      await body();
    } catch (err) {
      if (err !== ABORT) throw err;
    } finally {
      sequenceRunning = false;
      reservedQueueItems = 0;
      lastMenuOption = null;
      closeGhostMenus();
      hideDamagePreview();
      removeGhostElements();
      parkCursor();
    }
  }

  async function playGhostMove(unit, path, followUp, trapped = false) {
    const visiblePath = [];
    for (const tile of path) {
      if (!tileVisible(tile)) break;
      visiblePath.push(tile);
    }
    if (visiblePath.length === 0) return;

    const start = visiblePath[0];
    const end = visiblePath[visiblePath.length - 1];
    const endKnown = visiblePath.length === path.length;

    // 1. Mouse travels to the unit and "clicks" it.
    await cursorTo(start.x, start.y);
    await wait(T.select);
    await boardSettled();
    selectUnit(unit, start);
    await wait(T.afterSelect);

    // 2. Trace the path tile by tile, fast enough that a long move fits the budget.
    const steps = visiblePath.length - 1;
    const perTile = steps > 0 ? clamp(T.traceBudget / steps, T.traceStepMin, T.traceStepMax) : 0;
    for (let i = 1; i < visiblePath.length; i++) {
      const tile = visiblePath[i];
      await cursorTo(tile.x, tile.y, perTile * 0.6);
      drawPathArrow(visiblePath.slice(0, i + 1));
      await wait(perTile * 0.4);
    }

    // The unit vanished into fog, or ran into a hidden unit: no menu ever opened.
    if (!endKnown || trapped) {
      await wait(T.beforeMenu);
      return;
    }

    // 3. Click the destination: range disappears, menu opens.
    await wait(T.beforeMenu);
    removeGhostElements(".movement-tile");
    const { options, chosen } = buildMenuOptions(unit, start, end, followUp);
    const li = openGhostMenu(options, chosen, end.x, end.y);
    hoverOption(li);
    await wait(T.menuDwell);
    pressOption(li);
    await wait(T.press);
    closeGhostMenus();

    // 4. Attack: show the targets, hover the one that gets hit, "click" it.
    if (isAttackAction(followUp)) {
      await playGhostAttackStep(unit, end.x, end.y, followUp);
    }
  }

  function isAttackAction(action) {
    return Boolean(action) && (action.action === "Fire" || action.action === "AttackSeam");
  }

  // Red squares on every target in range from (x, y), cursor to the one that gets hit,
  // damage preview, click.
  async function playGhostAttackStep(unit, x, y, attack) {
    const targets = attackTargets(unit, x, y);
    const squares = drawSquares(
      "dmg-square action-square",
      targets.map((t) => ({ x: t.units_x, y: t.units_y }))
    );
    const defender = resolveDefender(attack, targets);
    if (!defender) {
      await wait(T.target);
      return;
    }

    // Ask for the numbers now so they are usually back by the time the cursor arrives.
    const preview = requestDamagePreview(unit, defender, x, y);
    await cursorTo(defender.units_x, defender.units_y);
    const square = squares.get(defender.units_x + "," + defender.units_y);
    if (square) {
      square.style.animation = "anim-rotate 3s linear infinite, dmg-pulse 0.5s linear alternate infinite";
    }
    const data = await withTimeout(preview, pace() === 1 ? T.damageWait : T.damageWaitBehind);
    if (data) showDamagePreview(data, unit, defender, x, y);
    await wait(T.attackDwell);
    if (square) square.classList.add("fire-cursor");
    pressSquare(square);
    await wait(T.press);
  }

  // Menu action without moving: select the unit, click its own tile, pick the option,
  // then whatever that option asks for next (bomb area, silo target, repair target).
  async function playGhostMenuAction(unit, action) {
    const x = unit.units_x;
    const y = unit.units_y;

    await cursorTo(x, y);
    await wait(T.select);
    await boardSettled();
    selectUnit(unit, { x, y }, unit.units_moved !== 1);
    if (unit.units_moved !== 1) await wait(T.afterSelect);
    await wait(T.beforeMenu);
    removeGhostElements(".movement-tile, .dmg-square");

    const { options, chosen } = buildMenuOptions(unit, { x, y }, { x, y }, action);
    const li = openGhostMenu(options, chosen, x, y);
    hoverOption(li);
    await wait(T.menuDwell);
    pressOption(li);
    await wait(T.press);
    closeGhostMenus();

    switch (action.action) {
      case "Fire":
      case "AttackSeam":
        await playGhostAttackStep(unit, x, y, action);
        break;
      case "Explode":
        await playGhostExplode(unit);
        break;
      case "Launch":
        await playGhostLaunch(unit, action);
        break;
      case "Repair":
        await playGhostRepair(unit, action);
        break;
      case "Delete":
        await wait(T.press); // the confirmation dialog is not mimicked
        break;
      default:
        break;
    }
  }

  // Black Bomb: the blast area appears around the bomb and its own tile is clicked.
  async function playGhostExplode(unit) {
    if (!canRangeSquares) return;
    const x = unit.units_x;
    const y = unit.units_y;
    const squares = drawSquares("bomb-square check-range-square", createSquareInRangeOf(3, 0, "bomb", x, y, null, false));
    const centre = squares.get(x + "," + y);
    if (centre) centre.classList.add("bomb-pulse", "action-square", "fire-cursor");
    await wait(T.target);
    pressSquare(centre);
    await wait(T.press);
  }

  // Silo: the white blast area follows the cursor to the target, a click locks it, and a
  // one-option menu confirms.
  async function playGhostLaunch(unit, action) {
    const tx = Number(action.targetX);
    const ty = Number(action.targetY);
    if (!Number.isFinite(tx) || !Number.isFinite(ty)) return;

    await cursorTo(tx, ty);
    let squares = new Map();
    if (canRangeSquares) {
      squares = drawSquares("silo-square check-range-square", createSquareInRangeOf(2, 0, "silo", tx, ty, null, false));
    }
    await wait(T.target);
    squares.forEach((square) => square.classList.add("silo-pulse", "fire-cursor"));
    pressSquare(squares.get(tx + "," + ty));
    const li = openGhostMenu(["Fire Silo"], "Fire Silo", tx, ty);
    hoverOption(li);
    await wait(T.menuDwell);
    pressOption(li);
    await wait(T.press);
    closeGhostMenus();
  }

  // Black Boat: green squares on the units it could repair, the repaired one is clicked.
  async function playGhostRepair(unit, action) {
    const ref = action.repairedUnit;
    const targetId = ref && typeof ref === "object" ? ref.units_id : ref;
    const target = targetId ? unitsInfo[targetId] : null;
    const candidates = ownNeighbours(unit, unit.units_x, unit.units_y);
    if (target && !candidates.some((c) => c.units_id === target.units_id)) candidates.push(target);
    const squares = drawSquares(
      "repair-square action-square",
      candidates.map((c) => ({ x: c.units_x, y: c.units_y }))
    );
    if (!target) {
      await wait(T.target);
      return;
    }
    await cursorTo(target.units_x, target.units_y);
    const square = squares.get(target.units_x + "," + target.units_y);
    if (square) square.style.animation = "anim-rotate 3s linear infinite, repair-pulse 0.5s linear alternate infinite";
    await wait(T.target);
    pressSquare(square);
    await wait(T.press);
  }

  async function playGhostBuild(newUnit) {
    const x = newUnit.units_x;
    const y = newUnit.units_y;

    // Make sure the menu's sprites are cached so it does not reflow after opening.
    const spritesReady = withTimeout(preloadBuildSprites(newUnit.units_players_id), T.spritePreloadWait);

    // 1. Mouse travels to the base and "clicks" it.
    await cursorTo(x, y);
    await Promise.all([wait(T.select), spritesReady]);

    // 2. Build menu opens, the bought unit is hovered and pressed.
    const li = openGhostBuildMenu(x, y, newUnit.units_players_id, newUnit.units_name);
    if (!li) {
      await wait(T.press);
      return;
    }
    hoverOption(li);
    await wait(T.menuDwell);
    pressOption(li);
    await wait(T.press);
    closeGhostMenus();
  }

  // Unload always comes from where the transport already is: either it did not move, or
  // it moved, waited, and was clicked again (which offers a lone Unload option).
  async function playGhostUnload(transport, unloadedUnit) {
    const x = transport.units_x;
    const y = transport.units_y;
    const alreadyMoved = transport.units_moved === 1;

    // 1. Click the transport.
    await cursorTo(x, y);
    await wait(T.select);
    await boardSettled();
    selectUnit(transport, { x, y }, !alreadyMoved);

    let options = ["Unload"];
    if (!alreadyMoved) {
      await wait(T.afterSelect);
      await wait(T.beforeMenu);
      removeGhostElements(".movement-tile, .dmg-square");
      options = buildMenuOptions(transport, { x, y }, { x, y }, { action: "Unload" }).options;
    }

    // 2. Menu: Unload.
    const unloadLi = openGhostMenu(options, "Unload", x, y);
    hoverOption(unloadLi);
    await wait(T.menuDwell);
    pressOption(unloadLi);
    await wait(T.press);

    // 3. Cargo list: the unit that comes out.
    const cargoLi = openGhostCargoMenu(transport, unloadedUnit);
    hoverOption(cargoLi);
    await wait(T.menuDwell);
    pressOption(cargoLi);
    await wait(T.press);
    closeGhostMenus();

    // 4. Landing tiles: hover and click the drop tile.
    const drop = { x: unloadedUnit.units_x, y: unloadedUnit.units_y };
    let tiles = [];
    try {
      tiles = findLandingTiles(transport, unloadedUnit, x, y) || [];
    } catch (e) {
      tiles = [];
    }
    if (!tiles.some((t) => t.x === drop.x && t.y === drop.y)) tiles.push(drop);
    const squares = drawSquares("landing-square hover-lower-bright action-square", tiles);
    await cursorTo(drop.x, drop.y);
    const square = squares.get(drop.x + "," + drop.y);
    if (square) square.style.filter = "brightness(80%)";
    await wait(T.target);
    pressSquare(square);
    await wait(T.press);
  }

  // ---------------------------------------------------------------------------
  // Hooking the action pipeline
  // ---------------------------------------------------------------------------
  function isViewersUnit(playerId) {
    const viewer = getViewerPId();
    return Boolean(viewer) && Number(playerId) === Number(viewer);
  }

  const sameId = (a, b) => a !== undefined && a !== null && b !== undefined && b !== null && Number(a) === Number(b);

  // Whether a queued follow-up action was made by this unit, ending at `end`. Guards
  // against a burst where another unit's standalone action sits right behind a Move.
  function followUpBelongsTo(head, unit, end) {
    switch (head.action) {
      case "Fire":
      case "AttackSeam":
        return Boolean(head.attacker) && head.attacker !== "?" && sameId(head.attacker.units_id, unit.units_id);
      case "Capt": {
        const b = head.buildingInfo;
        return Boolean(b) && Number(b.buildings_x) === end.x && Number(b.buildings_y) === end.y;
      }
      case "Load":
        return sameId(head.loadedId, unit.units_id);
      case "Join":
        return sameId(head.joinId, unit.units_id);
      case "Supply":
        return unit.units_name === "APC";
      case "Hide":
      case "Explode":
      case "Repair":
        return sameId(head.unitId, unit.units_id);
      case "Unhide":
        return Boolean(head.unit) && sameId(head.unit.units_id, unit.units_id);
      case "Launch":
        return Number(head.siloX) === end.x && Number(head.siloY) === end.y;
      default:
        return false;
    }
  }

  function pickFollowUp(queue, unit, end) {
    const head = Array.isArray(queue) ? queue[0] : null;
    if (!head || !FOLLOW_UP_ACTIONS.has(head.action)) return null;
    if (unit && end && !followUpBelongsTo(head, unit, end)) return null;
    return head;
  }

  // The APC behind a Supply is not named in the payload: find the unmoved APC of the same
  // player that touches every supplied unit.
  function findSupplier(suppliedIds) {
    const supplied = (Array.isArray(suppliedIds) ? suppliedIds : []).map((id) => unitsInfo[id]).filter(Boolean);
    if (!supplied.length) return null;
    const playerId = supplied[0].units_players_id;
    return (
      Object.values(unitsInfo).find(
        (u) =>
          u.units_players_id === playerId &&
          u.units_name === "APC" &&
          u.units_moved !== 1 &&
          supplied.every((s) => Math.abs(s.units_x - u.units_x) + Math.abs(s.units_y - u.units_y) === 1)
      ) || null
    );
  }

  // The unit that performed a standalone menu action.
  function actingUnitFor(responseData) {
    switch (responseData.action) {
      case "Capt": {
        const b = responseData.buildingInfo;
        const entry = b && unitMap[b.buildings_x] && unitMap[b.buildings_x][b.buildings_y];
        return entry ? unitsInfo[entry.units_id] : null;
      }
      case "Supply":
        return findSupplier(responseData.suppliedIds);
      case "Hide":
      case "Explode":
      case "Repair":
        return unitsInfo[responseData.unitId] || null;
      case "Unhide":
        return responseData.unit ? unitsInfo[responseData.unit.units_id] || null : null;
      case "Launch": {
        const entry = unitMap[responseData.siloX] && unitMap[responseData.siloX][responseData.siloY];
        return entry ? unitsInfo[entry.units_id] : null;
      }
      case "Delete":
        return unitsInfo[responseData.deletedId] || null;
      default:
        return null;
    }
  }

  // The follow-up action already played as part of a Move's sequence (or was skipped with it).
  let consumedFollowUp = null;

  // Decides whether and how to ghost an action. Returns { reserved, body } or null.
  function planFor(responseData, queue) {
    if (!isOn() || freezeGame || document.hidden || !responseData) return null;

    // Already played (or skipped) as part of the Move in front of it.
    if (responseData === consumedFollowUp) {
      consumedFollowUp = null;
      return null;
    }

    if (MENU_ACTIONS.has(responseData.action)) {
      const unit = actingUnitFor(responseData);
      if (!unit || !tileInView(unit.units_x, unit.units_y)) return null;
      if (isViewersUnit(unit.units_players_id)) return null;
      return { reserved: 0, body: () => playGhostMenuAction(unit, responseData) };
    }

    switch (responseData.action) {
      case "Fire":
      case "AttackSeam": {
        const attackerRef = responseData.attacker;
        if (!attackerRef || attackerRef === "?" || !attackerRef.units_id) return null;
        const unit = unitsInfo[attackerRef.units_id];
        if (!unit || !tileInView(unit.units_x, unit.units_y)) return null;
        if (isViewersUnit(unit.units_players_id)) return null;
        return { reserved: 0, body: () => playGhostMenuAction(unit, responseData) };
      }
      case "Move": {
        const unitRef = responseData.unit;
        const path = responseData.path;
        if (!unitRef || !Array.isArray(path) || path.length === 0) return null;
        const unit = unitsInfo[unitRef.units_id];
        if (!unit) return null; // just entering vision
        if (isViewersUnit(unit.units_players_id)) return null;
        const end = path[path.length - 1];
        const followUp = pickFollowUp(queue, unit, { x: Number(end.x), y: Number(end.y) });
        const trapped = Boolean(responseData.trapped);
        return { reserved: followUp ? 1 : 0, body: () => playGhostMove(unit, path, followUp, trapped) };
      }
      case "Build": {
        const newUnit = responseData.newUnit;
        if (!canGhostBuild || !newUnit) return null;
        const x = newUnit.units_x;
        const y = newUnit.units_y;
        if (!(buildingsInfo[x] && buildingsInfo[x][y]) || !tileInView(x, y)) return null;
        if (isViewersUnit(newUnit.units_players_id)) return null;
        return { reserved: 0, body: () => playGhostBuild(newUnit) };
      }
      case "Unload": {
        const transport = unitsInfo[responseData.transportId];
        const unloadedUnit = responseData.unloadedUnit;
        if (!canGhostUnload || !transport || !unloadedUnit) return null;
        if (!tileInView(transport.units_x, transport.units_y)) return null;
        if (isViewersUnit(transport.units_players_id)) return null;
        return { reserved: 0, body: () => playGhostUnload(transport, unloadedUnit) };
      }
      default:
        return null;
    }
  }

  // ---------------------------------------------------------------------------
  // A turn ended by the clock (see the note at the top)
  // ---------------------------------------------------------------------------
  const TIMEOUT_GIVE_UP_MS = 15000; // the page stops asking the server after about 9 s
  const LEFTOVER_WINDOW_MS = 5000; // after the new state: how long a late action of the old turn is looked for
  const TIMEOUT_FORGET_MS = 8000; // after the new state: when the whole episode is forgotten
  // { playerId, at, swappedAt, open } while a turn that ended on the clock is being sorted out.
  // `open` is false once the game has visibly moved on (a turn change through the queue, or an
  // action by someone else): the queue is first in, first out, so nothing of the old turn can
  // still be behind that, and nothing is stepped over any more. That matters when the turn
  // comes straight back to the same player: their new moves are theirs, not leftovers.
  let timedOut = null;
  // What was already queued when the clock ran out: all of it is in the state the page fetches.
  const queuedBeforeTimeout = new WeakSet();

  function currentTimeout() {
    if (!timedOut) return null;
    const now = performance.now();
    const since = timedOut.swappedAt === null ? now - timedOut.at : now - timedOut.swappedAt;
    if (since > (timedOut.swappedAt === null ? TIMEOUT_GIVE_UP_MS : TIMEOUT_FORGET_MS)) timedOut = null;
    return timedOut;
  }

  // Between the clock running out and the new state arriving.
  function drainingAfterTimeout() {
    const t = currentTimeout();
    return Boolean(t) && t.open && t.swappedAt === null;
  }

  function noteTimeout(playerId) {
    if (freezeGame || playerId === undefined || playerId === null) return;
    timedOut = { playerId: Number(playerId), at: performance.now(), swappedAt: null, open: true };
    if (Array.isArray(actionQueue)) {
      for (const action of actionQueue) {
        if (action && typeof action === "object") queuedBeforeTimeout.add(action);
      }
    }
  }

  // Whose action this is, as far as the action itself says. null when it does not.
  function actorOf(responseData) {
    const owner = (unit) => (unit && unit.units_players_id !== undefined ? Number(unit.units_players_id) : null);
    try {
      switch (responseData.action) {
        case "Move":
          return owner(responseData.unit);
        case "Fire":
        case "AttackSeam": {
          const a = responseData.attacker;
          return a && a !== "?" ? owner(a.units_players_id !== undefined ? a : unitsInfo[a.units_id]) : null;
        }
        case "Build":
          return owner(responseData.newUnit);
        case "Unload":
          return owner(unitsInfo[responseData.transportId]);
        default:
          return MENU_ACTIONS.has(responseData.action) ? owner(actingUnitFor(responseData)) : null;
      }
    } catch (e) {
      return null;
    }
  }

  // Left over from the turn the clock ended: queued before it ran out, or made by that player.
  function isLeftOver(responseData) {
    const t = currentTimeout();
    if (!t || !t.open || !responseData || typeof responseData !== "object") return false;
    if (t.swappedAt !== null && performance.now() - t.swappedAt > LEFTOVER_WINDOW_MS) return false;
    return queuedBeforeTimeout.has(responseData) || actorOf(responseData) === t.playerId;
  }

  // An action of the old turn whose own animation was still running when the new state came in
  // finishes on the new board and greys its unit (it is already standing where the server has
  // it: only the colour is wrong). Nothing of the player whose turn is over should be greyed,
  // so those get their colour back; no unit is moved. A stunned unit keeps its stun.
  function refreshTimedOutUnits(episode) {
    const playerId = episode.playerId;
    if (timedOut !== episode) return; // a later timeout, or this one is long over
    if (typeof unwaitUnit !== "function" || typeof currentTurn === "undefined") return;
    if (Number(currentTurn) === playerId) return; // their turn again: a moved unit is really moved
    for (const id in unitsInfo) {
      const unit = unitsInfo[id];
      if (!unit || Number(unit.units_players_id) !== playerId || unit.units_moved !== 1) continue;
      if (document.querySelector("span[data-unit-id='" + id + "'] .stun-icon")) continue;
      try {
        unwaitUnit(id);
      } catch (e) {
        console.warn(TAG, "could not refresh unit", id, e);
      }
    }
  }

  // The page's timer calls bootAETHandler by name when the clock reaches zero.
  if (typeof bootAETHandler === "function" && typeof updateGameState === "function") {
    const originalBootAET = bootAETHandler;
    bootAETHandler = function ghostInputBootAET(bootAETRes) {
      try {
        noteTimeout(bootAETRes && bootAETRes.playerId);
      } catch (e) {
        console.warn(TAG, "timeout bookkeeping failed", e);
      }
      return originalBootAET.apply(this, arguments);
    };

    const originalUpdateGameState = updateGameState;
    updateGameState = function ghostInputUpdateGameState(gameState) {
      const result = originalUpdateGameState.apply(this, arguments);
      try {
        const t = currentTimeout();
        // Only the state that changes the turn: swapping vision goes through here too.
        if (t && t.swappedAt === null && gameState && gameState.currentTurnPId && Number(gameState.currentTurnPId) !== t.playerId) {
          t.swappedAt = performance.now();
          for (const delay of [1200, 3000, 6000]) setTimeout(() => refreshTimedOutUnits(t), delay);
        }
      } catch (e) {
        console.warn(TAG, "timeout bookkeeping failed", e);
      }
      return result;
    };
  }

  // The CO power bar. The page fills a bar's stars 10 ms after it is asked to, from the meter as
  // it stood when it was asked, and never empties one (updatePowerBar). A power empties the bar
  // at once (resetPowerBar). When a power is handled inside those 10 ms of an attack, its reset
  // comes first and the attack's fill after it: the bar shows the meter as it was before the
  // power, full, and stays so until the next power or a reload. Live, an attack and a power are
  // never that close. Behind a ghost sequence they are: a power is not ghosted, and the page
  // hands it over the moment the attack before it is done. So the bar is emptied once more a
  // little later and drawn from the meter as it then is.
  const BAR_REDRAW_MS = 40;
  if (typeof resetPowerBar === "function" && typeof updatePowerBar === "function") {
    const originalResetPowerBar = resetPowerBar;
    resetPowerBar = function ghostInputResetPowerBar(playerId, tag) {
      const result = originalResetPowerBar.apply(this, arguments);
      setTimeout(() => {
        try {
          originalResetPowerBar(playerId, tag);
          updatePowerBar(playerId, playersInfo, tag);
        } catch (e) {
          console.warn(TAG, "power bar redraw failed", e);
        }
      }, BAR_REDRAW_MS);
      return result;
    };
  }

  // An HP badge an attack draws over a later one. An attack puts the new HP in the page's data
  // at once and draws the badge a second later, when the attack animation is over, from the HP
  // as the attack left it (updateUnitProps). Whatever changes that unit's HP inside the second
  // draws its own badge at once and has it drawn over: a power that repairs or damages (Andy's
  // units that had just fought showed no Hyper Repair), a Black Boat, a turn that begins on a
  // city. The data stays right and only the badge is wrong, until the unit's HP next changes
  // or a reload. Live, nothing follows an attack that closely. Behind a ghost sequence it does:
  // the page is handed the next action the moment the attack is. So when the page's late draw
  // has run, a unit whose HP is no longer what the attack left is drawn again from the data,
  // with the page's own function.
  if (typeof updateUnitProps === "function" && typeof updateHP === "function") {
    const originalUpdateUnitProps = updateUnitProps;
    updateUnitProps = function ghostInputUpdateUnitProps(position, newProps) {
      const result = originalUpdateUnitProps.apply(this, arguments);
      try {
        const unitId = newProps && newProps.units_id;
        const hpThen = newProps && newProps.units_hit_points;
        // A unit the attack destroyed is on its way out, and hidden HP ("?") has no number to draw.
        if (typeof hpThen === "number" && hpThen > 0 && unitsInfo[unitId]) {
          // The page's own delay, asked for after the page asked: this runs right behind its draw.
          const delay = typeof areAnimationsOn !== "function" || areAnimationsOn() ? 1000 : 0;
          setTimeout(() => {
            try {
              const unit = unitsInfo[unitId];
              if (!unit || typeof unit.units_hit_points !== "number" || unit.units_hit_points === hpThen) return;
              updateHP(unitId, 0, true); // adds nothing: the badge is drawn from the data
            } catch (e) {
              console.warn(TAG, "HP badge redraw failed", e);
            }
          }, delay);
        }
      } catch (e) {
        console.warn(TAG, "HP badge bookkeeping failed", e);
      }
      return result;
    };
  }

  const originalHandleResponse = handleResponse;

  handleResponse = function ghostInputHandleResponse(responseData, queue, playNext = true) {
    if (currentTimeout() && timedOut.open && responseData) {
      const stale = timedOut.swappedAt !== null;
      const leftOver = isLeftOver(responseData);
      // A turn change, or an action that names someone else: the game has moved on, and nothing
      // of the old turn can be behind it in the queue. (A NextTurn that was already queued when
      // the clock ran out means the player beat it, and plays as it always did.)
      if (responseData.action === "NextTurn" ? !stale || !leftOver : !leftOver && actorOf(responseData) !== null) {
        timedOut.open = false;
      }
      // Left over from the old turn. Once the page has fetched the new state it is already in
      // it: stepping over it keeps the queue moving without moving the unit again. Before
      // that it plays as usual, unghosted.
      if (leftOver) return originalHandleResponse(stale ? { action: "Ping" } : responseData, queue, playNext);
    }
    if (responseData && responseData.action === "Move") {
      const unitRef = responseData.unit;
      const path = responseData.path;
      const unit = unitRef ? unitsInfo[unitRef.units_id] : null;
      const last = Array.isArray(path) && path.length ? path[path.length - 1] : null;
      const end = last ? { x: Number(last.x), y: Number(last.y) } : null;
      consumedFollowUp = pickFollowUp(queue, unit, end);
    }
    const plan = planFor(responseData, queue);
    if (!plan) {
      const result = originalHandleResponse(responseData, queue, playNext);
      // New player: warm the sprite cache for their build menus.
      if (responseData && responseData.action === "NextTurn") setTimeout(preloadForCurrentTurn, 1500);
      return result;
    }

    // Too far behind already: play the native animation only.
    stampQueue();
    reservedQueueItems = plan.reserved;
    const tooFarBehind = pace() === 0;
    reservedQueueItems = 0;
    if (tooFarBehind) {
      return originalHandleResponse(responseData, queue, playNext);
    }

    // Keep the socket handler queueing while we animate; the original handler sets
    // this flag itself on entry, so we are only extending the window.
    ongoingAction = true;

    runSequence(plan.reserved, plan.body)
      .catch((err) => console.warn(TAG, "sequence failed", err))
      .then(() => originalHandleResponse(responseData, queue, playNext));
  };

  // Warm the sprite cache for whoever is playing now (turn changes are handled above).
  setTimeout(preloadForCurrentTurn, 1500);

  // ---------------------------------------------------------------------------
  // The Select Next Unit box (see the note at the top)
  // ---------------------------------------------------------------------------
  const NEXT_BOX_WATCH_MS = 500;
  const nextBox = document.querySelector("#select-next-unit"); // only on a player's page
  const canWatchNextBox =
    nextBox !== null &&
    typeof selectNextUnit === "function" &&
    typeof openBaseCheck === "function" &&
    typeof unitSelectorRef === "object" &&
    unitSelectorRef !== null &&
    typeof playersUnits === "object" &&
    playersUnits !== null &&
    typeof playersBuildings === "object" &&
    typeof currentTurn !== "undefined";

  // The page's own rule for a unit the box may show (selectNextUnit).
  function canStillAct(unitId) {
    const unit = unitsInfo[unitId];
    return Boolean(unit) && unit.units_moved === 0 && unit.units_carried === "N";
  }

  // The page's own rule for a base the box may show (openBaseCheck).
  function isOpenBase(playerId, x, y) {
    const owned = playersBuildings && playersBuildings[playerId];
    const column = owned && owned[x];
    const building = buildingsInfo[x] && buildingsInfo[x][y];
    if (!column || typeof column !== "object" || !Object.prototype.hasOwnProperty.call(column, y) || !building) return false;
    return /Base/.test(building.terrain_name) && !(unitMap[x] && unitMap[x][y]);
  }

  // Whether the box shows what the page would work out for it now: a unit that can still
  // act while there is one, then an empty base, then nothing.
  function nextBoxIsRight(viewer) {
    const units = playersUnits[viewer];
    const shown = nextBox.style.display !== "none";
    const ref = unitSelectorRef || {};
    if (Object.keys(units).some(canStillAct)) {
      const id = ref.displayedUnitId;
      return shown && !ref.openBase && Object.prototype.hasOwnProperty.call(units, id) && canStillAct(id);
    }
    if (!openBaseCheck(viewer)) return !shown;
    return shown && Boolean(ref.openBase) && isOpenBase(viewer, ref.openBase.x, ref.openBase.y);
  }

  let nextBoxTurn = canWatchNextBox ? Number(currentTurn) : NaN;
  let nextBoxGaveUp = false;

  function watchNextBox() {
    // Mid-action the page's data is half updated: the next look is soon enough.
    if (nextBoxGaveUp || !isOn() || freezeGame || ongoingAction) return;
    if (typeof gameEndDate !== "undefined" && gameEndDate) return;
    const viewer = getViewerPId();
    const turn = Number(currentTurn);
    // A turn change not looked at yet. One that came through the queue has had the box
    // worked out already and doing it again changes nothing; one that began on the clock
    // has not, and what the box shows is last turn's.
    const newTurn = turn !== nextBoxTurn;
    nextBoxTurn = turn;
    if (!viewer || turn !== Number(viewer)) return;
    const units = playersUnits[viewer];
    if (!units || typeof units !== "object") return;
    try {
      if (!newTurn && nextBoxIsRight(viewer)) return;
      // What the page does at a turn change: show the box, then let its own function pick
      // what goes in it (and hide it again when nothing is left). Same place in the cycle.
      nextBox.style.display = "flex";
      const index = Number.isFinite(unitSelectorRef.index) ? unitSelectorRef.index : -1;
      unitSelectorRef = selectNextUnit(index, 1, false);
      if (!nextBoxIsRight(viewer)) throw new Error("still wrong after the page worked it out again");
    } catch (e) {
      // The page is not the one this was written for: leave the box to it.
      nextBoxGaveUp = true;
      console.warn(TAG, "next unit box left alone", e);
    }
  }

  if (canWatchNextBox && viewerIsPlaying()) setInterval(watchNextBox, NEXT_BOX_WATCH_MS);

  // ---------------------------------------------------------------------------
  // Toggle button next to the zoom controls
  // ---------------------------------------------------------------------------
  function addToggleButton() {
    const section = document.querySelector("#game-menu-controls section");
    if (!section) return;
    const zoomLevelBtn = document.querySelector(".zoom-level");
    const anchor = zoomLevelBtn ? zoomLevelBtn.closest(".game-tools-btn") : null;

    const btn = document.createElement("div");
    btn.className = "game-tools-btn";
    btn.id = "ghost-input-toggle";
    btn.style.cursor = "pointer";
    btn.style.width = "auto";
    btn.innerHTML =
      '<div class="game-tools-bg" style="line-height: 30px; text-align: center; min-width: 48px; padding: 0 6px;"></div>' +
      '<span class="game-tools-btn-text small_text">Ghost Input</span>';
    const label = btn.firstChild;
    const caption = btn.lastChild;

    renderToggle = () => {
      const on = isOn();
      label.textContent = on ? "Ghost: On" : "Ghost: Off";
      label.style.opacity = on ? "1" : "0.5";
      caption.textContent = viewerIsPlaying() ? "Ghost Input (games you play)" : "Ghost Input (games you watch)";
    };
    btn.addEventListener("click", () => setOn(!isOn()));
    renderToggle();

    if (anchor && anchor.parentElement === section) anchor.insertAdjacentElement("afterend", btn);
    else section.appendChild(btn);
  }
  addToggleButton();

  // ---------------------------------------------------------------------------
  // Console API
  // ---------------------------------------------------------------------------
  window.awbwGhostInput = {
    version: VERSION,
    // The switch for this kind of game: `playing` says which one that is.
    get enabled() {
      return isOn();
    },
    set enabled(value) {
      setOn(value);
    },
    get playing() {
      return viewerIsPlaying();
    },
    get durationScale() {
      return settings.durationScale;
    },
    set durationScale(value) {
      settings.durationScale = Math.max(0.1, Number(value) || 1);
      saveSettings();
    },
    get running() {
      return sequenceRunning;
    },
    get backlog() {
      return backlog();
    },
    get lagMs() {
      return Math.round(lagMs());
    },
    // Dry runs: animate a sequence without changing game state.
    preview(unitId, path, followUpAction, defenderId) {
      const unit = unitsInfo[unitId];
      if (!unit) return Promise.reject(new Error("unknown unit " + unitId));
      const tiles = path.map(([x, y]) => ({ x, y, unit_visible: true }));
      const followUp = followUpAction ? { action: followUpAction } : null;
      if (followUp && defenderId) followUp.defender = { units_id: defenderId };
      return runSequence(0, () => playGhostMove(unit, tiles, followUp));
    },
    previewAttack(unitId, defenderId) {
      const unit = unitsInfo[unitId];
      if (!unit) return Promise.reject(new Error("unknown unit " + unitId));
      return runSequence(0, () => playGhostMenuAction(unit, { action: "Fire", defender: { units_id: defenderId } }));
    },
    previewAction(unitId, actionName, extra) {
      const unit = unitsInfo[unitId];
      if (!unit) return Promise.reject(new Error("unknown unit " + unitId));
      if (!MENU_ACTIONS.has(actionName)) return Promise.reject(new Error("not a menu action: " + actionName));
      return runSequence(0, () => playGhostMenuAction(unit, Object.assign({ action: actionName }, extra || {})));
    },
    previewBuild(x, y, unitName) {
      const building = buildingsInfo[x] && buildingsInfo[x][y];
      if (!building) return Promise.reject(new Error("no building at " + x + "," + y));
      const newUnit = { units_x: x, units_y: y, units_players_id: building.buildings_players_id, units_name: unitName };
      return runSequence(0, () => playGhostBuild(newUnit));
    },
    previewUnload(transportId, dropX, dropY) {
      const transport = unitsInfo[transportId];
      if (!transport) return Promise.reject(new Error("unknown unit " + transportId));
      const cargoId = transport.units_cargo1_units_id || transport.units_cargo2_units_id;
      const cargo = (cargoId && cargoId !== "?" && unitsInfo[cargoId]) || null;
      const unloadedUnit = Object.assign(
        { units_id: cargoId || -1, units_name: "Infantry", units_players_id: transport.units_players_id, countries_code: transport.countries_code },
        cargo || {},
        { units_x: dropX, units_y: dropY }
      );
      return runSequence(0, () => playGhostUnload(transport, unloadedUnit));
    },
  };

  console.info(TAG, "ready");
})();
