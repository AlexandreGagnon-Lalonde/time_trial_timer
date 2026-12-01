// Checks database.rules.json against every write the app makes, plus the
// writes the rules must refuse. Runs against the local emulator only:
//   firebase emulators:exec --only database "node tests/rules.test.mjs"
const host = process.env.FIREBASE_DATABASE_EMULATOR_HOST || '127.0.0.1:9000';
const ns = 'time-trial-timer-e19dd-default-rtdb';
const now = Date.now();
const future = now + 24 * 60 * 60 * 1000;
let failed = 0;

async function check(label, allowed, method, path, body) {
  const r = await fetch(`http://${host}/${path}.json?ns=${ns}`, { method, body: JSON.stringify(body) });
  const pass = r.ok === allowed;
  if (!pass) failed++;
  console.log(`${pass ? 'ok  ' : 'FAIL'} ${allowed ? 'allow' : 'deny '} ${label}`);
}
const allow = (label, ...a) => check(label, true, ...a);
const deny = (label, ...a) => check(label, false, ...a);

const meta = { name: 'Open room', createdAt: now, deleted: false };
const stamp = { type: 'START', epoch_ms: now, athlete: '214', operator: 'Start 1', note: '' };

// Open room, in the order the app writes
await allow('create open room + index', 'PATCH', '', { 'rooms/AAAA/meta': meta, 'roomIndex/AAAA': meta });
await allow('stamp + index activity', 'PATCH', '', { 'rooms/AAAA/stamps/s1': stamp, 'roomIndex/AAAA/lastActivityAt': now });
await allow('edit stamp', 'PATCH', 'rooms/AAAA/stamps/s1', { athlete: '215', operator: 'Finish', note: 'x'.repeat(200), editedAt: now });
await allow('edit index activity', 'PUT', 'roomIndex/AAAA/lastActivityAt', now);
await allow('rename room + index', 'PATCH', '', { 'rooms/AAAA/meta/name': 'Renamed', 'roomIndex/AAAA/name': 'Renamed' });
await allow('hide results room + index', 'PATCH', '', { 'rooms/AAAA/meta/resultsHidden': true, 'roomIndex/AAAA/resultsHidden': true });
await allow('split timer', 'PUT', 'rooms/AAAA/meta/splitsEnabled', true);
await allow('import roster', 'PATCH', '', { 'rooms/AAAA/roster/214': '214', 'rooms/AAAA/roster/anne': 'Anne' });
await allow('clear roster', 'PUT', 'rooms/AAAA/roster', null);
await allow('stamp with 60-char athlete', 'PUT', 'rooms/AAAA/stamps/s2', { ...stamp, athlete: 'a'.repeat(60) });
await allow('delete room + index', 'PATCH', '', { 'rooms/AAAA/meta/deleted': true, 'roomIndex/AAAA/deleted': true });

// A room with no index entry yet gets one on join (ensureRoomIndexed)
await allow('room meta alone', 'PUT', 'rooms/BBBB/meta', meta);
await allow('index an existing room', 'PUT', 'roomIndex/BBBB', meta);

// Teams
const team = { name: 'Team', createdAt: now, deleted: false, indexId: 'id1' };
const teamRoom = { name: 'Team room', createdAt: now, deleted: false };
await allow('create team + public entry', 'PATCH', '', { 'teams/TTTTTT/meta': team, 'teamIndex/id1': { name: 'Team', createdAt: now, deleted: false } });
await allow('create team room + team entry', 'PATCH', '', { 'rooms/RRRRRRRR/meta': { ...teamRoom, team: 'TTTTTT' }, 'teams/TTTTTT/rooms/RRRRRRRR': teamRoom });
await allow('team room stamp + activity', 'PATCH', '', { 'rooms/RRRRRRRR/stamps/s1': stamp, 'teams/TTTTTT/rooms/RRRRRRRR/lastActivityAt': now });
await allow('rename team room', 'PATCH', '', { 'rooms/RRRRRRRR/meta/name': 'R2', 'teams/TTTTTT/rooms/RRRRRRRR/name': 'R2' });
await allow('delete team room', 'PATCH', '', { 'rooms/RRRRRRRR/meta/deleted': true, 'teams/TTTTTT/rooms/RRRRRRRR/deleted': true });
await allow('rename team + public entry', 'PATCH', '', { 'teams/TTTTTT/meta/name': 'T2', 'teamIndex/id1/name': 'T2' });
await allow('old team claims a public id', 'PATCH', '', { 'teams/OLDOLD/meta': { name: 'Old', createdAt: now, deleted: false } });
await allow('  ...then sets indexId', 'PUT', 'teams/OLDOLD/meta/indexId', 'id2');
await allow('  ...then its public entry', 'PUT', 'teamIndex/id2', { name: 'Old', createdAt: now, deleted: false });
await allow('delete team + public entry', 'PATCH', '', { 'teams/TTTTTT/meta/deleted': true, 'teamIndex/id1/deleted': true });

// Sec 3: the lobby index must describe a real room
await deny('index entry for a room that does not exist', 'PUT', 'roomIndex/ZZZZ', meta);
await deny('index name that differs from the room', 'PUT', 'roomIndex/BBBB/name', 'Fake');
await deny('mark index deleted, room not deleted', 'PUT', 'roomIndex/BBBB/deleted', true);
await deny('mark index hidden, room not hidden', 'PUT', 'roomIndex/BBBB/resultsHidden', true);
await deny('far-future lastActivityAt', 'PUT', 'roomIndex/BBBB/lastActivityAt', future);
await deny('far-future room createdAt', 'PATCH', '', { 'rooms/CCCC/meta': { ...meta, createdAt: future }, 'roomIndex/CCCC': { ...meta, createdAt: future } });
await deny('far-future team createdAt', 'PUT', 'teamIndex/id3', { name: 'X', createdAt: future, deleted: false });
await deny('team entry for a room not in the team', 'PUT', 'teams/OLDOLD/rooms/BBBB', meta);
await deny('team room listed in the public index', 'PUT', 'roomIndex/RRRRRRRR', teamRoom);

// Sec 4: text length caps
await deny('athlete over 60 characters', 'PUT', 'rooms/BBBB/stamps/s1', { ...stamp, athlete: 'a'.repeat(61) });
await deny('operator over 60 characters', 'PUT', 'rooms/BBBB/stamps/s1', { ...stamp, operator: 'o'.repeat(61) });
await deny('note over 200 characters', 'PUT', 'rooms/BBBB/stamps/s1', { ...stamp, note: 'n'.repeat(201) });
await deny('roster key over 120 characters', 'PUT', `rooms/BBBB/roster/${'k'.repeat(121)}`, 'Name');

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
