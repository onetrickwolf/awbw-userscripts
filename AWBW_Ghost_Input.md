Shows what the player is doing while you spectate a live AWBW game. Before each action plays,
a second cursor acts it out: it goes to the unit, the movement range appears, the path is
traced, the menu opens with the chosen option pressed, and an attack shows its target with the
game's own damage preview.

It also runs in games you play, where you see everyone's inputs but your own.

See it in action on [AWBW Battleground](https://www.twitch.tv/awbwbattleground), a stream that
follows live AWBW matches and lets chat bet on the winner.

## What gets played

- **Move**: movement range, the path arrow, then the menu with the chosen option pressed
- **Attack**: the target squares, the cursor on the unit that gets hit, and the damage preview
- **Capture, supply, dive, explode, silo launch, repair, delete**: the menu option, then its
  target or blast area
- **Build**: the build menu on the base with the bought unit pressed
- **Unload**: Unload, the cargo list, then the drop tile

## Good to know

- Live only: the game page has to be open while the player is moving. Replays are left alone.
- It keeps up with fast players by speeding up and then skipping sequences, so the page stays
  within a few seconds of the real game.
- The **Ghost: On/Off** button next to the zoom controls is remembered separately for games
  you watch and games you play.
- In games you play it also keeps AWBW's **Select Next Unit** box (next to End Turn) on a
  unit or an empty base that can still act. Left to itself the page can leave that box stuck
  until you reload.
- Fog of war is respected: it only shows what AWBW already sent to your page.
- Sound scripts such as the Improved AWBW Music Player play their cursor and menu sounds for
  the ghost too.
- Each ghosted attack makes one damage calculator request, the same one the game makes when
  you hover a target.
- Against Sonja, whose units' HP you cannot see, her attacks are played without the damage
  preview, and attacks on her units show the damage with `?` for the counter.
- CO powers and End Turn are not acted out.

MIT licensed.
