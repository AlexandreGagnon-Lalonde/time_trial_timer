# Features

What the app does today, screen by screen. This is a reference: it describes
behaviour, not how to use the app or why it was built this way. Each entry
names the function that implements it, so you can jump to the code.

Keep it current: a commit that adds or changes a feature updates its entry
here, the same way it adds a line to `CHANGELOG.md`.

## Glossary

| Term | Meaning |
| --- | --- |
| **Room** | One timing session. Holds its stamps, its athlete list and a few settings. Reached by its code. |
| **Open room** | A room not tied to a team. Listed in the public lobby; code is 4 characters. |
| **Team** | A private group of rooms behind a 6-character team code. Its name is public, its code is not. |
| **Team room** | A room created inside a team. Never listed in the public lobby; code is 8 characters. |
| **Code** | The short string that opens a room or team. Uses `A–Z` and `2–9` without `O`, `0`, `I` or `1`, so it can be read aloud. Knowing it is what lets someone operate a room. |
| **Public id** | A long random id each open room gets for the lobby and spectators. It lets people watch, never operate, and can't be turned back into the code. |
| **Operator** | Someone in a room who records times. Only operators hold a live database connection. |
| **Station** | The label an operator types for where they stand ("Start 1", "Finish"). Stored as the stamp's operator field; for splits it names the checkpoint. |
| **Spectator** | Someone watching a room's results read-only. For open rooms they only ever get the public id, never the code. |
| **Stamp** | One recorded time: a type (START, FINISH or SPLIT), the server-synced time, and optional athlete, operator and note. |
| **Split** | An intermediate time between an athlete's start and finish. Only offered when the room has the split timer on. |
| **Athlete list** (roster) | Names imported into a room, shared by every station, used for suggestions. |
| **On course** | An athlete whose latest START or FINISH stamp is a START. |
| **Elapsed** | Finish minus start, using the earliest start and the first finish at or after it. |
| **Soft delete** | Marking a room or team deleted without erasing its data. |

## Lobby

The first screen. Two tabs, **Rooms** and **Teams**, laid side by side.

- **Tabs.** Tap a tab or swipe left/right anywhere outside a text field. The
  last tab used is remembered; a first visit opens Teams if this device
  already knows a team. — `setLobbyTab`, `bindLobbySwipe`, `initialLobbyTab`
- **Join or create.** Each tab shows one field at a time: a code field (Join,
  the default) or a name field (Create), switched by the text link under it.
  Enter submits. — `setEntryMode`
- **Join a room by code.** Accepts a 4-character open-room code or an
  8-character team-room code. A team room joined this way adopts its team, so
  leaving the room lands on that team's room list. Deleted rooms are refused.
  The last room code used is pre-filled. — `joinRoomFromInput`
- **Offline rejoin.** If the lookup fails or finds nothing but the code is the
  last room this device was in, it rejoins anyway. — `joinRoomFromInput`
- **Create a room.** Needs a name (max 40 characters in the field). Generates
  a fresh code, re-rolling on collision, plus the room's public id, and opens
  the timer. — `createRoom`, `createRoomNamed`
- **Name that looks like a code.** Before creating a room or team, a name that
  matches an existing live room or team code asks whether to create anyway or
  join that one instead. — `confirmNameIsNotACode`
- **Live rooms list.** Open rooms that aren't deleted and had activity (a
  stamp, edit or creation) in the last 3 days, newest first. The database
  returns only those rooms, so the download stays small however many rooms
  ever existed. Listed by public id, so the lobby never reveals a room's code.
  Tap to watch results. Rooms
  with hidden results show greyed out as "Hidden" and can't be opened.
  Refreshes every 20 s while the tab is visible. — `fetchRoomList`,
  `renderRoomList`
- **Wrong-code lockout.** All code fields share one counter of codes that
  matched nothing. Each miss shows the next joke message; the fifth locks code
  entry for 5 minutes. The count resets 5 minutes after the first miss or on a
  correct code. Stored on the device only, so it slows people down in the app
  but is not a security control. — `wrongCode`, `jailMessage`, `rightCode`
- **In-app browser warning.** In Messenger, Instagram, Facebook, Line, WeChat
  or Twitter webviews, a dismissible banner asks to open the page in the real
  browser. — `isInAppBrowser`

## Teams tab

- **Create a team.** Needs a name. Creates the private team and its public
  name entry in one write, then opens the team page. — `createTeam`
- **Enter a team by code.** 6 characters. Deleted teams are refused. —
  `enterTeamFromInput`
- **All teams list.** This device's teams first (most recent first, "Open ›",
  no code needed), then every other team by name ("Code ›"). Tapping another
  team asks for its code and checks the code belongs to the team tapped. —
  `renderTeamList`, `askTeamCode`
- **Known teams.** The device remembers every team it has entered. Leaving a
  team forgets it on this device only. — `rememberTeam`, `forgetTeam`
- **Older teams.** A team created before the public list existed gets its
  entry the first time someone opens it. — `ensureTeamIndexed`

## Team page

- **Team rooms list.** Every room the team has used, with no idle cutoff, most
  recently active first. Tap to watch results; operating a room requires typing
  its code, so nobody starts stamping by mis-tap. Refreshes every 20 s. —
  `fetchTeam`, `renderTeamRoomList`
- **Create a team room.** Like creating a room, but the code is 8 characters
  and the room is recorded only inside the team. — `createTeamRoom`
- **Join a room by code.** Same as the lobby. An open room joined from here
  returns to the team page on leaving. — `joinRoomFromInput`, `exitRoom`
- **Badge.** Shows the team name and code, with a copy button. — `updateBadge`,
  `copyBadgeCode`
- **Menu.** Rename (updates the public name too), Leave (forget on this
  device), Delete (soft; its rooms stay reachable by their own codes). —
  `saveTeamName`, `leaveTeam`, `deleteTeam`
- **Deleted team.** If the team is deleted while someone is on its page, they
  get a message and return to the lobby. — `fetchTeam`

## Timer screen (operators)

- **Clock.** Large clock with hundredths, synced to the database server's
  time so every phone in the room agrees. — `tick`, `syncedNow`
- **Stamp buttons.** START and FINISH, plus SPLIT when the room's split timer
  is on. Press and hold to arm: a full-screen overlay shows the type, the
  athlete and the running clock. Releasing records the time at the moment of
  release. Releasing over the "Drag here to cancel" zone at the bottom
  discards it. Android phones vibrate on arm, cancel-zone entry and record.
  Long-press menus are blocked. — `showHold`, `updateHoldCancel`, `logStamp`
- **Last stamp.** Under the buttons, the latest stamp from this device, colour
  coded by type. If the database refuses the stamp, the strip turns red and
  reads "Not saved" with the time, so it can be written down by hand, and
  Android phones vibrate three times. It stays red until the next stamp. A
  stamp made offline is not refused; it waits and syncs. — `logStamp`,
  `showLastStamp`
- **Other refused changes.** If the database refuses an edit, rename,
  athlete-list change or room setting, a message says it was not saved. —
  `notSaved`
- **Operator / station.** Typed once; leaving the field folds it into a chip
  in the header. Tap the chip to change it. — `showOperatorChip`
- **Athlete and note fields.** Each has a ✕ that clears it and keeps the
  keyboard open. Athlete and operator stop at 120 characters, note at 600, the
  most the database accepts. — `init` (`.input-clear` handler)
- **Athlete suggestions.** With an athlete list: names starting with what's
  typed (the whole list when empty), tagged "on course" or "finished".
  Athletes on course who aren't on the list are offered by substring. Typing a
  name not on the list offers "+ Add to list". Without a list, only on-course
  athletes are offered. At most 50 names are shown, followed by "N more · keep
  typing to narrow". — `renderSuggestions`, `addToRoster`
- **On-course line.** Under the clock, every athlete on course. Tap a name to
  put it in the athlete field. — `renderActiveRacers`
- **Stamps table.** Every stamp in the room, newest first, live from all
  stations: number, type, athlete, time, date (hidden on phones), operator,
  note. A red dot flags a finish with no start, or a split with no start or
  recorded after the finish. A small dot marks edited stamps. Tap a row to
  edit. — `render`
- **Edit a stamp.** Change athlete, operator or note. Type and time can't be
  changed. Saving marks it edited. The first real change also stores what the
  stamp said before, which the database never lets anyone change or remove;
  the edit sheet shows it as "Before the first edit: …". The sheet rises above
  the phone keyboard. — `openEditSheet`, `saveEdit`, `updateSheetForKeyboard`
- **Screen stays awake** while on the timer screen, where the browser allows
  it. — `enableWakeLock`

### Room menu

- **Athlete lookup.** Athletes with both a start and a finish, ranked fastest
  first, filterable. Picking one shows elapsed, start, each split (labelled by
  station, elapsed from start, red if flagged) and finish, with a warning when
  several starts or finishes exist. — `renderLookupOptions`,
  `showLookupResult`
- **Import athletes.** Paste names or choose a `.csv`/`.txt` file. Names may
  be one per line or separated by commas or semicolons; surrounding quotes
  and a first-cell heading ("name", "athlete", "nom"…) are dropped; names
  differing only in case or spacing count once. Max 1000 names, 120 characters
  each. A preview counts names and those already on the list. Importing the
  same list twice, even from two phones at once, adds nothing. The menu item
  shows the list size. — `parseNames`, `importRoster`, `rosterKey`
- **Clear athlete list.** After confirming. Stamps are untouched. —
  `clearRoster`
- **Download CSV.** File `timestamps-CODE-DATE.csv` with every stamp (type,
  date, time, ISO time, milliseconds, athlete, operator, note), then a
  Finished Athletes section (start, finish, elapsed) and, if any, a Splits
  section, both starting at the 4th column. Typed values starting with
  `= + - @` get a leading `'` so spreadsheets don't run them as formulas. —
  `downloadCSV`, `defuse`
- **Split timer.** Room-wide switch for the SPLIT button. Turning it off hides
  the button; recorded splits stay everywhere. — `toggleSplits`
- **Hide results.** Open rooms only. Greys the room out in the lobby, and the
  database stops serving the spectators' copy, so the times can't be read
  without the code. — `toggleResultsHidden`
- **Rename room.** Updates the room and its lobby or team entry. —
  `saveRoomName`
- **Leave room.** Returns to where the room was entered from. — `leaveRoom`,
  `exitRoom`
- **Delete room.** After confirming. Soft delete: everyone in the room sees a
  "This room was deleted" banner with Export CSV and Back to Lobby, and the
  deleting device leaves after 6 s. — `deleteRoom`, `showDeletedBanner`

## Spectate screen

- **Read-only results.** Opened by tapping a room in the lobby or a team page.
  Shows only the room name, never its code. An open room is read through its
  public id: its lobby entry plus a copy holding only names and times (no
  operator or note), written alongside every stamp and edit. A team room is
  read by its code, which team members already have. — `enterSpectate`,
  `fetchSpectate`, `updateSpectateBadge`
- **On course.** Athletes on course in start order, each with a running
  elapsed timer. — `renderSpectate`, `tick`
- **Results.** Finished athletes ranked by elapsed time. — `renderSpectate`
- **Refresh.** Every second, and at once when the tab comes back into view.
  Each refresh reads only the room's small summary (about 100 bytes); the
  results are downloaded again only when it changed, which every stamp, edit,
  rename, hide or delete does. New times show within about a second, and an
  idle course costs almost nothing. A slow request is never stacked with the
  next one. Shows the last update time, or "Offline — retrying…". —
  `fetchSpectate`
- **Hidden or deleted rooms** show a message instead of results. —
  `renderSpectate`

## Across the app

- **Back gesture.** Every screen below the lobby has a browser history entry,
  so the system back gesture or button goes up one screen instead of leaving
  the page. A press held on a stamp button isn't interrupted by back. —
  `syncHistory`, `bindHistory`
- **Copy code.** Room and team badges have a copy button that flashes a check
  mark. — `copyBadgeCode`
- **Connections.** Only operators hold a live database connection (the free
  plan allows 100 at once). The lobby, team pages and spectate screen read
  over plain HTTPS and pause polling while the tab is hidden. Room codes are
  checked over HTTPS too, so a wrong code never opens a connection; it opens
  on entering a room. A one-off write from the lobby or a team page (create,
  rename) drops it again, whether the write worked or not. — `connectDb`,
  `disconnectDb`, `releaseDb`
- **Clock redraws.** The clock only redraws on the timer screen, and the
  running on-course timers only on the spectate screen; other screens do no
  per-frame work. — `tick`
- **Athlete matching.** Names match regardless of case and surrounding
  spaces, so "Stephanie" and " stephanie" are one athlete. — `normAthlete`
- **Name order.** Everywhere names are listed, numbers sort as numbers:
  "Athlete 2" comes before "Athlete 10". — `byName`
- **Soft deletes.** Deleting a room or team only marks it deleted, so recorded
  times are never lost by accident.

## Numbers

| What | Value |
| --- | --- |
| Open room code | 4 characters |
| Team code | 6 characters |
| Team room code | 8 characters |
| Room and team name | 40 characters in the field, 60 allowed by the database |
| Athlete list | 1000 names, 120 characters each (the 1000 is enforced by the app only) |
| Stamp athlete and operator | 120 characters |
| Stamp note | 600 characters |
| Athlete suggestions shown at once | 50 |
| Lobby and team page refresh | 20 s |
| Spectate refresh | 1 s (results downloaded only when they changed) |
| Lobby idle cutoff | 3 days without activity |
| Wrong-code lockout | 5 misses, then 5 minutes |
| Auto-leave after deleting a room | 6 s |

## Where data lives

| Path | Holds |
| --- | --- |
| `rooms/CODE/meta` | Name, created time, deleted, split timer, hidden results, team (set only when the room is created), public id (open rooms; never changes) |
| `rooms/CODE/stamps` | The room's stamps; an edited stamp also keeps `original`, its values before the first edit |
| `rooms/CODE/roster` | The athlete list, keyed by normalized name |
| `roomIndex/PUBLIC_ID` | Public lobby entry for an open room; its name, deleted and hidden flags must match the room's. `lastActivityAt` is set at creation and on every stamp or edit, always from the database's own clock (the rules refuse any other value, so nobody can backdate a room out of the lobby), and is indexed for the lobby query |
| `watchCode/PUBLIC_ID` | The room code for a public id. Nobody can read it; only the database rules use it |
| `watch/PUBLIC_ID/stamps` | Spectators' copy of an open room's stamps: type, time and athlete only. Unreadable while results are hidden |
| `teams/CODE/meta` | Team name, created time, deleted, public list id |
| `teams/CODE/rooms/CODE` | The team's entry for each of its rooms; only for rooms tagged with that team. Its `lastActivityAt` also comes from the database's clock |
| `teamIndex/ID` | Public team name, under a random id that is not the code |

Access rules are in `database.rules.json`, checked by `tests/rules.test.mjs`
(see `DEPLOY.md`).
