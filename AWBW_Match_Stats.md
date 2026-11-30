Adds a graph panel under the player cards on any AWBW game page, showing how the match has
gone so far and not just where it stands.

See it in action on [AWBW Battleground](https://www.twitch.tv/awbwbattleground), a stream that
follows live AWBW matches and lets chat bet on the winner.

## Graphs

Click the panel for the next graph, right-click for the previous one. It also rotates on its own.

- **Unit count**: units alive
- **Income**: funds per turn
- **Army value**: total value on the board
- **Value per unit**: army value divided by unit count
- **CO power**: each player's meter as a share of their own super power, with a `P` or `S`
  badge on every turn a power was fired

Each line uses that player's colour from their card.

## Good to know

- History is read from AWBW's replay endpoint, one request per completed turn with a pause
  between them. The turn in progress is read from the page and marked `D7*`.
- With AWBW Maximise installed the graph fits the room left in the player panel. Without it
  the panel grows to make room.
- In a replay the graphs stop at the turn you are watching, so they do not spoil the ending.
  **Follow replay** in the settings turns that off.
- In fog games, values AWBW hides from you sit at zero.
- Works on live and finished games, whether or not you are one of the players.

## Settings

The gear button opens them: auto-rotate and seconds per graph, graph height, idle motion,
pause on hover, follow replay, and which graphs to show. They are stored in your browser, and
the script only talks to AWBW.

MIT licensed.
