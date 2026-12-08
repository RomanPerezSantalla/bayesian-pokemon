import {useEffect, useRef, useState} from 'react';
import {captureStream, startCapture, stopCapture, useCapture} from '../screen/capture';
import {startReader, stopReader, useReader} from '../screen/reader';
import {useStore} from '../state/store';
import {testLogOn} from '../testlog';
import {startAutoBattles} from './autoBattle';
import {complete, reviewGameTeam, saveGameTeam, startGameTeams, useGameTeam, useGameTeamSaved, wasSaved} from './gameTeams';

/** A team read off the game this long ago is still offered. */
const GAME_TEAM_MS = 30 * 60_000;
/** "Saved." shows this long. */
const SAVED_MS = 8_000;

/**
 * A team read off the game's team details screen: saved as a new team when both tabs read cleanly (never over a saved
 * one), else opened on the Teams page, as a new team, to check first. Just the buttons: which team it is is on screen.
 */
function GameTeamNote() {
  const gt = useGameTeam();
  const last = useGameTeamSaved();
  const teams = useStore(s => s.teams);
  const view = useStore(s => s.view);
  // "Saved." goes after a few seconds.
  const [, redraw] = useState(0);
  useEffect(() => {
    const left = last ? last.at + SAVED_MS - Date.now() : 0;
    if (left <= 0) return;
    const t = setTimeout(() => redraw(n => n + 1), left);
    return () => clearTimeout(t);
  }, [last]);
  if (!gt || Date.now() - gt.at > GAME_TEAM_MS) return null;
  if (wasSaved(gt, last, teams)) return Date.now() - last!.at < SAVED_MS ? <div className="game-team small good">Saved.</div> : null;
  const both = !!gt.moves && !!gt.stats;
  const unsure = gt.sets.reduce((n, g) => n + g.unsure.length, 0);
  const check = both && !(view.page === 'teams' && !complete(gt));
  if (both && !complete(gt) && !check) return null;
  return (
    <div className="game-team small">
      {both ? (
        <div className="row" style={{gap: 6}}>
          {complete(gt) && <button className="btn sm primary" onClick={() => saveGameTeam(gt)}>Save as a new team</button>}
          {check && (
            <button className={`btn sm${complete(gt) ? ' ghost' : ''}`} onClick={() => reviewGameTeam(gt)}>
              {complete(gt) ? 'Check first' : `Check ${unsure} thing${unsure === 1 ? '' : 's'} and save`}
            </button>
          )}
        </div>
      ) : (
        <div className="muted">Open its {gt.moves ? 'Stats' : 'Moves & More'} tab too, for its {gt.moves ? 'Stat Points and nature' : 'moves, ability and item'}.</div>
      )}
    </div>
  );
}

/** Only in the copies the screen reader is being built in (development and test), until it reads the battle. */
const offered = import.meta.env.DEV || testLogOn;

/** The top bar's switch: capture the game's window (BlueStacks). */
export function ScreenButton() {
  const c = useCapture();
  if (!offered) return null;
  return (
    <button className={`btn sm screen-btn${c.on ? ' on' : ''}`} disabled={c.picking} onClick={() => (c.on ? stopCapture() : startCapture())}
      title={c.on ? 'Stop capturing the game' : 'Capture the game’s window (BlueStacks), to read the battle from it'}>
      {c.on ? '● Capturing' : '▣ Capture game'}
    </button>
  );
}

/** What's being captured, small in a corner (it folds away): to see it's the right window, and that it shows. */
export function ScreenPanel() {
  const c = useCapture();
  const reader = useReader();
  const ref = useRef<HTMLVideoElement>(null);
  const [folded, setFolded] = useState(false);
  // Reading goes with capturing.
  useEffect(() => {
    if (!offered) return;
    if (c.on) startReader();
    else stopReader();
  }, [c.on]);
  // Team preview read off the screen starts the battle (recorded frames fed in development and tests too).
  useEffect(() => (offered ? startAutoBattles() : undefined), []);
  // A team's details read off the screen, offered to save.
  useEffect(() => (offered ? startGameTeams() : undefined), []);
  useEffect(() => {
    if (ref.current) ref.current.srcObject = c.on ? captureStream() : null;
  }, [c.on, folded]);
  if (!offered || (!c.on && !c.error)) return null;
  return (
    <div className={`screen-panel${folded ? ' folded' : ''}`}>
      {c.error && <div className="small bad">{c.error}</div>}
      {c.on && !folded && <video ref={ref} muted playsInline autoPlay />}
      {c.on && (
        <div className="row small">
          {c.black
            ? <span className="bad">Nothing shows: this browser can’t capture that window. Share the whole screen, or try Edge or Chrome.</span>
            : <span className="muted">{c.width}×{c.height}{testLogOn ? ` · ${c.saved} frames saved` : ''}{reader.status === 'loading' ? ' · loading the reader…' : reader.status === 'reading' ? ' · reading' : reader.status === 'error' ? ` · reader: ${reader.error}` : ''}</span>}
          <div className="spacer" />
          <button className="btn sm ghost" onClick={() => setFolded(!folded)} title={folded ? 'Show what’s captured' : 'Fold away'}>{folded ? '▢' : '–'}</button>
        </div>
      )}
      {c.on && <GameTeamNote />}
    </div>
  );
}
