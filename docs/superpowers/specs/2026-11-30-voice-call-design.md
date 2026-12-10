# Voice call: a hands-free call with the orchestrator

## Context
Cobus wants to "call tring" from his phone while driving or doing other things. On the call, tring reads out feedback as agents finish or ask for something, he answers by voice, moves between areas of interest, and talks to the agents, all without looking at the screen.

Decided with Cobus (2026-11-27 to 2026-11-30):
- **Voice mode inside the tring web app**, not a real phone number. It costs nothing, and no audio passes through a telephony provider. The screen stays on with tring open; it can be locked in a car mount. A real phone number can be added later on top of the same logic.
- **Announce as it happens**: when the call is quiet, tring speaks up when an agent finishes or asks for something.
- **Cards answerable by voice, with read-back.**
- **Approach C (mix)**: tring handles short, safety-critical replies itself (allow, deny, option numbers, repeat, skip, stop, hang up). Everything else goes to the orchestrator agent, which already routes by topic, and its answer is read aloud.

### Approaches considered
- A. Everything goes to the orchestrator agent. Flexible, but every Allow/Deny depends on the model hearing correctly, and each takes a few seconds.
- B. A fixed command list in tring. Predictable but rigid: "the reporting box one" can't be routed.
- **C. Mix (chosen)**: deterministic where it matters, flexible everywhere else.

### Goals / non-goals / anti-goals
- Goals: usable with no taps after "Call"; through car Bluetooth; you always know which tile something is about; a permission is never settled by a guess.
- Non-goals (v1): a real phone number; working with the screen off or the app in the background (browsers stop the mic); interrupting tring while it speaks; Codex tiles.
- Anti-goals: allowing a command you didn't clearly say; reading out Markdown, code or long paths; spamming every small event.

## How it works today (what this builds on)
- Phone speech-to-text exists already: `packages/web/src/dictation.ts` (the browser's `SpeechRecognition`, `recognitionFactory`, `transcript`, `extend`), mic button in `switcher.ts`, wired in `main.ts:164-172`.
- Inbox cards reach the client as `{type:'inbox'}`. `InboxPanel.setItems` returns the new cards (`main.ts:283`). Answering uses `{type:'answer'}` and `{type:'reply'}` (`ws.ts`), which mark the tile seen since PR #31.
- Orchestrator agent: `orchestrator-agent.ts`, its own Session; tools in `orchestrator-tools.ts` (`find_work`, `send_prompt`, `wait_for`, …); instructions in `TRING.md` (written by `orchestrator-agent.ts`).
- The agent's hooks reach `http.ts:254`, but only SessionStart is used. Its **Stop message is thrown away**, so nothing can read its answer aloud yet.
- Typing into a session: `typePrompt` / `cleanPrompt` (`type-prompt.ts`).

## Design

### Server
1. **The agent's answers**: in `http.ts`, the agent branch on `Stop` broadcasts `{type:'agentSaid', text, at}` (new ServerMessage in `packages/shared/src/protocol.ts`) through the hub. `Hub` gets `agentSaid(text)` → broadcast.
2. **Talking to the agent**: new ClientMessage `{type:'agentPrompt', text}`. `ws.ts` runs `cleanPrompt`, refuses if the agent is off or busy (replying with `{type:'agentPromptRefused', reason}` so the call can say so), and otherwise calls `typePrompt(agentSession, '[voice] ' + text)`.
3. **Voice instructions** in `TRING.md`: a prompt starting `[voice]` comes from a call while driving. Answer in at most three short spoken sentences, with no Markdown, code, paths or lists; name tiles by name; ask one question at most; when unsure which tile, ask instead of guessing (this rule exists already).

### Web: `packages/web/src/call/`
- `speech-text.ts` (pure): card or agent text → what is spoken. Strips Markdown (reuse `markdown.ts` parsing → plain text), drops code blocks ("code left out"), shortens paths to the file name, takes the first ~2 sentences of a finished-reply, and offers "more" for the rest.
  - permission: "TENDERs wants to run: git push origin main. Allow or deny?" (Bash commands read in full up to ~25 words, else "a long command starting …")
  - question: question text, then "One: …, two: …"
  - reply: "TENDERs finished: <first sentences>."
- `intents.ts` (pure): a heard utterance → a local intent, or "free talk". Local intents match only short whole utterances: `allow`, `deny`, `yes`/`confirm` (only during a confirmation), `cancel`, `one`…`four`/`option two`/an option label, `repeat`, `more`, `skip`/`next`, `what's waiting`, `reply <text>` (types into the current card's tile), `stop`/`quiet`, `hang up`. Everything else is free talk.
- `call.ts` (pure state machine, ports for Speaker, Listener and Send, clock injected): its inputs are inbox diffs, agentSaid, heard text, speech ended and the timer. Its outputs are speak, listen, answer, reply, agentPrompt and chime.
  - One queue of things to say; the newest permission or question goes first. A "current card" is whichever was last read out.
  - **Read-back**: `allow` → "Allow TENDERs to run git push? Say yes." Only `yes` within 8 s sends it; anything else cancels. `deny`, option answers and `reply` send at once and are confirmed ("Denied." / "Sent to TENDERs."). (My call: confirm only the risky direction, so a deny isn't slowed down.)
  - A card settled elsewhere (screen, terminal, auto-answer) is dropped from the queue, and if it is the current card tring says "That one was answered."
  - Free talk → agentPrompt; "Asking the orchestrator…", then its `agentSaid` text is spoken. If the agent is off: "The orchestrator agent is off. Switch it on in the inbox to talk to agents."
  - Moving between areas ("go to Die Ratel", "what's TENDERs doing") is free talk; the agent's conversation keeps the context.
- `speaker.ts` / `listener.ts` (thin browser adapters): `speechSynthesis` (voice in the page language, rate ~1.05) and `SpeechRecognition` in a restart loop. Listening pauses while tring speaks (otherwise it hears itself through the car speakers) and restarts on `end`/`error`. `navigator.wakeLock` is held while the call is on and taken again on `visibilitychange`.
- **UI**: a "Call" button in the inbox header and in the phone switcher next to the mic. While a call is on, a full-screen call view shows a big Hang up, the current card, the last heard text and the last thing said, plus big Allow / Deny buttons as a fallback. Hang up stops everything and lets go of the wake lock.

### Calls I made (correct any)
- Free talk needs the orchestrator agent switched on; the call doesn't switch it on by itself.
- The orchestrator agent's own permission prompts (e.g. `create_session`) are not voice-answerable in v1; tring says "the orchestrator is asking for permission on screen".
- No barge-in in v1: "stop" works only between utterances. Spoken items are kept short instead.
- Announcements cover every project; there's no per-area filter in v1.

## Risks to check first (step 1 of the plan)
A short throwaway spike on Cobus's phone over the tunnel and car Bluetooth: continuous `SpeechRecognition` restarting (Chrome on Android may beep on each restart), speech output through Bluetooth, and the wake lock holding. If the restart loop is unusable, the fallback is to record audio and transcribe it on the server (Whisper), which would be a separate decision.

## Files
- Server: `packages/shared/src/protocol.ts`, `packages/server/src/http.ts` (agent Stop), `packages/server/src/ws.ts` (`agentPrompt`, `agentSaid`), `packages/server/src/orchestrator-agent.ts` (TRING.md voice section), `packages/server/src/index.ts` (wiring).
- Web: new `packages/web/src/call/{speech-text,intents,call,speaker,listener}.ts`, `main.ts` (wiring, call view), `switcher.ts`, `inbox-panel.ts` (Call button), `style.css`.
- Spec: `docs/superpowers/specs/2026-11-30-voice-call-design.md` (this design, committed).

## Verification
- Unit tests (vitest): `speech-text` (Markdown/code/path stripping, each card kind), `intents` (each local intent, and that "no" / longer sentences become free talk), `call` state machine with fake Speaker/Listener/clock (announce order, allow needs yes within 8 s, a card settled elsewhere, agent off, refusal).
- ws test: `agentPrompt` types `[voice] …` into the agent session and is refused while the agent is busy; the agent's Stop hook broadcasts `agentSaid`.
- `npm test`, `npm run typecheck`.
- End to end on a throwaway daemon: call from desktop Chrome (mic), a tile asks for permission → spoken → "allow" → "yes" → the tile continues; a finished tile is read out; "what's TENDERs doing" is answered aloud by the agent.
- On Cobus's phone through the tunnel, with car or Bluetooth audio.

## As built (2026-11-30)
- Code: `packages/web/src/call/` (`speech-text.ts`, `intents.ts`, `call.ts` pure; `call-screen.ts` is the browser speaker, the restarting recognizer, the wake lock and the full-screen view). Server: `agentPrompt` / `agentSaid` / `agentPromptRefused` in `ws.ts`, the agent's Stop hook in `http.ts`, the "Voice calls" section of `TRING.md`.
- Changed from the design: the call screen has Repeat, Skip and Hang up, not Allow/Deny buttons. Allowing on screen stays in the inbox, where the whole card is visible. A question option named "Yes" or "No" is picked by saying it.
- The recognizer runs continuously with interim results, and acts on what was heard after 0.9 s without new words, so a sentence said with a pause is not cut in two.
- The call uses the browser's recognizer, not local Whisper: Whisper needs a finished recording, so a hands-free call would need voice-activity detection first.
- Verified: 967 tests; a source daemon with a real orchestrator agent answered `[voice] How many tiles are open right now?` in the spoken style, and the answer came back as `agentSaid`. Not yet tried on a phone, over Bluetooth, or in a car.

## Spoken voice services (2026-12-03)

The browser's own voices sounded robotic, so a call can now speak with a neural voice chosen in
Settings → Spoken voice:

- **Piper** (default): runs on the tring machine, free, nothing leaves it. Installed from Settings:
  the program (release 2023.11.14-2, SHA-256 pinned in `speech.ts` since GitHub publishes none) and a
  British voice from `rhasspy/piper-voices` (checked against Hugging Face's LFS SHA-256; the voice's
  `.onnx.json` against its git blob hash). Cori (high) is the default voice. A `piper` on PATH is used too.
- **ElevenLabs**, **OpenAI** (`gpt-4o-mini-tts`, asked for a British accent; `fable` by default) and
  **Azure** (`en-GB-SoniaNeural` by default; needs a region) with the user's own API key.

Keys live in `speech.json` in tring's config directory (mode 600) and never go back to a browser:
`GET /api/speech` only says `hasKey`. `POST /api/speech/say {text}` returns the audio; the call plays it
through one `<audio>` element unlocked in the Call tap. When the service is not ready, or fails twice
in a row, the call falls back to the browser voice, now the most natural British one the device has
(the Voice button steps through them).
