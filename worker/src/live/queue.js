/**
 * Queue rules as pure functions: each takes a queue state and returns a new one. This is the
 * app's mobile/src/player/queue.js, so that a list shared in a jam behaves like one's own.
 * Change both.
 *
 * `queue` always holds upcoming songs in the exact order they will play, shuffled
 * or not, so the next song is known in advance and can be prepared early.
 *
 * Entries are songs plus:
 *   qid   - unique per entry, so one song can be queued twice
 *   order - its place in the unshuffled order, to restore it later
 *   list  - which playList() call it came from, if any
 *   chosen - a suggestion that was tapped
 *
 * Suggestions are added by the app and marked `picked`. They wait behind everything the
 * listener queued, and make way when another song is chosen.
 */

const HISTORY_LIMIT = 200;

let counter = 0;
const newId = () => `${Date.now().toString(36)}-${(counter++).toString(36)}`;

export const emptyQueue = {
  current: null,
  queue: [],
  history: [],
  shuffle: false,
  repeat: 'off', // 'off' | 'all' | 'track'
};

const makeEntry = (song, order, list = null) => ({ ...song, qid: newId(), order, list });

/** Songs in a list that was played, such as a mix, are there because of the listener. */
const isSuggestion = (entry) => Boolean(entry?.picked) && !entry.list;

/** A song as the listener's own choice, wherever it came from. */
const own = ({ picked, chosen, ...song }) => song;

/** Everything up to the last song that isn't a suggestion, and the suggestions after it. */
function split(queue) {
  let end = queue.length;
  while (end && isSuggestion(queue[end - 1])) end -= 1;
  return [queue.slice(0, end), queue.slice(end)];
}

const lastOrder = (state) => Math.max(state.current?.order ?? 0, ...state.queue.map((e) => e.order));

/** It is only shortened now and then, as other devices need the whole list again after that. */
function pushHistory(state) {
  if (!state.current) return state.history;
  const history = [...state.history, state.current];
  return history.length > HISTORY_LIMIT * 1.5 ? history.slice(-HISTORY_LIMIT) : history;
}

function shuffled(items) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

/** Play a list from `index`, replacing the queue. With shuffle on and no index, start anywhere. */
export function playList(state, songs, index = null) {
  if (!songs.length) return state;
  const list = newId();
  const entries = songs.map((song, i) => makeEntry(song, i, list));
  const start = index ?? (state.shuffle ? Math.floor(Math.random() * songs.length) : 0);
  const before = entries.slice(0, start);
  const after = entries.slice(start + 1);

  if (state.shuffle) {
    return { ...state, current: entries[start], queue: shuffled([...before, ...after]), history: [] };
  }
  return {
    ...state,
    current: entries[start],
    queue: state.repeat === 'all' ? [...after, ...before] : after,
    history: before,
  };
}

/** Play one song now. The queue stays, but suggestions for what played before it go. */
export function playNow(state, song) {
  return {
    ...dropSuggestions(state),
    current: makeEntry(own(song), state.current?.order ?? 0),
    history: pushHistory(state),
  };
}

/** Add songs to the end of the queue, in front of the suggestions. */
export function addToEnd(state, songs) {
  let order = lastOrder(state);
  const [queued, suggestions] = split(state.queue);
  return { ...state, queue: [...queued, ...songs.map((song) => makeEntry(own(song), ++order)), ...suggestions] };
}

/** Put a song right after the current one. */
export function addNext(state, song) {
  return { ...state, queue: [makeEntry(own(song), state.current?.order ?? 0), ...state.queue] };
}

// ── Suggestions ─────────────────────────────────────────────────────────────

/** Add suggestions at the very end, leaving out songs that are already there. */
export function addSuggestions(state, songs) {
  let order = lastOrder(state);
  const there = new Set([state.current, ...state.queue].map((e) => e?.video_id));
  const added = songs.filter((song) => !there.has(song.video_id));
  return { ...state, queue: [...state.queue, ...added.map((song) => makeEntry({ ...song, picked: true }, ++order))] };
}

export const suggestionsIn = (state) => state.queue.filter(isSuggestion);

export const dropSuggestions = (state) => ({ ...state, queue: state.queue.filter((e) => !isSuggestion(e)) });

/** The last song the listener chose, which suggestions should go with. */
export function anchorOf(state) {
  const played = [...state.history, state.current];
  return played.filter((e) => e && (!isSuggestion(e) || e.chosen)).at(-1) ?? state.current;
}

/** Note that the current song was tapped, if it was a suggestion. */
const choose = (state) =>
  isSuggestion(state.current) ? { ...state, current: { ...state.current, chosen: true } } : state;

/** Move to the next song. Returns null when there is nothing left to play. */
export function advance(state) {
  const { current, queue, repeat } = state;
  if (!queue.length) return repeat === 'all' && current ? state : null;
  const [next, ...rest] = queue;
  return {
    ...state,
    current: next,
    queue: repeat === 'all' && current ? [...rest, current] : rest,
    history: pushHistory(state),
  };
}

/** The song that would play next, or null. */
export const peekNext = (state) => advance(state)?.current ?? null;

/** Go back one song. Returns null when there is no history. */
export function previous(state) {
  const target = state.history.at(-1);
  if (!target) return null;
  // With repeat on, the song we return to is also waiting at the end of the queue.
  const queue = state.queue.filter((e) => e.qid !== target.qid);
  return {
    ...state,
    current: target,
    queue: state.current ? [state.current, ...queue] : queue,
    history: state.history.slice(0, -1),
  };
}

/**
 * Skip ahead to a queued entry, dropping the ones before it. A suggestion is taken out
 * instead, and the rest of the list stays.
 */
export function jumpTo(state, qid) {
  const index = state.queue.findIndex((e) => e.qid === qid);
  if (index < 0) return null;
  if (isSuggestion(state.queue[index])) {
    const next = { ...state, current: state.queue[index], queue: remove(state, qid).queue };
    return choose({ ...next, history: pushHistory(state) });
  }
  let next = state;
  for (let i = 0; i <= index; i++) next = advance(next);
  // Songs that were jumped over never played, so keep them out of the history.
  const skipped = new Set(state.queue.slice(0, index).map((e) => e.qid));
  return { ...next, history: next.history.filter((e) => !skipped.has(e.qid)) };
}

/**
 * Go `offset` places forwards or back in "history, current, queue". Unlike jumpTo, songs
 * passed over stay where they are, so the list on screen doesn't change under the finger.
 */
export function step(state, offset) {
  let next = state;
  for (let i = 0; i < Math.abs(offset); i++) {
    next = (offset > 0 ? advance(next) : previous(next)) ?? next;
  }
  return next === state ? state : choose(next);
}

export const remove = (state, qid) => ({ ...state, queue: state.queue.filter((e) => e.qid !== qid) });

export const clear = (state) => ({ ...state, queue: [] });

/** Move a queued entry `delta` places down, or up if negative. */
export function move(state, qid, delta) {
  const from = state.queue.findIndex((e) => e.qid === qid);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= state.queue.length) return state;
  const queue = [...state.queue];
  queue.splice(to, 0, ...queue.splice(from, 1));
  return { ...state, queue };
}

export function setShuffle(state, shuffle) {
  const [queued, suggestions] = split(state.queue);
  // Suggestions keep their place behind the rest. On their own, they can be shuffled.
  if (shuffle) {
    const queue = queued.length ? [...shuffled(queued), ...suggestions] : shuffled(suggestions);
    return { ...state, shuffle, queue };
  }
  // Back to the original order, carrying on from the current song.
  const from = state.current?.order ?? 0;
  const inOrder = (entries) => [...entries].sort((a, b) => a.order - b.order);
  const sorted = inOrder(queued);
  return {
    ...state,
    shuffle,
    queue: [
      ...sorted.filter((e) => e.order >= from),
      ...sorted.filter((e) => e.order < from),
      ...inOrder(suggestions),
    ],
  };
}

export function setRepeat(state, repeat) {
  const played = new Set(state.history.map((e) => e.qid));
  const upcoming = state.queue.filter((e) => !played.has(e.qid));
  const list = state.current?.list;
  if (repeat !== 'all' || !list) return { ...state, repeat, queue: upcoming };
  // Bring back the part of this list that has already played, and nothing else.
  const waiting = new Set([state.current.qid, ...upcoming.map((e) => e.qid)]);
  const replay = state.history.filter((e) => e.list === list && !waiting.has(e.qid));
  return { ...state, repeat, queue: [...upcoming.filter((e) => !isSuggestion(e)), ...replay] };
}
