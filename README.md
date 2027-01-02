# Bayesian Battle Analyzer

A companion for **Pokémon Champions ranked battles** (Singles and Doubles), on a phone or a PC beside
the game. You tap in what happens on screen; it keeps the battle state and infers each opponent's
forme, item, ability, moves and stat spread as the battle goes. Reading the battle off the game's
window by itself is in the works (see *Reading the game's screen*).

- Priors come from the **official in-game ranked Battle Data**, refreshed daily.
- Hard logic where the game is deterministic: outspeeding a 189-Speed Sneasler with no speed
  modifiers on the field *is* Choice Scarf, 100%. Mega Evolving *is* the stone. Getting poisoned
  by Close Combat *is* Poison Touch.
- No accounts: teams and battles live in your browser, like Showdown, with a backup file to keep
  them safe or move them to another device. Pokepaste links import directly.

```bash
npm install
npm run dev          # http://localhost:5173  (add `-- --host` to open it from your phone on the same Wi-Fi)
npm test             # every move and item the calc has for Champions has its own test (src/engine/moves.test.ts, items.test.ts)
npm run build        # static site in dist/
npm run phone        # a test copy with a test log, on your phone over HTTPS (or this PC: -- --local); see below
npm run data         # refresh the Showdown structure data + move/ability tables (monthly)
npm run data:tables  # just the move/ability tables (no download)
npm run data:icons   # the icon table team preview's icons are matched against (fetches Showdown's renders once)
npm run data:leads   # common leads, from Showdown's public Champions VGC replays (fetched once into .cache/replays)
```

## Deploying, and your phone

It's a static site: `npm run build` puts everything in `dist/`, with relative paths, so any static
host and any path work. On **Cloudflare Pages**, connect the repo with build command `npm run build`
and output directory `dist`; every push to `main` then publishes. Open the URL on your phone and
"Add to Home Screen": it installs as an app and works offline once loaded. (GitHub only runs the
tests and a build on each push, `.github/workflows/ci.yml`; it doesn't deploy anything.)

- **`functions/`** is a Cloudflare Pages Function that Pages picks up by itself: the site serves the
  in-game Battle Data at `/official/…`, cached at Cloudflare's edge (the index for an hour, a dated
  snapshot for a day). The fan site behind it, championsbattledata.com, then sees about one request
  per Cloudflare location instead of one per visitor, and its hiccups don't reach anyone. On any other
  host the app fetches the fan site directly, as it does if the function fails. `npm run dev`,
  `npm run preview` and `npm run phone` answer `/official/` from the fan site too, keeping each answer in
  `.cache/official/` and serving that copy when the site can't be reached (after 8 s): a browser profile
  with no copy of its own still gets the in-game data then. To check it after deploying, open
  `/official/index.json` on your site.
- **Link previews:** set `SITE_URL` (your address, e.g. `https://example.com/`) in the Pages project's
  environment variables, and shared links get the page's address and icon (`og:url`, `og:image`);
  the title and description are there either way.

### Testing on your phone before deploying

`npm run phone` builds a test copy of the app, serves it from your PC and opens a free Cloudflare quick
tunnel to it (HTTPS, which the offline install needs; no account, works on mobile data too).
Scan the QR code it prints with the phone's camera. The first run downloads `cloudflared` through npx
(or install it: `winget install --id Cloudflare.cloudflared`).

- The test copy is rebuilt whenever a source file changes: reload the page on the phone to get it (pull
  down on any page but a battle, where pull-to-refresh is off so a stray pull can't reload mid-turn). A page
  left open keeps working meanwhile: earlier builds' files are kept for a day, since the page loads the worker
  that works a battle out only when the first battle needs it, by its name in the page's own build (with them
  emptied out, a battle's board never came). Should it miss one anyway (after a deploy, say), the battle says
  so, with a button to reload, and the offline cache doesn't keep the app's page in place of the file.
- It reports back to the PC: undos, errors and the screen capture's starts and stops in
  `.cache/phone-log.jsonl`, with a line in the terminal as they happen; each battle as it's saved, in
  `.cache/phone-battles/`; and while the game's screen is captured, its frames (twice a second, when
  something changed) in `.cache/screen-frames/`, a folder for each capture. It all stays on your PC, and a
  test can be gone through afterwards from it. Normal builds have none of this.
- The tunnel's address changes every run, and the phone keeps each address's data apart: keep it running
  for a whole test session, or carry teams and battles over with a backup file.
- The QR code shows only once the address works. Opened sooner, a Wi-Fi router can take the address for
  one that doesn't exist and remember that for up to half an hour. If the phone still says so, use
  mobile data or run it again for a new address.
- Anyone with the address can open it while it runs; Ctrl+C stops everything.
- `npm run phone -- --local` skips the tunnel (this PC only, at http://localhost:4180).

`npm run dev -- --host` on the same Wi-Fi also works, without the offline install.

**On a phone, during a battle:** the screen stays on while a battle is open, until five minutes pass with
nothing logged or tapped, since phones lock after half a minute untouched.

## Logging a turn fast

1. **Tap who acted, in the order they act on screen** (the tiles mirror the Switch: them on top, you
   below). The order you log is the move order the Speed inference reads.
2. **Tap the move.** Theirs are sorted by how likely they are to have it; revealed ones first.
   Self/field moves (Protect, Tailwind, Trick Room, Swords Dance…) are logged on that tap. A Pokémon
   that certainly holds a Choice item opens straight on the move it's locked into (`‹ back` for another).
3. **Type the HP left** on the keypad (your exact HP; their % exactly as shown). Spread moves get one row per target;
   a number that can't take another digit (their 45%, your 142 of 202) moves on to the next row by itself,
   and `✓ Log` lights up when every row is filled. `KO`, `✦ Crit`, `No effect`, `Missed / protected` are one tap.
   No time? **skip HP** logs the move and order without it: that Pokémon's HP shows `?` until the next
   reading, which only resyncs it, so nothing wrong is learned.
4. `✓ Log`. The sheet stays open on whoever should move next (predicted from Speed), with everyone still
   to move one tap away; it closes when everyone has moved and *End turn* pulses (a Fake Out flinch counts).
   Tapping someone who already moved this turn, or who came in this turn, starts the next turn for you.
   A short vibration confirms each entry (Android).

**On a PC, the keyboard does it all:** Q W open their Pokémon and A S yours (left to right), 1–9 pick a
move or target, typing a letter searches every move, ← → switch Pokémon; then type the HP, Tab for the
next target, K for KO, C crit, X missed, S skip HP, Enter logs, Esc closes. E ends the turn, Ctrl+Z undoes.

**Turn order.** Tiles show 1st / 2nd / 3rd… as Pokémon move, and the log numbers each move within
its turn. Tap a logged move to fix it: *It went earlier / later* swaps it with its neighbour (the
swapped moves are re-run, so the snapshots and undo stay exact), and *Order unsure* keeps it out of
the Speed inference. Every pair of moves in a turn is compared, by priority bracket first (Protect,
Fake Out, Prankster, Gale Wings, Grassy Glide in Grassy Terrain…), then Speed on the field as it was
at the earlier move (Trick Room, Tailwind, paralysis, Icy Wind mid-turn). A Mega Evolution counts from
the start of its turn, whenever you log it. When the game says Quick Claw or Quick Draw let a Pokémon
move first, tick that chip before its move: it pins the item or ability and puts the move first in
its bracket. Stall always moves last in its bracket, even under Trick Room.

Only relevant chips show up: *Life Orb recoil* only while Life Orb is still possible, *Berry weakened
it* only when a resist berry is, statuses only if the move or a possible ability can inflict them.
A chip left off means that message didn't appear, which is evidence too.

**Abilities before the turn starts.** When Pokémon come in, a *What did the game show?* row asks about
abilities that announce themselves (Intimidate, Drought/Drizzle/sand/snow, terrain setters, Pressure,
Unnerve, Air Balloon…). One tap applies the effect and pins the ability; *nothing* rules all of those out. A battle
read off the game's screen answers these itself: every line is read, so one that came in with no pop-up showed
nothing (once the moves are being chosen, or a move is used), and the row never shows. A terrain seed counts too:
in its terrain it goes off on the way in, or as the terrain starts with it out, so none shown is none held (a
Volcarona sent out beside Grassy Surge with no Grassy Seed pop-up has none). A weather or terrain setter coming in
to its own weather or terrain sets nothing and says nothing (Rillaboom back into its own grass): no pop-up is no
evidence then. Trace's pop-up is followed by the copied one's ("…'s Prankster", yours): that one isn't its own, nor
is any ability none of its formes can have (Trace's copy with Trace's own pop-up unread, a Skill Swap).
Nothing is assumed from usage odds: a Rillaboom that's Grassy Surge >99% of the time still gets asked,
and only an ability already known for certain is applied without a tap. Opponents hit by your Intimidate get
the same row for reactions (Defiant, Competitive, Clear Body, Clear Amulet, White Herb…), and moves with
guaranteed stat drops (Icy Wind, Snarl…) show those chips on the target.

**Megas** have two abilities in play: the one they enter with (uncertain, e.g. Intimidate vs Moxie) and
their Mega's own (fixed). They're tracked separately, so an Intimidate before Mega Evolving never
contradicts Aerilate after. Once theirs has evolved, its ability is the Mega's, from the forme the game named,
whether the beliefs have caught up or not (a Mega Staraptor's Contrary, for its Close Combat's stat line a moment
later). One of yours named as its Mega in the team ("Slowbro-Mega @ Slowbronite") is its regular self until it
evolves: on 5 Oct such a Slowbro had been taken as Mega all along, even in battles its partner Mega Evolved in.

**Any of theirs**, from the buttons over the panel on the right: one on the field, or one benched, which stays
shown until you pick another (picked on the field, it gives way to the field's once it leaves).

**Their leads (doubles).** At team preview, a panel over their side shows the five pairs they're likeliest to lead
with. Once their leads are out, it shows how likely each of the other four is to be one of the two in the back
(one of them in, the other's odds among the three left), until both have come in. The odds come from Showdown's
public Champions VGC replays: how often each species leads when it's in the six, or comes in from the back when it
didn't lead, and which pairs go together more or less often than that (a weather setter and its partner lead
together; two Fake Out users rarely do). Take them as leanings: players pick leads for the matchup, and even one
player with one team repeated a lead under a third of the time. Tested on players it wasn't counted from, the real
lead pair was in its top five 58% of the time (33% at random) and its first pick was right 17% of the time (7%);
its likeliest back two were right 28% of the time (17%).

**Matchups (team preview).** Under the leads, each of their six (rows) against each of yours (columns), one on one
as if both led (`src/engine/matrix.ts`, worked out in the worker a square at a time after the rest, taking turns with
Trick Room's counter: a few seconds for all 36). A square is your chance to win that duel, green to red, with how soon your best attack KOs
theirs (▲) and how soon the worst of theirs KOs yours (▼), and who moves first: *1st*, *2nd*, or *2nd 63%* where its
spread or a Choice Scarf may go either way. The duel: the entry abilities go off (fastest first) and the Megas as the
board has them, then each side uses one attack a turn, yours the one that does best against all it may be, theirs the
one that does worst for you of those it has, each as likely as its sets run it; priority, then Speed; the first to
take the other's HP wins, within four uses (past that a draw, half each). Its sets are taken whole, so a Choice Scarf
set's Speed goes with its own damage, not a Choice Specs set's. Between hits, as for Trick Room's counter: misses, a
Focus Sash or Sturdy from full HP, Disguise, berries, Leftovers, Multiscale, Knock Off taking the item, and the
attacker's own drops and rises (Draco Meteor, Make It Rain); an Aegislash in its Shield forme till it has attacked,
in its Blade forme after; a power that goes by HP left (Eruption, Dragon Energy, Crush Grip) or by hits taken (Rage
Fist) as it is by then, another attack used once it has fallen below it; Speed going up or down a stage a use turns
the order from the second turn (a Scale Shot Garchomp outspeeds a Choice Scarf Regidrago after one; Icy Wind, Electroweb, as
Clear Body or a Clear Amulet let them). Not counted: Fake Out, Protect, switching, the partners, status moves, Trick
Room and Tailwind, recoil, Defiant against a drop, Explosion (its user faints). A *!* marks a square lost to a coverage move (a type of none of its own) that
not every set runs: the one easy to miss at team preview. The last column counts yours ahead of each of theirs (60%
or more); where none are, the header names it, folded or not. Tap a square for why: the Speeds, your attacks and its
(how often it runs each, the one that beats yours in red), what holds a hit from full HP (*Its Focus Sash (on 72% of
its sets) holds against your Heat Wave*) and, where it's yours, your chance should a Fake Out or a hit from its partner
break it first (a Focus Sash Gengar against a Torkoal in sun: 95%, broken first 9%; on the square's title too where it's
5 points or more), the race (*Your Kingambit needs five or more to KO it, it
two hits to KO yours, and it moves first: you win 24%*), and what turns it (*Should it run Low Kick (42% of its sets),
you win 0%; if not, 42%*). With four of yours chosen, the other two are faded and left out of the counts. It folds to
one line once the battle's under way (a tap opens it).

**At a glance:** the move order of everyone on the field (by Speed, flipped under Trick Room, with odds
where it's close), then the board: every hit this turn, by icon, in two grids. *You hit*: your moves (rows) into
each of theirs (columns), the ones on the field and then those that may come in, with how likely each is to be
in the back (seen already, or the ladder's habits from the leads table; evenly in singles). *They hit*: their
likeliest moves (with how likely they have each) into each of yours, on the field and on your bench. Each
square is the verdict from its target's HP then: a sure KO, a KO chance (its bar fills by the chance), or how many
such hits it takes (2HKO, 2–3HKO…; four or more fade), with the 95% damage range under it (over rolls and the
possible sets); green squares are yours to land, red ones theirs. Tap one for its HP bar (solid = surely left,
striped = depends on the roll and their set) and notes. A line sets each Pokémon's moves off from the next's.
Where their Focus Sash is what keeps a KO from being sure (at full HP, a hit that would KO leaves it at 1 HP),
the square says how likely it holds one: *KO 28%* over *113–175%* reads *Sash 72%* under it (Whimsicott, 78% of
which hold one in the in-game data, on 28 Nov). Sturdy holds the same way, unless the attacker has Mold Breaker
(Teravolt, Turboblaze): about *Sturdy 80%* on a Hisuian Avalugg, *Sturdy* on yours. A Mega Skarmory has none (its ability is
Stalwart), so on one that may Mega Evolve this turn the odds are lower. A priority move Psychic Terrain stops (on one on the ground), or
Armor Tail, Queenly Majesty or Dazzling, is *blocked*, not *immune*: its type would have it hit. Poltergeist fails on a
Pokémon that holds nothing: *no item*, in orange, once its item is used up or knocked off; where it may have come with
none (a tenth of Talonflames, for Acrobatics), *No item 10%* under the square, and the range is what it does otherwise.
A move the game rolls the hits of (Scale Shot, Rock Blast, Bullet Seed: two to five) is counted over every
count, each as likely as the game makes it (two or three hits 35% each, four or five 15%; Skill Link always five;
Triple Axel and Population Bomb stop at the first hit that misses), so its range is wide and its KO chance is the
real one; tap the square for each count's own range. It used to be taken as three hits: on 5 Dec a Scale Shot
shown as 89–121% into a Sneasler hit twice for 67% (now 63–194%, KO 60%). Once the game says how many times a
move hit, that number is what the logged hit counts. A Focus Sash stops no KO from a move that hits more than once.

**Two views.** The battle screen opens in the *basic* view, for the middle of a turn: the move order and what's up
on the field, big, over both grids side by side (one above the other where the window's too narrow; text and icons
grow with the window). The order has each Pokémon on the field by icon, with its Speed (a range for theirs), its
status and stat changes, › between each (with the odds where it's close; flipped under Trick Room), those that
have moved this turn faded and the next one ringed: tap one to log its move. The field has the weather, terrain and
rooms, then their side's and yours (screens, Tailwind, hazards), each with the turns it has left counting the
current one (*last turn* at 1; *5 or 8* while their setter may hold the item that stretches it, *3?* once it's past
5 that way). Before both sides are out, their likely leads are there instead. *Details* (or M) opens the full
view: the field's tiles with their HP, the log, the panel on the right with their sets and spreads, the board one
grid above the other with its key. The browser's Back (the mouse's back button, Alt+←), *◂ Basic* or M again goes
back. The screen reader goes on logging either way (its lines go under the board in the basic view), and the full
view is kept in this browser for that battle: a new one starts basic.

*Watch for* (at the top, in either view) is what to expect from their six, from team preview on: a row each for
their priority attacks, Trick Room and Wide Guard (`src/ui/battle/watch.ts`), each Pokémon by its sprite with how
many of its sets have it, or *seen*.

- *Priority*: attacks that go first: Fake Out, Sucker Punch, Extreme Speed, Aqua Jet and the like, Grassy Glide
  (first in Grassy Terrain), a Gale Wings Pokémon's Flying moves (as often as it has both) and a Triage one's
  draining moves. From a tenth of its sets, or once seen. Moves that go first but hit nothing (Protect, Wide Guard,
  Prankster's) aren't counted.
- *Trick Room*: every setter and how often, an odd one (a Pokémon few use, or one that seldom sets it) marked *odd*;
  on a slow six (two or more at base Speed 50 or less), the ones that don't run it but can learn it.
- *Wide Guard*: who can block your spread moves, from a tenth of its sets.

A row with nothing says *none*; hovering a Pokémon gives the details (Fake Out's +3, Grassy Glide's terrain). Once
their four are in, only those are listed. The odds are the same beliefs the board uses, so it all firms up as the
battle shows more. Open until the first turn ends, then one line of sprites; a tap opens or folds it.

Beside each setter, at team preview, *KO first*: the two of yours that KO it before Trick Room goes up, and how often
(`src/engine/combo.ts`, worked out in the worker a few seconds after the rest, one setter and partner at a time).
Hovering it gives the whole line. Trick Room moves last (−7), so every attack that turn lands first, and it comes
down to whether two hits take it from full HP as its item and ability let them: a Focus Sash or Sturdy holds against one hit but not two (nor a multi-hit move), a Sitrus or Oran Berry heals
between them, a resist berry softens only the first of its type, Disguise takes the first whole for an eighth of its
HP (Weakness Policy changes nothing here: it raises Attack and Sp. Atk); misses counted (Bright Powder, Compound Eyes,
Thunder in rain, No Guard), and the turn as it would be (entry abilities in Speed order, Megas, its seed in its terrain). Then what its
partner does about it, each as likely as it has it, taken to do the one that leaves you least: Fake Out on one of yours
(not one immune: Inner Focus, a Ghost type, one on the ground in Psychic Terrain, beside Armor Tail), Follow Me, Rage
Powder or Ally Switch taking your single-target hits (not a spread move, nor Stalwart or Snipe Shot), Wide Guard,
Quick Guard, After You; its Armor Tail or Dazzling stops your priority, its Lightning Rod or Storm Drain your Electric
or Water moves. One of yours may Fake Out the partner first instead, the other hitting the setter alone. Every two of
yours beside each of their other five, weighed by how often each leads beside it (the *Likely leads* table), and the
best two that can play make the line: *Lead Kingambit + Gengar in case Hatterene leads (45%): Kingambit's Iron Head and
Gengar's Sludge Bomb KO it before Trick Room goes up, 82%. Watch Incineroar beside it (43% of its leads): its Fake Out
on Kingambit leaves you 12%.* Less likely to lead, *Should it lead…*; where none do it surely, the best there is; and
where its partners are what stops them, *No two of yours KO Farigiraf before Trick Room goes up past its partners:
Incineroar's Fake Out stops them*.

Until 7 Dec it warned of gimmicks too: plans their six could make (a partner's Bulldoze into its own Weakness Policy
Bellibolt), evasion, one-hit KOs, Baton Pass, Imprison. They're gone: without a database of known gimmicks, rules
miss most of what players do and get some wrong (one warned of a partner's Bulldoze into a Competitive Empoleon,
which only a foe's drop sets off).

Champions has its own movepools, which no package has: what a Pokémon can learn (for *can learn it*) is Showdown's
Champions learnsets (older games' for the few they don't list) plus the Showdown ladder's moves for it (`npm run
data:moves` builds `src/data/learns.gen.json`), and what the in-game data lists.

*What if* (above the grids) counts a move of yours that changes the field before anyone moves: one on your bench
whose entry changes the turn (a weather or terrain setter, Intimidate) coming in for one of yours on the field (a
chip for each), or a Mega that brings a weather or terrain (Mega Charizard Y's sun; its column's *Mega* tag names
it too). With a switch counted the board is that turn's: the one coming in is there to be hit (after entry hazards,
with its ability's effects: its terrain, Intimidate and how theirs take it, seeds that go off) and doesn't move, the
one it replaces is gone from the move order and can't come back, and each square that reads otherwise than now is
outlined with what it was; the line above says what changed (*Psychic Terrain instead of Grassy Terrain*). A
Psychic Surge setter coming in against Rillaboom, say: its Fake Out *blocked* on yours on the ground, its Grass moves
without the terrain's boost (Grassy Glide without its priority), a Psychic Seed on your other one going off. A new
turn, or anyone coming in or going, clears it.

Theirs have chips too, dashed (red once counted): one that may be in their back (seen there, or by the leads table's
odds) whose likeliest entry changes the turn (Pelipper's rain, Incineroar's Intimidate: at least half the time), in
for each of theirs on the field; it's there to be hit, with that ability, and doesn't move.

Several setters can act in one turn, and they go as the game has them: two of yours can come in at once (a chip for
each place: tapping one that brings in the same Pokémon, or takes out the same one, replaces it), and theirs with
them, in the Speed order of those going out (the faster first, the slower under Trick Room; theirs by their likeliest
Speed), so the last one's weather or terrain stays where they clash; then the Megas evolve, by Speed too, so a Mega's weather comes after any switch-in's (theirs coming in
don't undo it) and, with one on each side, the slower one's stays. Their partner's Mega counts for the other one's
squares too (a Mega Charizard Y's sun on the turn it evolves).

One of theirs no usage data covers (in neither the in-game Battle Data nor Showdown's: newer than both, or too rare)
is named above the board: only the moves it has used show for it. On 28 Nov a browser profile without the in-game
data went by Showdown's August data, where Rillaboom isn't, and its Grassy Glide (in 96% of its sets) never showed.

A Pokémon coming in is hit as it would be then, the way the live state does a switch: entry hazards first, then
its entry ability for each it may have (Intimidate, and how the other side takes it: Defiant, Competitive,
Contrary, Clear Body, Clear Amulet…; Drought and co.; terrain setters), and it can't Mega Evolve on its way in. A
↓ or ↑ in a square is an Intimidate counted on the attacker's stat; the column names the entry ability (with how
likely they have it). So Incineroar coming in for one of theirs shows your physical hits a stage down, and your
Intimidate coming in shows theirs so, while a Kingambit's Defiant comes out a stage up. Yours on the bench are
those brought (the standby screen's picks, and any that has been on the field whatever those said). The hits on
their bench come a moment after the rest (one Pokémon at a time, stopped for a newer battle), so the field's are
never held up; hypotheses that look the same to a calc (stats that matter to it, items that change nothing) are
pooled, which made the damage calcs two to five times faster.

Each move carries its type symbol as it lands, as the Switch games draw it (Aerilate's Hyper Voice as Flying, a Mega
Gardevoir's Pixilate one as Fairy, and Normal again with its Mega switched off; Mega Lopunny's Scrappy Close Combat
on a Ghost as ×2, not the chart's ×0; Ring Target, Gravity, Freeze-Dry likewise). A team that names the Mega and its
ability ("Gardevoir-Mega @ Gardevoirite, Ability: Pixilate", as Champions' sheets show it) has its own ability until
it evolves, not the Mega's (1 Dec: an unevolved Gardevoir's Hyper Voice had come out Fairy).
Every attack they plausibly have is worked out (3%+), since on turn one nothing is known; the board lists each
one's four likeliest, plus any likely one that could KO, and the rest are a tap away. A move whose power the turn
decides has a *×2* button on its row that counts it so: Round, where its partner on the field has Round too (used
straight after its partner's, it moves then at double power); Avalanche once its target has hit it, Assurance once
its target has been hurt this turn, Lash Out once a stat of its fell (an Intimidate coming in), Fickle Beam going
all out. Each is worked out both ways, so the button changes nothing but which is shown. Dragon Darts at a side
with two out is one dart at each; its *×2* is both darts at one, when the other is protected, immune or gone. A Pokémon that can still Mega Evolve is
counted as its Mega for damage and Speed (it evolves before anyone moves), weather included for Drought and co.,
until it moves without doing so: then it's counted as it is (the stone may be kept for another, or for later), and
the note says so. Once a move of the turn is logged, none on the field that hasn't evolved is counted for the rest of it,
whatever was said (Mega Evolution comes before the turn's moves), and its switches go till the next turn (6 Dec: a board
had counted a Staraptor as Mega after a Make It Rain had hit it). Only one of yours on the field is counted, the first that hasn't let a turn go by, since a side
has one Mega. The *☑ Mega* switch under its icon, and beside it on its own moves' first row (ticked and coloured while
every square counts the Mega, an empty *☐ Mega* when they count it as it is), and the note's switch, count it the
other way: before it evolves, tap it to see its hits both ways; and *☐ HH* the same way for Helping Hand, under one that may use it
(theirs 15% of the time or more, or seen using it, with how likely; yours with it in the set) and on its first row:
ticked, its partner's hits that turn are ×1.5 and its rows say *HH ×1.5* (one a side; a new turn clears it; one
logged using it this turn is ticked without a tap); one of theirs counted as its Mega
shows its Mega's icon. (28 Nov: the switch read *Mega* or *no Mega* in the same grey, so a tap meant to count Mega
Golisopod took it away, and its Bug/Water self showed a KO its Bug/Steel Mega didn't allow.) One of theirs that
could be more than one Mega (Charizard's X and Y, Raichu's, Garchomp's plain one and its Z) has a switch for each,
its likeliest ticked: *☑ Y · Sun* and *☐ X* under its icon, *☑ Mega Y* and *☐ Mega X 2%* beside its moves (with how
likely; on the one ticked too where it's counted only if it has its stone and mostly hasn't, *☑ Z 29%*). Tap another
to count it as that one, for certain; tap the ticked one to count it as it is. Its hits, Speed and the panel's moves
are then that Mega's own, not a blend of both: Mega Charizard X's Dragon Claw and Flare Blitz with no sun, or Mega
Y's Heat Wave and Weather Ball in it. Once it evolves, the stone's line says which. The panel
for one of theirs then has Speed against each of yours, and item (with icons), ability and moves.

The header has a light/dark toggle (it starts from the system setting and remembers your choice) and
a Buy me a coffee link.

**After the battle:** the collapsed details hold 95% ranges for every stat and its stat points, drawn
inside the prior range, plus the likeliest spreads and the evidence behind them, for reverse-engineering
a team. Spreads are modelled jointly, so the 66-point budget ties the stats together: learning it maxed
SpA and Speed leaves almost nothing for the rest.

Handled automatically: stat drops/boosts from moves (Icy Wind, Snarl, Close Combat, Parting Shot…), and stages
set, copied, reset or swapped (Belly Drum, Curse, Psych Up, Haze, Clear Smog, Topsy-Turvy, Guard and Power
Swap); statuses, cured at once by a status berry that's known to be held; Tailwind / Trick Room / Magic Room /
Wonder Room / Gravity / weather / terrain / screens with turn counters (8 turns with a weather rock, Light Clay
or Terrain Extender the setter is known to hold), shown between their Pokémon and yours. One of theirs whose
item isn't known may hold it: their screen shows "2 or 5" turns left, and is kept up past its 5th turn until the
game says it's over. Ended right then ("The opposing side's Light Screen wore off!"), it had no Light Clay;
still up with no such line, it had, and that's shown (on 6 Oct a Sableye's Light Screen lasted 8 turns, and had
been taken off after 5). Brick Break, Psychic Fangs and Raging Bull take the screens off the side they hit as
they land, whether or not their "…wore off!" lines are read. Rain from a Drizzle the game shows is timed the same
way (Damp Rock), and yours by your item. Weather or terrain set into itself (Pelipper back into its own rain) fails, and its timer carries on.
Contrary turns stat changes round, and Simple doubles them, once the ability is known (a Mega Staraptor's is
Contrary: its Close Combat raises its defences). Held by a binding move (Infestation, Fire Spin, Whirlpool, Sand
Tomb, Wrap, Bind, Snap Trap): it's tagged with the move and the turns to come (4 or 5 in all, 7 with a Grip
Claw), loses 1/8 of its HP at each turn's end (1/6 with a Binding Band) while its binder stays in, and is let go
when it or its binder leaves, or the game says "…was freed from Infestation!" (that turn unhurt). Leech Seed
(not on a Grass type) and Salt Cure (1/4 on a Water or Steel type) take 1/8 a turn until it leaves; Rapid Spin
and Mortal Spin free their user. Statuses show in the games' colours (burn orange, poison purple, paralysis
yellow, sleep grey, freeze blue). And: Baton Pass's stat stages, passed to the one sent in; Glaive Rush's
opening (its user takes double damage until it moves again); Aegislash's Stance Change (it attacks in its Blade
forme and stays in it, taking hits on its Blade forme's defences, until King's Shield); entry hazards (Stealth
Rock by type, Spikes by layers, Toxic Spikes, Sticky Web) on the way in, cleared by Rapid Spin, Mortal Spin,
Defog and Tidy Up, swapped by Court Change. There are no Heavy-Duty Boots in Champions, so hazards are certain
from types, except where an ability or item of theirs not known yet could change it (Magic Guard, Levitate, an
Air Balloon): then its HP is left to be read. Intimidate and weather/terrain abilities once the game shows them
(a Mega's own on evolving); Sitrus, Oran, Focus Sash and Air Balloon on your side; Life Orb recoil on yours;
Knock Off, Thief and Fling taking items (a Mega Stone stays); HP paid for Substitute, Belly Drum, Steel Beam and
the like; the user fainting from Explosion, Memento, Final Gambit or Healing Wish; Helping Hand from a partner; Slow Start
(half Attack and Speed for its first five turns on the field, counted from the turn it came in; six if it came in
mid-turn); Unburden for one stay (its doubled Speed is gone once it has left the field); the targets a spread move
has left (one foe left standing takes it at full power); Commander (below);
end-of-turn Leftovers / burn / poison / sand / Grassy Terrain. A move that drains or recoils changes its user's
HP by a share of damage only known in %: its HP shows `?` until it's read again (type it as the "before" to keep
the next hit as evidence). Everything is undoable (`↶`), exactly.

## Reading the game's screen (in progress)

The game writes down everything that happens: every move, the ability and item pop-ups, stat changes,
faints, the weather. Tapping it in mid-battle takes the time that playing needs, so the app is to read it
off the game's window by itself (Champions in an Android emulator such as BlueStacks, on the same PC) and
have the battle logged whenever you look.

**▣ Capture game** in the top bar (in development and test copies for now) captures the window you pick in
the browser's share dialog, with a small preview in the corner to show it's the right one (if it stays black,
the browser can't capture that window: share the whole screen, or use Edge or Chrome). In the game, turn off
*Display Battle Names* (Gym > Submenu > Settings > Battle): its text then names every Pokémon by species,
which is what the reader goes by, where a nickname ("Bob", or one in another alphabet) would name none of
their six. Nothing to tap after that: when team preview comes up, the battle opens by itself with their six, your team (the saved one whose
names are on screen, a Mega or a regional forme by its species' name: "Garchomp" for Garchomp-Mega-Z) and, once
you've picked, the four you brought; the game's first lines set the leads, and
it's logged from then on, the battle screen showing what was read and what it logged. Recorded on BlueStacks
at 1920×1080, two whole ranked battles read back right, team preview included, turn by turn. Capturing can be
stopped and started again between battles. With team preview missed (capturing started late, the page
reloaded), the battle opens at the first "… sent out …!" with the ones it names, and the rest of theirs are
added as the text names them.

What it reads (`src/screen/`), a few times a second, off the main thread:

- **The message line**: the line that starts at its fixed margin, read once two readings agree (a line fading
  in over a moving scene never stands pixel-still), or, if it never settles, its likeliest reading as it goes.
  The game swaps one line for the next with no gap between them, so a reading much like the line just read is
  another line when it has words of its own and is read the same twice ("Your side's Reflect wore off!", then
  "Your side's Light Screen wore off!": on 6 Dec the second was taken for the first, and Light Screen stayed up;
  the same games lost "Dragonite's Speed rose!" after "…Defense fell!"), not when it's the same words garbled
  ("U withdrew Metagrossl" for "USt withdrew Metagross!") or cut short, or the readings go back to the line.
  A reading stands for the frames after it while their coarse print holds, for a third of a second at most: "The
  opposing Dondozo flinched and couldn't move!" after "…Regieleki…" (5 Dec) changed that print less than the
  scene behind does, and went unread. A line much like the last is read again until two readings agree, not
  taken from one reading held. Its text is white, but for critical hits: "A critical hit!" is written in yellow, the one coloured line.
  Words read run together are taken apart where each part is a word the game's lines use ("Butit failed!",
  "…had its HPrestored.", "…hurt byits burn!", a trainer's name run into "withdrew"); a name never is. A line read
  before it was all written (no mark at its end) that stops in a move's name is that move, if it's the only one
  that starts so ("…used Moonbla": on 5 Oct, Moonblast's damage had gone to the Heat Wave before it).
- **Pop-ups** ("Raichu's" over "Electric Surge"): two lines aligned to the owner's side, theirs prefixed
  "The opposing" (both sides can have a Raichu). One taking a move in as it lands (Flash Fire, Water Absorb,
  Lightning Rod…) means the move had no effect on it, as Flash Fire's "…'s Fire-type moves rose!" does: on 3 Dec a
  Heat Wave into a Flash Fire Heatran was logged as a hit, the Grassy Terrain heal caught rising taken for its HP after.
- **HP boxes**: theirs in %, yours in HP (the digits left of the slash), read once the count stops, or what
  they last showed as they go; a grey box (fainted) is 0, a KO. Whose box it is: the name read in it, else
  where it's shown (theirs face you, so their first is on the right). HP comes only from here, never from text.
  A box is a flat pink, violet or neutral grey strip with a name in it; theirs reads as digits and a "%", and
  a grey one only as 0 (the stadium in the rain is a bluish grey dotted with lights, and "8b1" isn't 8%). The
  number is read from just short of the slash (yours: "4 /202" was read as 47, the slash's start taken for a 7) and
  of the next box (theirs: "100% 1"). A box naming one of that side's Pokémon the log doesn't have out, and nothing
  like the one it has there, means its switch was read wrong or missed: it's logged as come in, where the box is.
  Where the boxes are is found as one comes up: the shift (a few pixels either way) that puts its number in the
  middle of its place, whole. The game's update of 2 Dec put theirs 24 lower (1080ths): their names went unread and
  the foot of their numbers, "%" and all, was cut off ("19e", "750"), so only 19% of their numbers were read that
  day (93% the day before) and a Whimsicott at 19% was taken as full; its battle's frames read again, 99%.
- **Where the game's picture is** in the window, found again every few seconds but moved only when found in
  the same new place twice running (a dark scene, Draco Meteor's, can look like BlueStacks' own frame).
- **The move-select screen** ("MOVE TIME"): the turn is over. The first of the field's timers it shows ("Grassy
  Terrain 3/5", "Trick Room 4/5", "Reflect 7/8") puts the log's count of that one right: up if its line was missed, its
  turns left, and what it was set for (8: Light Clay, a weather rock or Terrain Extender, shown as its setter's item, and
  no more "n or n+3"). One side's (Reflect, Tailwind) only where just one side has it.
- **Team preview**, both its screens (choosing, then standing by): their six have no names on screen, only an
  icon (a small 3D render), its types and its gender. The types are read by their symbols' colours, as measured in
  the game (until 7 Dec Scarlet and Violet's palette, whose Fighting is 72 levels off the game's: a point and more
  against every Fighting type's own symbol), and the icon by its colours, which stay much the same whatever the pose
  (the game's renders aren't posed as Showdown's are): each slot's colours, over a few frames so the lasers sweeping
  across are gone, against every species' normal and shiny renders (`src/data/icons.gen.json`, from
  `npm run data:icons`). The game draws its own icons, though, paler and outlined, and Showdown's glossy renders only
  come near them (7 Dec: a Regice read as Cryogonal, Showdown's Regice far bluer than the game's): the renders are
  toned like the game's (less colourful, a little darker, a share of dark outline), and for the 98 species seen in
  recorded games so far the table has the game's own looks of them too (`scripts/icons-game.json`), each taken as a
  little farther off than it is (`GAME_HANDICAP`) so a species not seen yet can still be read. Over the 382 slots of
  109 recorded team previews the game's text confirmed, each game read with the looks from the others: 380 right,
  against 378 before; the two misses (Regice and a Greninja, both the first of their kind) close calls, no longer
  taken as sure. And it learns as you play (`src/screen/learnt.ts`, kept in the browser, up to three looks a
  species): the battle keeps their six's looks from the choosing screen, and each one the battle shows (sent out,
  named in a line) adds its look to its species' game looks, if its type symbols and gender mark fit that species;
  yours are learnt as soon as your names say which is which, from your icons while choosing (their violet panel left
  out, a pixel more of the edge peeled: on 7 Dec yours came 0.08 to 0.11 from the same species' looks on their side,
  where another species' nearest is 0.15 farther). A species taken for another the first time is read right the
  next. Where Showdown has no render of its own, only its grey
  placeholder (Floette-Eternal), the colours are the ones measured in the game, and a placeholder is never taken for a
  render (6 Dec: Floette-Eternal was matched by the placeholder's grey and read as Alcremie; checked on 98 recorded
  previews). Types, gender and colours add up to a fit, and the
  ladder's usage breaks near ties; all 24 slots of the recordings came out right, the shinies too. One team
  preview's readings count together, each screen's averaged, standing by's a quarter as much as choosing's: there
  the panels let the stage show through, its flames behind the bottom ones (2 Dec: a Charizard read right while
  choosing became a shiny Talonflame standing by, the last reading taken, until it was sent out). A Pokémon new in
  the regulation, which no usage data has yet, counts as a middling one, not one never used (Dondozo, at a tie with
  Inteleon on looks, was taken for it). Yours are
  read by name (choosing) and by their numbers once picked (standing by), and the header says Doubles or
  Singles. Standing by shows no names, so which of your team each number is comes from the names read while
  choosing, else from that screen's own type symbols and gender marks, matched to your saved teams' six (the best
  of every way of matching them; a team that fits none is taken for none). On 28 Nov the choosing screen was
  missed and the numbers were taken in the saved team's order, naming Arcanine-Hisui for a Gliscor. Of the 21
  standing-by screens recorded since October, the 20 with numbers read now give the right team and four (each
  holding every one that came out), the same as by name; the other matches no team, so none is taken. Where two of the six look the same
  (types and gender) and only one was picked, nothing's taken as brought, and one that comes out counts as brought
  whatever was read. Should a species be read wrong, the battle's text (or an HP box's name) puts it right: one of theirs it
  names that isn't among the six takes the place of one not seen yet (one read as possibly it, else one of its
  types), one whose type symbols and gender mark fit it where those were kept, as the forme they fit ("Rotom" for a
  Rotom-Wash, "Basculegion" by its gender). A name read in an HP box that fits none of them is taken for a misread:
  on 2 Dec, the day game 1.3 moved the boxes, a Heatran's box read as "Torkoal" put a Torkoal in place of their
  Greninja. Names are compared as the game writes them: "Floette" is Floette-Eternal, "Arcanine" Arcanine-Hisui (on
  5 Oct a Floette-Eternal read as Alcremie was never put right, and its HP went to the Gholdengo beside it). A
  standing-by screen is only taken for one when each of their six is a panel of its own, with the stadium between
  them, and yours aren't crimson: the info screen on a Pokémon in battle is one crimson panel across all that, and
  once opened a battle against six it made up; and one never seen choosing, mid-battle, is never taken for it.
- **A team's details** (*View details* as one is chosen; `src/screen/details.ts`, `src/data/teamFromGame.ts`):
  its two tabs, *Moves & More* (each one's ability, item and moves) and *Stats* (each stat's number and Stat
  Points, and the nature's arrows). The screen is told by its tab pill's lime half, as wide as it should be,
  over six violet cards (a Pokémon's summary in battle has a narrower pill and no cards), and the cards are
  measured where they show: the picture's size as found from the window can be a percent or two off, which puts
  the last card's text 20 pixels off its place. Which Pokémon each card is comes from what it shows besides its
  name, which can be a nickname in any alphabet: its type symbols, gender mark, ability, Mega Stone, and its
  stats, which few species give with any nature and Stat Points (at level 50, HP is its base + 75 + its points,
  the others (base + 20 + points) × 0.9, 1 or 1.1). The numbers say the nature and the Stat Points (one misread
  is set from the number it gives; a number no Stat Points give, a 1 missed, is taken as misread and the Stat
  Points beside it stand); a number read unsurely is read again from a wider crop of its box (a 1 can go unseen
  cut close: 121 read as 21). Moves, abilities and items are matched to their names. Two tabs read one after the
  other are one team's when its name is the same pixels (one in another alphabet reads differently each time;
  "Rain" and "Rain 2" read alike) over the same six marks, and a tab read again shows what it did (a team changed
  but not renamed, the same six, is another version: one's moves aren't kept with another's Stat Points). Every
  reading is offered, whatever its name, to save as a new team (never over a saved one: an older version is
  yours to delete); else *Check* opens it on the Teams page, as a new team, with what to check, where *New team
  from the game* does the same.
  On 3 Dec a whole team read right from both tabs, nicknames in other alphabets and all: every species,
  ability, item, move, nature and Stat Point.

Text is read by PaddleOCR's PP-OCRv5 English recogniser (Apache 2.0, about 8 MB) on the device, with ONNX
Runtime's WebAssembly (one thread), fetched the first time a capture starts; `npm run dev` and `npm run phone`
serve both from `.cache/ocr/` and `node_modules`. Not yet: a public build of the reader.

What's read goes through the battle-text reader (`src/ui/battle/narration/`). It takes the game's own lines,
worded as Champions has them (its English battle text, as dumped in
[projectpokemon/champout](https://github.com/projectpokemon/champout): every one of its battle lines was
checked to read as what it says, and `turns.test.ts` reads whole turns), plus HP ("Charizard 45": yours in
HP, theirs in %), in the order the game shows them:

- **Moves**: "The opposing Salamence used Draco Meteor!", "Kim sent out Kingambit!", "Go! Incineroar!",
  "Charizard has Mega Evolved into Mega Charizard Y!" (which Mega: the stone shown just before, "…'s
  Garchompite Z is reacting to …'s Omni Ring!", since the line after calls Garchomp-Mega-Z plain "Mega Garchomp";
  else X or Y only when the line says which, otherwise both stay open). A Mega the format's data doesn't list
  (a new one) is believed all the same once it's shown, holding its own stone. Each move is logged when the next one starts, and HP or a detail read just
  after goes with it; HP not read is logged as skipped, and a message not read (Life Orb recoil, a berry)
  is never taken as not having happened. One into a Protect made this turn is logged as protected, with no
  HP to wait for; the same move read twice is one move; one an Encore made it use ("…must do an encore!")
  went at the priority of the move chosen before, so its place says nothing of Speed. A Pokémon sent in after
  its side's Baton Pass, U-turn or Parting Shot takes that one's place (yours are picked on the party screen,
  with no "…, come back!"). One sent in for one that fainted comes after the turn's end, so the turn ends there
  if nothing at its end was read (no Leftovers, no weather): what it sets coming in (Grassy Surge, Drizzle) counts
  from the next turn (on 5 Oct a Grassy Surge ended a turn early by the count, and its game's silence a turn on had
  been taken as a Terrain Extender). A two-turn move's charge ("…absorbed electricity!", "…flew up high!") is its turn,
  nothing hit yet, the attack its next; in the rain (Electro Shot) or the sun (Solar Beam) the hit comes in the
  same turn. Electro Shot's and Meteor Beam's Sp. Atk rise comes with the charge, before the hit: its damage is
  taken with it, and a Protect that stops the hit doesn't stop the rise; the charge line ("…absorbed electricity!") brings
  the rise with it, whether or not its "…'s Sp. Atk rose!" is read. (The calc puts that rise into the hit
  itself, so for a hit logged with it the calc is given the stage before it: on 5 Oct every Electro Shot had been
  taken at +2.) "… withdrew X!" is said only of theirs ("…, come back!" of yours), so of a species both sides have,
  it's theirs; a trainer's name before it isn't read in with the Pokémon's ("c.c. withdrew Avalugg!").
- **Hits**: "A critical hit on the opposing Kingambit!", "It's super effective on the opposing Kingambit and
  Salamence!", "…protected itself!", "But it failed to affect…", "The Pokémon was hit 4 times!", "But it
  failed!", "Occa Berry weakened Heat Wave's power!" (the berry of whoever it hit), "…knocked off the opposing
  Salamence's Life Orb!", "…'s Air Balloon popped!"; the user's HP read after its move ("…was damaged by the
  recoil! Incineroar 150") sets its HP. HP read after a Sitrus Berry's pop-up is the HP it settled on once
  healed. Expanding Force in Psychic Terrain, from one on the ground, hits both foes like a spread move (on 5
  Oct the second target's HP had been taken as a plain reading, and its hit went unread).
- **Stat changes** ("The opposing Garchomp's Attack harshly fell!", "Charizard and Incineroar's Attack
  fell!", "…won't go any higher!") are checked against what logging already did (a move's own boosts and
  drops, Intimidate on the way in, Sticky Web, a Defiant answered), so nothing counts twice, and by as much
  as the game says, whatever the move does as the app has it (Champions' Make It Rain lowers Sp. Atk by 2,
  "harshly fell", where Scarlet and Violet's lowered it by 1; a Simple Pokémon's changes are doubled); "…'s Attack
  was not lowered!" takes back the drop logged for it this turn (and asks, for one of yours whose Mega's
  ability would have stopped it, whether it Mega Evolved). A chance one goes with its move (Moonblast's
  Sp. Atk drop, Meteor Mash's Attack) and, like any stat change on a target, says whom a single-target
  move hit (Parting Shot's target); "Attack rose sharply!" after a drop, from one that may have Defiant,
  is its Defiant. On one of theirs that may have Contrary, a line saying the opposite of a change logging made
  ("The opposing Staraptor's Defense and Sp. Def rose!" after its Close Combat) replaces it, and shows its
  ability (on 6 Oct, a Mega Staraptor's defences had been left at +0, and a Fake Out into it came out
  impossible). What nothing logged explains (Moxie, Speed Boost, a seed) goes onto the board, after
  the move. A seed going off (the stat its terrain raises, up one) is used up then, so the damage calc doesn't
  count it again on top (28 Nov: a Gliscor taken at +2 Sp. Def made a Weather Ball and the KO after it impossible). "Milotic copied Baxcalibur's stat changes!" (Psych Up, either side's, never called "the opposing")
  gives it the other's stages; "All stat changes on … were inverted!" (Topsy-Turvy) turns its own round.
- **What a Pokémon is**: its types as the game says they changed ("…transformed into the Ice type!" from
  Protean, Libero or Soak; "Ghost type was added to …!"; "…became the same type as …!"; "…burned itself out!",
  "…used up all its electricity!"), until it leaves the field. Its ability as the game names it, in place of its
  own until it leaves the field: "…acquired Simple!" (Entrainment, Worry Seed, Simple Beam), "…'s Ability became
  Mummy!", "…copied …'s Intimidate Ability!" (Role Play, which also shows the other's), none with "…'s Ability was
  suppressed!" (Gastro Acid); the damage, its Speed and what it shows go by that one, and an ability shown for it
  after isn't its own. Trick and Switcheroo ("…switched items with its target!", then "…obtained Choice Scarf."
  for each that got one): each holds the other's item now, its own gone, and keeps it when it leaves the field;
  what yours got from theirs is a reveal of theirs. With only its user's line read, its target is the one known to
  have held what it got; one whose new item isn't known (yours, given one of theirs the app isn't sure of) counts
  for nothing until it leaves. Power Swap and Guard Swap ("…switched all changes to its Attack and Sp. Atk with its
  target!") swap the stat stages where the target is known (in singles, or with one other out). A change the app
  doesn't follow ("…transformed into Incineroar!" from Transform or Imposter, Power Trick, Zero to Hero, a forme
  change, Magnet Rise, Smack Down) makes that Pokémon count for nothing until it leaves the field: what it deals
  and takes and when it moves aren't evidence, so nothing about it can turn up as impossible. A swap or split
  that doesn't say with whom (Skill Swap, Speed Swap, Power or Guard Split; Power or Guard Swap with its target
  not known) does the same to both, the target where the move named it.
- **Out of turn**: "…took the kind offer!" (After You), "…'s move was postponed!" (Quash), "…followed …'s
  instructions!" (Instruct: its move once more, the same turn): that move went where something put it, so
  its place says nothing of Speed. So does a move another called ("…used Sleep Talk!", then "…used Body
  Slam!"; Copycat), the same turn as the one that called it, which is the one that moved in its own place; only
  Sleep Talk's call is a move of its own. A Round used straight after its partner's this turn is the same.
  "… and … switched places!" (Ally Switch) swaps the two of that side.
- **Couldn't move**: "…flinched and couldn't move!", "…couldn't move because it's paralyzed!", "…is fast
  asleep." log no move (and no status on the move before; Sleep Talk and Snore after "…is fast asleep." are its
  move all the same); "…woke up!", "…'s Lum Berry cured its
  paralysis!" end it; "…cannot be poisoned!", "…is already asleep!" mean the move didn't take. "…'s Matcha Gotcha
  melted the ice!" thaws it. "You battled to a draw against…!" and "Time has run out!" end the battle.
- **Held**: "…has been afflicted with an infestation by…!", "…became trapped in the fiery vortex!", "…was
  wrapped by…!", "…was seeded!", "…is being salt cured!" say the move reached it (logging it holds it); "…was
  freed from Infestation!" lets it go.
- **The field** as the game describes it (weather, terrain, the rooms, Gravity, Tailwind, screens and
  hazards starting or ending: "It started to rain!", "The twisted dimensions returned to normal!", "A
  tailwind started blowing on the opposing side!", "Your side's tailwind petered out!", "Pointed stones
  float in the air on the opposing side!", "…blew away Stealth Rock!") puts the board right wherever it
  differs.
- **Turns**: Champions writes nothing between turns (the weather stays on the field panel, with no "Rain
  continues to fall."), so a turn's end is told by what comes: its first end-of-turn line ("The rain
  stopped.", "…is buffeted by the sandstorm!", "…was hurt by its burn!", "…was hurt by its poisoning!",
  a Leftovers or Speed Boost pop-up, "…had its HP restored." from Grassy Terrain or Leftovers, a tailwind or
  screen running out) ends it, with its residual damage and timers, and HP read after that is where that
  Pokémon is now, not part of a move (straight after a Sitrus Berry's pop-up, "…had its HP restored." is part
  of the move). Otherwise the next turn shows itself: its switches ("…, come back!", "Kim withdrew…"), its
  Mega Evolution, or a Pokémon moving again (including one that couldn't move before, or one that came in
  this turn); off the screen, the move-select screen ends it for certain. Entries
  undone take what was read about them with them: a turn undone and read again isn't split by the
  "…flinched" read the first time.
- Trainer names ("…went back to Roman!", "…is reacting to Roman's Omni Ring!") are read past.
- **From the 3–5 Dec games** (reviewed 6 Dec): "…cannot use Fake Out!" after its "used" line (Armor Tail, Queenly
  Majesty) is that move stopped, not a turn of its own (it had run the turn count two ahead, and Trick Room ended two
  turns early by it); a name spelled out exactly is that one, though another of the team sounds alike (Hatterene,
  Heatran); a stat and its change run together ("…'s Sp. Atkfell!") are taken apart; one of yours using a move its
  saved set lacks is logged all the same, with a note to update the set (its hits had gone unread). Commander's
  pop-up, or "…was swallowed by Dondozo…", makes the Dondozo's rise +2 to all five stats whatever was read (its long
  line is read cut off after "rose"), and puts the Tatsugiri inside it: out of the turn order, the board and a move's
  targets till the Dondozo faints. "…couldn't fully protect itself and got hurt!" (Mega Excadrill's Piercing Drill) is a
  hit through the Protect: its HP is kept, but it's no evidence, as the calc doesn't know how much gets through. An
  Emergency Exit or Wimp Out pop-up leaves its place to the one sent out next.

## Your data

Battles are saved in the browser's IndexedDB as they change, one record per battle; teams in
localStorage. Leaving the app (switching apps, locking the phone) writes straight away. If the browser drops
the database connection (Safari does after a while in the background), the next save reconnects; if saving
still fails, it's retried every few seconds and a banner says so, and *Save backup* still includes the
battles that couldn't be written. In memory each entry keeps whole copies of the battle state (for undo, and for what the
inference saw at the time); saved, each copy is just what changed since the one before, so a 12-turn
Doubles battle takes about 25 KB instead of 190 KB. Earlier versions kept everything in localStorage
(5 MB, full after a few dozen battles); their battles move over on the first load. Once the first
battle is saved the app asks the browser to keep its data even when space runs low (Chrome decides by
itself, Firefox asks). Safari can still clear a website's data after a week unused unless the app is on
the home screen, which is one more reason for backups.

**Backups.** The Battles page has *Save backup* (one JSON file with every team and battle; on iPhone
and iPad it opens the share sheet, so it can go to Files) and *Restore from file…*, which merges by id,
keeping whichever copy was changed last. A bug report restores the same way.

**When something breaks.** A screen that throws shows what broke instead of going blank, with
*Undo the last entry* (if what was just logged broke it), *Copy this battle for a bug report* (the
error, the build, the browser and the battle; it's saved as a file where the clipboard is blocked)
and *Reload*. An error from a tap shows a banner with the same report. Saved battles are safe either way.

## How the inference works

For every opponent Pokémon the engine enumerates hypotheses *h = (forme, stat spread, item, ability)*
and keeps `posterior(h) ∝ prior(h) · Π P(observation | h)`, recomputed in a Web Worker on every
change so the screen never waits.

**Priors** (`src/data/fuse.ts`, `src/engine/prior.ts`)

- *Official ladder* ([championsbattledata.com](https://championsbattledata.com), a fan mirror of the
  in-game Battle Data): top moves, items, abilities, stat alignments, stat-point spreads and teammates
  per Pokémon, separately for Singles and Doubles. Fetched from the browser and cached for offline use.
- *Showdown* (Smogon's usage stats for the newest Champions regulation, compiled at build time): only
  what the in-game data can't say at all, because its shares aren't the ladder's (teams cost nothing to
  build there, so players experiment far more). That's how a Mega forme's moves and spreads differ from
  its species' (the in-game lists pool them: a Mega X and a Mega Y fight differently), the share each
  teammate rank stands for, and species the in-game data doesn't list. A forme under half its species
  (Mega Charizard X, 1.3% of Charizard on 5 Dec; Mega Raichu X, 18%) has Showdown's moves as its own, as far
  as the in-game shares allow: no more of a move than all of its species' uses of it, no less than the rest
  of its species can't account for (most Alakazam use Expanding Force, so a non-Mega one does too). Where
  the in-game top 10 hardly shows its spreads (Mega Charizard X's physical ones), its spreads and alignments
  are Showdown's too.
- Formes follow the Mega Stones held (Charizardite Y 94% → Mega Y 94%), whatever the teammates, and only
  a species' own: another's is just an item (on 5 Dec, 0.1% of Conkeldurr held a Charizardite Y, and taken
  for the Mega it makes, Conkeldurr's punches had replaced Mega Charizard Y's moves, Heat Wave gone). The
  in-game data lists alignments and spreads apart; each spread takes the alignments that make sense for it
  (no Jolly with nothing in Speed), balanced so that over all the spreads each alignment keeps its in-game
  share (Sneasler: 54% Jolly, so the Jollies are its 32-Speed spreads, not spread over all of them alike).
  Spreads past the top 10 are sampled from the top 10's own per-stat shares, each with an alignment that
  fits it, plus a few templates. Every legal ability stays possible (a share listed as 0.0% was still seen, just rarely),
  so unusual builds stay possible too. So does any item the game shows (a Rocky Helmet, Life Orb recoil, a berry), listed for that species or
  not, and any Mega it Mega Evolves into.
- Move sets are modelled as 4-move samples that reproduce the usage percentages, with item rules
  (Choice Scarf users don't run Protect), so seeing a move moves the item beliefs.
- Item Clause couples everyone's items exactly, across all six at team preview (brought or not): beside
  an Excadrill, which runs Focus Sash 85% of the time, a Sneasler almost never has one.
- A terrain seed follows its terrain's setter on the team. The usage shares mix teams with and without
  one, and how often a Pokémon's team has one comes from its usual teammates (the in-game list gives
  only their ranks; each rank's share is estimated from Showdown's stats). With a setter on the team a
  seed is as likely as among the teams that have one; without, next to never. Sneasler's Psychic Seed
  is 27% overall, 67% beside an Indeedee-F and about 1.5% with no Psychic Terrain setter.
- Tatsugiri's Commander follows Dondozo the same way: it does nothing without one to go into. Its in-game share
  mixes teams with and without one (44.7% of Droopy Tatsugiri on M-D's first day, 69–89% by forme since):
  with a Dondozo in their six it's about 95%, without one about 2%.

**Observations** (`src/engine/likelihood.ts`) are exact:

| You log | What it pins down |
| --- | --- |
| Their attack on you | your exact HP loss → their Atk/SpA, item, ability, Mega forme |
| Your attack on them | their HP% as the game shows it (rounded down, never 0% while alive, 100% only at full) → HP × Def/SpD, berries, Sash |
| Turn order | faster/slower than your known Speed, or than their partner |
| Item and ability messages | Life Orb, resist berries, Sitrus, Sash, Weakness Policy, Rocky Helmet, banners |
| Statuses | Poison Touch, Flame Body, Static, Poison Point, Effect Spore… |
| Two moves without switching | not Choice Scarf |

If something you log is impossible given everything else (a typo, a forgotten Helping Hand, a
mechanic we don't model) it is **set aside and flagged in red** rather than wiping the beliefs.

## Data

**Regulation M-D** (2 Dec 2026 – 3 Mar 2027) came after @smogon/calc 0.12, whose Champions data the app builds on, so
`src/data/dex.ts` adds what it brings (`REG_MD`): its 23 Pokémon (Porygon-Z, Grumpig, Flygon, Zangoose, Seviper,
Kecleon, the Regis, Latias and Latios, Heatran, Cryogonal, Cobalion, Terrakion, Virizion, Dondozo, Tatsugiri's three
formes, Flamigo, Grafaiai), its four Megas (Heatran, Latios, Latias, Tatsugiri), the items it allows again (Choice
Band and Specs, Assault Vest, Weakness Policy, Flame and Toxic Orb, Mirror Herb, Adrenaline Orb) and the moves only its
Pokémon learn in Scarlet and Violet (Luster Purge, Mist Ball, Magma Storm, Crush Grip, Thunder Cage, Dragon Energy,
Order Up, Doodle, Conversion and Conversion 2; the 43 others they learn there that Champions hadn't, Tera Blast, Swift
and the like, it left out for every Pokémon, so they're left out here too): all from the calc's
own Scarlet and Violet data, which has the Megas' stats, with their abilities as Showdown has them (Mega Heatran's
Water Compaction, Mega Tatsugiri's new Special Order, +1 Sp. Atk as it comes in or evolves, counted when it's counted
as evolving). Two older Megas have their regular forme's ability in the calc's data, where the game's Battle Data
gives all of each another: Mega Skarmory's is Stalwart (not Keen Eye), Mega Hawlucha's No Guard (not Limber); they're
put right in `src/data/dex.ts` (`MEGA_ABILITY_FIXES`), and a test checks every Mega against the in-game data. Before, the in-game data's shares of anything unknown were dropped. The season's first in-game data (M9,
3 Dec) names nothing else unknown but Greninja-Bond (Battle Bond, an ability the app hadn't had either): ranked above
Greninja, and in Showdown's list only later. Team preview shows it as Greninja, so it's one of Greninja's formes there
(`SHOWN_AS` in `src/data/fuse.ts`), each listing weighted by its usage, their Megas as one. The calc's Champions damage rules
leave out what wasn't in the game when they were written, so `src/engine/calc.ts` counts it as its Scarlet and Violet
rules do: Choice Band and Specs, Assault Vest, Transistor, Dragon's Maw and Toxic Boost (a Band boosts Foul Play too,
which hits with the target's Attack), and Crush Grip's power by its target's HP left and Dragon Energy's by its user's
(they'd be 0 and 150). The 1.3 patch that came with it changed accuracies, which the app doesn't use, and
let Flash Fire's boost stay through Mega Evolution: a Heatran that took a Fire move keeps it as Mega Heatran, whose own
ability is Water Compaction, and that's counted. Team preview's icons have the
25 new regular formes (`npm run data:icons`, 50 renders, about 1 MB), and the legal abilities and item icons are in
their tables. The in-game Battle Data moves to M-D on its own once the site publishes its season. Commander is
modelled from what the game shows (see the reader's lines). The leads table comes from
M-D's replays (4–6 Dec). Still to come: Showdown's M-D usage (`npm run data`, in early January); drop `REG_MD` once a
calc release has it.

- `public/data/formats.json`, `structure-*.json`: from `npm run data` (Smogon stats, latest month).
  Showdown publishes the previous month's stats in early month, so the Reg M-C structure arrives in
  October; until then it's Reg M-B's.
- `src/data/icons.gen.json`: from `npm run data:icons`, each species' colours (normal and shiny) as team preview
  shows it, from Showdown's 3D renders (fetched once into `.cache/icons*`, about 13 MB).
- `src/data/moves.gen.json`, `abilities.gen.json`: from `@pkmn/dex` and `@smogon/calc` (`npm run data:tables`),
  including each move's priority: the calc keeps only positive ones, and turn order needs Trick Room's −7. Of
  Champions' moves, the accuracy where it's under 100, the attacks that never miss, and the two-turn ones (what the
  Trick Room counter needs of a hit that has to land that turn). Where the calc's Champions move differs from its Scarlet and Violet one, Champions' goes: Make It Rain lowers
  Sp. Atk by 2, Freeze-Dry can't freeze, Double Shock is a punch and Dragon Cheer a sound move. `npm run
  data:moves` rebuilds just the move table and `learns.gen.json`, from the installed packages, the Showdown
  structure in `public/data` and Showdown's Champions learnsets (fetched once, below).
- `src/data/learns.gen.json`: which Champions species can learn Trick Room, for *Watch for*'s *can learn it*:
  Showdown's own Champions learnsets (its `data/mods/champions/learnsets.ts`, which no package has; fetched once
  into `.cache/showdown-champions`, 378 KB, and read as data, not run), `@pkmn/dex`'s in any generation for the four
  species it doesn't list, plus each species' moves on the Showdown ladder. A forme with its base species' list
  isn't listed.
- `@smogon/calc` 0.12's Champions data has 86 moves with no category. The 75 status moves among them are
  unaffected, but the 11 attacking ones have no type either, so the calc dealt 0 with them. Of those only
  Metal Claw is learnable in Champions (the other ten, Anchor Shot and the like, are in the calc's list
  though no Pokémon in Champions has them). `src/data/dex.ts` fills them in from the calc's gen 9 data.
- `@smogon/calc` 0.12 keeps the base power of moves that take it from the battle so far (it counts fainted allies
  only for Supreme Overlord). `src/engine/power.ts` works it out from the log, for the hits logged and the damage
  shown: Last Respects 50 more for each of its side fainted (on 6 Oct a Basculegion's, at 100 with its Grimmsnarl
  down, had been taken at 50: only a Life Orb could have made its KO, so a Choice Scarf was ruled out and its turn
  order came out impossible), Rage Fist 50 more for each hit taken (to 350), Stomping Tantrum and Temper Flare
  doubled after a move of its that failed or affected none the turn before (not one a Protect stopped: a
  Stomping Tantrum after Baneful Bunker did 75 power's damage), Avalanche and Revenge once the target has hurt it
  this turn, Round after its partner's, Assurance once its target was hurt this turn, Lash Out once a stat of its
  fell this turn (the calc means to double it then, but its count of stat changes only adds up rises, so it never
  does), Fickle Beam when "…is going all out for this attack!", and Payback once its target has moved this turn
  (the calc goes by Speed, which Trick Room and priority turn round). Dragon Darts that hit both foes is one dart at
  each, not two. Roost leaves its user without its Flying type (only Flying: Normal) until the turn ends, so Ground
  moves hit it then. A hit on one that used Endure that turn leaves it at 1 HP whatever its HP ("…endured the
  hit!"), taken so and not as that damage; Revival Blessing ("…was revived and is ready to fight again!") brings one
  back at half its HP; Charge doubles its user's next Electric move. These came out of going through every move a Pokémon in Champions can learn (9 Nov), by
  ladder use: what Showdown's data says is unusual about it, and whether the calc or the app has it.
- `public/data/leads-doubles.json`: from `npm run data:leads` (scripts/build-leads.mjs), the newest 3,000 public
  replays of Showdown's Champions VGC ladders (Reg M-D, best of one and best of three: 4–6 Dec 2026), fetched once
  into `.cache/replays` (about 25 MB, one request at a time). Each player's team counts once, however many games it
  played: a few players play many of the games (of the 1,693, four were one side in over 140 each, one in 331), and
  their habits don't carry over to the next player. The build checks the model on players held out (five folds by player), picks the
  shrinkage that predicted them best, and prints how each setting did; the table carries that check, which the panel
  quotes. A Mega coming back in under its Mega name counts as the one in the six; formes no different in battle
  (Vivillon's patterns, Maushold-Four) count as their regular one, and Meowstic-F stays apart from Meowstic. The
  order of their six isn't used, though on Showdown it gives leads away (the first two led 10% of the time against
  7%, as teams are listed leads first): the game's order may not do the same.
- Published teams: from `node scripts/build-teams.mjs`, which the local servers (`npm run dev`, `preview`, `phone`)
  run in the background as they start and every six hours while they run, into `.cache/teams/` (not in this repo):
  VGCPastes' Champions M-D sheet and the pokepast.es pastes it links (stat points included; most have a Replica code,
  which copies a team exactly), the team lists of Limitless' online tournaments (no stat points), and the pastes that
  five YouTube channels' team videos link (CybertronVGC, TheBattleRoom, Len VGC, Justin Tang, SaroxGames; their RSS
  feeds, no key). At team preview the app asks the server for their six (`/teams/Doubles.json`); a published team of
  exactly that six counts its sets as likely theirs: 70% a paste's, 40% the lists' (posterior.ts's `PUBLISHED_SETS`,
  tuned with `npm run check:board` and `TEAMS_WEIGHTS`). A static host has no `/teams/`: the app goes without there.
- Official ladder data: live, not stored in this repo (through `/official/` on Cloudflare Pages; locally, the
  copy kept in `.cache/official/`).

## Known limitations

- Damage uses `@smogon/calc`'s Champions mechanics; unlogged modifiers (a partner's Friend Guard,
  Ruin abilities from partners) show up as flagged conflicts.
- Damage that isn't down to stats (Counter, Mirror Coat, Metal Burst, Comeuppance, Super Fang, Endeavor,
  one-hit KOs, Beat Up, Spit Up) is logged but learns nothing.
- Not tracked: accuracy and evasion stages, confusion and other volatile effects (Taunt, Encore,
  Substitute's doll, Leech Seed), Safeguard, Quick and Wide Guard, Fairy Lock, PP; a stolen item on the thief.
  Power Trick, Skill Swap, Speed Swap, Power and Guard Split, Transform, Magnet Rise and Smack Down (Ground
  immunity gained or lost) aren't modelled: read off the screen, the Pokémon they change counts for nothing until
  it leaves the field. The per-item test lists the items with nothing to model and why.
- Quick Claw and Quick Draw count only when their chip is ticked (see *Turn order*); one left
  unticked reads as the Pokémon being faster (a Scarf, more Speed) or, where that can't be, as a
  flagged conflict.
- Illusion isn't modelled.
- Reading the game's screen is new (see *Reading the game's screen*): the reader is in development and test
  copies only, measured on BlueStacks at 1920×1080.

Credits: in-game Battle Data via championsbattledata.com (not affiliated with Nintendo, Game Freak or The
Pokémon Company), Smogon usage stats, `@smogon/calc`, `@pkmn/dex`, Showdown sprites, 3D renders and item icons, type
symbols recreated by [partywhale](https://github.com/partywhale/pokemon-type-icons) (MIT). Screen reading:
[PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR)'s PP-OCRv5 English recogniser (Apache 2.0), as converted to
ONNX in [monkt/paddleocr-onnx](https://huggingface.co/monkt/paddleocr-onnx); [ONNX Runtime Web](https://onnxruntime.ai) (MIT).
