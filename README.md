# Doodle Dash

A drawing and guessing game for up to 40 players. One person hosts (their screen shows the drawing), everyone takes a turn drawing, and everyone else guesses in the chat.

Static site (HTML/CSS/JS). Supabase Realtime carries the drawing, guesses and scores, so **you don't need to create any tables**.

## Setup (about 5 minutes)

1. **Supabase**: create a free project at supabase.com.
   - Go to Project Settings -> API and copy the **Project URL** and the **anon / publishable key**.
   - Realtime Broadcast and Presence work by default. Leave "Allow public access" for Realtime channels on (the default). If you turned on "Realtime -> Settings -> Enable Row Level Security / private channels only", turn it off.
2. **Edit `config.js`** and paste in the URL and anon key. The anon key is designed to be public, so it is safe in a GitHub repo.
3. **GitHub**: create a repo, upload all files here (`index.html`, `style.css`, `app.js`, `words.js`, `config.js`).
4. **Publish**: repo Settings -> Pages -> Deploy from branch -> `main` / root. Your game will be at `https://<you>.github.io/<repo>/`.

## How to play

- The host opens the site, enters a name and clicks **Host a new game**. A 4-letter room code appears. **Copy invite link** shares a link that pre-fills the code.
- Players open the site (or the invite link), enter a name and the code.
- In the lobby the host picks the number of rounds (1 round = everyone draws once) and drawing time (default 60s), then starts.
- The drawer sees the word only on their own screen. Everyone else sees underscores (e.g. `_ _ _ _ _`).
- Guessers type in the chat. Wrong guesses show in the chat. A correct guess is hidden and replaced with "**Name guessed correctly!**". Players who've guessed can keep chatting, but anything that would reveal the word is blocked.
- At the end of the time (or when everyone has guessed) the word is revealed to everyone.

## Scoring

- Guesser: `1000 x (time remaining / total time)`, so 1000 for an instant guess down to 0 at the buzzer.
- Drawer: `2000 x (players who guessed / players guessing that round)`, up to 2000.

## Drawing tools

18 colours plus a custom colour picker, brush, **fill bucket**, eraser, clear, and a brush-size slider. The drawer can swap the word up to twice (before anyone has guessed it).

## Guess matching

Handled in `app.js` (`judge`). It ignores capitalisation, punctuation, spaces and a leading "a/an/the", accepts simple plurals, and allows small typos (none for words up to 4 letters, 1 for up to 8, 2 for longer; first letter must match). A near-miss tells the guesser "So close!" without revealing anything.

## Adding or editing words (`words.js`)

Each entry is `"Shown word|alias|alias"`. The first one is what the drawer sees; all of them count as correct. Example: `"thongs|flip flops|flipflops|jandals"`. There are about 250 school-appropriate words including Aussie favourites (ute, esky, snag, chook, doona, togs, bikkie, and more). Add your own local slang as extra aliases.

## Things to know

- **The host's browser runs the game clock and scores.** If the host closes the tab, play pauses; reopening the site shows a "Resume hosting" button and restores scores.
- Everyone else's browser gets the drawing live; the host option "Players see the drawing on their own screen" can be switched off so guessers must watch the host's screen (for classroom/projector use).
- Guesses are checked on the drawer's device, so the word is never sent to other players until the reveal. Only the drawer's browser holds it.
- Realtime free tier limits (check your Supabase plan): 200 concurrent connections and message rate limits are fine for a 40-player game.
- This is a casual game with no accounts, so a determined player could cheat the host-side scoring. Fine for classrooms and friends.
