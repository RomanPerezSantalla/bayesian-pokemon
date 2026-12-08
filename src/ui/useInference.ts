import {useEffect, useRef, useState} from 'react';
import type {FormatData} from '../data/format';
import {NO_PUBLISHED, type Published} from '../data/published';
import type {Battle} from '../engine/types';
import type {Helping, InferResult, MatchupMatrix, SwitchIns, TrickRoomCounters, WhatIf, WorkerRequest} from '../engine/worker';

let worker: Worker | null = null;
let sentFormat: FormatData | null = null;
let sentPast: Battle[] | null = null;
let sentPublished: Published | null = null;
let nextId = 1;
const NONE: Battle[] = [];
/**
 * Whether the worker started: it's made when the first battle needs it, from a file named for this page's build. A
 * page left open while the app was rebuilt or redeployed asks for one that's gone, and the worker never answers
 * (2 Dec: "Loading beliefs…" for a whole battle): that's an error before its first message, and only a reload helps.
 */
let started: 'not yet' | 'yes' | 'failed' = 'not yet';
const onFailed = new Set<() => void>();

function getWorker() {
  if (!worker) {
    const w = new Worker(new URL('../engine/worker.ts', import.meta.url), {type: 'module'});
    w.addEventListener('message', () => (started = 'yes'), {once: true});
    w.addEventListener('error', e => {
      // A slip in a worker that's running leaves it running (a result that failed says so itself).
      if (started !== 'not yet') return;
      e.preventDefault();
      started = 'failed';
      for (const f of onFailed) f();
    });
    worker = w;
  }
  return worker;
}

/**
 * Latest beliefs for a battle. Requests go to the worker as the battle changes;
 * stale replies are dropped, and the last good result stays on screen meanwhile.
 * `bench`: theirs to have switch-ins for, which come a moment after the result (the
 * last ones stay meanwhile: their `reqId` says which battle they're for).
 * `whatIf`: the matchups as that turn would be (the board's what-if), the battle's own
 * beside them (in the result, and with the switch-ins once those are done).
 * At team preview, the matchup matrix and Trick Room's counter after those (the last of each stays till another comes:
 * its `six` and `team` say which battle it's for).
 * `past`: the battles met before (useMetBefore), whose sets count. `published`: published teams of its six
 * (usePublished), whose sets count too.
 */
export function useInference(
  fmt: FormatData | null, battle: Battle | undefined, focus: number[], bench: number[] = [], whatIf: WhatIf | null = null, helping: Helping | null = null,
  past: Battle[] = NONE, published: Published = NO_PUBLISHED,
) {
  const [result, setResult] = useState<InferResult | null>(null);
  const [switchIns, setSwitchIns] = useState<SwitchIns | null>(null);
  const [trickRoom, setTrickRoom] = useState<TrickRoomCounters | null>(null);
  const [matrix, setMatrix] = useState<MatchupMatrix | null>(null);
  const [busy, setBusy] = useState(false);
  /** The worker couldn't start (this page is older than the app it's served from), or the latest request failed: why. */
  const [stale, setStale] = useState(started === 'failed');
  const [failure, setFailure] = useState<string | null>(null);
  const latest = useRef(0);

  useEffect(() => {
    const w = getWorker();
    const onMessage = (e: MessageEvent<InferResult | SwitchIns | TrickRoomCounters | MatchupMatrix>) => {
      if (e.data.reqId !== latest.current) return;
      if (e.data.type === 'switchIns') {
        setSwitchIns(e.data);
        return;
      }
      if (e.data.type === 'trickRoom') {
        setTrickRoom(e.data);
        return;
      }
      if (e.data.type === 'matrix') {
        setMatrix(e.data);
        return;
      }
      setBusy(false);
      if (e.data.error) {
        console.error('inference failed:', e.data.error);
        setFailure(e.data.error);
      } else {
        setResult(e.data);
        setFailure(null);
      }
    };
    const onStale = () => setStale(true);
    w.addEventListener('message', onMessage);
    onFailed.add(onStale);
    if (started === 'failed') setStale(true);
    return () => {
      w.removeEventListener('message', onMessage);
      onFailed.delete(onStale);
    };
  }, []);

  const key = `${focus.join(',')}|${bench.join(',')}|${whatIf ? [...whatIf.switches.map(w => `${w.in}>${w.out}`), ...(whatIf.theirs ?? []).map(w => `o${w.in}>${w.out}`)].join('+') : ''}|${helping ? `${helping.me ?? ''},${helping.opp ?? ''}` : ''}`;
  useEffect(() => {
    if (!fmt || !battle) return;
    const w = getWorker();
    if (sentFormat !== fmt) {
      w.postMessage({type: 'format', fmt} satisfies WorkerRequest);
      sentFormat = fmt;
    }
    if (sentPast !== past) {
      w.postMessage({type: 'past', battles: past} satisfies WorkerRequest);
      sentPast = past;
    }
    if (sentPublished !== published) {
      w.postMessage({type: 'published', six: published.six, teams: published.teams} satisfies WorkerRequest);
      sentPublished = published;
    }
    const reqId = nextId++;
    latest.current = reqId;
    setBusy(true);
    w.postMessage({type: 'infer', reqId, battle, focus, bench, ...(whatIf ? {whatIf} : {}), ...(helping ? {helping} : {})} satisfies WorkerRequest);
    // Everything that matters is in `battle` (events, live state for matchups) and the focus, bench and what-if.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fmt, battle, key, past, published]);

  return {result, switchIns, trickRoom, matrix, busy, stale, failure};
}
