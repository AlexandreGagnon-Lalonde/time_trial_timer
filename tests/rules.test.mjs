// Checks database.rules.json against every read and write the app makes, plus
// the ones the rules must refuse. Runs against the local emulator only:
//   firebase emulators:exec --only database "node tests/rules.test.mjs"
const host = process.env.FIREBASE_DATABASE_EMULATOR_HOST || '127.0.0.1:9000';
const ns = 'time-trial-timer-e19dd-default-rtdb';
const now = Date.now();
const future = now + 24 * 60 * 60 * 1000;
let failed = 0;

async function check(label, allowed, method, path, body) {
  const init = method === 'GET' ? {} : { method, body: JSON.stringify(body) };
  const [p, query] = path.split('?');
  const r = await fetch(`http://${host}/${p}.json?ns=${ns}${query ? `&${query}` : ''}`, init);
  const pass = r.ok === allowed;
  if (!pass) failed++;
  const verb = method === 'GET' ? (allowed ? 'read ' : 'no-rd') : (allowed ? 'allow' : 'deny ');
  console.log(`${pass ? 'ok  ' : 'FAIL'} ${verb} ${label}`);
}
const allow = (label, ...a) => check(label, true, ...a);
const deny = (label, ...a) => check(label, false, ...a);
const canRead = (label, path) => check(label, true, 'GET', path);
const cannotRead = (label, path) => check(label, false, 'GET', path);

const SERVER_NOW = { '.sv': 'timestamp' }; // the database's clock, as the app writes lastActivityAt
// Test setup only, bypassing the rules (emulator admin): data the rules rightly refuse to let anyone write
const seed = (path, body) => fetch(`http://${host}/${path}.json?ns=${ns}`, { method: 'PATCH', headers: { Authorization: 'Bearer owner' }, body: JSON.stringify(body) });
const meta = { name: 'Open room', createdAt: now, deleted: false };
const stamp = { type: 'START', epoch_ms: now, athlete: '214', operator: 'Start 1', note: '' };
const copy = s => ({ type: s.type, epoch_ms: s.epoch_ms, athlete: s.athlete });
// How the app creates an open room: the room, its secret link, its lobby entry
const openRoom = (code, watch, m = meta) => ({
  [`rooms/${code}/meta`]: { ...m, watchId: watch },
  [`watchCode/${watch}`]: code,
  [`roomIndex/${watch}`]: { ...m, lastActivityAt: SERVER_NOW },
});

// Open room, in the order the app writes
await allow('create open room, secret link, lobby entry', 'PATCH', '', openRoom('AAAA', 'wA'));
await allow('stamp + activity + spectator copy', 'PATCH', '', { 'rooms/AAAA/stamps/s1': stamp, 'roomIndex/wA/lastActivityAt': SERVER_NOW, 'watch/wA/stamps/s1': copy(stamp) });
await canRead('lobby list', 'roomIndex');
await canRead('spectator copy', 'watch/wA');
await cannotRead('one secret link', 'watchCode/wA');
await cannotRead('all secret links', 'watchCode');
await allow('first edit keeps the original', 'PATCH', '', {
  'rooms/AAAA/stamps/s1/athlete': '215', 'rooms/AAAA/stamps/s1/operator': 'Finish', 'rooms/AAAA/stamps/s1/note': 'x'.repeat(600),
  'rooms/AAAA/stamps/s1/editedAt': now, 'rooms/AAAA/stamps/s1/original': { athlete: '214', operator: 'Start 1', note: '' },
  'watch/wA/stamps/s1': copy({ ...stamp, athlete: '215' }),
});
await allow('second edit, original untouched', 'PATCH', '', { 'rooms/AAAA/stamps/s1/athlete': '216', 'watch/wA/stamps/s1/athlete': '216' });
await allow('edit index activity', 'PUT', 'roomIndex/wA/lastActivityAt', SERVER_NOW);
await allow('rename room + index', 'PATCH', '', { 'rooms/AAAA/meta/name': 'Renamed', 'roomIndex/wA/name': 'Renamed' });
await allow('split timer', 'PUT', 'rooms/AAAA/meta/splitsEnabled', true);
await allow('import roster', 'PATCH', '', { 'rooms/AAAA/roster/214': '214', 'rooms/AAAA/roster/anne': 'Anne' });
await allow('clear roster', 'PUT', 'rooms/AAAA/roster', null);
await allow('stamp with 120-char athlete and operator', 'PUT', 'rooms/AAAA/stamps/s2', { ...stamp, athlete: 'a'.repeat(120), operator: 'o'.repeat(120) });
await allow('roster name of 120 characters', 'PUT', `rooms/AAAA/roster/${'r'.repeat(120)}`, 'R'.repeat(120));
await allow('hide results room + index', 'PATCH', '', { 'rooms/AAAA/meta/resultsHidden': true, 'roomIndex/wA/resultsHidden': true });
await cannotRead('spectator copy while results are hidden', 'watch/wA');
await canRead('lobby entry of the hidden room', 'roomIndex/wA');
await allow('delete room + index', 'PATCH', '', { 'rooms/AAAA/meta/deleted': true, 'roomIndex/wA/deleted': true });

// An older open room with no public id keeps working, and can get one later
await allow('room meta without public id', 'PUT', 'rooms/BBBB/meta', meta);
await allow('stamp in it, no index or copy', 'PUT', 'rooms/BBBB/stamps/s1', stamp);
await allow('give it a public id, entry and copy', 'PATCH', '', {
  'rooms/BBBB/meta/watchId': 'wB', 'watchCode/wB': 'BBBB', 'roomIndex/wB': meta, 'watch/wB/stamps/s1': copy(stamp),
});

// Lobby query: the database returns only rooms active since the cutoff
const cutoff = now - 3 * 24 * 60 * 60 * 1000;
const tenDaysAgo = now - 10 * 24 * 60 * 60 * 1000;
await seed('', { ...openRoom('DDDD', 'wD', { ...meta, createdAt: tenDaysAgo }), 'roomIndex/wD/lastActivityAt': tenDaysAgo }); // a room idle for 10 days
const lobbyQuery = `roomIndex?orderBy=%22lastActivityAt%22&startAt=${cutoff}`;
await canRead('lobby query for recent rooms', lobbyQuery);
const recent = await (await fetch(`http://${host}/roomIndex.json?ns=${ns}&orderBy=%22lastActivityAt%22&startAt=${cutoff}`)).json();
const pass = recent && recent.wA && !recent.wD;
if (!pass) failed++;
console.log(`${pass ? 'ok  ' : 'FAIL'} query returns recent rooms only (got: ${Object.keys(recent || {}).join(', ')})`);

// Teams (team rooms are read by code and get no public id)
const team = { name: 'Team', createdAt: now, deleted: false, indexId: 'id1' };
const teamRoom = { name: 'Team room', createdAt: now, deleted: false };
await allow('create team + public entry', 'PATCH', '', { 'teams/TTTTTT/meta': team, 'teamIndex/id1': { name: 'Team', createdAt: now, deleted: false } });
await allow('create team room + team entry', 'PATCH', '', { 'rooms/RRRRRRRR/meta': { ...teamRoom, team: 'TTTTTT' }, 'teams/TTTTTT/rooms/RRRRRRRR': teamRoom });
await allow('team room stamp + activity', 'PATCH', '', { 'rooms/RRRRRRRR/stamps/s1': stamp, 'teams/TTTTTT/rooms/RRRRRRRR/lastActivityAt': SERVER_NOW });
await canRead('team room by code', 'rooms/RRRRRRRR');
await allow('rename team room', 'PATCH', '', { 'rooms/RRRRRRRR/meta/name': 'R2', 'teams/TTTTTT/rooms/RRRRRRRR/name': 'R2' });
await allow('delete team room', 'PATCH', '', { 'rooms/RRRRRRRR/meta/deleted': true, 'teams/TTTTTT/rooms/RRRRRRRR/deleted': true });
await allow('rename team + public entry', 'PATCH', '', { 'teams/TTTTTT/meta/name': 'T2', 'teamIndex/id1/name': 'T2' });
await allow('old team claims a public id', 'PATCH', '', { 'teams/OLDOLD/meta': { name: 'Old', createdAt: now, deleted: false } });
await allow('  ...then sets indexId', 'PUT', 'teams/OLDOLD/meta/indexId', 'id2');
await allow('  ...then its public entry', 'PUT', 'teamIndex/id2', { name: 'Old', createdAt: now, deleted: false });
await allow('delete team + public entry', 'PATCH', '', { 'teams/TTTTTT/meta/deleted': true, 'teamIndex/id1/deleted': true });

// Sec 1: open room codes never appear in public data
await deny('lobby entry without a secret link', 'PUT', 'roomIndex/wZ', meta);
await deny('lobby entry keyed by a room code', 'PUT', 'roomIndex/BBBB', meta);
await deny('link another public id to an existing room', 'PUT', 'watchCode/wX', 'BBBB');
await deny("change a room's public id", 'PATCH', '', { 'rooms/BBBB/meta/watchId': 'wX', 'watchCode/wX': 'BBBB' });
await deny("remove a room's public id", 'PUT', 'rooms/BBBB/meta/watchId', null);
await deny('overwrite a secret link', 'PUT', 'watchCode/wB', 'AAAA');
await deny('public id on a team room', 'PATCH', '', { 'rooms/RRRRRRRR/meta/watchId': 'wR', 'watchCode/wR': 'RRRRRRRR' });
await deny('spectator copy of a stamp that does not exist', 'PUT', 'watch/wB/stamps/fake', copy(stamp));
await deny('spectator copy with a different time', 'PUT', 'watch/wB/stamps/s1', { ...copy(stamp), epoch_ms: now - 1000 });
await deny('spectator copy with a different athlete', 'PUT', 'watch/wB/stamps/s1/athlete', '999');
await deny('spectator copy carrying a note', 'PUT', 'watch/wB/stamps/s1', { ...copy(stamp), note: 'x' });

// Sec 1 part C: what a stamp said before its first edit is kept for good
await deny('change a recorded athlete without keeping the original', 'PUT', 'rooms/BBBB/stamps/s1/athlete', '999');
await deny('original that differs from the recorded values', 'PATCH', 'rooms/BBBB/stamps/s1', { athlete: '999', original: { athlete: '111', operator: 'Start 1', note: '' } });
await deny('rewrite part of an existing original', 'PUT', 'rooms/AAAA/stamps/s1/original/athlete', 'zzz');
await deny('replace an existing original', 'PUT', 'rooms/AAAA/stamps/s1/original', { athlete: 'x', operator: '', note: '' });
await deny('remove an existing original', 'PUT', 'rooms/AAAA/stamps/s1/original', null);

// Sec 3: the lobby index must describe a real room
await deny('index name that differs from the room', 'PUT', 'roomIndex/wB/name', 'Fake');
await deny('mark index deleted, room not deleted', 'PUT', 'roomIndex/wB/deleted', true);
await deny('mark index hidden, room not hidden', 'PUT', 'roomIndex/wB/resultsHidden', true);
await deny('far-future lastActivityAt', 'PUT', 'roomIndex/wB/lastActivityAt', future);
await deny('backdate lastActivityAt to hide a room from the lobby', 'PUT', 'roomIndex/wB/lastActivityAt', 0);
await deny('lastActivityAt from the phone clock, even a current one', 'PUT', 'roomIndex/wB/lastActivityAt', Date.now());
await deny('backdate a team room entry', 'PUT', 'teams/TTTTTT/rooms/RRRRRRRR/lastActivityAt', 0);
await allow('lastActivityAt as server time', 'PUT', 'roomIndex/wB/lastActivityAt', SERVER_NOW);
await deny('far-future room createdAt', 'PATCH', '', openRoom('CCCC', 'wC', { ...meta, createdAt: future }));
await deny('far-future team createdAt', 'PUT', 'teamIndex/id3', { name: 'X', createdAt: future, deleted: false });
await deny('team entry for a room not in the team', 'PUT', 'teams/OLDOLD/rooms/BBBB', meta);
await deny('team room listed in the public index', 'PUT', 'roomIndex/RRRRRRRR', teamRoom);

// Sec 2: a room's team is set when the room is created, never after
await deny('attach a team to an existing open room', 'PUT', 'rooms/BBBB/meta/team', 'OLDOLD');
await deny('attach a team by rewriting the whole meta', 'PUT', 'rooms/BBBB/meta', { ...meta, watchId: 'wB', team: 'OLDOLD' });
await deny('remove the team from a team room', 'PUT', 'rooms/RRRRRRRR/meta/team', null);
await deny('move a team room to another team', 'PUT', 'rooms/RRRRRRRR/meta/team', 'OLDOLD');
await allow('rewrite team room meta keeping its team', 'PATCH', 'rooms/RRRRRRRR/meta', { name: 'R3', team: 'TTTTTT' });

// Sec 4: text length caps
await deny('athlete over 120 characters', 'PUT', 'rooms/BBBB/stamps/s9', { ...stamp, athlete: 'a'.repeat(121) });
await deny('operator over 120 characters', 'PUT', 'rooms/BBBB/stamps/s9', { ...stamp, operator: 'o'.repeat(121) });
await deny('note over 600 characters', 'PUT', 'rooms/BBBB/stamps/s9', { ...stamp, note: 'n'.repeat(601) });
await deny('roster name over 120 characters', 'PUT', 'rooms/BBBB/roster/x', 'R'.repeat(121));
await deny('roster key over 240 characters', 'PUT', `rooms/BBBB/roster/${'k'.repeat(241)}`, 'Name');

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
